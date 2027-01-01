import { randomUUID } from "node:crypto";
import { APPLY_LEASE_MS, applyChange, asInput, checkFinished, checkGroupFits, enforce, filtersWithoutForward, groupMembers, mergeMembers, restoredFilters, sameActions, sameRule, type ApplyDependencies } from "./apply.js";
import { checkForwardingAccepted, checkForwardingRule } from "./forwarding.js";
import type { StoredRule } from "./ruleStore.js";
import { ownFilters, removalEntry, removeRule, retireRule } from "./remove.js";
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
 * delete brings the deleted rule back under its own ID, and undoing a change
 * of a rule brings back the version before it (#222), unless the rule has
 * changed again or is gone. Messages the rule already sorted stay as they are.
 */
export async function undoChange(deps: ApplyDependencies, ctx: CallerContext, changeId: string): Promise<Change> {
  let stored = await deps.changes.get(ctx.account, changeId);
  if (!stored) throw new ChangeNotAppliedError(changeId, "doesn't exist");
  if (stored.status === "undone") return stored;
  if (stored.status === "pending") throw new ChangeNotAppliedError(changeId, "was never applied");
  if (stored.status !== "applied" && (stored.progress?.leaseUntil ?? 0) > deps.now()) throw new ChangeBusyError(changeId);
  if (stored.status === "applying") stored = await applyChange(deps, ctx, changeId, stored.version);
  if (stored.kind === "rule" && stored.status === "applied") {
    const record = await deps.rules.getRule(ctx.account, stored.id);
    if (record) await checkFinished(deps, ctx, record);
  }
  // The rule as the change left it, which the undo replaces.
  const current = stored.kind === "change" && stored.status === "applied" ? await asChanged(deps, ctx, stored) : stored.progress?.affectedRules?.[0];
  const back = stored.kind === "delete" ? stored.rule : stored.kind === "change" ? asInput(stored.result!.affectedRules![0]!) : undefined;
  // Bringing back a rule that forwards needs its address still accepted, and the rule still one that may forward, since
  // its row in the Sheet may have been edited by hand; checked before taking the change, for the same reason as below.
  if (back && stored.status === "applied") {
    // No MCP client starts forwarding, not even again: the owner may have stopped it on purpose (spec: Safety for MCP).
    if (ctx.channel === "mcp" && back.actions.forwardTo && !stored.result?.neverForwarded) {
      throw new PlanError('Undoing this would forward mail again, which only an email from you can do: reply "undo" to the email that confirmed it. Nothing was changed.');
    }
    checkForwardingRule(ctx, back);
    // An undo that starts no forwarding needs no address.
    if (!stored.result?.neverForwarded) await checkForwardingAccepted(deps.mail, back.actions);
  }
  if (back?.group && stored.status === "applied") {
    // Checked before taking the change, so a refusal leaves it applied rather than stuck undoing.
    const group = await deps.rules.getGroup(ctx.account, back.group);
    if (group && !sameActions(group.actions, back.actions)) {
      throw new PlanError(`The group "${group.name}" does something else now than when the rule was ${stored.kind === "delete" ? "deleted" : "changed"}, so it can't be brought back as it was. Send a new command to create it.`);
    }
    const rejoining = groupMembers(back.criteria);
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
  let change: Change = { ...taken, status: "undoing", progress: { attemptId, leaseUntil: deps.now() + APPLY_LEASE_MS, createdFilterIds: [...ownIds], ...(current ? { affectedRules: [current] } : {}) } };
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
        const enforced = await enforce(deps, ctx, { ...change, kind: "rule" }, createFilter, { ruleId: change.ruleId!, ...(change.result?.affectedRules ? { recordedChangeId: change.result.affectedRules[0]!.changeId } : {}) });
        await enforced.commit();
        afterCommit = () => enforced.afterCommit();
      }
    } else if (change.kind === "change") {
      // As applying did, the other way round: the earlier version's filters first, then its record, then the later version's filters go.
      const earlier = change.result!.affectedRules![0]!;
      // The record names this change until all is done (checkFinished), so one that names another says an attempt got that far.
      if ((await deps.rules.getRule(ctx.account, earlier.id))?.changeId === change.id) {
        const filters = change.result!.neverForwarded ? filtersWithoutForward(earlier) : restoredFilters(earlier);
        const restoring: Change = { ...change, rule: asInput(earlier), enforcement: earlier.enforcement, filters };
        // The log keeps one row per change and action, so the earlier rule is logged as created again.
        const enforced = await enforce(deps, ctx, restoring, createFilter, { ruleId: earlier.id, replaces: current! });
        await enforced.commit();
        await enforced.afterCommit();
        await retireRule(deps, ctx, current!, createFilter);
        const restored = (await deps.rules.getRule(ctx.account, earlier.id))!;
        await deps.rules.putRule(ctx.account, { ...restored, changeId: earlier.changeId });
      }
      result = { ...change.result!, filterIds: ownFilters(current), adoptedFilterIds: [] };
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

/** The rule as a change left it; refused when it changed again since, or is gone, since the earlier version would overwrite that. */
async function asChanged(deps: Pick<ApplyDependencies, "rules">, ctx: CallerContext, change: Change): Promise<StoredRule> {
  const record = await deps.rules.getRule(ctx.account, change.ruleId!);
  if (!record) throw new PlanError(`The rule "${change.rule.name}" has been removed since, so this change can't be undone.`);
  if (record.changeId !== change.id || !sameRule(record, change.rule)) {
    throw new PlanError(`The rule "${record.name}" has changed again since, so this change can't be undone by itself. If you changed it by email, undo the later change first.`);
  }
  return record;
}
