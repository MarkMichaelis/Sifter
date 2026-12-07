import type { Actions, Criteria } from "./rules.js";

/** A rule as analysis sees it: its ID, what it matches and what it does. */
export interface AnalyzedRule {
  id: string;
  criteria: Criteria;
  actions: Actions;
}

/** One item of a consolidation plan (spec: Importing and consolidating existing filters, step 3). */
export type AnalysisFinding =
  /** Rules with the same criteria and actions as `keep`. */
  | { kind: "duplicate"; keep: string; remove: string[] }
  /** Every message `remove` matches is matched by `by`, which already does all `remove` does. */
  | { kind: "covered"; remove: string; by: string }
  /** A rule that matched no mail in the period searched. */
  | { kind: "unused"; ruleId: string }
  /** One rule moves to Trash mail that the other keeps; you decide which wins. */
  | { kind: "conflict"; ruleIds: [string, string]; reason: string }
  /** Sender-only rules with the same actions, which one rule can hold. */
  | { kind: "merge"; ruleIds: string[]; actions: Actions; senders: string[] };

/**
 * Finds what can be consolidated in a set of rules: exact duplicates, rules
 * covered by a broader one that already does everything they do, unused
 * rules (`unused`, found by searching mail), conflicts where one rule trashes
 * mail another keeps, and sender-only rules with the same actions that can be
 * merged. Each rule appears in at most one finding, in that order, so a rule
 * removed as a duplicate isn't also merged. Coverage is decided
 * conservatively: when it can't be shown from the criteria, there is no
 * finding, so nothing is proposed for removal on a guess.
 */
export function analyzeRules(rules: readonly AnalyzedRule[], unused: ReadonlySet<string>): AnalysisFinding[] {
  const findings: AnalysisFinding[] = [];
  const settled = new Set<string>();
  const live = () => rules.filter((r) => !settled.has(r.id));

  for (const rule of rules) {
    if (settled.has(rule.id)) continue;
    const same = live().filter((other) => other.id !== rule.id && sameCriteria(rule.criteria, other.criteria) && sameActions(rule.actions, other.actions));
    if (!same.length) continue;
    findings.push({ kind: "duplicate", keep: rule.id, remove: same.map((r) => r.id) });
    for (const r of same) settled.add(r.id);
  }

  for (const rule of rules) {
    if (settled.has(rule.id)) continue;
    const by = live().find((other) => other.id !== rule.id && covers(other.criteria, rule.criteria) && actionsWithin(rule.actions, other.actions));
    if (!by) continue;
    findings.push({ kind: "covered", remove: rule.id, by: by.id });
    settled.add(rule.id);
  }

  for (const rule of live()) {
    if (!unused.has(rule.id)) continue;
    findings.push({ kind: "unused", ruleId: rule.id });
    settled.add(rule.id);
  }

  const remaining = live();
  for (const [i, a] of remaining.entries()) {
    for (const b of remaining.slice(i + 1)) {
      if (!covers(a.criteria, b.criteria) && !covers(b.criteria, a.criteria)) continue;
      if (Boolean(a.actions.trash) === Boolean(b.actions.trash)) continue;
      if (actionsWithin(a.actions, b.actions) || actionsWithin(b.actions, a.actions)) continue;
      const [trasher, keeper] = a.actions.trash ? [a, b] : [b, a];
      findings.push({ kind: "conflict", ruleIds: [a.id, b.id], reason: `${trasher.id} moves to Trash mail that ${keeper.id} keeps.` });
      settled.add(a.id);
      settled.add(b.id);
    }
  }

  const bySignature = new Map<string, AnalyzedRule[]>();
  for (const rule of live()) {
    if (Object.keys(rule.criteria).some((k) => k !== "from")) continue;
    const signature = actionsKey(rule.actions);
    bySignature.set(signature, [...(bySignature.get(signature) ?? []), rule]);
  }
  for (const group of bySignature.values()) {
    if (group.length < 2) continue;
    const senders = [...new Set(group.flatMap((r) => (r.criteria.from ?? []).map((s) => s.toLowerCase())))].sort();
    findings.push({ kind: "merge", ruleIds: group.map((r) => r.id), actions: group[0]!.actions, senders });
  }
  return findings;
}

/**
 * Whether every message `narrow` matches is also matched by `broad`, as far
 * as the criteria alone show. `broad` may have fewer criteria; each one it
 * has must be in `narrow` too. A From or To address is covered by the same
 * address or by its exact domain (`@d` or `d`); every other criterion must be
 * equal. A subdomain, or anything that would need Gmail's search to decide,
 * counts as not covered.
 */
export function covers(broad: Criteria, narrow: Criteria): boolean {
  for (const [key, value] of Object.entries(broad) as [keyof Criteria, unknown][]) {
    if (value === undefined) continue;
    const other = narrow[key];
    if (other === undefined) return false;
    if (key === "from" || key === "to") {
      if (!(other as string[]).every((n) => (value as string[]).some((b) => addressCovers(b, n)))) return false;
    } else if (canonical(value) !== canonical(other)) {
      return false;
    }
  }
  return true;
}

function addressCovers(broad: string, narrow: string): boolean {
  const b = broad.toLowerCase();
  const n = narrow.toLowerCase();
  if (b === n) return true;
  if (b.includes("@") && !b.startsWith("@")) return false;
  const domain = b.replace(/^@/, "");
  const narrowDomain = n.includes("@") ? n.slice(n.lastIndexOf("@") + 1) : n;
  return narrowDomain === domain;
}

function sameCriteria(a: Criteria, b: Criteria): boolean {
  return criteriaKey(a) === criteriaKey(b);
}

function criteriaKey(c: Criteria): string {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(c)) {
    if (value === undefined) continue;
    normalized[key] = Array.isArray(value) ? [...new Set(value.map((v: string) => v.toLowerCase()))].sort() : value;
  }
  return canonical(normalized);
}

function sameActions(a: Actions, b: Actions): boolean {
  return actionsKey(a) === actionsKey(b);
}

function actionsKey(a: Actions): string {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(a)) {
    if (value === undefined || value === false) continue;
    normalized[key] = key === "addLabels" ? [...new Set((value as string[]).map((l) => l.toLowerCase()))].sort() : value;
  }
  return canonical(normalized);
}

/** Whether `b` already does everything `a` does. */
function actionsWithin(a: Actions, b: Actions): boolean {
  for (const [key, value] of Object.entries(a)) {
    if (value === undefined || value === false) continue;
    if (key === "addLabels") {
      const labels = new Set((b.addLabels ?? []).map((l) => l.toLowerCase()));
      if (!(value as string[]).every((l) => labels.has(l.toLowerCase()))) return false;
    } else if ((b as Record<string, unknown>)[key] !== true) {
      return false;
    }
  }
  return true;
}

/** JSON with sorted keys, so equal values compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
