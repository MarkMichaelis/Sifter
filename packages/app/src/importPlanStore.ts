import type { ConsolidationPlan } from "@sifter/core";
import { ChangeConflictError } from "./changeStore.js";

/**
 * A plan to take over and consolidate an account's existing filters (spec:
 * Importing and consolidating existing filters, steps 1-4). Applying it on
 * approval is step 5.
 */
export interface ImportPlan {
  id: string;
  account: string;
  status: "pending" | "applying" | "applied";
  /** Incremented by every write, so concurrent writers can't both win. */
  version: number;
  createdAt: number;
  /** A pending plan past this time is stale; planning again makes a new one. */
  expiresAt: number;
  /** The JSON and XML backup files in the account's Drive. */
  backupFileIds: string[];
  /** Filters left alone, with why. */
  unmanaged: Array<{ filterId: string; reason: string }>;
  plan: ConsolidationPlan;
  /** The names of the rules the items name, as they were when planned. */
  ruleNames: Record<string, string>;
}

/** Import plans, per account. Firestore in production (#39). */
export interface ImportPlanStore {
  get(account: string, id: string): Promise<ImportPlan | undefined>;
  /** The account's newest plan that is still pending and not expired at `now`. */
  getPending(account: string, now: number): Promise<ImportPlan | undefined>;
  /** Stores the plan unless one with its ID exists; returns whichever is stored. */
  createIfAbsent(plan: ImportPlan): Promise<ImportPlan>;
  /** Replaces the plan only if its stored version is still `expectedVersion`. */
  replace(plan: ImportPlan, expectedVersion: number): Promise<void>;
}

export class InMemoryImportPlanStore implements ImportPlanStore {
  private readonly plans = new Map<string, ImportPlan>();

  async get(account: string, id: string): Promise<ImportPlan | undefined> {
    const plan = this.plans.get(key(account, id));
    return plan && structuredClone(plan);
  }

  async getPending(account: string, now: number): Promise<ImportPlan | undefined> {
    const pending = [...this.plans.values()]
      .filter((p) => p.account.toLowerCase() === account.toLowerCase() && p.status === "pending" && p.expiresAt > now)
      .sort((a, b) => b.createdAt - a.createdAt);
    return pending[0] && structuredClone(pending[0]);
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
