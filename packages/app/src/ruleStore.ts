import { groupMembersLength, type Actions, type Criteria, type ExistingFilter, type Group, type RewriteDefinition, type Rule } from "@sifter/core";

/** A rule as Sifter keeps it: the rule plus the Gmail filters it produced. */
export interface StoredRule extends Rule {
  /** Every Gmail filter that enforces this rule (none for a plain group member; the group holds those). */
  filterIds: string[];
  /** Filters among `filterIds` that already existed, identical, before Sifter applied the rule; never deleted by Sifter. */
  adoptedFilterIds: string[];
  /** The change that created or last changed the rule. */
  changeId: string;
}

/** A group as Sifter keeps it: its senders, actions and the filters compiled from them. */
export interface StoredGroup extends Group {
  filterIds: string[];
  adoptedFilterIds: string[];
  /** Old filters a rebuild couldn't delete; the next rebuild deletes them. */
  staleFilterIds: string[];
}

/** A rewrite rule as the Sheet shows it (spec: Rewrite rules). It runs only while it is what the owner approved, which is kept elsewhere. */
export interface StoredRewrite {
  id: string;
  name: string;
  /** The rewriter that does the work, such as "zillow-listings", or a name of its own for a personal rule. */
  rewriter: string;
  /** The domains whose signed mail it may change. */
  senderDomains: string[];
  changeId: string;
  /** What a personal rule does; missing from one whose stored definition is gone or was changed into something else. */
  definition?: RewriteDefinition;
}

/** One row of the log: a rule created, changed or removed by a change. */
export interface LogEntry {
  time: number;
  changeId: string;
  action: "created" | "changed" | "removed";
  ruleId: string;
  name: string;
  group?: string;
  criteria: Criteria;
  actions: Actions;
  filterIds: string[];
}

/** An existing filter Sifter leaves alone, and why (spec: Importing and consolidating existing filters, step 6). */
export interface UnmanagedFilter {
  filterId: string;
  reason: string;
  filter: ExistingFilter;
}

/**
 * What happened to one new email that should have been forwarded or notified
 * about (spec: The Status tab), for the owner to read. Never a code, a subject
 * or any other text of the email.
 */
export interface StatusRow {
  /** The message and the kind of row, so recording it again replaces the row. */
  id: string;
  /** When the email was received. */
  received: number;
  from: string;
  /** What should have happened, such as "Phone notification". */
  what: string;
  /** The rules that asked for it, or "Verification code". */
  rule: string;
  /** What Sifter knows of it, in plain words. */
  status: string;
  /** Opens the email in Gmail. */
  link?: string;
}

/** The status of a notification Pushover took. A later try of the same email never replaces it: the first one went out. */
export const NOTIFICATION_TAKEN = "Pushover took the notification.";

/** Finds out and records status rows. */
export type StatusWork = (put: (row: StatusRow) => Promise<void>) => Promise<void>;

/**
 * Takes work to run once everything else for the message is done, so that
 * recording never delays a notification. Best effort: it never throws, and a
 * failure is only logged.
 */
export type StatusLog = (work: StatusWork) => void;

/** Rules, groups and the log, per account. A Google Sheet per account in production (`@sifter/sheets`). */
export interface RuleStore {
  /**
   * The longest member list one group can have, as `groupMembersLength`
   * measures it, or undefined for no limit. Planning refuses a group that
   * would pass it, so recording an apply never fails on it after Gmail changed.
   */
  readonly maxGroupMembersLength?: number;
  getRule(account: string, id: string): Promise<StoredRule | undefined>;
  putRule(account: string, rule: StoredRule): Promise<void>;
  /** As putRule for each rule, in as few calls as the store allows. The IDs must differ. */
  putRules(account: string, rules: readonly StoredRule[]): Promise<void>;
  /** Removes a rule's record; removing one that isn't there does nothing. */
  deleteRule(account: string, id: string): Promise<void>;
  /** Every rule of the account. */
  listRules(account: string): Promise<StoredRule[]>;
  /** Every group of the account. */
  listGroups(account: string): Promise<StoredGroup[]>;
  getGroup(account: string, name: string): Promise<StoredGroup | undefined>;
  putGroup(account: string, group: StoredGroup): Promise<void>;
  /** Removes a group's record, by name in any case; removing one that isn't there does nothing. */
  deleteGroup(account: string, name: string): Promise<void>;
  /** Adds a log row, once per change and action: logging the same again adds nothing. */
  logChange(account: string, entry: LogEntry): Promise<void>;
  /** As logChange for each entry, in as few calls as the store allows. */
  logChanges(account: string, entries: readonly LogEntry[]): Promise<void>;
  /** The log, oldest first. */
  readLog(account: string): Promise<LogEntry[]>;
  /** Records a filter Sifter leaves alone; recording the same filter again replaces it. */
  putUnmanaged(account: string, entry: UnmanagedFilter): Promise<void>;
  /** As putUnmanaged for each filter, in as few calls as the store allows. The filter IDs must differ. */
  putAllUnmanaged(account: string, entries: readonly UnmanagedFilter[]): Promise<void>;
  /** Every filter Sifter leaves alone. */
  listUnmanaged(account: string): Promise<UnmanagedFilter[]>;
  /** Every rewrite rule of the account. */
  listRewrites(account: string): Promise<StoredRewrite[]>;
  /** Records a rewrite rule, in place of one with its ID. */
  putRewrite(account: string, rule: StoredRewrite): Promise<void>;
  /** Removes a rewrite rule's record; removing one that isn't there does nothing. */
  deleteRewrite(account: string, id: string): Promise<void>;
  /** Records what happened to an email; recording the same ID again replaces its row, unless that says NOTIFICATION_TAKEN. */
  putStatus(account: string, row: StatusRow): Promise<void>;
}

export class InMemoryRuleStore implements RuleStore {
  maxGroupMembersLength?: number;
  private readonly rules = new Map<string, StoredRule>();
  private readonly groups = new Map<string, StoredGroup>();
  private readonly log = new Map<string, LogEntry[]>();
  private readonly unmanaged = new Map<string, UnmanagedFilter>();
  private readonly statuses = new Map<string, StatusRow>();
  private readonly rewrites = new Map<string, StoredRewrite>();

  /** `maxGroupMembersLength` stands in for a real store's limit in tests. */
  constructor(options: { maxGroupMembersLength?: number } = {}) {
    if (options.maxGroupMembersLength !== undefined) this.maxGroupMembersLength = options.maxGroupMembersLength;
  }

  async putUnmanaged(account: string, entry: UnmanagedFilter): Promise<void> {
    this.unmanaged.set(key(account, entry.filterId), structuredClone(entry));
  }

  async putAllUnmanaged(account: string, entries: readonly UnmanagedFilter[]): Promise<void> {
    for (const entry of entries) await this.putUnmanaged(account, entry);
  }

  async listUnmanaged(account: string): Promise<UnmanagedFilter[]> {
    return [...this.unmanaged.entries()].filter(([k]) => k.startsWith(key(account, ""))).map(([, u]) => structuredClone(u));
  }

  async listRewrites(account: string): Promise<StoredRewrite[]> {
    return [...this.rewrites.entries()].filter(([k]) => k.startsWith(key(account, ""))).map(([, r]) => structuredClone(r));
  }

  async putRewrite(account: string, rule: StoredRewrite): Promise<void> {
    this.rewrites.set(key(account, rule.id), structuredClone(rule));
  }

  async deleteRewrite(account: string, id: string): Promise<void> {
    this.rewrites.delete(key(account, id));
  }

  async putStatus(account: string, row: StatusRow): Promise<void> {
    if (this.statuses.get(key(account, row.id))?.status === NOTIFICATION_TAKEN) return;
    this.statuses.set(key(account, row.id), structuredClone(row));
  }

  /** The status rows, for tests; in production only the owner reads them. */
  listStatus(account: string): StatusRow[] {
    return [...this.statuses.entries()].filter(([k]) => k.startsWith(key(account, ""))).map(([, r]) => structuredClone(r));
  }

  async logChange(account: string, entry: LogEntry): Promise<void> {
    const entries = this.log.get(account.toLowerCase()) ?? [];
    if (entries.some((e) => e.changeId === entry.changeId && e.action === entry.action)) return;
    this.log.set(account.toLowerCase(), [...entries, structuredClone(entry)]);
  }

  async logChanges(account: string, entries: readonly LogEntry[]): Promise<void> {
    for (const entry of entries) await this.logChange(account, entry);
  }

  async readLog(account: string): Promise<LogEntry[]> {
    return structuredClone(this.log.get(account.toLowerCase()) ?? []);
  }

  async getRule(account: string, id: string): Promise<StoredRule | undefined> {
    const rule = this.rules.get(key(account, id));
    return rule && structuredClone(rule);
  }

  async putRule(account: string, rule: StoredRule): Promise<void> {
    this.rules.set(key(account, rule.id), structuredClone(rule));
  }

  async putRules(account: string, rules: readonly StoredRule[]): Promise<void> {
    for (const rule of rules) await this.putRule(account, rule);
  }

  async deleteRule(account: string, id: string): Promise<void> {
    this.rules.delete(key(account, id));
  }

  async listRules(account: string): Promise<StoredRule[]> {
    return [...this.rules.entries()].filter(([k]) => k.startsWith(key(account, ""))).map(([, r]) => structuredClone(r));
  }

  async listGroups(account: string): Promise<StoredGroup[]> {
    return [...this.groups.entries()].filter(([k]) => k.startsWith(key(account, ""))).map(([, g]) => structuredClone(g));
  }

  async getGroup(account: string, name: string): Promise<StoredGroup | undefined> {
    const group = this.groups.get(key(account, name.toLowerCase()));
    return group && structuredClone(group);
  }

  async putGroup(account: string, group: StoredGroup): Promise<void> {
    // Refused as the rule spreadsheet would, so a path that skipped the planning check fails its tests.
    if (this.maxGroupMembersLength !== undefined && groupMembersLength(group.members) > this.maxGroupMembersLength) {
      throw new Error(`The group "${group.name}" is too long for the rule store.`);
    }
    this.groups.set(key(account, group.name.toLowerCase()), structuredClone(group));
  }

  async deleteGroup(account: string, name: string): Promise<void> {
    this.groups.delete(key(account, name.toLowerCase()));
  }
}

function key(account: string, id: string): string {
  return `${account.toLowerCase()}\u0000${id}`;
}
