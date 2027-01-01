import type { FoundMatches } from "./preview.js";
import { z } from "zod";
import { Actions, Criteria, type Enforcement, type GroupMember } from "@sifter/core";
import type { StoredRule } from "./ruleStore.js";

/** Who is calling and for which mailbox. Every use case acts on this account only. */
export interface CallerContext {
  account: string;
  /** The account's own addresses, including group addresses that deliver to it. */
  ownerAddresses: readonly string[];
  channel: "email" | "mcp";
}

/** A rule as a caller proposes it. Sifter assigns the ID and decides the enforcement. */
export const RuleInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    criteria: Criteria,
    actions: Actions,
    group: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
export type RuleInput = z.infer<typeof RuleInput>;

export type ChangeStatus = "pending" | "applying" | "applied" | "undoing" | "undone";

/** One Gmail filter the change will create. */
export interface PlannedFilter {
  criteria: Criteria;
  actions: Actions;
}

export interface PreviewRow {
  /** When the message arrived, as an ISO date-time. */
  date: string;
  /** The real sender, as Sifter identifies it. */
  sender: string;
  /** The From address, only when it differs from the real sender. */
  from?: string;
  to: string;
  subject: string;
  listId?: string;
  /** "trash" is a deleted message, still in Trash (#202). */
  location: "inbox" | "archived" | "trash";
  unread: boolean;
  /** A few words around the matched words, which are wrapped in **. */
  snippet?: string;
  /** Where the rule's words are found in the subject and body: the count, the subject's matches and up to three excerpts (#158). */
  found?: FoundMatches;
  /** This message's value for each other criterion the rule uses, by column name. */
  values: Record<string, string>;
}

export interface Preview {
  /** Gmail's estimate of how many messages match now, those in Trash included. */
  total: number;
  /** Up to three subjects of matching messages. */
  samples: string[];
  /** The 20 most recent matching messages. */
  rows: PreviewRow[];
  /** Extra columns shown, one per criterion beyond sender, To, subject and List-ID. */
  columns: string[];
  /** The Gmail search the filter uses. */
  query: string;
  /** For a rule Sifter checks itself: set when it checked only this many of the newest messages, so `total` is a lower bound. */
  checkedNewest?: number;
}

export interface Change {
  /** For email, the command's message ID, so planning again finds the same change. */
  id: string;
  account: string;
  /**
   * "rule" creates a rule (its ID is the change's); "change" makes the rule
   * `ruleId` into `rule` (#222); "delete" removes the rule `ruleId`;
   * "remove_member" takes `member` out of the group `rule.group`.
   */
  kind: "rule" | "change" | "delete" | "remove_member";
  /** For a change or a delete, the rule it changes or removes. */
  ruleId?: string;
  /** For a change, the rule as it was when the change was planned. */
  before?: StoredRule;
  /** For a change: a filter Sifter adopted, so never deletes, goes on doing what the earlier version did. */
  earlierFilterStays?: true;
  /** For a remove_member, the sender taken out. */
  member?: GroupMember;
  status: ChangeStatus;
  /** Incremented by every revision; apply refuses a change revised since it was shown. */
  version: number;
  rule: RuleInput;
  enforcement: Enforcement;
  filters: PlannedFilter[];
  processInbox: boolean;
  /** The message whose headers were the sender evidence, kept for revisions. */
  evidenceMessageId?: string;
  preview: Preview;
  /** When the rule doesn't match the email it was made from: the conditions that email misses, or none that can be named (#204). */
  missesRepliedTo?: Array<keyof Criteria>;
  /** The subject words Sifter looks for in the whole email instead, because the replied-to email's subject doesn't have them (#204). */
  movedFromSubject?: string;
  /** Recipients Sifter left out of the rule because they only repeated its sender (#205). */
  droppedTo?: string[];
  /** The owner asked for more than this sender, such as its domain, so a later mention of "this sender" doesn't narrow the rule (#208). */
  beyondSender?: true;
  /** Little but a header Gmail matches narrows the rule, so it always gets a preview (decision 113). */
  reliesOnHeader?: true;
  /** Words the owner's command has in quotes that the rule uses nowhere (#205). */
  unusedWords?: string[];
  channel: CallerContext["channel"];
  createdAt: number;
  expiresAt: number;
  /** For a rule that forwards to an address Gmail hasn't accepted, when it was planned: not on the mailbox's list, or not confirmed yet. */
  forwarding?: "missing" | "unconfirmed";
  /** When the owner said yes to a rule whose forwarding address still has to confirm; the change stays pending until it has. */
  waitingSince?: number;
  /** What applying did, once the change is applied. */
  result?: ApplyResult;
  /** Kept while the change is being applied, and after a rollback that couldn't delete everything. */
  progress?: ApplyProgress;
}

export interface ApplyProgress {
  /** The attempt holding the change while it is applying. */
  attemptId?: string;
  /** Until when that attempt holds it; after this another attempt may take over. */
  leaseUntil?: number;
  /** Filters Sifter itself created for this change, so a retry never takes them for hand-made ones. */
  createdFilterIds: string[];
  /** See ApplyResult.neverForwarded. */
  neverForwarded?: true;
  /** Recording the rule has started, so no attempt may roll the change back, only finish it. */
  commitStarted?: boolean;
  /** The rules that recording replaces, as they were when it started: for a remove_member those that named the sender, for a change, its undo or a delete the one rule. */
  affectedRules?: StoredRule[];
}

export interface ApplyResult {
  /** The filters enforcing the change: the rule's own, or the group's after its rebuild. */
  filterIds: string[];
  /** Filters that existed before and were adopted rather than created. */
  adoptedFilterIds: string[];
  /** Inbox messages the actions were applied to. */
  processed: number;
  /** The group the rule joined as a sender, when it did. */
  group?: string;
  /** The change's earlier version had a forwarding address only in the rules Sheet, with no filter that forwards, so undo starts none. */
  neverForwarded?: true;
  /** The rules a remove_member, a change or a delete replaced, as they were, so undo can put them back. */
  affectedRules?: StoredRule[];
}

/** The request can't be planned as given; the message says why, for the person. */
export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanError";
  }
}

/** The rule would match on the owner's own address alone, which would catch their own mail. */
export class OwnAddressError extends PlanError {
  constructor() {
    super("A rule can't match on your own address alone, since that would catch your own mail. Add the newsletter's name or list ID.");
    this.name = "OwnAddressError";
  }
}

/** An import plan that can't be applied any more (expired, undone or no longer kept), so a new plan is needed. */
export class ImportPlanOverError extends PlanError {
  constructor(message: string) {
    super(message);
    this.name = "ImportPlanOverError";
  }
}

/** The owner's yes was taken, but the forwarding address still has to confirm; the change stays pending and waits (decision 82). */
export class ForwardingWaitError extends Error {
  constructor(
    readonly address: string,
    /** Gmail emailed the address its link just now, rather than earlier. */
    readonly emailed: boolean,
  ) {
    super(`${address} hasn't confirmed yet that it accepts forwarded mail.`);
    this.name = "ForwardingWaitError";
  }
}

/** Planning an import ran out of time; what it did is kept, so calling it again goes on from there. */
export class ImportUnfinishedError extends Error {
  constructor(progress: string) {
    super(`Planning the import ran out of time ${progress}; the next run goes on from there.`);
    this.name = "ImportUnfinishedError";
  }
}

/** Only an applied change can be undone. */
export class ChangeNotAppliedError extends Error {
  constructor(id: string, why: string) {
    super(`Change ${id} ${why}, so there is nothing to undo.`);
    this.name = "ChangeNotAppliedError";
  }
}

/** Another attempt is applying the change right now; try again later. */
export class ChangeBusyError extends Error {
  constructor(id: string) {
    super(`Change ${id} is being applied or undone by another attempt.`);
    this.name = "ChangeBusyError";
  }
}

/** The change doesn't exist, has expired, or is no longer pending. */
export class ChangeNotPendingError extends Error {
  constructor(id: string, reason: string) {
    super(`Change ${id} ${reason}.`);
    this.name = "ChangeNotPendingError";
  }
}
