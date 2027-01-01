import type { ExistingFilter } from "./filterBackup.js";
import { toGmailSearchQuery } from "./gmailQuery.js";
import { Actions, Criteria, SearchText } from "./rules.js";

/** A rule taken over from an existing filter, before Sifter gives it an ID. */
export interface ImportedRule {
  name: string;
  criteria: Criteria;
  actions: Actions;
}

const TOKEN = /^[^\s"(){}-][^\s"(){}]*$/;
const KNOWN_CRITERIA = new Set(["from", "to", "subject", "query", "negatedQuery", "hasAttachment", "excludeChats", "size", "sizeComparison"]);

/**
 * Turns an existing Gmail filter into a rule that matches and does the same
 * (spec: Importing and consolidating existing filters, step 2), or says why
 * Sifter can't manage it. Senders and recipients that are a plain list
 * (`a OR b`, `{a b}`) stay lists; anything else in From or To is kept as
 * Gmail search words (`from:(…)`), which match the same mail. Forwarding,
 * marking important, applying a category, a label that no longer exists,
 * removing a user label, and anything the rule schema can't hold are left
 * alone, with the reason.
 */
export function importFilter(filter: ExistingFilter): { rule: ImportedRule } | { reason: string } {
  if (filter.forward) return { reason: "It forwards mail, which Sifter never changes." };

  const actions: Record<string, unknown> = {};
  const labels: string[] = [];
  for (const label of filter.addLabels) {
    if (label.name && label.name !== label.name.trim()) return { reason: `It adds the label "${label.name}", whose name starts or ends with spaces, which a rule can't keep.` };
    if (label.name) labels.push(label.name);
    else if (label.id === "STARRED") actions.star = true;
    else if (label.id === "TRASH") actions.trash = true;
    else if (label.id === "IMPORTANT") return { reason: "It marks mail important, which a Sifter rule can't do." };
    else if (label.id.startsWith("CATEGORY_")) return { reason: "It puts mail in an inbox category, which a Sifter rule can't do." };
    else if (/^Label_/i.test(label.id)) return { reason: `It adds a label that no longer exists (${label.id}).` };
    else return { reason: `It adds the system label ${label.id}, which a Sifter rule can't do.` };
  }
  if (labels.length) actions.addLabels = labels;
  for (const label of filter.removeLabels) {
    if (label.name) return { reason: `It removes the label ${label.name}, which a Sifter rule can't do.` };
    const action = { INBOX: "skipInbox", UNREAD: "markRead", SPAM: "neverSpam", IMPORTANT: "markNotImportant" }[label.id];
    if (!action && /^Label_/i.test(label.id)) return { reason: `It removes a label that no longer exists (${label.id}).` };
    if (!action) return { reason: `It removes the system label ${label.id}, which a Sifter rule can't do.` };
    actions[action] = true;
  }
  const parsedActions = Actions.safeParse(actions);
  if (!parsedActions.success) return { reason: `Its actions can't be held by a rule: ${parsedActions.error.issues.map((i) => i.message).join("; ")}` };

  const c = filter.criteria;
  const unknown = Object.keys(c).filter((key) => !KNOWN_CRITERIA.has(key) && (c as Record<string, unknown>)[key] !== undefined);
  if (unknown.length) return { reason: `Its criteria include ${unknown.join(", ")}, which a rule can't hold.` };
  if (c.size !== undefined && c.sizeComparison !== "larger" && c.sizeComparison !== "smaller") {
    return { reason: "Its size criterion has no larger or smaller comparison, which a rule can't hold." };
  }
  // Each piece must stand on its own: wrapped and joined, an unbalanced one could pair up with another and change meaning.
  for (const [field, value] of [["From", c.from], ["To", c.to], ["search", c.query], ["does-not-have search", c.negatedQuery], ["subject", c.subject]] as const) {
    if (!value) continue;
    const checked = SearchText.safeParse(value);
    const isList = (field === "From" || field === "To") && senderList(value) !== undefined;
    if (!checked.success && !isList) return { reason: `Its ${field} can't be held by a rule: ${checked.error.issues.map((i) => i.message).join("; ")}` };
  }
  const criteria: Record<string, unknown> = {};
  const words: string[] = [];
  for (const [field, value] of [["from", c.from], ["to", c.to]] as const) {
    if (!value) continue;
    const list = senderList(value);
    if (list) criteria[field] = list;
    else words.push(`${field}:(${value})`);
  }
  if (c.subject) criteria.subjectWords = c.subject;
  if (c.query) words.push(words.length ? `(${c.query})` : c.query);
  if (words.length) criteria.hasWords = words.join(" ");
  if (c.negatedQuery) criteria.doesNotHave = c.negatedQuery;
  if (c.hasAttachment !== undefined) criteria.hasAttachment = c.hasAttachment;
  if (c.excludeChats !== undefined) criteria.excludeChats = c.excludeChats;
  if (c.size !== undefined && c.sizeComparison === "larger") criteria.largerThanBytes = c.size;
  if (c.size !== undefined && c.sizeComparison === "smaller") criteria.smallerThanBytes = c.size;
  const parsedCriteria = Criteria.safeParse(criteria);
  if (!parsedCriteria.success) return { reason: `Its criteria can't be held by a rule: ${parsedCriteria.error.issues.map((i) => i.message).join("; ")}` };

  const query = toGmailSearchQuery(parsedCriteria.data);
  const name = `Imported filter: ${query.length > 100 ? `${query.slice(0, 99)}…` : query}`;
  return { rule: { name, criteria: parsedCriteria.data, actions: parsedActions.data } };
}

/** `a`, `a OR b`, `(a OR b)` or `{a b}` as a list of single tokens; undefined for anything else. */
function senderList(value: string): string[] | undefined {
  const text = value.trim();
  const braces = /^\{([^{}]*)\}$/.exec(text);
  const parens = /^\(([^()]*)\)$/.exec(text);
  const parts = braces ? braces[1]!.trim().split(/\s+/) : (parens ? parens[1]! : text).trim().split(/\s+OR\s+/);
  return parts.length && parts.every((p) => TOKEN.test(p) && p !== "OR") ? parts : undefined;
}
