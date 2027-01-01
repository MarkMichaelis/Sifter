import { applyImportPlan } from "./importApply.js";
import { filtersFor } from "./apply.js";
import { filterMaker, gmailFilterIds, groupChanged, ImportAttempt, removeMergeGroup, resumedRecord, type ImportApplyDependencies, type PlannedGroup } from "./importRun.js";
import type { ImportPlan, ImportUndoProgress } from "./importPlanStore.js";
import { PlanError, type CallerContext } from "./types.js";

/**
 * Undoes an applied import plan as a whole (spec: Importing and
 * consolidating existing filters, step 5): every rule it removed comes back
 * under its own ID with its filters made afresh (one identical to a filter
 * that exists is adopted, as Gmail keeps one), and every group a merge
 * created goes, with its own filters. All the filters are made before any is
 * deleted, so nothing goes unfiltered in between. A plan still applying is
 * finished first. It is refused, changing nothing, if a group it created has
 * changed since (its senders or actions, or a rule joined it) or is gone, or
 * a removed rule's ID is in use again, since putting things back would then
 * undo later work. A group changed between an attempt that stopped and the
 * retry is kept, with why (the restored rules may filter some of its senders
 * twice, or bring back one the command took out).
 * It moves through `undoing` to `undone`, every step
 * recorded on the plan before the next, so an undo that stopped partway is
 * finished by the next call; undoing again returns the result. Runs one at a
 * time with the account's other commands, and throws ChangeBusyError while
 * another attempt holds the plan.
 */
export async function undoImportPlan(deps: ImportApplyDependencies, ctx: CallerContext, planId: string): Promise<ImportPlan> {
  let plan = await deps.plans.get(ctx.account, planId);
  if (!plan) throw new PlanError(`There is no import plan ${planId}.`);
  if (plan.status === "undone") return plan;
  if (plan.status === "pending") throw new PlanError("That import plan was never applied, so there is nothing to undo.");
  if (plan.status === "applying") plan = await applyImportPlan(deps, ctx, planId);
  const removedRules = plan.progress?.removedRules ?? [];
  const groupItems = (plan.progress?.groupsCreated ?? []).map((number) => ({ number, group: plan!.plan.items.find((i) => i.number === number)!.group! }));
  const inGmail = await gmailFilterIds(deps.mail);
  if (plan.status === "applied") {
    // Checked before anything changes, so a refusal leaves the plan applied.
    const why = await notUndoable(deps, ctx, plan, removedRules, groupItems);
    if (why) throw new PlanError(`${why} Undoing the import would undo that too, so nothing was changed. Send a command for what you want instead.`);
  }
  const attempt = await ImportAttempt.take(
    deps,
    plan,
    plan.status === "applied" ? { status: "undoing", undo: { restoredRules: [], groupsRemoved: [], createdFilterIds: [], filtersBefore: inGmail.recorded } } : { undo: resumedRecord(plan.undo!, inGmail.recorded) },
  );
  try {
    await undoSteps(deps, ctx, attempt, removedRules, groupItems, inGmail.ids);
    return await attempt.finish("undone");
  } catch (error) {
    await attempt.release();
    throw error;
  }
}

async function undoSteps(
  deps: ImportApplyDependencies,
  ctx: CallerContext,
  attempt: ImportAttempt,
  removedRules: readonly string[],
  groupItems: ReadonlyArray<{ number: number; group: PlannedGroup }>,
  inGmail: Set<string>,
): Promise<void> {
  const { id: planId, snapshot, ruleNames } = attempt.plan;
  const undo = () => attempt.plan.undo!;
  const update = (changes: Partial<ImportUndoProgress>) => attempt.save({ undo: { ...undo(), ...changes } });
  const createFilter = filterMaker(deps, ctx, inGmail, undo, update);

  // First every filter is made again, then the groups' filters go.
  for (const ruleId of removedRules) {
    if (undo().restoredRules.includes(ruleId)) continue;
    const before = snapshot[ruleId]!;
    const name = ruleNames[ruleId] ?? ruleId;
    const filterIds: string[] = [];
    const adoptedFilterIds: string[] = [];
    for (const filter of filtersFor(before.criteria, before.actions)) {
      const { id, existed } = await createFilter(filter);
      filterIds.push(id);
      if (existed) adoptedFilterIds.push(id);
    }
    const changeId = `${planId}#undo#${ruleId}`;
    await deps.rules.logChange(ctx.account, { time: deps.now(), changeId, action: "created", ruleId, name, criteria: before.criteria, actions: before.actions, filterIds });
    await deps.rules.putRule(ctx.account, { id: ruleId, name, criteria: before.criteria, actions: before.actions, enforcement: "gmail", filterIds, adoptedFilterIds, changeId });
    await update({ restoredRules: [...undo().restoredRules, ruleId] });
  }
  for (const { number, group: planned } of groupItems) {
    if (undo().groupsRemoved.includes(number) || undo().groupsKept?.some((k) => k.number === number)) continue;
    // Gone already means an attempt that stopped had removed it: the checks before undoing found it unchanged.
    const group = await deps.rules.getGroup(ctx.account, planned.name);
    // Checked again here: a command may have changed the group between an attempt that stopped and this one.
    if (group && groupChanged(group, planned, await deps.rules.listRules(ctx.account))) {
      // The recorded reason quotes no name (the item number says which group), so it stays short.
      await update({ groupsKept: [...(undo().groupsKept ?? []), { number, reason: "Its group has changed since the import was applied." }] });
      continue;
    }
    await removeMergeGroup(deps, ctx, planned, group, { changeId: `${planId}#undo#${number}`, ruleId: `${planId}#${number}` });
    await update({ groupsRemoved: [...undo().groupsRemoved, number] });
  }
}

/** Why the plan can't be undone as it was applied, or undefined when it can. */
async function notUndoable(
  deps: ImportApplyDependencies,
  ctx: CallerContext,
  plan: ImportPlan,
  removedRules: readonly string[],
  groupItems: ReadonlyArray<{ group: PlannedGroup }>,
): Promise<string | undefined> {
  for (const ruleId of removedRules) {
    if (await deps.rules.getRule(ctx.account, ruleId)) return `A rule with the ID of "${plan.ruleNames[ruleId] ?? ruleId}" exists again.`;
  }
  const rules = groupItems.length ? await deps.rules.listRules(ctx.account) : [];
  for (const { group: planned } of groupItems) {
    const group = await deps.rules.getGroup(ctx.account, planned.name);
    if (!group) return `The group "${planned.name}" is gone.`;
    if (groupChanged(group, planned, rules)) return `The group "${planned.name}" has changed since the import was applied.`;
  }
  return undefined;
}
