import type { AnalysisFinding, AnalyzedRule } from "./filterAnalysis.js";
import { splitGroup } from "./groupSplitting.js";
import type { Actions, GroupMember } from "./rules.js";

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
}

/**
 * Turns analysis findings into a numbered plan (spec: Importing and
 * consolidating existing filters, step 4). Removals come first, then merges,
 * then conflicts, which are listed for you to settle and never applied by
 * approving the plan. A merge becomes a new group, named for its actions and
 * unique among `groupNames`; a rule whose senders include a bare word stays
 * out of it, since a group matches a domain as `@domain`, which is narrower,
 * and a merge left with fewer than two rules is dropped.
 */
export function buildConsolidationPlan(rules: readonly PlanRule[], findings: readonly AnalysisFinding[], groupNames: readonly string[]): ConsolidationPlan {
  const byId = new Map(rules.map((r) => [r.id, r]));
  const taken = new Set(groupNames.map((n) => n.toLowerCase()));
  const items: Omit<ConsolidationItem, "number">[] = [];
  const order: Record<AnalysisFinding["kind"], number> = { unused: 0, duplicate: 1, covered: 2, merge: 3, conflict: 4 };

  for (const finding of [...findings].sort((a, b) => order[a.kind] - order[b.kind])) {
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
        const merged = finding.ruleIds.filter((id) => (byId.get(id)?.criteria.from ?? []).every((s) => s.includes("@")));
        if (merged.length < 2) break;
        const senders = [...new Set(merged.flatMap((id) => byId.get(id)!.criteria.from!.map((s) => s.toLowerCase())))].sort();
        const members: GroupMember[] = senders.map((s) => (s.startsWith("@") ? { kind: "domain", value: s.slice(1) } : { kind: "address", value: s }));
        const name = uniqueName(`Imported: ${summarize(finding.actions)}`, taken);
        taken.add(name.toLowerCase());
        items.push({ kind: "merge", remove: merged, related: [], approvable: true, group: { name, actions: finding.actions, members } });
        break;
      }
    }
  }

  const before = new Set(rules.flatMap((r) => r.filterIds)).size;
  const removed = new Set(items.flatMap((i) => i.remove.flatMap((id) => byId.get(id)?.filterIds ?? [])));
  const added = items.reduce((sum, i) => sum + (i.group ? groupFilterCount(i.group) : 0), 0);
  return { before, after: before - removed.size + added, items: items.map((item, i) => ({ number: i + 1, ...item })) };
}

/** Gmail filters a group needs: one per criteria chunk and label, as a filter adds one label. */
function groupFilterCount(group: PlannedGroup): number {
  return splitGroup(group).length * Math.max(1, group.actions.addLabels?.length ?? 0);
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
  const text = parts.join(", ");
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
}
