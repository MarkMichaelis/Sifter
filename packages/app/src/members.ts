import type { Criteria, GroupMember } from "@sifter/core";
import { groupMembers, mergeMembers, rebuildGroup, sameMember, type ApplyDependencies } from "./apply.js";
import { filterRemover } from "./remove.js";
import type { StoredRule } from "./ruleStore.js";
import type { CallerContext, PlannedFilter } from "./types.js";

type CreateFilter = (filter: PlannedFilter) => Promise<{ id: string; existed: boolean }>;

/**
 * A member as groups keep it: lower case, and a whole domain written as
 * @domain. What the sender is called (by the AI, or in a hand-edited row) can
 * be wrong, so the value decides between an address and a domain.
 */
export function normalMember(member: GroupMember): GroupMember {
  const value = member.value.trim().toLowerCase();
  if (member.kind === "listId") return { kind: "listId", value };
  return value.indexOf("@") > 0 ? { kind: "address", value } : { kind: "domain", value: `@${value.replace(/^@/, "")}` };
}

/** The criteria that match a group's senders: `from` for addresses and domains, `listId` for lists. */
export function memberCriteria(members: GroupMember[]): Criteria {
  const lists = members.filter((m) => m.kind === "listId").map((m) => m.value);
  const senders = members.filter((m) => m.kind !== "listId").map((m) => normalMember(m).value);
  return { ...(senders.length ? { from: senders } : {}), ...(lists.length ? { listId: lists } : {}) } as Criteria;
}

/** The rules that joined the group and name the member. */
export function rulesNaming(rules: StoredRule[], group: string, member: GroupMember): StoredRule[] {
  return rules.filter(
    (r) => r.group?.toLowerCase() === group.toLowerCase() && r.filterIds.length === 0 && (groupMembers(r.criteria) ?? []).some((m) => sameMember(m, member)),
  );
}

/**
 * Takes a member out of a group (spec: group changes): each rule that named
 * it loses it, or is deleted if it named nothing else; then the group's
 * filters are rebuilt without it and the old ones removed (handed over if
 * another rule adopted them). `affected` is the rules as they were when the
 * change started, so a retry does the same. Safe to repeat.
 */
export async function removeMember(deps: ApplyDependencies, ctx: CallerContext, groupName: string, member: GroupMember, affected: StoredRule[], createFilter: CreateFilter) {
  for (const rule of affected) {
    const rest = (groupMembers(rule.criteria) ?? []).filter((m) => !sameMember(m, member));
    if (rest.length) await deps.rules.putRule(ctx.account, { ...rule, criteria: memberCriteria(rest) });
    else await deps.rules.deleteRule(ctx.account, rule.id);
  }
  return rebuild(deps, ctx, groupName, (members) => members.filter((m) => !sameMember(m, member)), createFilter);
}

/**
 * Whether every rule a removal changed is still as the removal left it:
 * trimmed to the other senders, or gone if it named only this one. Undo
 * writes the old records back, so a rule changed since then would come back
 * naming senders the group no longer has.
 */
export async function stillAsRemoved(deps: ApplyDependencies, ctx: CallerContext, member: GroupMember, affected: StoredRule[]): Promise<boolean> {
  for (const rule of affected) {
    const rest = (groupMembers(rule.criteria) ?? []).filter((m) => !sameMember(m, member));
    const current = await deps.rules.getRule(ctx.account, rule.id);
    if (!rest.length) {
      if (current) return false;
      continue;
    }
    const now = current && current.group?.toLowerCase() === rule.group?.toLowerCase() ? groupMembers(current.criteria) : undefined;
    if (!now || now.length !== rest.length || !rest.every((m) => now.some((n) => sameMember(n, m)))) return false;
  }
  return true;
}

/** Undoes removeMember: the rules go back as they were and the member rejoins the group. */
export async function restoreMember(deps: ApplyDependencies, ctx: CallerContext, groupName: string, member: GroupMember, affected: StoredRule[], createFilter: CreateFilter) {
  for (const rule of affected) await deps.rules.putRule(ctx.account, rule);
  return rebuild(deps, ctx, groupName, (members) => mergeMembers(members, [member]), createFilter);
}

async function rebuild(deps: ApplyDependencies, ctx: CallerContext, groupName: string, members: (m: GroupMember[]) => GroupMember[], createFilter: CreateFilter) {
  const group = await deps.rules.getGroup(ctx.account, groupName);
  if (!group) return { filterIds: [] as string[], adoptedFilterIds: [] as string[] };
  const rebuilt = await rebuildGroup(group, members(group.members), createFilter);
  await deps.rules.putGroup(ctx.account, rebuilt);
  const { removeFilter } = await filterRemover(deps, ctx);
  // The old filters still match what changed, so they go before the change counts as done.
  for (const id of rebuilt.staleFilterIds) await removeFilter(id, group.name);
  await deps.rules.putGroup(ctx.account, { ...rebuilt, staleFilterIds: [] });
  return { filterIds: rebuilt.filterIds, adoptedFilterIds: rebuilt.adoptedFilterIds };
}
