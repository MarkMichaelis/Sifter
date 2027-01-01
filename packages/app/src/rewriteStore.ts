import { createHmac } from "node:crypto";
import type { RewriteDefinition } from "@sifter/core";
import type { TrashMode } from "./rewriteRunners.js";

/** What Sifter keeps about one rewrite rule outside the Sheet (spec: Rewrite rules). There is one rule per rewriter, so its name is the key. */
export interface RewriteRuleState {
  rewriter: string;
  /** For a personal rule, whose mail it is about, so its definition is read from the Sheet only for that mail. `from` is the sample's From domain. */
  sender?: { domain: string; listId?: string; from?: string };
  /** For a personal rule, the version of the code that was approved. */
  code?: string;
  /** The hash of what the owner approved (the rule's row and the rewriter's version); without one the rule is off. */
  approval?: string;
  /** When the owner approved it: the rule acts only on mail received since, and reads earlier mail only into the seen list. */
  since?: number;
  /** Set when too many emails failed in a day: what kind of failure it was. Approving again clears it. */
  paused?: RewritePause;
  /** The emails that failed on one day (UTC), until the rule pauses. */
  failures?: { day: string; messageIds: string[] };
  /** Reading the last 30 days' emails into the seen list: those received before `cutoff`, done up to `doneUntil`; gone when finished. */
  backfill?: { cutoff: number; doneUntil?: number };
  /** The rewriter version the owner was asked to approve again, so each is asked once. */
  reapproval?: string;
  /** Emails Sifter owes the owner about this rule, until each is sent. */
  owed?: RewriteNotice[];
  /** For a personal rule that may move emails to Trash: its trial, or what the trial found. */
  trash?: RewriteTrash;
  /** The emails it moved to Trash, until they were listed and no longer count toward a pause. Kept when the rule is turned off, so its last list is still sent. */
  trashed?: { title: string; /** When the first one not listed yet went. */ from: number; emails: (RewriteTrashed & { listed?: true })[] };
}

export interface RewriteTrash {
  mode: TrashMode;
  /** The rule's name, for the list of what it moved. */
  title: string;
  since: number;
  /** The emails the trial labelled. */
  would: RewriteTrashed[];
  /** The most emails the trial labelled in any 24 hours. */
  peak?: number;
  /** The change that the trial's question is about, once it was asked. */
  asked?: string;
}

/** An email by its Gmail ID, and when Sifter handled it. */
export interface RewriteTrashed {
  id: string;
  at: number;
}

/** Why an email couldn't be rewritten: a layout check, or Gmail refused a step. */
export type RewriteFailure = "layout" | "gmail";

/** "volume": a rule moved far more emails to Trash in a day than its trial would have. */
export type RewritePause = RewriteFailure | "volume";

/** "trial": whether to start moving emails to Trash. "trashed": the emails that went there. */
export type RewriteNotice = { kind: "paused"; why: RewritePause } | { kind: "reapprove" | "trial" | "trashed"; changeId: string };

/** Turning a rewrite rule on or off, planned by command and applied by its ID once the owner says yes. */
export interface RewriteChange {
  id: string;
  account: string;
  /** "list": changes no rule; it holds the emails a list names by their numbers, so a reply can put them back. */
  kind: "on" | "off" | "list";
  rewriter: string;
  /** The approval hash the preview stands for. */
  approval: string;
  /** "replaced": the owner asked for something else in reply to the preview, so a new one took its place. */
  status: "pending" | "applied" | "undone" | "replaced";
  /** The rule's name, as the owner sees it. */
  title?: string;
  /** For a personal rule: what it does, the email it was drafted from, that email's From domain, and the owner's words so far. */
  definition?: RewriteDefinition;
  sampleId?: string;
  from?: string;
  asked?: string[];
  trash?: TrashMode;
  /** The emails that a list, or a trial's question, names, in its order. */
  messageIds?: string[];
  version: number;
  createdAt: number;
  /** When an unanswered preview ends; undefined for a request to approve a new version, which waits. */
  expiresAt?: number;
  /** For an "off": whether the rule was on, so undo puts it back. */
  wasOn?: boolean;
}

/** What Sifter decided about one email, recorded before it changes anything, so a retry does the same. */
export interface RewritePlan {
  /** An HMAC of the email's Gmail ID; the copy's Message-ID holds it. */
  key: string;
  messageId: string;
  rewriter: string;
  version: string;
  /** The `d=` of the DKIM signature that was verified; a reply to the copy uses it as evidence. */
  signingDomain: string;
  outcome: "keep" | "replace" | "trash";
  /** The rule only tries out moving emails to Trash, so this one gets a label. */
  trial?: true;
  /** The removed blocks: their position and the HMAC of their item's ID. */
  removed: { index: number; item?: string }[];
  blocks: number;
  /** The HMAC of every item the email showed. */
  items: string[];
  receivedAt: number;
  /** The copy's Gmail ID, once it is known. */
  copyId?: string;
  status: "planned" | "done" | "failed" | "undone";
  expiresAt: number;
}

/** Rewrite state, per account. Firestore in production. */
export interface RewriteStore {
  listRules(account: string): Promise<RewriteRuleState[]>;
  /** Changes one rule's state atomically and returns what `update` gave; `update` may run more than once. */
  updateRule(account: string, rewriter: string, update: (state: RewriteRuleState) => RewriteRuleState): Promise<RewriteRuleState>;
  getChange(account: string, id: string): Promise<RewriteChange | undefined>;
  /** Stores the change unless one with its ID exists; returns whichever is stored. */
  createChange(change: RewriteChange): Promise<RewriteChange>;
  putChangeStatus(account: string, id: string, status: RewriteChange["status"]): Promise<void>;
  getPlan(account: string, key: string): Promise<RewritePlan | undefined>;
  /** Stores the plan unless one with its key exists; returns whichever is stored. */
  createPlan(account: string, plan: RewritePlan): Promise<RewritePlan>;
  updatePlan(account: string, key: string, change: Partial<Pick<RewritePlan, "copyId" | "status">>): Promise<void>;
  /** When each item was last seen, by its HMAC; an item never seen is left out. */
  lastSeen(account: string, items: readonly string[]): Promise<Map<string, number>>;
  /** Records that an email received at `at` showed the items; an older sighting never replaces a newer one. */
  recordSeen(account: string, items: readonly string[], at: number): Promise<void>;
}

/** How long Sifter remembers that an item was shown. */
export const SEEN_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * One account's keyed hashes. The key comes from the settings (Secret
 * Manager), so nobody who reads Firestore can tell which homes were shown,
 * and no sender can predict a copy's Message-ID.
 */
export function rewriteHashes(key: string, account: string): (purpose: "item" | "copy", value: string) => string {
  const own = createHmac("sha256", key).update(`account\0${account.toLowerCase()}`).digest();
  return (purpose, value) => createHmac("sha256", own).update(`${purpose}\0${value}`).digest("hex").slice(0, 40);
}

export class InMemoryRewriteStore implements RewriteStore {
  private readonly rules = new Map<string, RewriteRuleState>();
  private readonly changes = new Map<string, RewriteChange>();
  private readonly plans = new Map<string, RewritePlan>();
  private readonly seen = new Map<string, number>();

  async listRules(account: string): Promise<RewriteRuleState[]> {
    return [...this.rules].filter(([k]) => k.startsWith(at(account, ""))).map(([, s]) => structuredClone(s));
  }

  async updateRule(account: string, rewriter: string, update: (state: RewriteRuleState) => RewriteRuleState): Promise<RewriteRuleState> {
    const next = update(structuredClone(this.rules.get(at(account, rewriter)) ?? { rewriter }));
    this.rules.set(at(account, rewriter), structuredClone(next));
    return next;
  }

  async getChange(account: string, id: string): Promise<RewriteChange | undefined> {
    return structuredClone(this.changes.get(at(account, id)));
  }

  async createChange(change: RewriteChange): Promise<RewriteChange> {
    const k = at(change.account, change.id);
    if (!this.changes.has(k)) this.changes.set(k, structuredClone(change));
    return structuredClone(this.changes.get(k)!);
  }

  async putChangeStatus(account: string, id: string, status: RewriteChange["status"]): Promise<void> {
    const change = this.changes.get(at(account, id));
    if (change) change.status = status;
  }

  async getPlan(account: string, key: string): Promise<RewritePlan | undefined> {
    return structuredClone(this.plans.get(at(account, key)));
  }

  async createPlan(account: string, plan: RewritePlan): Promise<RewritePlan> {
    const k = at(account, plan.key);
    if (!this.plans.has(k)) this.plans.set(k, structuredClone(plan));
    return structuredClone(this.plans.get(k)!);
  }

  async updatePlan(account: string, key: string, change: Partial<Pick<RewritePlan, "copyId" | "status">>): Promise<void> {
    const plan = this.plans.get(at(account, key));
    if (!plan) throw new Error("There is no such rewrite plan.");
    Object.assign(plan, change);
  }

  async lastSeen(account: string, items: readonly string[]): Promise<Map<string, number>> {
    return new Map(items.flatMap((item) => (this.seen.has(at(account, item)) ? [[item, this.seen.get(at(account, item))!]] : [])));
  }

  async recordSeen(account: string, items: readonly string[], when: number): Promise<void> {
    for (const item of items) this.seen.set(at(account, item), Math.max(when, this.seen.get(at(account, item)) ?? 0));
  }
}

function at(account: string, id: string): string {
  return `${account.toLowerCase()}\u0000${id}`;
}
