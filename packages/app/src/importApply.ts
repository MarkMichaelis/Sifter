import { filterIdsInUse, filtersFor, groupFits, rebuildGroup, unfinishedChange } from "./apply.js";
import { filterMaker, gmailFilterIds, groupChanged, ImportAttempt, isPlannedGroup, removeMergeGroup, resumedRecord, type ImportApplyDependencies, type PlannedGroup } from "./importRun.js";
import { removeRule } from "./remove.js";
import type { ImportPlan, ImportProgress, RuleSnapshot } from "./importPlanStore.js";
import type { StoredGroup, StoredRule } from "./ruleStore.js";
import { ImportPlanOverError, PlanError, type CallerContext } from "./types.js";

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
 * recorded, and read back as planned, before the old filters are deleted, so
 * nothing goes unfiltered in between. An item skipped on a retry is taken back
 * first: a rule half removed gets its filters again, and a merge that removed
 * no rule yet loses its group. A filter another rule or group adopted is
 * handed over, not deleted. Every step is recorded on the plan before the next, so an apply
 * that stopped partway is finished by the next call, with the items chosen
 * first; applying once more returns the result. Runs one at a time with the
 * account's other commands, and throws ChangeBusyError while another attempt
 * holds the plan.
 */
export async function applyImportPlan(deps: ImportApplyDependencies, ctx: CallerContext, planId: string, numbers?: readonly number[]): Promise<ImportPlan> {
  const plan = await deps.plans.get(ctx.account, planId);
  if (!plan) throw new ImportPlanOverError("Sifter no longer has that plan.");
  if (plan.status === "applied") return plan;
  if (plan.status === "undoing") throw new PlanError("That import plan is being undone.");
  if (plan.status === "undone") throw new ImportPlanOverError("That import plan has been undone.");
  let selected: number[] = [];
  if (plan.status === "pending") {
    const newest = await deps.plans.getPending(ctx.account, deps.now());
    if (newest && newest.id !== plan.id) throw new PlanError(REPLACED);
    if (plan.expiresAt <= deps.now()) throw new ImportPlanOverError("That plan has expired.");
    const proposed = plan.plan.items.filter((i) => i.approvable).map((i) => i.number);
    selected = numbers ? [...new Set(numbers)].sort((a, b) => a - b) : proposed;
    if (!selected.length) throw new PlanError("No change was chosen, so nothing was applied.");
    const wrong = selected.filter((n) => !proposed.includes(n));
    if (wrong.length) throw new PlanError(`${wrong.join(", ")} ${wrong.length === 1 ? "isn't a proposed change" : "aren't proposed changes"} in that plan; nothing was applied.`);
  }
  const inGmail = await gmailFilterIds(deps.mail);
  const attempt = await ImportAttempt.take(
    deps,
    plan,
    plan.status === "pending"
      ? { status: "applying", progress: { selected, applied: [], skipped: [], removedRules: [], groupsCreated: [], createdFilterIds: [], filtersBefore: inGmail.recorded } }
      : { progress: resumedRecord(plan.progress!, inGmail.recorded) },
  );
  try {
    await applySteps(deps, ctx, attempt, inGmail.ids);
    return await attempt.finish("applied");
  } catch (error) {
    await attempt.release();
    throw error;
  }
}

async function applySteps(deps: ImportApplyDependencies, ctx: CallerContext, attempt: ImportAttempt, inGmail: Set<string>): Promise<void> {
  const { id: planId, snapshot, ruleNames, plan: proposal } = attempt.plan;
  const progress = () => attempt.plan.progress!;
  const update = (changes: Partial<ImportProgress>) => attempt.save({ progress: { ...progress(), ...changes } });
  const createFilter = filterMaker(deps, ctx, inGmail, progress, update);

  const makeGroup = async ({ number }: Item, planned: PlannedGroup) => {
    if (progress().groupStarted !== number) await update({ groupStarted: number });
    // Only a group staleReason accepted as this merge's own is built on.
    const found = await deps.rules.getGroup(ctx.account, planned.name);
    const base: StoredGroup = found ? { ...found, actions: planned.actions } : { ...planned, filterIds: [], adoptedFilterIds: [], staleFilterIds: [] };
    const group = await rebuildGroup(base, planned.members, createFilter);
    await deps.rules.putGroup(ctx.account, group);
    await deps.rules.logChange(ctx.account, {
      time: deps.now(),
      changeId: `${planId}#${number}`,
      action: "created",
      ruleId: `${planId}#${number}`,
      name: planned.name,
      group: planned.name,
      criteria: { from: planned.members.map((m) => m.value) },
      actions: planned.actions,
      filterIds: group.filterIds,
    });
    await update({ groupStarted: undefined, groupsCreated: [...progress().groupsCreated, number] });
  };

  const remove = async ({ number }: Item, ruleId: string) => {
    if (progress().removing !== ruleId) await update({ removing: ruleId });
    const before = snapshot[ruleId]!;
    const name = ruleNames[ruleId] ?? ruleId;
    // The snapshot stands in for a record already deleted by an attempt that stopped.
    const fallback = { filterIds: before.filterIds, adoptedFilterIds: [], processed: 0 };
    const removed = await removeRule(deps, ctx, ruleId, { name, criteria: before.criteria, actions: before.actions }, fallback, createFilter);
    await deps.rules.logChange(ctx.account, {
      time: deps.now(),
      changeId: `${planId}#${number}#${ruleId}`,
      action: "removed",
      ruleId,
      name,
      criteria: before.criteria,
      actions: before.actions,
      filterIds: removed.filterIds,
    });
    await update({ removing: undefined, removedRules: [...progress().removedRules, ruleId] });
  };

  /**
   * Takes back what an earlier attempt half did of an item that is now
   * skipped. A rule half removed is removed in full if its record is gone,
   * else gets its filters again. A merge that removed no rule loses its group,
   * unless a command has changed it, and the filters made for it. What
   * removed rules still need, the group, stays. Returns how many were removed.
   */
  const takeBack = async (item: Item): Promise<number> => {
    const halfRemoved = progress().removing;
    if (halfRemoved && item.remove.includes(halfRemoved)) {
      const record = await deps.rules.getRule(ctx.account, halfRemoved);
      if (!record) await remove(item, halfRemoved);
      else {
        // One a command changed since is that command's, filters and all.
        if (unchanged(record, snapshot[halfRemoved])) await restoreFilters(record);
        await update({ removing: undefined });
      }
    }
    const removed = item.remove.filter((id) => progress().removedRules.includes(id)).length;
    const made = progress().groupStarted === item.number || progress().groupsCreated.includes(item.number);
    if (removed || !item.group || !made) return removed;
    // A filter whose ID was never recorded is found by asking for it again, so that it can be deleted.
    const { creating } = progress();
    if (creating) await createFilter(creating);
    const group = await deps.rules.getGroup(ctx.account, item.group.name);
    if (group && !groupChanged(group, item.group, await deps.rules.listRules(ctx.account))) {
      await removeMergeGroup(deps, ctx, item.group, group, { changeId: `${planId}#${item.number}#taken-back`, ruleId: `${planId}#${item.number}` });
    }
    const inUse = await filterIdsInUse(deps, ctx);
    for (const id of progress().createdFilterIds) if (!inUse.has(id)) await deps.mail.deleteFilter(id);
    await update({
      groupStarted: undefined,
      groupsCreated: progress().groupsCreated.filter((n) => n !== item.number),
      createdFilterIds: progress().createdFilterIds.filter((id) => inUse.has(id)),
    });
    return 0;
  };

  const restoreFilters = async (rule: StoredRule) => {
    // Still there: asking Gmail for it could find the duplicate's instead.
    if (rule.filterIds.every((id) => inGmail.has(id))) return;
    const filterIds: string[] = [];
    const adoptedFilterIds: string[] = [];
    for (const filter of filtersFor(rule.criteria, rule.actions)) {
      const { id, existed } = await createFilter(filter);
      filterIds.push(id);
      if (existed && !rule.filterIds.includes(id)) adoptedFilterIds.push(id);
    }
    await deps.rules.putRule(ctx.account, { ...rule, filterIds, adoptedFilterIds });
  };

  for (const number of progress().selected) {
    if (progress().applied.includes(number) || progress().skipped.some((s) => s.number === number)) continue;
    const item = proposal.items.find((i) => i.number === number)!;
    let why = await staleReason(deps, ctx, attempt.plan, item, inGmail);
    if (!why && item.group) {
      const { groupsCreated, groupStarted } = progress();
      // Checked before any filter is made (a merge already started goes on), so the group's record can always be saved.
      if (!groupsCreated.includes(number) && groupStarted !== number && !groupFits(deps.rules, item.group.members)) why = { reason: "Its group has too many senders for one group in the rule spreadsheet." };
      else {
        if (!groupsCreated.includes(number)) await makeGroup(item, item.group);
        // The old rules go only once the group is there to take over from them.
        if (!item.remove.every((id) => progress().removedRules.includes(id))) why = await groupReason(deps, ctx, item.group, inGmail);
      }
    }
    if (why) {
      const removed = await takeBack(item);
      const reason = removed ? `${why.reason} Part of it was done before that: ${removed} of the ${item.remove.length} rules it replaces ${removed === 1 ? "is" : "are"} removed.` : why.reason;
      await update({ skipped: [...progress().skipped, { number, ...why, reason }] });
      continue;
    }
    for (const ruleId of item.remove) if (!progress().removedRules.includes(ruleId)) await remove(item, ruleId);
    await update({ applied: [...progress().applied, number] });
  }
}

type Item = ImportPlan["plan"]["items"][number];

/** Why a merge's group can't take over from the rules it replaces, or undefined when it is as planned, with its filters in Gmail. */
async function groupReason(deps: ImportApplyDependencies, ctx: CallerContext, planned: PlannedGroup, inGmail: ReadonlySet<string>): Promise<SkipReason | undefined> {
  const group = await deps.rules.getGroup(ctx.account, planned.name);
  if (!group || !isPlannedGroup(group, planned)) return { reason: "Its group has changed or gone since it was made." };
  if (!group.filterIds.length || !group.filterIds.every((id) => inGmail.has(id))) return { reason: "A Gmail filter of its group has changed or gone since it was made." };
  return undefined;
}

/** Whether a rule is as it was when the plan was made. */
function unchanged(now: StoredRule | undefined, then: RuleSnapshot | undefined): boolean {
  return (
    now !== undefined &&
    then !== undefined &&
    !now.group &&
    now.adoptedFilterIds.length === 0 &&
    JSON.stringify(now.criteria) === JSON.stringify(then.criteria) &&
    JSON.stringify(now.actions) === JSON.stringify(then.actions) &&
    JSON.stringify(now.filterIds) === JSON.stringify(then.filterIds)
  );
}

/**
 * Why an item can no longer be applied as planned, or undefined when it still
 * can. A reason never quotes a name (the item number and `ruleId` say what it
 * is about, and the plan holds the names), so recording every item skipped
 * adds a bounded amount to the stored plan whatever the names are.
 */
async function staleReason(deps: ImportApplyDependencies, ctx: CallerContext, plan: ImportPlan, item: Item, inGmail: ReadonlySet<string>): Promise<SkipReason | undefined> {
  const progress = plan.progress!;
  // Rules this item already removed are its own work; a kept or broader rule must always still be there.
  for (const ruleId of [...item.remove, ...item.related]) {
    const mine = item.remove.includes(ruleId);
    if (mine && progress.removedRules.includes(ruleId)) continue;
    const now = await deps.rules.getRule(ctx.account, ruleId);
    // A rule whose removal had started and whose record is gone is finished, not changed.
    const inFlight = mine && progress.removing === ruleId;
    if (inFlight && !now) continue;
    if (now && (await unfinishedChange(deps, ctx, now))) return { reason: "A change of a rule it names isn't finished.", ruleId };
    const then = plan.snapshot[ruleId];
    if (!unchanged(now, then)) return { reason: "A rule it names has changed or gone since the plan was made.", ruleId };
    // Some of an in-flight rule's filters may already be deleted.
    if (!inFlight && !then!.filterIds.every((id) => inGmail.has(id))) return { reason: "A Gmail filter of a rule it names has changed or gone since the plan was made.", ruleId };
  }
  if (item.group && !progress.groupsCreated.includes(item.number)) {
    const found = await deps.rules.getGroup(ctx.account, item.group.name);
    // Resuming, the group found may be this merge's own, recorded before the attempt stopped; any other with the name is someone else's.
    const own = found && progress.groupStarted === item.number && isPlannedGroup(found, item.group);
    if (found && !own) return { reason: "A group with its group's name now exists." };
  }
  return undefined;
}

type SkipReason = { reason: string; ruleId?: string };
