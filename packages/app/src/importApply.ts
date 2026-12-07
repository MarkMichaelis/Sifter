import type { MailProvider } from "@sifter/gmail";
import { rebuildGroup } from "./apply.js";
import { removeRule } from "./remove.js";
import type { ImportPlan, ImportPlanStore, ImportProgress } from "./importPlanStore.js";
import type { RuleStore, StoredGroup } from "./ruleStore.js";
import { PlanError, type CallerContext, type PlannedFilter } from "./types.js";

export interface ImportApplyDependencies {
  mail: MailProvider;
  rules: RuleStore;
  plans: ImportPlanStore;
  now: () => number;
}

/**
 * Applies an approved consolidation plan (spec: Importing and consolidating
 * existing filters, step 5): every proposed item, or only `numbers`.
 * Conflicts are never applied. Each item is checked against the rules as they
 * are now and skipped, with why, if a rule it names has changed since the
 * plan or a merge's group name is taken. A merge's new filters are created and
 * its group recorded before the old filters are deleted, so nothing goes
 * unfiltered in between. A filter another rule or group adopted is handed
 * over, not deleted. Applying once more returns the result; an apply that
 * stopped partway is finished by the next call, with the items chosen first.
 * Runs one at a time with the account's other commands.
 */
export async function applyImportPlan(deps: ImportApplyDependencies, ctx: CallerContext, planId: string, numbers?: readonly number[]): Promise<ImportPlan> {
  let plan = await deps.plans.get(ctx.account, planId);
  if (!plan) throw new PlanError(`There is no import plan ${planId}.`);
  if (plan.status === "applied") return plan;
  if (plan.status === "pending") {
    if (plan.expiresAt <= deps.now()) throw new PlanError("That plan has expired; ask for a new one.");
    const newest = await deps.plans.getPending(ctx.account, deps.now());
    if (newest && newest.id !== plan.id) throw new PlanError("A newer plan has replaced that one; answer the newest plan.");
    const proposed = plan.plan.items.filter((i) => i.approvable).map((i) => i.number);
    const selected = numbers ? [...new Set(numbers)].sort((a, b) => a - b) : proposed;
    const wrong = selected.filter((n) => !proposed.includes(n));
    if (wrong.length) throw new PlanError(`${wrong.join(", ")} ${wrong.length === 1 ? "isn't a proposed change" : "aren't proposed changes"} in that plan; nothing was applied.`);
    plan = await save(deps, plan, { status: "applying", progress: { selected, applied: [], skipped: [], removedRules: [], groupsCreated: [] } });
  }

  const createFilter = async (filter: PlannedFilter) => deps.mail.createFilter(filter.criteria, filter.actions);
  for (const number of plan.progress!.selected) {
    const progress = plan.progress!;
    if (progress.applied.includes(number) || progress.skipped.some((s) => s.number === number)) continue;
    const item = plan.plan.items.find((i) => i.number === number)!;
    const why = await staleReason(deps, ctx, plan, item.number);
    if (why) {
      plan = await save(deps, plan, { progress: { ...progress, skipped: [...progress.skipped, { number, reason: why }] } });
      continue;
    }
    if (item.group && !progress.groupsCreated.includes(number)) {
      const empty: StoredGroup = { ...item.group, filterIds: [], adoptedFilterIds: [], staleFilterIds: [] };
      const group = await rebuildGroup(empty, item.group.members, createFilter);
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
      plan = await save(deps, plan, { progress: { ...plan.progress!, groupsCreated: [...plan.progress!.groupsCreated, number] } });
    }
    for (const ruleId of item.remove) {
      if (plan.progress!.removedRules.includes(ruleId)) continue;
      const before = plan.snapshot[ruleId]!;
      const name = plan.ruleNames[ruleId] ?? ruleId;
      const removed = await removeRule(deps, ctx, ruleId, { name, criteria: before.criteria, actions: before.actions }, undefined, createFilter);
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
      plan = await save(deps, plan, { progress: { ...plan.progress!, removedRules: [...plan.progress!.removedRules, ruleId] } });
    }
    plan = await save(deps, plan, { progress: { ...plan.progress!, applied: [...plan.progress!.applied, number] } });
  }
  return save(deps, plan, { status: "applied" });
}

/** Why an item can no longer be applied as planned, or undefined when it still can. */
async function staleReason(deps: ImportApplyDependencies, ctx: CallerContext, plan: ImportPlan, number: number): Promise<string | undefined> {
  const item = plan.plan.items.find((i) => i.number === number)!;
  const progress = plan.progress!;
  for (const ruleId of [...item.remove, ...item.related]) {
    if (progress.removedRules.includes(ruleId)) continue;
    const now = await deps.rules.getRule(ctx.account, ruleId);
    const then = plan.snapshot[ruleId];
    const same =
      now &&
      then &&
      !now.group &&
      now.adoptedFilterIds.length === 0 &&
      JSON.stringify(now.criteria) === JSON.stringify(then.criteria) &&
      JSON.stringify(now.actions) === JSON.stringify(then.actions) &&
      JSON.stringify(now.filterIds) === JSON.stringify(then.filterIds);
    if (!same) return `"${plan.ruleNames[ruleId] ?? ruleId}" has changed or gone since the plan was made.`;
  }
  if (item.group && !progress.groupsCreated.includes(number) && (await deps.rules.getGroup(ctx.account, item.group.name))) {
    return `A group named "${item.group.name}" now exists.`;
  }
  return undefined;
}

async function save(deps: ImportApplyDependencies, plan: ImportPlan, changes: Partial<Pick<ImportPlan, "status">> & { progress?: ImportProgress }): Promise<ImportPlan> {
  const next: ImportPlan = { ...plan, ...changes, version: plan.version + 1 };
  await deps.plans.replace(next, plan.version);
  return next;
}
