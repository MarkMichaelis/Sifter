import type { MailProvider } from "@sifter/gmail";
import { groupFits, rebuildGroup, sameActions, sameMember } from "./apply.js";
import { removeRule } from "./remove.js";
import type { ImportPlan, ImportPlanStore, ImportProgress } from "./importPlanStore.js";
import type { RuleStore, StoredGroup } from "./ruleStore.js";
import { ImportPlanOverError, PlanError, type CallerContext, type PlannedFilter } from "./types.js";

export interface ImportApplyDependencies {
  mail: MailProvider;
  rules: RuleStore;
  plans: ImportPlanStore;
  now: () => number;
}

const REPLACED = "A newer plan has replaced that one; answer the newest plan.";

/** What is left to do on the account's newest plan, when applying or undoing it stopped partway. */
export async function unfinishedImport(deps: Pick<ImportApplyDependencies, "plans">, ctx: CallerContext): Promise<"applying" | "undoing" | undefined> {
  const status = (await deps.plans.getNewest(ctx.account))?.status;
  return status === "applying" || status === "undoing" ? status : undefined;
}

/**
 * Checks that the owner may have a new plan, asked for in reply to `planId`:
 * not while a plan can still be answered, or while the newest is half applied
 * or half undone, since a new plan would take the filters made so far for
 * existing ones. Throws a PlanError that says why not.
 */
export async function checkNewImportPlan(deps: Pick<ImportApplyDependencies, "plans" | "now">, ctx: CallerContext, planId: string): Promise<void> {
  const open = await deps.plans.getPending(ctx.account, deps.now());
  if (open && open.id !== planId) throw new PlanError(REPLACED);
  if (open) throw new PlanError("That plan can still be answered, so no new one was made.");
  const unfinished = await unfinishedImport(deps, ctx);
  if (unfinished === "applying") throw new PlanError('Applying the newest plan isn\'t finished: reply "yes" to its email to finish it first.');
  if (unfinished === "undoing") throw new PlanError('Undoing the newest plan isn\'t finished: reply "undo" to its email to finish it first.');
}

/**
 * Applies an approved consolidation plan (spec: Importing and consolidating
 * existing filters, step 5): every proposed item, or only `numbers`.
 * Conflicts are never applied. Each item is checked against the rules and
 * Gmail's filters as they are now and skipped, with why, if a rule it names
 * has changed or gone, a filter it relies on is gone from Gmail, or a merge's
 * group name is taken. A merge's new filters are created and its group
 * recorded before the old filters are deleted, so nothing goes unfiltered in
 * between. A filter another rule or group adopted is handed over, not
 * deleted. Every step is recorded on the plan before the next, so an apply
 * that stopped partway is finished by the next call, with the items chosen
 * first; applying once more returns the result. Runs one at a time with the
 * account's other commands.
 */
export async function applyImportPlan(deps: ImportApplyDependencies, ctx: CallerContext, planId: string, numbers?: readonly number[]): Promise<ImportPlan> {
  let plan = await deps.plans.get(ctx.account, planId);
  if (!plan) throw new ImportPlanOverError("Sifter no longer has that plan.");
  if (plan.status === "applied") return plan;
  if (plan.status === "undoing") throw new PlanError("That import plan is being undone.");
  if (plan.status === "undone") throw new ImportPlanOverError("That import plan has been undone.");
  if (plan.status === "pending") {
    const newest = await deps.plans.getPending(ctx.account, deps.now());
    if (newest && newest.id !== plan.id) throw new PlanError(REPLACED);
    if (plan.expiresAt <= deps.now()) throw new ImportPlanOverError("That plan has expired.");
    const proposed = plan.plan.items.filter((i) => i.approvable).map((i) => i.number);
    const selected = numbers ? [...new Set(numbers)].sort((a, b) => a - b) : proposed;
    if (!selected.length) throw new PlanError("No change was chosen, so nothing was applied.");
    const wrong = selected.filter((n) => !proposed.includes(n));
    if (wrong.length) throw new PlanError(`${wrong.join(", ")} ${wrong.length === 1 ? "isn't a proposed change" : "aren't proposed changes"} in that plan; nothing was applied.`);
    plan = await save(deps, plan, { status: "applying", progress: { selected, applied: [], skipped: [], removedRules: [], groupsCreated: [], createdFilterIds: [] } });
  }

  const update = async (changes: Partial<ImportProgress>) => {
    plan = await save(deps, plan!, { progress: { ...plan!.progress!, ...changes } });
  };
  const createFilter = async (filter: PlannedFilter) => {
    const result = await deps.mail.createFilter(filter.criteria, filter.actions);
    const mine = plan!.progress!.createdFilterIds;
    if (!result.existed && !mine.includes(result.id)) await update({ createdFilterIds: [...mine, result.id] });
    // One this apply made before a retry is its own, not one that existed before.
    return mine.includes(result.id) ? { id: result.id, existed: false } : result;
  };
  const inGmail = new Set((await deps.mail.listFilters()).map((f) => f.id));

  for (const number of plan.progress!.selected) {
    if (plan.progress!.applied.includes(number) || plan.progress!.skipped.some((s) => s.number === number)) continue;
    const item = plan.plan.items.find((i) => i.number === number)!;
    const why = await staleReason(deps, ctx, plan, number, inGmail);
    if (why) {
      await update({ skipped: [...plan.progress!.skipped, { number, ...why }] });
      continue;
    }
    if (item.group && !plan.progress!.groupsCreated.includes(number) && plan.progress!.groupStarted !== number && !groupFits(deps.rules, item.group.members)) {
      // Checked before any filter is made (a merge already started goes on), so the group's record can always be saved.
      await update({ skipped: [...plan.progress!.skipped, { number, reason: "Its group has too many senders for one group in the rule spreadsheet." }] });
      continue;
    }
    if (item.group && !plan.progress!.groupsCreated.includes(number)) {
      if (plan.progress!.groupStarted !== number) await update({ groupStarted: number });
      // Only a group staleReason accepted as this merge's own (same actions, only its senders) is built on.
      const found = await deps.rules.getGroup(ctx.account, item.group.name);
      const base: StoredGroup = found ? { ...found, actions: item.group.actions } : { ...item.group, filterIds: [], adoptedFilterIds: [], staleFilterIds: [] };
      const group = await rebuildGroup(base, item.group.members, createFilter);
      await deps.rules.putGroup(ctx.account, group);
      await deps.rules.logChange(ctx.account, {
        time: deps.now(),
        changeId: `${plan.id}#${number}`,
        action: "created",
        ruleId: `${plan.id}#${number}`,
        name: item.group.name,
        group: item.group.name,
        criteria: { from: item.group.members.map((m) => m.value) },
        actions: item.group.actions,
        filterIds: group.filterIds,
      });
      const { groupStarted: _, ...rest } = plan.progress!;
      plan = await save(deps, plan, { progress: { ...rest, groupsCreated: [...rest.groupsCreated, number] } });
    }
    for (const ruleId of item.remove) {
      if (plan.progress!.removedRules.includes(ruleId)) continue;
      if (plan.progress!.removing !== ruleId) await update({ removing: ruleId });
      const before = plan.snapshot[ruleId]!;
      const name = plan.ruleNames[ruleId] ?? ruleId;
      // The snapshot stands in for a record already deleted by an attempt that stopped.
      const fallback = { filterIds: before.filterIds, adoptedFilterIds: [], processed: 0 };
      const removed = await removeRule(deps, ctx, ruleId, { name, criteria: before.criteria, actions: before.actions }, fallback, createFilter);
      await deps.rules.logChange(ctx.account, {
        time: deps.now(),
        changeId: `${plan.id}#${number}#${ruleId}`,
        action: "removed",
        ruleId,
        name,
        criteria: before.criteria,
        actions: before.actions,
        filterIds: removed.filterIds,
      });
      const { removing: _, ...rest } = plan.progress!;
      plan = await save(deps, plan, { progress: { ...rest, removedRules: [...rest.removedRules, ruleId] } });
    }
    await update({ applied: [...plan.progress!.applied, number] });
  }
  return save(deps, plan, { status: "applied" });
}

/**
 * Why an item can no longer be applied as planned, or undefined when it still
 * can. A reason never quotes a name (the item number and `ruleId` say what it
 * is about, and the plan holds the names), so recording every item skipped
 * adds a bounded amount to the stored plan whatever the names are.
 */
async function staleReason(deps: ImportApplyDependencies, ctx: CallerContext, plan: ImportPlan, number: number, inGmail: ReadonlySet<string>): Promise<SkipReason | undefined> {
  const item = plan.plan.items.find((i) => i.number === number)!;
  const progress = plan.progress!;
  // Rules this item already removed are its own work; a kept or broader rule must always still be there.
  for (const ruleId of [...item.remove, ...item.related]) {
    const mine = item.remove.includes(ruleId);
    if (mine && progress.removedRules.includes(ruleId)) continue;
    const now = await deps.rules.getRule(ctx.account, ruleId);
    // A rule whose removal had started and whose record is gone is finished, not changed.
    const inFlight = mine && progress.removing === ruleId;
    if (inFlight && !now) continue;
    const then = plan.snapshot[ruleId];
    const same =
      now &&
      then &&
      !now.group &&
      now.adoptedFilterIds.length === 0 &&
      JSON.stringify(now.criteria) === JSON.stringify(then.criteria) &&
      JSON.stringify(now.actions) === JSON.stringify(then.actions) &&
      JSON.stringify(now.filterIds) === JSON.stringify(then.filterIds);
    if (!same) return { reason: "A rule it names has changed or gone since the plan was made.", ruleId };
    // Some of an in-flight rule's filters may already be deleted.
    if (!inFlight && !then.filterIds.every((id) => inGmail.has(id))) return { reason: "A Gmail filter of a rule it names has changed or gone since the plan was made.", ruleId };
  }
  if (item.group && !progress.groupsCreated.includes(number)) {
    const found = await deps.rules.getGroup(ctx.account, item.group.name);
    // Resuming, the group found may be this merge's own, half made; any other group with the name is someone else's.
    const own =
      found &&
      progress.groupStarted === number &&
      sameActions(found.actions, item.group.actions) &&
      found.members.every((m) => item.group!.members.some((p) => sameMember(p, m)));
    if (found && !own) return { reason: "A group with its group's name now exists." };
  }
  return undefined;
}

type SkipReason = { reason: string; ruleId?: string };

export async function save(deps: Pick<ImportApplyDependencies, "plans">, plan: ImportPlan, changes: Partial<Pick<ImportPlan, "status" | "progress" | "undo">>): Promise<ImportPlan> {
  const next: ImportPlan = { ...plan, ...changes, version: plan.version + 1 };
  await deps.plans.replace(next, plan.version);
  return next;
}
