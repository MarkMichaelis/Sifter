import { randomUUID } from "node:crypto";
import { groupMembersLength, splitGroup, type Actions, type Criteria, type Enforcement, type GroupMember } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import { settleForwarding } from "./forwarding.js";
import { ChangeConflictError, type ChangeStore } from "./changeStore.js";
import { getIfExists, sifterMatches } from "./preview.js";
import type { LogEntry, RuleStore, StoredGroup, StoredRule } from "./ruleStore.js";
import { filterRemover, removalEntry, removeRule } from "./remove.js";
import { normalMember, removeMember, rulesNaming } from "./members.js";
import { ChangeBusyError, ChangeNotPendingError, PlanError, type ApplyResult, type CallerContext, type Change, type PlannedFilter } from "./types.js";

/** At most this many inbox messages are processed when a rule is applied. */
export const PROCESS_LIMIT = 500;

export interface ApplyDependencies {
  mail: MailProvider;
  changes: ChangeStore;
  rules: RuleStore;
  now: () => number;
}

/** How long an attempt holds a change it is applying before another attempt may take over. */
export const APPLY_LEASE_MS = 5 * 60_000;

/**
 * Applies a change at the version the caller saw (spec step 7). Idempotent:
 * an applied change is only returned again, and one left `applying` by an
 * interrupted attempt is finished once that attempt's lease runs out. Every
 * filter Sifter creates is recorded on the change straight away, so a retry
 * never mistakes it for a hand-made one. Until the rule is recorded, a
 * failure deletes the filters Sifter created and returns the change to
 * pending; once recording has started (marked on the change, so it holds
 * across attempts), a failure leaves the change applying for a retry to
 * finish, so a record never outlives its filters. An attempt doesn't start
 * while it can't tell whether another rule uses a filter left by an earlier
 * one. A cleared lease (0) says that no attempt holds the change.
 */
export async function applyChange(deps: ApplyDependencies, ctx: CallerContext, changeId: string, expectedVersion: number, options: { finishing?: boolean } = {}): Promise<Change> {
  const stored = await deps.changes.get(ctx.account, changeId);
  if (!stored) throw new ChangeNotPendingError(changeId, "doesn't exist");
  if (stored.status === "undoing" || stored.status === "undone") throw new ChangeNotPendingError(changeId, `is ${stored.status}`);
  if (stored.status === "pending" && deps.now() > stored.expiresAt) throw new ChangeNotPendingError(changeId, "has expired");
  if (stored.version !== expectedVersion) throw new ChangeConflictError(changeId);
  if (stored.status === "applied") return stored;
  if (stored.status === "applying" && (stored.progress?.leaseUntil ?? 0) > deps.now()) throw new ChangeBusyError(changeId);

  // Gmail must accept the forwarding address before any filter is made; settled first, so a refusal or a wait leaves the change pending.
  if (stored.kind === "rule" && stored.status === "pending") await settleForwarding(deps, stored, options.finishing ?? false);

  // Take the change: only if no other attempt took it since it was read.
  const attemptId = randomUUID();
  const ownIds = new Set(stored.progress?.createdFilterIds ?? []);
  if (ownIds.size && !stored.progress?.commitStarted) {
    // A leftover filter another rule or group has adopted since is theirs now, so this change must not count it as its own.
    // (Once recording has started, the records naming these filters may be this change's own, so they are left as they are.)
    // Not checkable means not taken: a retry checks again, rather than risk claiming another rule's filter.
    const inUse = await filterIdsInUse(deps, ctx).catch(async (error: unknown) => {
      // The attempt that left it applying is over, and this one isn't starting: say so by clearing the lease.
      if (stored.status === "applying") {
        const free: Change = { ...stored, progress: { ...stored.progress!, leaseUntil: 0 } };
        await deps.changes.replace(free, stored.version, (s) => s.status === "applying" && s.progress?.attemptId === stored.progress?.attemptId && s.progress?.commitStarted === stored.progress?.commitStarted).catch(() => undefined);
      }
      throw error;
    });
    for (const id of inUse) ownIds.delete(id);
  }
  let change: Change = {
    ...stored,
    status: "applying",
    progress: {
      attemptId,
      leaseUntil: deps.now() + APPLY_LEASE_MS,
      createdFilterIds: [...ownIds],
      ...(stored.progress?.commitStarted ? { commitStarted: true } : {}),
      ...(stored.progress?.commitStarted && stored.progress.affectedRules ? { affectedRules: stored.progress.affectedRules } : {}),
    },
  };
  try {
    await deps.changes.replace(change, change.version, (s) =>
      s.status === stored.status &&
      s.progress?.attemptId === stored.progress?.attemptId &&
      // Recording may have started since the change was read; taken as if it hadn't, a failure would roll back recorded filters.
      s.progress?.commitStarted === stored.progress?.commitStarted);
  } catch (error) {
    if (!(error instanceof ChangeConflictError)) throw error;
    // Another attempt took the same version first: it is being applied, so this is one to retry, not a dead change.
    const current = await deps.changes.get(ctx.account, changeId);
    if (current?.version === expectedVersion && current.status === "applied") return current;
    // Pending again means the winner rolled back in the meantime: still applicable, so retried too.
    if (current?.version === expectedVersion && (current.status === "applying" || current.status === "pending")) throw new ChangeBusyError(changeId);
    if (current?.version === expectedVersion && (current.status === "undoing" || current.status === "undone")) throw new ChangeNotPendingError(changeId, `is ${current.status}`);
    throw error;
  }
  const mine = (s: Change) => s.status === "applying" && s.progress?.attemptId === attemptId;
  const save = async (next: Change) => {
    await deps.changes.replace(next, next.version, mine);
    change = next;
  };

  const createFilter = async (filter: PlannedFilter) => {
    const result = await deps.mail.createFilter(filter.criteria, filter.actions);
    if (ownIds.has(result.id)) return { id: result.id, existed: false };
    if (!result.existed) {
      ownIds.add(result.id);
      await save({ ...change, progress: { ...change.progress!, createdFilterIds: [...ownIds] } });
    }
    return result;
  };

  // An earlier attempt may have started recording before it stopped; then this one only finishes.
  let committing = change.progress?.commitStarted === true;
  try {
    if (change.kind === "delete") {
      // Forward only from the first step: a filter deleted can't come back unseen.
      const target = await deps.rules.getRule(ctx.account, change.ruleId!);
      if (!target && !committing) throw new PlanError(`The rule "${change.rule.name}" no longer exists, so there is nothing to delete.`);
      if (!committing) await save({ ...change, progress: { ...change.progress!, commitStarted: true } });
      committing = true;
      const removed = await removeRule(deps, ctx, change.ruleId!, change.rule, undefined, createFilter);
      await deps.rules.logChange(ctx.account, removalEntry(change, change.ruleId!, deps.now(), removed.filterIds));
      const { progress: _done, ...rest } = change;
      const applied: Change = { ...rest, status: "applied", result: { filterIds: removed.filterIds, adoptedFilterIds: [], processed: 0, ...(removed.group ? { group: removed.group } : {}) } };
      await deps.changes.replace(applied, change.version, mine);
      return applied;
    }
    if (change.kind === "remove_member") {
      const member = change.member!;
      const groupName = change.rule.group!;
      if (!committing) {
        const group = await deps.rules.getGroup(ctx.account, groupName);
        if (!group || !group.members.some((m) => sameMember(m, member))) {
          throw new PlanError(`${member.value} is no longer in the group "${groupName}", so there is nothing to take out.`);
        }
        // Which rules named the sender is fixed now, so a retry changes the same ones and undo can put them back.
        const affectedRules = rulesNaming(await deps.rules.listRules(ctx.account), groupName, member);
        await save({ ...change, progress: { ...change.progress!, commitStarted: true, affectedRules } });
        committing = true;
      }
      const affectedRules = change.progress?.affectedRules ?? [];
      const rebuilt = await removeMember(deps, ctx, groupName, member, affectedRules, createFilter);
      await deps.rules.logChange(ctx.account, removalEntry(change, change.id, deps.now(), rebuilt.filterIds));
      const { progress: _done, ...rest } = change;
      const applied: Change = { ...rest, status: "applied", result: { ...rebuilt, processed: 0, group: groupName, affectedRules } };
      await deps.changes.replace(applied, change.version, mine);
      return applied;
    }
    const enforced = await enforce(deps, ctx, change, createFilter);
    let processed = 0;
    if (change.processInbox) {
      const ids =
        change.enforcement === "sifter"
          ? (await sifterMatches(deps.mail, change.rule.criteria, { max: PROCESS_LIMIT, inboxOnly: true })).messages.map((m) => m.id)
          : (await deps.mail.search(change.rule.criteria, { max: PROCESS_LIMIT, inboxOnly: true })).ids;
      // Mail already in the inbox is never pushed (decision 68) or forwarded (decision 81): both are for new mail only.
      const { notify: _notify, notifyLink: _link, notifyDetails: _details, forwardTo: _forward, ...existing } = change.rule.actions;
      // Trash takes a message out of the inbox by itself. Archived first, one whose move to Trash failed would be missed by a retry, which looks in the inbox.
      if (existing.trash) delete existing.skipInbox;
      const acts = Object.values(existing).some((v) => v === true || (Array.isArray(v) && v.length > 0));
      if (ids.length && acts) await deps.mail.applyActions(ids, existing as Actions);
      processed = acts ? ids.length : 0;
    }
    // Marked on the change first, so an attempt taking over after a crash never rolls it back.
    if (!committing) await save({ ...change, progress: { ...change.progress!, commitStarted: true } });
    committing = true;
    await enforced.commit();
    const { progress: _done, ...rest } = change;
    const applied: Change = { ...rest, status: "applied", result: { ...enforced.result, processed } };
    await deps.changes.replace(applied, change.version, mine);
    // Clean-up that can't undo the apply: marking the original thread read, deleting replaced filters.
    await markThreadRead(deps.mail, change.evidenceMessageId).catch(() => undefined);
    await enforced.afterCommit();
    // Filters an earlier, rolled-back attempt made that this version doesn't use (it was revised since) would otherwise stay live.
    // Tried once: a failure leaves it in Gmail, as a hand-made filter would be.
    const kept = new Set(enforced.result.filterIds);
    const leftovers = [...ownIds].filter((id) => !kept.has(id));
    if (leftovers.length) {
      const inUse = await filterIdsInUse(deps, ctx).catch(() => undefined);
      for (const id of leftovers) if (inUse && !inUse.has(id)) await deps.mail.deleteFilter(id).catch(() => undefined);
    }
    return applied;
  } catch (error) {
    if (committing) {
      // The record may already be written: keep the filters, and let a retry finish now rather than after the lease.
      await save({ ...change, progress: { ...change.progress!, leaseUntil: 0 } }).catch(() => undefined);
      throw error;
    }
    // Roll back only a change this attempt still holds: one that lost its lease belongs to the attempt that took over.
    // Renewing the lease first keeps any other attempt out while the filters are deleted.
    try {
      const held = { ...change, progress: { ...change.progress!, leaseUntil: deps.now() + APPLY_LEASE_MS } };
      await deps.changes.replace(held, change.version, (s) => mine(s) && !s.progress?.commitStarted);
      change = held;
    } catch {
      throw error;
    }
    const left: string[] = [];
    // A filter of ours that another rule or group has adopted since (an earlier attempt's leftover) is theirs now.
    const inUse = ownIds.size ? await filterIdsInUse(deps, ctx).catch(() => undefined) : new Set<string>();
    for (const id of ownIds) {
      if (!inUse) left.push(id);
      else if (!inUse.has(id)) await deps.mail.deleteFilter(id).catch(() => left.push(id));
    }
    const { progress: _held, ...rest } = change;
    const pending: Change = { ...rest, status: "pending", ...(left.length ? { progress: { createdFilterIds: left } } : {}) };
    await deps.changes.replace(pending, change.version, mine).catch(() => undefined);
    throw error;
  }
}

export interface Enforced {
  result: Omit<ApplyResult, "processed">;
  /** Records the rule (and group); runs only once everything in Gmail succeeded. */
  commit(): Promise<void>;
  /** Best-effort clean-up after the change is recorded as applied. */
  afterCommit(): Promise<void>;
}

/** Creates the filters for a change's rule, recorded under `ruleId` (the change's own ID, or a deleted rule's being restored). */
export async function enforce(
  deps: ApplyDependencies,
  ctx: CallerContext,
  change: Change,
  createFilter: (filter: PlannedFilter) => Promise<{ id: string; existed: boolean }>,
  ruleId: string = change.id,
): Promise<Enforced> {
  const { rule } = change;
  const record = (filterIds: string[], adoptedFilterIds: string[]): StoredRule => ({
    id: ruleId,
    name: rule.name,
    criteria: rule.criteria,
    actions: rule.actions,
    enforcement: change.enforcement,
    ...(rule.group ? { group: rule.group } : {}),
    filterIds,
    adoptedFilterIds,
    changeId: change.id,
  });
  const logEntry = (filterIds: string[]): LogEntry => ({
    time: deps.now(),
    changeId: change.id,
    action: "created",
    ruleId,
    name: rule.name,
    ...(rule.group ? { group: rule.group } : {}),
    criteria: rule.criteria,
    actions: rule.actions,
    filterIds,
  });
  const existingGroup = rule.group ? await deps.rules.getGroup(ctx.account, rule.group) : undefined;
  if (existingGroup && !sameActions(existingGroup.actions, rule.actions)) {
    throw new PlanError(`The group ${existingGroup.name} has changed since the preview. Send the command again for a new preview.`);
  }
  const members = rule.group ? groupMembers(rule.criteria) : undefined;

  if (rule.group && members) {
    // A plain sender or list joins the group's sender list, and the group's filters are rebuilt.
    const group: StoredGroup = existingGroup ?? { name: rule.group, actions: rule.actions, members: [], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] };
    const merged = mergeMembers(group.members, members);
    // Checked before any filter is made, so the group's record can always be saved afterwards.
    checkGroupFits(deps.rules, group.name, merged);
    const rebuilt = await rebuildGroup(group, merged, createFilter);
    return {
      result: { filterIds: rebuilt.filterIds, adoptedFilterIds: rebuilt.adoptedFilterIds, group: group.name },
      async commit() {
        await deps.rules.putGroup(ctx.account, rebuilt);
        await deps.rules.putRule(ctx.account, record([], []));
        await deps.rules.logChange(ctx.account, logEntry(rebuilt.filterIds));
      },
      afterCommit: () => deleteStaleFilters(deps, ctx, rebuilt),
    };
  }

  // A rule of its own (a group entry with extra conditions too): its own filters.
  const filterIds: string[] = [];
  const adopted: string[] = [];
  for (const filter of change.filters) {
    const { id, existed } = await createFilter(filter);
    filterIds.push(id);
    if (existed) adopted.push(id);
  }
  return {
    result: { filterIds, adoptedFilterIds: adopted },
    async commit() {
      if (rule.group && !existingGroup) {
        await deps.rules.putGroup(ctx.account, { name: rule.group, actions: rule.actions, members: [], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
      }
      await deps.rules.putRule(ctx.account, record(filterIds, adopted));
      await deps.rules.logChange(ctx.account, logEntry(filterIds));
    },
    async afterCommit() {},
  };
}

/**
 * One filter per added label, since a Gmail filter adds only one; the other actions go on each,
 * except forwarding, which goes on the first only, so a message is never forwarded twice.
 */
export function filtersFor(criteria: Criteria, actions: Actions): PlannedFilter[] {
  const { addLabels, forwardTo, ...rest } = actions;
  if (!addLabels?.length) return [{ criteria, actions }];
  return addLabels.map((label, i) => ({ criteria, actions: { ...rest, addLabels: [label], ...(forwardTo && i === 0 ? { forwardTo } : {}) } as Actions }));
}

/**
 * The Gmail filters of a rule of its own. One Sifter enforces has none, except
 * that a rule that forwards has a filter that only forwards (decision 84):
 * its other actions stay with Sifter, since a filter that archived or trashed
 * the mail would hide it from Sifter before the notification.
 */
export function ruleFilters(criteria: Criteria, actions: Actions, enforcement: Enforcement): PlannedFilter[] {
  if (enforcement === "gmail") return filtersFor(criteria, actions);
  return actions.forwardTo ? [{ criteria, actions: { forwardTo: actions.forwardTo } as Actions }] : [];
}

/** The group members a rule's criteria amount to, when it is only senders or only list IDs; otherwise undefined. */
export function groupMembers(criteria: Criteria): GroupMember[] | undefined {
  const keys = Object.keys(criteria);
  if (keys.length !== 1) return undefined;
  if (criteria.from) {
    // A bare domain matches more as a search word than as a group's @domain, so it keeps its own filter.
    if (criteria.from.some((value) => !value.includes("@"))) return undefined;
    return criteria.from.map((value) => ({ kind: value.includes("@") && !value.startsWith("@") ? "address" : "domain", value: value.toLowerCase() }));
  }
  if (criteria.listId) return criteria.listId.map((value) => ({ kind: "listId", value: value.toLowerCase() }));
  return undefined;
}

/** Whether the rule store can record a group with these members. */
export function groupFits(rules: RuleStore, members: readonly GroupMember[]): boolean {
  return rules.maxGroupMembersLength === undefined || groupMembersLength(members) <= rules.maxGroupMembersLength;
}

/** Refuses a group the rule store couldn't record (spec: Groups). */
export function checkGroupFits(rules: RuleStore, name: string, members: readonly GroupMember[]): void {
  if (!groupFits(rules, members)) {
    throw new PlanError(`The group "${name}" would have ${members.length} members, more than the rule spreadsheet can hold in one group. Start a second group for the rest.`);
  }
}

export function mergeMembers(existing: GroupMember[], added: GroupMember[]): GroupMember[] {
  return [...existing, ...added.filter((m) => !existing.some((e) => sameMember(e, m)))];
}

export function sameMember(a: GroupMember, b: GroupMember): boolean {
  const [x, y] = [normalMember(a), normalMember(b)];
  return x.kind === y.kind && x.value === y.value;
}

/**
 * The group with its filters rebuilt for the given senders: the new set is
 * created first, and old filters not in it become stale, for deletion once the
 * group is recorded. Filters the group adopted are never made stale.
 */
export async function rebuildGroup(
  group: StoredGroup,
  members: GroupMember[],
  createFilter: (filter: PlannedFilter) => Promise<{ id: string; existed: boolean }>,
): Promise<StoredGroup> {
  const filterIds: string[] = [];
  const adopted: string[] = [];
  for (const criteria of splitGroup({ name: group.name, actions: group.actions, members })) {
    for (const filter of filtersFor(criteria, group.actions)) {
      const { id, existed } = await createFilter(filter);
      filterIds.push(id);
      if (existed && (group.adoptedFilterIds.includes(id) || !group.filterIds.includes(id))) adopted.push(id);
    }
  }
  const stale = [...group.filterIds, ...group.staleFilterIds].filter((id) => !filterIds.includes(id) && !group.adoptedFilterIds.includes(id));
  return { ...group, members, filterIds, adoptedFilterIds: adopted, staleFilterIds: [...new Set(stale)] };
}

/** Every filter a stored rule or group names, as its own or adopted. */
export async function filterIdsInUse(deps: Pick<ApplyDependencies, "rules">, ctx: CallerContext): Promise<Set<string>> {
  const [rules, groups] = await Promise.all([deps.rules.listRules(ctx.account), deps.rules.listGroups(ctx.account)]);
  return new Set([...rules, ...groups].flatMap((r) => [...r.filterIds, ...r.adoptedFilterIds]));
}

/**
 * Best effort, after a group is recorded: deletes its stale filters, or hands
 * one that another rule or group adopted over to it, and any it can't remove
 * stay stale for the next rebuild. Only the stale list is
 * updated, on the group as it is now, so a change recorded meanwhile stands.
 */
async function deleteStaleFilters(deps: ApplyDependencies, ctx: CallerContext, group: StoredGroup): Promise<void> {
  if (!group.staleFilterIds.length) return;
  // Without knowing who else uses them, none is deleted.
  const remover = await filterRemover(deps, ctx).catch(() => undefined);
  if (!remover) return;
  const deleted: string[] = [];
  for (const id of group.staleFilterIds) await remover.removeFilter(id, group.name).then(() => deleted.push(id), () => undefined);
  const current = await deps.rules.getGroup(ctx.account, group.name).catch(() => undefined);
  if (!current || !deleted.length) return;
  await deps.rules.putGroup(ctx.account, { ...current, staleFilterIds: current.staleFilterIds.filter((id) => !deleted.includes(id)) }).catch(() => undefined);
}

export function sameActions(a: Actions, b: Actions): boolean {
  const norm = (x: Actions) =>
    JSON.stringify(
      Object.entries(x)
        .filter(([, v]) => v !== undefined && v !== false)
        .sort(([k1], [k2]) => k1.localeCompare(k2)),
    );
  return norm(a) === norm(b);
}

async function markThreadRead(mail: MailProvider, messageId: string | undefined): Promise<void> {
  if (!messageId) return;
  const message = await getIfExists(mail, messageId, []);
  if (!message) return;
  const thread = await mail.getThread(message.threadId, []);
  await mail.applyActions(thread.map((m) => m.id), { markRead: true });
}

