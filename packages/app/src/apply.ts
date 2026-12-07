import { splitGroup, type Actions, type Criteria, type GroupMember } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import { ChangeConflictError, type ChangeStore } from "./changeStore.js";
import { getIfExists } from "./preview.js";
import type { RuleStore, StoredGroup, StoredRule } from "./ruleStore.js";
import { ChangeNotPendingError, PlanError, type ApplyResult, type CallerContext, type Change, type PlannedFilter } from "./types.js";

/** At most this many inbox messages are processed when a rule is applied. */
export const PROCESS_LIMIT = 500;

export interface ApplyDependencies {
  mail: MailProvider;
  changes: ChangeStore;
  rules: RuleStore;
  now: () => number;
}

/**
 * Applies a change at the version the caller saw (spec step 7). Idempotent:
 * an applied change is only returned again, and one left `applying` by an
 * interrupted attempt is finished. Filters are created before anything is
 * recorded; if any step fails, the filters this attempt created are deleted
 * and the change goes back to pending, so a filter is never left half-made.
 */
export async function applyChange(deps: ApplyDependencies, ctx: CallerContext, changeId: string, expectedVersion: number): Promise<Change> {
  const stored = await deps.changes.get(ctx.account, changeId);
  if (!stored) throw new ChangeNotPendingError(changeId, "doesn't exist");
  if (stored.status === "undoing" || stored.status === "undone") throw new ChangeNotPendingError(changeId, `is ${stored.status}`);
  if (stored.status === "pending" && deps.now() > stored.expiresAt) throw new ChangeNotPendingError(changeId, "has expired");
  if (stored.version !== expectedVersion) throw new ChangeConflictError(changeId);
  if (stored.status === "applied") return stored;

  let change = stored;
  if (change.status === "pending") {
    change = { ...change, status: "applying" };
    await deps.changes.replace(change, change.version);
  }

  const created: string[] = [];
  const createFilter = async (filter: PlannedFilter) => {
    const result = await deps.mail.createFilter(filter.criteria, filter.actions);
    if (!result.existed) created.push(result.id);
    return result;
  };
  try {
    const enforced = await enforce(deps, ctx, change, createFilter);
    let processed = 0;
    if (change.processInbox) {
      const { ids } = await deps.mail.search(change.rule.criteria, { max: PROCESS_LIMIT, inboxOnly: true });
      if (ids.length) await deps.mail.applyActions(ids, change.rule.actions);
      processed = ids.length;
    }
    await markThreadRead(deps.mail, change.evidenceMessageId);
    await enforced.commit();
    const applied: Change = { ...change, status: "applied", result: { ...enforced.result, processed } };
    await deps.changes.replace(applied, change.version);
    await enforced.afterCommit();
    return applied;
  } catch (error) {
    for (const id of created) await deps.mail.deleteFilter(id).catch(() => undefined);
    await deps.changes.replace({ ...change, status: "pending" }, change.version).catch(() => undefined);
    throw error;
  }
}

interface Enforced {
  result: Omit<ApplyResult, "processed">;
  /** Records the rule (and group); runs only once everything in Gmail succeeded. */
  commit(): Promise<void>;
  /** Best-effort clean-up after the change is recorded as applied. */
  afterCommit(): Promise<void>;
}

async function enforce(
  deps: ApplyDependencies,
  ctx: CallerContext,
  change: Change,
  createFilter: (filter: PlannedFilter) => Promise<{ id: string; existed: boolean }>,
): Promise<Enforced> {
  const { rule } = change;
  const record = (filterIds: string[], adoptedFilterIds: string[]): StoredRule => ({
    id: change.id,
    name: rule.name,
    criteria: rule.criteria,
    actions: rule.actions,
    enforcement: change.enforcement,
    ...(rule.group ? { group: rule.group } : {}),
    filterIds,
    adoptedFilterIds,
    changeId: change.id,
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
    const filterIds: string[] = [];
    const adopted: string[] = [];
    for (const criteria of splitGroup({ name: group.name, actions: group.actions, members: merged })) {
      for (const filter of filtersFor(criteria, group.actions)) {
        const { id, existed } = await createFilter(filter);
        filterIds.push(id);
        if (existed && (group.adoptedFilterIds.includes(id) || !group.filterIds.includes(id))) adopted.push(id);
      }
    }
    const stale = [...group.filterIds, ...group.staleFilterIds].filter((id) => !filterIds.includes(id) && !group.adoptedFilterIds.includes(id));
    const rebuilt: StoredGroup = { ...group, members: merged, filterIds, adoptedFilterIds: adopted, staleFilterIds: [...new Set(stale)] };
    return {
      result: { filterIds, adoptedFilterIds: adopted, group: group.name },
      async commit() {
        await deps.rules.putGroup(ctx.account, rebuilt);
        await deps.rules.putRule(ctx.account, record([], []));
      },
      async afterCommit() {
        const left: string[] = [];
        for (const id of rebuilt.staleFilterIds) await deps.mail.deleteFilter(id).catch(() => left.push(id));
        await deps.rules.putGroup(ctx.account, { ...rebuilt, staleFilterIds: left }).catch(() => undefined);
      },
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
    },
    async afterCommit() {},
  };
}

/** One filter per added label, since a Gmail filter adds only one; the other actions go on each. */
export function filtersFor(criteria: Criteria, actions: Actions): PlannedFilter[] {
  const { addLabels, ...rest } = actions;
  if (!addLabels?.length) return [{ criteria, actions }];
  return addLabels.map((label) => ({ criteria, actions: { ...rest, addLabels: [label] } as Actions }));
}

/** The group members a rule's criteria amount to, when it is only senders or only list IDs; otherwise undefined. */
function groupMembers(criteria: Criteria): GroupMember[] | undefined {
  const keys = Object.keys(criteria);
  if (keys.length !== 1) return undefined;
  if (criteria.from) {
    return criteria.from.map((value) => ({ kind: value.includes("@") && !value.startsWith("@") ? "address" : "domain", value: value.toLowerCase() }));
  }
  if (criteria.listId) return criteria.listId.map((value) => ({ kind: "listId", value: value.toLowerCase() }));
  return undefined;
}

function mergeMembers(existing: GroupMember[], added: GroupMember[]): GroupMember[] {
  const seen = new Set(existing.map((m) => `${m.kind}:${m.value.toLowerCase()}`));
  return [...existing, ...added.filter((m) => !seen.has(`${m.kind}:${m.value.toLowerCase()}`))];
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

