import type { Group, Rule } from "@sifter/core";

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

/** Rules and groups, per account. A Google Sheet per account in production (#27). */
export interface RuleStore {
  getRule(account: string, id: string): Promise<StoredRule | undefined>;
  putRule(account: string, rule: StoredRule): Promise<void>;
  getGroup(account: string, name: string): Promise<StoredGroup | undefined>;
  putGroup(account: string, group: StoredGroup): Promise<void>;
}

export class InMemoryRuleStore implements RuleStore {
  private readonly rules = new Map<string, StoredRule>();
  private readonly groups = new Map<string, StoredGroup>();

  async getRule(account: string, id: string): Promise<StoredRule | undefined> {
    const rule = this.rules.get(key(account, id));
    return rule && structuredClone(rule);
  }

  async putRule(account: string, rule: StoredRule): Promise<void> {
    this.rules.set(key(account, rule.id), structuredClone(rule));
  }

  async getGroup(account: string, name: string): Promise<StoredGroup | undefined> {
    const group = this.groups.get(key(account, name.toLowerCase()));
    return group && structuredClone(group);
  }

  async putGroup(account: string, group: StoredGroup): Promise<void> {
    this.groups.set(key(account, group.name.toLowerCase()), structuredClone(group));
  }
}

function key(account: string, id: string): string {
  return `${account.toLowerCase()}\u0000${id}`;
}
