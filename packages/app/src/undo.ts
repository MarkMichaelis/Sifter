import { randomUUID } from "node:crypto";
import { APPLY_LEASE_MS, applyChange, groupMembers, rebuildGroup, sameMember, type ApplyDependencies } from "./apply.js";
import type { LogEntry, StoredGroup } from "./ruleStore.js";
import { ChangeBusyError, ChangeNotAppliedError, type CallerContext, type Change, type PlannedFilter } from "./types.js";

/**
 * Reverses an applied change (spec: MCP server and the application API).
 * It moves through `undoing` to `undone` under the same lease as apply, and
 * only ever moves forward: a failure leaves the change undoing for a retry
 * to finish, since filters already deleted can't come back unseen. A change
 * still applying is finished first. Undoing an undone change does nothing.
 *
 * A rule of its own loses the filters Sifter created for it and then its
 * record. A rule that joined a group as senders takes out the senders it
 * names that no other rule in the group still names, and the group's filters
 * are rebuilt; the old filters are deleted before the undo counts as done.
 * A filter another rule or group adopted is handed over to it, not deleted.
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
    const others = (await deps.rules.listRules(ctx.account)).filter((r) => r.id !== change.id);
    const groups = await deps.rules.listGroups(ctx.account);
    const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

    /** Deletes a filter, unless another rule or group adopted it: then it becomes theirs. */
    const removeFilter = async (id: string, rebuilding?: string) => {
      const r = others.findIndex((x) => x.filterIds.includes(id));
      if (r >= 0) {
        others[r] = { ...others[r]!, adoptedFilterIds: others[r]!.adoptedFilterIds.filter((x) => x !== id) };
        await deps.rules.putRule(ctx.account, others[r]!);
        return;
      }
      const g = groups.findIndex((x) => !(rebuilding && sameName(x.name, rebuilding)) && x.filterIds.includes(id));
      if (g >= 0) {
        groups[g] = { ...groups[g]!, adoptedFilterIds: groups[g]!.adoptedFilterIds.filter((x) => x !== id) };
        await deps.rules.putGroup(ctx.account, groups[g]!);
        return;
      }
      await deps.mail.deleteFilter(id);
    };

    let removedFilterIds: string[] = [];
    if (result?.group) {
      const group = groups.find((g) => sameName(g.name, result.group!));
      if (group) {
        const stillNamed = others.filter((r) => r.group && sameName(r.group, group.name)).flatMap((r) => groupMembers(r.criteria) ?? []);
        const leaving = (groupMembers(change.rule.criteria) ?? []).filter((m) => !stillNamed.some((s) => sameMember(s, m)));
        const rebuilt: StoredGroup = await rebuildGroup(group, group.members.filter((m) => !leaving.some((l) => sameMember(l, m))), createFilter);
        await deps.rules.putGroup(ctx.account, rebuilt);
        // The old filters still match the senders taken out, so they go before the undo counts as done.
        for (const id of rebuilt.staleFilterIds) await removeFilter(id, group.name);
        await deps.rules.putGroup(ctx.account, { ...rebuilt, staleFilterIds: [] });
        removedFilterIds = rebuilt.staleFilterIds;
      }
    } else {
      // The record as it is now: a filter handed over to it since the apply is its own.
      const own = (await deps.rules.getRule(ctx.account, change.id)) ?? result;
      removedFilterIds = (own?.filterIds ?? []).filter((id) => !own?.adoptedFilterIds.includes(id));
      for (const id of removedFilterIds) await removeFilter(id);
    }
    await deps.rules.deleteRule(ctx.account, change.id);
    await deps.rules.logChange(ctx.account, logEntry(change, deps.now(), removedFilterIds));
    const { progress: _done, ...rest } = change;
    const undone: Change = { ...rest, status: "undone" };
    await deps.changes.replace(undone, change.version, mine);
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
