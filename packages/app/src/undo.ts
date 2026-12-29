import { randomUUID } from "node:crypto";
import { APPLY_LEASE_MS, applyChange, checkGroupFits, enforce, groupMembers, mergeMembers, sameActions, type ApplyDependencies } from "./apply.js";
import { checkForwardingAccepted, checkForwardingRule } from "./forwarding.js";
import { removalEntry, removeRule } from "./remove.js";
import { restoreMember, stillAsRemoved } from "./members.js";
import { ChangeBusyError, ChangeNotAppliedError, PlanError, type CallerContext, type Change, type PlannedFilter } from "./types.js";

/**
 * Reverses an applied change (spec: MCP server and the application API).
 * It moves through `undoing` to `undone` under the same lease as apply, and
 * only ever moves forward: a failure leaves the change undoing for a retry
 * to finish, since filters already deleted can't come back unseen. A change
 * still applying is finished first. Undoing an undone change does nothing.
 *
 * Undoing a rule's change removes the rule (see removeRule); undoing a
 * delete brings the deleted rule back under its own ID. Messages the rule
 * already sorted stay as they are.
 */
export async function undoChange(deps: ApplyDependencies, ctx: CallerContext, changeId: string): Promise<Change> {
  let stored = await deps.changes.get(ctx.account, changeId);
  if (!stored) throw new ChangeNotAppliedError(changeId, "doesn't exist");
  if (stored.status === "undone") return stored;
  if (stored.status === "pending") throw new ChangeNotAppliedError(changeId, "was never applied");
  if (stored.status !== "applied" && (stored.progress?.leaseUntil ?? 0) > deps.now()) throw new ChangeBusyError(changeId);
  if (stored.status === "applying") stored = await applyChange(deps, ctx, changeId, stored.version);
  // Bringing back a rule that forwards needs its address still accepted, and the rule still one that may forward, since
  // its row in the Sheet may have been edited by hand; checked before taking the change, for the same reason as below.
  if (stored.kind === "delete" && stored.status === "applied") {
    checkForwardingRule(ctx, stored.rule);
    await checkForwardingAccepted(deps.mail, stored.rule.actions);
  }
  if (stored.kind === "delete" && stored.status === "applied" && stored.rule.group) {
    // Checked before taking the change, so a refusal leaves it applied rather than stuck undoing.
    const group = await deps.rules.getGroup(ctx.account, stored.rule.group);
    if (group && !sameActions(group.actions, stored.rule.actions)) {
      throw new PlanError(`The group "${group.name}" does something else now than when the rule was deleted, so it can't be brought back as it was. Send a new command to create it.`);
    }
    const rejoining = groupMembers(stored.rule.criteria);
    if (group && rejoining) checkGroupFits(deps.rules, group.name, mergeMembers(group.members, rejoining));
  }
  if (stored.kind === "remove_member" && stored.status === "applied") {
    // The group may have filled up since the sender was taken out.
    const group = await deps.rules.getGroup(ctx.account, stored.rule.group!);
    if (group) checkGroupFits(deps.rules, group.name, mergeMembers(group.members, [stored.member!]));
  }
  if (stored.kind === "remove_member" && stored.status === "applied" && !(await stillAsRemoved(deps, ctx, stored.member!, stored.result?.affectedRules ?? []))) {
    throw new PlanError(`A rule that named ${stored.member!.value} has changed since it was taken out of "${stored.rule.group}", so it can't be put back as it was. Send a new command to add it to the group again.`);
  }
  const taken = stored;

  const attemptId = randomUUID();
  const ownIds = new Set(taken.status === "undoing" ? (taken.progress?.createdFilterIds ?? []) : []);
  let change: Change = { ...taken, status: "undoing", progress: { attemptId, leaseUntil: deps.now() + APPLY_LEASE_MS, createdFilterIds: [...ownIds] } };
  await deps.changes.replace(change, change.version, (s) => s.status === taken.status && s.progress?.attemptId === taken.progress?.attemptId);
  const mine = (s: Change) => s.status === "undoing" && s.progress?.attemptId === attemptId;
  const save = async (next: Change) => {
    await deps.changes.replace(next, next.version, mine);
    change = next;
  };
  // Filters a rebuild creates are recorded at once, as apply does, so a retry counts them as Sifter's.
  const createFilter = async (filter: PlannedFilter) => {
    const result = await deps.mail.createFilter(filter.criteria, filter.actions);
    if (ownIds.has(result.id)) return { id: result.id, existed: false };
    if (!result.existed) {
      ownIds.add(result.id);
      await save({ ...change, progress: { ...change.progress!, createdFilterIds: [...ownIds] } });
    }
    return result;
  };

  try {
    let afterCommit: (() => Promise<void>) | undefined;
    let result = change.result;
    if (change.kind === "remove_member") {
      await restoreMember(deps, ctx, change.rule.group!, change.member!, change.result?.affectedRules ?? [], createFilter);
      await deps.rules.logChange(ctx.account, { ...removalEntry(change, change.id, deps.now(), []), action: "created" });
    } else if (change.kind === "delete") {
      // Undoing a delete brings the rule back, under its own ID, with filters created afresh;
      // unless another undo of a delete of it already did, before this attempt made anything.
      const restored = ownIds.size === 0 && (await deps.rules.getRule(ctx.account, change.ruleId!));
      if (!restored) {
        const enforced = await enforce(deps, ctx, { ...change, kind: "rule" }, createFilter, change.ruleId!);
        await enforced.commit();
        afterCommit = () => enforced.afterCommit();
      }
    } else {
      const removed = await removeRule(deps, ctx, change.id, change.rule, change.result, createFilter);
      await deps.rules.logChange(ctx.account, removalEntry(change, change.id, deps.now(), removed.filterIds));
      // What went, not what the apply made: a filter handed over to this rule since then was removed too.
      if (result && !result.group) result = { ...result, filterIds: removed.filterIds, adoptedFilterIds: [] };
    }
    const { progress: _done, ...rest } = change;
    const undone: Change = { ...rest, status: "undone", ...(result ? { result } : {}) };
    await deps.changes.replace(undone, change.version, mine);
    await afterCommit?.().catch(() => undefined);
    return undone;
  } catch (error) {
    // Forward only: let a retry finish now rather than after the lease.
    await save({ ...change, progress: { ...change.progress!, leaseUntil: 0 } }).catch(() => undefined);
    throw error;
  }
}

