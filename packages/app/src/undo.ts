import { randomUUID } from "node:crypto";
import { APPLY_LEASE_MS, applyChange, deleteStaleFilters, rebuildGroup, sameMember, type ApplyDependencies } from "./apply.js";
import type { LogEntry } from "./ruleStore.js";
import { ChangeBusyError, ChangeNotAppliedError, type CallerContext, type Change, type PlannedFilter } from "./types.js";
import type { StoredGroup } from "./ruleStore.js";

/**
 * Reverses an applied change (spec: MCP server and the application API).
 * It moves through `undoing` to `undone` under the same lease as apply, and
 * only ever moves forward: a failure leaves the change undoing for a retry
 * to finish, since filters already deleted can't come back unseen. A change
 * still applying is finished first. Undoing an undone change does nothing.
 *
 * A rule of its own loses the filters Sifter created for it (adopted ones
 * stay) and its record. A rule that joined a group as senders takes out only
 * the senders that change added, and the group's filters are rebuilt.
 * Messages the rule already sorted stay as they are.
 */
export async function undoChange(deps: ApplyDependencies, ctx: CallerContext, changeId: string): Promise<Change> {
  let stored = await deps.changes.get(ctx.account, changeId);
  if (!stored) throw new ChangeNotAppliedError(changeId, "doesn't exist");
  if (stored.status === "undone") return stored;
  if (stored.status === "pending") throw new ChangeNotAppliedError(changeId, "was never applied");
  if (stored.status !== "applied" && (stored.progress?.leaseUntil ?? 0) > deps.now()) throw new ChangeBusyError(changeId);
  if (stored.status === "applying") stored = await applyChange(deps, ctx, changeId, stored.version);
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
    const result = change.result;
    let rebuilt: StoredGroup | undefined;
    let removedFilterIds: string[] = [];
    if (result?.group) {
      const group = await deps.rules.getGroup(ctx.account, result.group);
      if (group) {
        const added = result.addedMembers ?? [];
        const remaining = group.members.filter((m) => !added.some((a) => sameMember(a, m)));
        rebuilt = await rebuildGroup(group, remaining, createFilter);
        await deps.rules.putGroup(ctx.account, rebuilt);
        removedFilterIds = rebuilt.staleFilterIds;
      }
    } else {
      removedFilterIds = (result?.filterIds ?? []).filter((id) => !result?.adoptedFilterIds.includes(id));
      for (const id of removedFilterIds) await deps.mail.deleteFilter(id);
    }
    await deps.rules.deleteRule(ctx.account, change.id);
    await deps.rules.logChange(ctx.account, logEntry(change, deps.now(), removedFilterIds));
    const { progress: _done, ...rest } = change;
    const undone: Change = { ...rest, status: "undone" };
    await deps.changes.replace(undone, change.version, mine);
    if (rebuilt) await deleteStaleFilters(deps, ctx, rebuilt);
    return undone;
  } catch (error) {
    // Forward only: let a retry finish now rather than after the lease.
    await save({ ...change, progress: { ...change.progress!, leaseUntil: 0 } }).catch(() => undefined);
    throw error;
  }
}

function logEntry(change: Change, time: number, filterIds: string[]): LogEntry {
  return {
    time,
    changeId: change.id,
    action: "removed",
    ruleId: change.id,
    name: change.rule.name,
    ...(change.rule.group ? { group: change.rule.group } : {}),
    criteria: change.rule.criteria,
    actions: change.rule.actions,
    filterIds,
  };
}
