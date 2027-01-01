import type { Actions, ConsolidationPlan, Criteria } from "@sifter/core";
import { ChangeConflictError } from "./changeStore.js";
import type { PlannedFilter } from "./types.js";

/**
 * A plan to take over and consolidate an account's existing filters (spec:
 * Importing and consolidating existing filters, steps 1-4). Applying it on
 * approval is step 5.
 */
export interface ImportPlan {
  id: string;
  account: string;
  status: "pending" | "applying" | "applied" | "undoing" | "undone";
  /** Incremented by every write, so concurrent writers can't both win. */
  version: number;
  createdAt: number;
  /** A pending plan past this time is stale; planning again makes a new one. */
  expiresAt: number;
  /** The JSON and XML backup files in the account's Drive. */
  backupFileIds: string[];
  /** Filters left alone, with why, and the Gmail search of the first UNMANAGED_LISTED, which the plan's email lists. */
  unmanaged: Array<{ filterId: string; reason: string; search?: string }>;
  plan: ConsolidationPlan;
  /** The names of the rules the items name, as they were when planned. */
  ruleNames: Record<string, string>;
  /** The rules the items name, as they were when planned; applying skips an item whose rules have changed since. */
  snapshot: Record<string, RuleSnapshot>;
  /** Set once applying starts: the items being applied and how far it got, so a retry finishes rather than redoes. */
  progress?: ImportProgress;
  /** Set once undoing starts: how far it got, so a retry finishes rather than redoes. */
  undo?: ImportUndoProgress;
  /** The attempt applying or undoing it now: no other takes it before `leaseUntil`. Gone once the attempt ends. */
  attempt?: { id: string; leaseUntil: number };
}

/** How many of the filters left alone the plan's email lists. */
export const UNMANAGED_LISTED = 20;

/** What an apply or an undo records about the Gmail filters it makes. */
export interface FilterRecord {
  /** Filters it created, so a retry never takes them for ones that existed before. */
  createdFilterIds: string[];
  /** Gmail's filters when it started, or last went on with none in the making, each ID shortened (see importRun.ts); missing on a plan started before they were recorded. */
  filtersBefore?: string[];
  /** The filter being created, so a retry knows its own even if its ID was never recorded. */
  creating?: PlannedFilter;
}

export interface ImportUndoProgress extends FilterRecord {
  /** Removed rules already brought back. */
  restoredRules: string[];
  /** Merge items whose group is already removed. */
  groupsRemoved: number[];
  /** Merge items whose group was changed by a command while an undo that stopped was waiting for its retry, so it was kept, with why. */
  groupsKept?: Array<{ number: number; reason: string }>;
}

export interface RuleSnapshot {
  criteria: Criteria;
  actions: Actions;
  filterIds: string[];
}

export interface ImportProgress extends FilterRecord {
  /** The item numbers approved, fixed when applying starts. */
  selected: number[];
  /** Items finished. */
  applied: number[];
  /** Items left alone, with why, and the rule it is about where one is; a reason never quotes a name, so it stays short. */
  skipped: Array<{ number: number; reason: string; ruleId?: string }>;
  /** Rules already removed, by item, so a retry doesn't take their absence for a change. */
  removedRules: string[];
  /** Merge items whose group is already recorded. */
  groupsCreated: number[];
  /** The merge item whose group is being made, so a retry takes the group it finds as its own. */
  groupStarted?: number;
  /** The rule being removed, so a retry finishes it even if its record is already gone. */
  removing?: string;
}

/**
 * Whether a search for a filter's criteria found mail of the last year, and
 * when it was made, by a key for the criteria. Kept so that planning cut short
 * goes on from there, and planning again is faster.
 */
export type ImportChecks = Record<string, { at: number; found: boolean }>;

/** Import plans, per account. Firestore in production (decision 62). */
export interface ImportPlanStore {
  /** The largest new plan it can keep, in bytes of JSON; without it, any size. */
  readonly maxPlanBytes?: number;
  get(account: string, id: string): Promise<ImportPlan | undefined>;
  /** The account's newest plan, whatever its state; undefined when it has none or no longer keeps it. */
  getNewest(account: string): Promise<ImportPlan | undefined>;
  /**
   * The account's newest plan, if it is still pending and not expired at
   * `now`. An older pending plan is not looked for: planning returns a pending
   * plan rather than making another, so a newer plan replaced it.
   */
  getPending(account: string, now: number): Promise<ImportPlan | undefined>;
  /** Stores the plan unless one with its ID exists; returns whichever is stored. */
  createIfAbsent(plan: ImportPlan): Promise<ImportPlan>;
  /** Replaces the plan only if its stored version is still `expectedVersion`. */
  replace(plan: ImportPlan, expectedVersion: number): Promise<void>;
  /** The account's search results, as last saved; empty when there are none. */
  getChecks(account: string): Promise<ImportChecks>;
  /** Replaces the account's search results. */
  saveChecks(account: string, checks: ImportChecks): Promise<void>;
}

export class InMemoryImportPlanStore implements ImportPlanStore {
  private readonly plans = new Map<string, ImportPlan>();
  private readonly checks = new Map<string, ImportChecks>();

  async getChecks(account: string): Promise<ImportChecks> {
    return structuredClone(this.checks.get(account.toLowerCase()) ?? {});
  }

  async saveChecks(account: string, checks: ImportChecks): Promise<void> {
    this.checks.set(account.toLowerCase(), structuredClone(checks));
  }

  async get(account: string, id: string): Promise<ImportPlan | undefined> {
    const plan = this.plans.get(key(account, id));
    return plan && structuredClone(plan);
  }

  async getPending(account: string, now: number): Promise<ImportPlan | undefined> {
    const newest = await this.getNewest(account);
    return newest && newest.status === "pending" && newest.expiresAt > now ? newest : undefined;
  }

  async getNewest(account: string): Promise<ImportPlan | undefined> {
    const newest = [...this.plans.values()]
      .filter((p) => p.account.toLowerCase() === account.toLowerCase())
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    return newest && structuredClone(newest);
  }

  async createIfAbsent(plan: ImportPlan): Promise<ImportPlan> {
    const existing = this.plans.get(key(plan.account, plan.id));
    if (existing) return structuredClone(existing);
    this.plans.set(key(plan.account, plan.id), structuredClone(plan));
    return structuredClone(plan);
  }

  async replace(plan: ImportPlan, expectedVersion: number): Promise<void> {
    const existing = this.plans.get(key(plan.account, plan.id));
    if (!existing || existing.version !== expectedVersion) throw new ChangeConflictError(plan.id);
    this.plans.set(key(plan.account, plan.id), structuredClone(plan));
  }
}

function key(account: string, id: string): string {
  return `${account.toLowerCase()}\u0000${id}`;
}
