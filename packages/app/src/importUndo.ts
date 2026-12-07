import { applyImportPlan, save, type ImportApplyDependencies } from "./importApply.js";
import { filtersFor, sameActions, sameMember } from "./apply.js";
import { filterRemover } from "./remove.js";
import type { ImportPlan, ImportUndoProgress } from "./importPlanStore.js";
import type { StoredGroup, StoredRule } from "./ruleStore.js";
import { PlanError, type CallerContext, type PlannedFilter } from "./types.js";

type PlannedGroup = NonNullable<ImportPlan["plan"]["items"][number]["group"]>;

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
 * time with the account's other commands.
 */
export async function undoImportPlan(deps: ImportApplyDependencies, ctx: CallerContext, planId: string): Promise<ImportPlan> {
  let plan = await deps.plans.get(ctx.account, planId);
  if (!plan) throw new PlanError(`There is no import plan ${planId}.`);
  if (plan.status === "undone") return plan;
  if (plan.status === "pending") throw new PlanError("That import plan was never applied, so there is nothing to undo.");
  if (plan.status === "applying") plan = await applyImportPlan(deps, ctx, planId);
  const removedRules = plan.progress?.removedRules ?? [];
  const groupItems = (plan.progress?.groupsCreated ?? []).map((number) => ({ number, group: plan!.plan.items.find((i) => i.number === number)!.group! }));
  if (plan.status === "applied") {
    // Checked before anything changes, so a refusal leaves the plan applied.
    const why = await notUndoable(deps, ctx, plan, removedRules, groupItems);
    if (why) throw new PlanError(`${why} Undoing the import would undo that too, so nothing was changed. Send a command for what you want instead.`);
    plan = await save(deps, plan, { status: "undoing", undo: { restoredRules: [], groupsRemoved: [], createdFilterIds: [] } });
  }

  const update = async (changes: Partial<ImportUndoProgress>) => {
    plan = await save(deps, plan!, { undo: { ...plan!.undo!, ...changes } });
  };
  const createFilter = async (filter: PlannedFilter) => {
    const result = await deps.mail.createFilter(filter.criteria, filter.actions);
    const mine = plan!.undo!.createdFilterIds;
    if (!result.existed && !mine.includes(result.id)) await update({ createdFilterIds: [...mine, result.id] });
    // One this undo made before a retry is its own, not one that existed before.
    return mine.includes(result.id) ? { id: result.id, existed: false } : result;
  };

  // First every filter is made again, then the groups' filters go.
  for (const ruleId of removedRules) {
    if (plan.undo!.restoredRules.includes(ruleId)) continue;
    const before = plan.snapshot[ruleId]!;
    const name = plan.ruleNames[ruleId] ?? ruleId;
    const filterIds: string[] = [];
    const adoptedFilterIds: string[] = [];
    for (const filter of filtersFor(before.criteria, before.actions)) {
      const { id, existed } = await createFilter(filter);
      filterIds.push(id);
      if (existed) adoptedFilterIds.push(id);
    }
    const changeId = `${plan.id}#undo#${ruleId}`;
    await deps.rules.logChange(ctx.account, { time: deps.now(), changeId, action: "created", ruleId, name, criteria: before.criteria, actions: before.actions, filterIds });
    await deps.rules.putRule(ctx.account, { id: ruleId, name, criteria: before.criteria, actions: before.actions, enforcement: "gmail", filterIds, adoptedFilterIds, changeId });
    await update({ restoredRules: [...plan.undo!.restoredRules, ruleId] });
  }
  for (const { number, group: planned } of groupItems) {
    if (plan.undo!.groupsRemoved.includes(number) || plan.undo!.groupsKept?.some((k) => k.number === number)) continue;
    // Gone already means an attempt that stopped had removed it: the checks before undoing found it unchanged.
    const group = await deps.rules.getGroup(ctx.account, planned.name);
    // Checked again here: a command may have changed the group between an attempt that stopped and this one.
    const changed = group && groupChanged(group, planned, await deps.rules.listRules(ctx.account));
    if (changed) {
      // The recorded reason quotes no name (the item number says which group), so it stays short.
      await update({ groupsKept: [...(plan.undo!.groupsKept ?? []), { number, reason: "Its group has changed since the import was applied." }] });
      continue;
    }
    const deleted: string[] = [];
    if (group) {
      const { removeFilter } = await filterRemover(deps, ctx);
      // A filter the group adopted was there before the merge, so it stays; one another rule or group adopted is handed over.
      for (const id of [...group.filterIds, ...group.staleFilterIds]) {
        if (group.adoptedFilterIds.includes(id)) continue;
        await removeFilter(id, group.name);
        deleted.push(id);
      }
    }
    await deps.rules.logChange(ctx.account, {
      time: deps.now(),
      changeId: `${plan.id}#undo#${number}`,
      action: "removed",
      ruleId: `${plan.id}#${number}`,
      name: planned.name,
      group: planned.name,
      criteria: { from: planned.members.map((m) => m.value) },
      actions: planned.actions,
      filterIds: deleted,
    });
    await deps.rules.deleteGroup(ctx.account, planned.name);
    await update({ groupsRemoved: [...plan.undo!.groupsRemoved, number] });
  }
  return save(deps, plan, { status: "undone" });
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
    const changed = groupChanged(group, planned, rules);
    if (changed) return changed;
  }
  return undefined;
}

/** Why a merge's group is no longer as the merge made it (other senders or actions, or a rule joined it), or undefined. */
function groupChanged(group: StoredGroup, planned: PlannedGroup, rules: readonly StoredRule[]): string | undefined {
  const sameSenders =
    group.members.length === planned.members.length &&
    group.members.every((m) => planned.members.some((p) => sameMember(p, m))) &&
    planned.members.every((p) => group.members.some((m) => sameMember(p, m)));
  const joined = rules.some((r) => r.group?.toLowerCase() === planned.name.toLowerCase());
  if (!sameSenders || !sameActions(group.actions, planned.actions) || joined) return `The group "${planned.name}" has changed since the import was applied.`;
  return undefined;
}
