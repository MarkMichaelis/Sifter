import type { AnalysisFinding, AnalyzedRule } from "./filterAnalysis.js";
import { splitGroup } from "./groupSplitting.js";
import { groupMembersLength, type Actions, type GroupMember } from "./rules.js";

/** A rule as the plan sees it: what analysis needs, plus its name and filters. */
export interface PlanRule extends AnalyzedRule {
  name: string;
  filterIds: readonly string[];
}

/** A group a merge item creates in place of the rules it removes. */
export interface PlannedGroup {
  name: string;
  actions: Actions;
  members: GroupMember[];
}

/** One numbered item of the plan, which you approve or reject on its own. */
export interface ConsolidationItem {
  number: number;
  kind: AnalysisFinding["kind"];
  /** The rules (and so their filters) the item removes when approved. */
  remove: string[];
  /** Rules named for context: the duplicate kept, the broader rule, or every rule in a conflict. */
  related: string[];
  /** A conflict is yours to settle by command; approving the plan leaves it as it is. */
  approvable: boolean;
  /** For a conflict, what clashes. */
  reason?: string;
  /** For a merge, the group that replaces the removed rules. */
  group?: PlannedGroup;
}

export interface ConsolidationPlan {
  /** Gmail filters the rules have now. */
  before: number;
  /** Gmail filters they would have with every approvable item applied. */
  after: number;
  items: ConsolidationItem[];
  /** Merges found but left out, because the plan would be too large to keep with them; missing when there are none. */
  mergesLeftOut?: number;
}

/**
 * Turns analysis findings into a numbered plan (spec: Importing and
 * consolidating existing filters, step 4). Removals come first, then merges,
 * then conflicts, which are listed for you to settle and never applied by
 * approving the plan. A merge becomes a new group, named for its actions and
 * unique among `groupNames`, or several when one can't hold all the senders; a
 * rule whose senders include a bare word stays out of it, since a group matches
 * a domain as `@domain`, which is narrower, and a merge left with fewer than
 * two rules is dropped.
 */
export function buildConsolidationPlan(
  rules: readonly PlanRule[],
  findings: readonly AnalysisFinding[],
  groupNames: readonly string[],
  /** The account's other Gmail filters (unmanaged, Sifter's own), which the plan leaves alone but counts. */
  otherFilters = 0,
  options: {
    /** The longest member list (as stored, see groupMembersLength) the rule store can hold for one group. */
    maxGroupMembersLength?: number;
    /** The most merge items the plan may hold; it counts the rest in `mergesLeftOut`. */
    maxMerges?: number;
  } = {},
): ConsolidationPlan {
  const byId = new Map(rules.map((r) => [r.id, r]));
  const taken = new Set(groupNames.map((n) => n.toLowerCase()));
  const items: Omit<ConsolidationItem, "number">[] = [];
  const { maxGroupMembersLength, maxMerges = Infinity } = options;
  let merges = 0;
  const order: Record<AnalysisFinding["kind"], number> = { unused: 0, duplicate: 1, covered: 2, merge: 3, conflict: 4 };

  const known = (ids: readonly string[]) => ids.every((id) => byId.has(id));
  for (const finding of [...findings].sort((a, b) => order[a.kind] - order[b.kind])) {
    // A finding about a rule that has gone since analysis is dropped rather than guessed at.
    const ids = finding.kind === "unused" ? [finding.ruleId] : finding.kind === "duplicate" ? [finding.keep, ...finding.remove] : finding.kind === "covered" ? [finding.remove, finding.by] : finding.kind === "conflict" ? finding.ruleIds : [];
    if (!known(ids)) continue;
    switch (finding.kind) {
      case "unused":
        items.push({ kind: "unused", remove: [finding.ruleId], related: [], approvable: true });
        break;
      case "duplicate":
        items.push({ kind: "duplicate", remove: [...finding.remove], related: [finding.keep], approvable: true });
        break;
      case "covered":
        items.push({ kind: "covered", remove: [finding.remove], related: [finding.by], approvable: true });
        break;
      case "conflict":
        items.push({ kind: "conflict", remove: [], related: [...finding.ruleIds], approvable: false, reason: finding.reason });
        break;
      case "merge": {
        const merged = finding.ruleIds.filter((id) => {
          const from = byId.get(id)?.criteria.from;
          return from?.length && from.every((s) => groupSender(s) !== undefined);
        });
        if (merged.length < 2) break;
        for (const { ruleIds, members } of groupsOf(merged.map((id) => byId.get(id)!), maxGroupMembersLength)) {
          if (ruleIds.length < 2) continue;
          const name = uniqueName(`Imported: ${summarize(finding.actions)}`, taken);
          const group: PlannedGroup = { name, actions: finding.actions, members };
          const count = groupFilterCount(group);
          // A merge must leave fewer filters, and a sender too long for one filter can't go in a group.
          if (count === undefined || count >= new Set(ruleIds.flatMap((id) => byId.get(id)!.filterIds)).size) continue;
          if (++merges > maxMerges) continue;
          taken.add(name.toLowerCase());
          items.push({ kind: "merge", remove: ruleIds, related: [], approvable: true, group });
        }
        break;
      }
    }
  }

  const before = new Set(rules.flatMap((r) => r.filterIds)).size + otherFilters;
  const removed = new Set(items.flatMap((i) => i.remove.flatMap((id) => byId.get(id)?.filterIds ?? [])));
  // Groups with many senders in common can need the very same filter, which Gmail keeps once.
  const added = new Set(items.flatMap((i) => (i.group ? groupFilters(i.group) : [])));
  return {
    before,
    after: before - removed.size + added.size,
    items: items.map((item, i) => ({ number: i + 1, ...item })),
    ...(merges > maxMerges ? { mergesLeftOut: merges - maxMerges } : {}),
  };
}

/**
 * Rules to merge, shared out over as many groups as the rule store needs:
 * each rule, in order, joins the first group its senders still fit in.
 * A rule's senders all go in one group, since the group replaces the rule. A
 * rule too big for a group by itself is left out.
 */
function groupsOf(rules: readonly PlanRule[], maxLength = Infinity): Array<{ ruleIds: string[]; members: GroupMember[] }> {
  const members = (senders: ReadonlySet<string>) => [...senders].sort().map((s) => groupSender(s)!);
  const groups: Array<{ ruleIds: string[]; senders: Set<string>; length: number }> = [];
  for (const rule of rules) {
    const own = new Set(rule.criteria.from!.map((s) => s.toLowerCase()));
    if (groupMembersLength(members(own)) > maxLength) continue;
    // As JSON lists, `[…]` and `[…]` join into one list with a comma for one pair of brackets: one character less.
    const lengthWith = (group: (typeof groups)[number]) => {
      const added = [...own].filter((s) => !group.senders.has(s));
      return group.length + (added.length ? groupMembersLength(members(new Set(added))) - 1 : 0);
    };
    const group = groups.find((g) => lengthWith(g) <= maxLength);
    if (group) {
      group.length = lengthWith(group);
      group.ruleIds.push(rule.id);
      for (const s of own) group.senders.add(s);
    } else groups.push({ ruleIds: [rule.id], senders: own, length: groupMembersLength(members(own)) });
  }
  return groups.map(({ ruleIds, senders }) => ({ ruleIds, members: members(senders) }));
}

/** The Gmail filters a group needs, each as a key: one per criteria chunk and label, as a filter adds one label. Throws when a sender is too long for any filter. */
function groupFilters(group: PlannedGroup): string[] {
  const labels = group.actions.addLabels?.length ? group.actions.addLabels : [undefined];
  return splitGroup(group).flatMap((criteria) => labels.map((label) => JSON.stringify([criteria, { ...group.actions, addLabels: label }])));
}

/** How many Gmail filters a group needs; undefined when a sender is too long for any filter. */
function groupFilterCount(group: PlannedGroup): number | undefined {
  try {
    return groupFilters(group).length;
  } catch {
    return undefined;
  }
}

/**
 * A sender as a group member, in the form groups store it (`@domain` for a
 * whole domain); undefined for anything a group would match differently: a
 * bare word (a group matches a domain as `@domain`, which is narrower) or a
 * token that isn't one address or one `@domain`.
 */
function groupSender(sender: string): GroupMember | undefined {
  const s = sender.toLowerCase();
  if (/^@[^@\s]+$/.test(s)) return { kind: "domain", value: s };
  if (/^[^@\s]+@[^@\s]+$/.test(s)) return { kind: "address", value: s };
  return undefined;
}

function summarize(actions: Actions): string {
  const parts: string[] = [];
  for (const label of actions.addLabels ?? []) parts.push(`label ${label}`);
  if (actions.skipInbox) parts.push("skip inbox");
  if (actions.markRead) parts.push("mark read");
  if (actions.star) parts.push("star");
  if (actions.neverSpam) parts.push("never spam");
  if (actions.markNotImportant) parts.push("not important");
  if (actions.trash) parts.push("move to Trash");
  const text = [...parts.join(", ")];
  return text.length > 80 ? `${text.slice(0, 79).join("")}…` : text.join("");
}

function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
}
