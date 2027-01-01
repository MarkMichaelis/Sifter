import { createHash, randomUUID } from "node:crypto";
import type { MailProvider } from "@sifter/gmail";
import { filterIdsInUse, sameActions, sameMember } from "./apply.js";
import { ChangeConflictError, type ChangeStore } from "./changeStore.js";
import type { FilterRecord, ImportPlan, ImportPlanStore } from "./importPlanStore.js";
import { filterRemover } from "./remove.js";
import type { RuleStore, StoredGroup, StoredRule } from "./ruleStore.js";
import { ChangeBusyError, type CallerContext, type PlannedFilter } from "./types.js";

export interface ImportApplyDependencies {
  mail: MailProvider;
  rules: RuleStore;
  changes: ChangeStore;
  plans: ImportPlanStore;
  now: () => number;
}

export type PlannedGroup = NonNullable<ImportPlan["plan"]["items"][number]["group"]>;

/** How long an attempt holds a plan it is applying or undoing after each step, before another attempt may take over. */
export const IMPORT_LEASE_MS = 5 * 60_000;

/**
 * One attempt at applying or undoing a plan. It holds the plan from `take`
 * until `finish`, or `release` when it stops, and every step it records renews
 * that, so two deliveries of the same reply never work on the plan together.
 */
export class ImportAttempt {
  private constructor(
    private readonly deps: Pick<ImportApplyDependencies, "plans" | "now">,
    private readonly id: string,
    private current: ImportPlan,
  ) {}

  /** Takes the plan as it was read, with `changes`; throws ChangeBusyError while another attempt holds it or took it first. */
  static async take(deps: Pick<ImportApplyDependencies, "plans" | "now">, plan: ImportPlan, changes: PlanChanges = {}): Promise<ImportAttempt> {
    if ((plan.attempt?.leaseUntil ?? 0) > deps.now()) throw new ChangeBusyError(plan.id);
    const attempt = new ImportAttempt(deps, randomUUID(), plan);
    await attempt.save(changes).catch((error: unknown) => {
      throw error instanceof ChangeConflictError ? new ChangeBusyError(plan.id) : error;
    });
    return attempt;
  }

  get plan(): ImportPlan {
    return this.current;
  }

  async save(changes: PlanChanges): Promise<void> {
    await this.write({ ...this.current, ...changes, attempt: { id: this.id, leaseUntil: this.deps.now() + IMPORT_LEASE_MS } });
  }

  async finish(status: ImportPlan["status"]): Promise<ImportPlan> {
    const { attempt: _, ...rest } = this.current;
    await this.write({ ...rest, status });
    return this.current;
  }

  /** After a failure: lets a retry go on now rather than after the lease. If this can't be saved, the lease runs out. */
  async release(): Promise<void> {
    await this.finish(this.current.status).catch(() => undefined);
  }

  /** Only over the version this attempt wrote last, so one that lost the plan stops here. */
  private async write(next: ImportPlan): Promise<void> {
    const versioned = { ...next, version: this.current.version + 1 };
    await this.deps.plans.replace(versioned, this.current.version);
    this.current = versioned;
  }
}

type PlanChanges = Partial<Pick<ImportPlan, "status" | "progress" | "undo">>;

/** Gmail's filters now, as a set of IDs, and as a plan records them: each ID shortened, as an account can have 1,000. */
export async function gmailFilterIds(mail: MailProvider): Promise<{ ids: Set<string>; recorded: string[] }> {
  const ids = new Set((await mail.listFilters()).map((f) => f.id));
  return { ids, recorded: [...ids].map(shortId) };
}

/**
 * What a resumed attempt starts from. With no filter left in the making, every
 * filter the import made has its ID recorded, so any other in Gmail now, such
 * as one made by hand while it was stopped, is not the import's.
 */
export function resumedRecord<T extends FilterRecord>(record: T, recorded: string[]): T {
  return record.creating ? record : { ...record, filtersBefore: recorded };
}

const shortId = (id: string) => createHash("sha256").update(id).digest("base64url").slice(0, 10);

/**
 * Creates filters for an attempt and tells which are the import's own. The
 * filter is recorded before it is created and its ID after, so when the ID is
 * lost (a stop in between, or a lost answer from Gmail), the filter found
 * instead still counts as the import's own: it wasn't there before, and no
 * rule or group uses it. `inGmail` is Gmail's filters
 * as this attempt knows them.
 */
export function filterMaker(
  deps: Pick<ImportApplyDependencies, "mail" | "rules">,
  ctx: CallerContext,
  inGmail: Set<string>,
  record: () => FilterRecord,
  update: (changes: Partial<FilterRecord>) => Promise<void>,
) {
  return async (filter: PlannedFilter): Promise<{ id: string; existed: boolean }> => {
    const interrupted = JSON.stringify(record().creating) === JSON.stringify(filter);
    if (!interrupted) await update({ creating: filter });
    const { id, existed } = await deps.mail.createFilter(filter.criteria, filter.actions);
    const appeared = interrupted || !inGmail.has(id);
    inGmail.add(id);
    const { createdFilterIds, filtersBefore } = record();
    // One this import made before a retry is its own, not one that existed before.
    if (createdFilterIds.includes(id)) {
      await update({ creating: undefined });
      return { id, existed: false };
    }
    const own = !existed || (appeared && filtersBefore !== undefined && !filtersBefore.includes(shortId(id)) && !(await filterIdsInUse(deps, ctx)).has(id));
    await update({ creating: undefined, ...(own ? { createdFilterIds: [...createdFilterIds, id] } : {}) });
    return { id, existed: !own };
  };
}

/** Whether a group has exactly the senders and actions a merge planned. */
export function isPlannedGroup(group: StoredGroup, planned: PlannedGroup): boolean {
  return (
    group.members.every((m) => planned.members.some((p) => sameMember(p, m))) &&
    planned.members.every((p) => group.members.some((m) => sameMember(p, m))) &&
    sameActions(group.actions, planned.actions)
  );
}

/** Whether a merge's group is no longer as the merge made it: other senders or actions, or a rule joined it. */
export function groupChanged(group: StoredGroup, planned: PlannedGroup, rules: readonly StoredRule[]): boolean {
  return !isPlannedGroup(group, planned) || rules.some((r) => r.group?.toLowerCase() === planned.name.toLowerCase());
}

/**
 * Removes a merge's group with its own filters (none when its record is
 * already gone) and logs it. A filter the group adopted was there before the
 * merge, so it stays; one another rule or group adopted is handed over.
 */
export async function removeMergeGroup(deps: ImportApplyDependencies, ctx: CallerContext, planned: PlannedGroup, group: StoredGroup | undefined, log: { changeId: string; ruleId: string }): Promise<void> {
  const deleted: string[] = [];
  if (group) {
    const { removeFilter } = await filterRemover(deps, ctx);
    for (const id of [...group.filterIds, ...group.staleFilterIds]) {
      if (group.adoptedFilterIds.includes(id)) continue;
      await removeFilter(id, group.name);
      deleted.push(id);
    }
  }
  await deps.rules.logChange(ctx.account, {
    time: deps.now(),
    ...log,
    action: "removed",
    name: planned.name,
    group: planned.name,
    criteria: { from: planned.members.map((m) => m.value) },
    actions: planned.actions,
    filterIds: deleted,
  });
  await deps.rules.deleteGroup(ctx.account, planned.name);
}
