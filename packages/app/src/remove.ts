import type { GroupMember } from "@sifter/core";
import { groupMembers, rebuildGroup, sameMember, type ApplyDependencies } from "./apply.js";
import type { LogEntry, StoredGroup, StoredRule } from "./ruleStore.js";
import type { ApplyResult, CallerContext, Change, PlannedFilter, RuleInput } from "./types.js";

export interface Removed {
  /** Filters deleted, or handed over to another rule or group that adopted them. */
  filterIds: string[];
  /** The group the rule's senders left, when it had joined one. */
  group?: string;
}

/**
 * Removes a rule (spec: undo, and delete): a rule of its own loses the
 * filters Sifter created for it and then its record. A rule that joined a
 * group as senders takes out the senders it names that no other rule in the
 * group still names, and the group's filters are rebuilt; the old filters are
 * deleted before this returns. A filter another rule or group adopted is
 * handed over to it, not deleted. Safe to repeat: the record is read as it
 * is now, and `fallback` (what applying it did) is used once it is gone.
 */
export async function removeRule(
  deps: Pick<ApplyDependencies, "mail" | "rules">,
  ctx: CallerContext,
  ruleId: string,
  rule: RuleInput,
  fallback: ApplyResult | undefined,
  createFilter: (filter: PlannedFilter) => Promise<{ id: string; existed: boolean }>,
): Promise<Removed> {
  const record = await deps.rules.getRule(ctx.account, ruleId);
  const { others, groups, removeFilter } = await filterRemover(deps, ctx, ruleId);
  const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  const joined = record ? (record.group && record.filterIds.length === 0 ? record.group : undefined) : fallback?.group;
  let removed: Removed = { filterIds: [] };
  if (joined) {
    const group = groups.find((g) => sameName(g.name, joined));
    if (group) {
      const leaving = leavingMembers({ criteria: record?.criteria ?? rule.criteria, group: group.name }, others);
      const rebuilt = await takeOut(deps, ctx, group, leaving, removeFilter, createFilter);
      removed = { filterIds: rebuilt.staleFilterIds, group: group.name };
    } else {
      removed = { filterIds: [], group: joined };
    }
  } else {
    // The record as it is now: a filter handed over to it since the apply is its own.
    const own = record ?? fallback;
    removed = { filterIds: (own?.filterIds ?? []).filter((id) => !own?.adoptedFilterIds.includes(id)) };
    for (const id of removed.filterIds) await removeFilter(id);
  }
  await deps.rules.deleteRule(ctx.account, ruleId);
  return removed;
}

/** The senders a rule brought to its group that none of these rules in the group names. */
export function leavingMembers(rule: Pick<StoredRule, "criteria" | "group">, staying: readonly Pick<StoredRule, "criteria" | "group">[]): GroupMember[] {
  const named = staying.filter((r) => r.group?.toLowerCase() === rule.group?.toLowerCase()).flatMap((r) => groupMembers(r.criteria) ?? []);
  return (groupMembers(rule.criteria) ?? []).filter((m) => !named.some((n) => sameMember(n, m)));
}

/** Takes senders out of a group and rebuilds its filters; returns the group with the old filters that went. */
async function takeOut(
  deps: Pick<ApplyDependencies, "rules">,
  ctx: CallerContext,
  group: StoredGroup,
  leaving: readonly GroupMember[],
  removeFilter: (id: string, rebuilding?: string) => Promise<void>,
  createFilter: (filter: PlannedFilter) => Promise<{ id: string; existed: boolean }>,
): Promise<StoredGroup> {
  const rebuilt = await rebuildGroup(group, group.members.filter((m) => !leaving.some((l) => sameMember(l, m))), createFilter);
  await deps.rules.putGroup(ctx.account, rebuilt);
  // The old filters still match the senders taken out, so they go before the removal counts as done.
  for (const id of rebuilt.staleFilterIds) await removeFilter(id, group.name);
  await deps.rules.putGroup(ctx.account, { ...rebuilt, staleFilterIds: [] });
  return rebuilt;
}

/** The filters Sifter made for a rule, which it may delete; an adopted one isn't. */
export const ownFilters = (rule: Pick<StoredRule, "filterIds" | "adoptedFilterIds"> | undefined): string[] =>
  (rule?.filterIds ?? []).filter((id) => !rule!.adoptedFilterIds.includes(id));

/**
 * Takes the earlier version of a rule out of Gmail once its new version is
 * recorded under the same ID (#222): its own filters that the new version
 * doesn't use, or its senders in a group. A filter another rule or group uses,
 * the new version included, is handed over, not deleted. Safe to repeat.
 * Returns the group it rebuilt, if any.
 */
export async function retireRule(
  deps: Pick<ApplyDependencies, "mail" | "rules">,
  ctx: CallerContext,
  earlier: StoredRule,
  createFilter: (filter: PlannedFilter) => Promise<{ id: string; existed: boolean }>,
): Promise<StoredGroup | undefined> {
  const { others: rules, groups, removeFilter } = await filterRemover(deps, ctx);
  const sameName = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
  if (!earlier.group || earlier.filterIds.length) {
    for (const id of ownFilters(earlier)) await removeFilter(id);
    return undefined;
  }
  const group = groups.find((g) => sameName(earlier.group, g.name));
  if (!group) return undefined;
  const leaving = leavingMembers(earlier, rules).filter((m) => group.members.some((g) => sameMember(g, m)));
  // Stale filters still match the senders that left, so they go too, or the change isn't done.
  return leaving.length || group.staleFilterIds.length ? takeOut(deps, ctx, group, leaving, removeFilter, createFilter) : undefined;
}

/**
 * The account's other rules and groups, and a way to remove a filter: it is
 * deleted unless another rule or group adopted it, which then owns it.
 * `rebuilding` names a group whose own old filters are being removed.
 */
export async function filterRemover(deps: Pick<ApplyDependencies, "mail" | "rules">, ctx: CallerContext, exceptRuleId?: string) {
  const others = (await deps.rules.listRules(ctx.account)).filter((r) => r.id !== exceptRuleId);
  const groups = await deps.rules.listGroups(ctx.account);
  const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const withOwn = <T extends { adoptedFilterIds: string[] }>(record: T, id: string): T => ({ ...record, adoptedFilterIds: record.adoptedFilterIds.filter((x) => x !== id) });
  // Another undo may have changed or removed a record since the lists were read, and writing back the whole record read
  // then would bring it back. So each is read again just before the hand-over, and passed over unless it still uses the filter.
  const removeFilter = async (id: string, rebuilding?: string) => {
    for (const rule of others.filter((x) => x.filterIds.includes(id))) {
      const now = await deps.rules.getRule(ctx.account, rule.id);
      if (now?.filterIds.includes(id)) return deps.rules.putRule(ctx.account, withOwn(now, id));
    }
    for (const group of groups.filter((x) => !(rebuilding && sameName(x.name, rebuilding)) && x.filterIds.includes(id))) {
      const now = await deps.rules.getGroup(ctx.account, group.name);
      if (now?.filterIds.includes(id)) return deps.rules.putGroup(ctx.account, withOwn(now, id));
    }
    await deps.mail.deleteFilter(id);
  };
  return { others, groups, removeFilter };
}

/** The log row for a rule removed by a change (an undo of the change that created it, or a delete). */
export function removalEntry(change: Change, ruleId: string, time: number, filterIds: string[]): LogEntry {
  return {
    time,
    changeId: change.id,
    action: "removed",
    ruleId,
    name: change.rule.name,
    ...(change.rule.group ? { group: change.rule.group } : {}),
    criteria: change.rule.criteria,
    actions: change.rule.actions,
    filterIds,
  };
}
