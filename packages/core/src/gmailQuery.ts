import type { Actions, Criteria } from "./rules.js";

/** The criteria object of a Gmail API filter (users.settings.filters). */
export interface GmailFilterCriteria {
  from?: string;
  to?: string;
  subject?: string;
  query?: string;
  negatedQuery?: string;
  hasAttachment?: boolean;
  excludeChats?: boolean;
  size?: number;
  sizeComparison?: "larger" | "smaller";
}

/** The action object of a Gmail API filter. Sifter never sets `forward`. */
export interface GmailFilterAction {
  addLabelIds?: string[];
  removeLabelIds?: string[];
}

/**
 * Turns provider-neutral criteria into a Gmail API filter's criteria.
 * Operators Gmail has no dedicated field for (list:, deliveredto:, cc:,
 * filename:, category:, has:, header:) go into `query`.
 */
export function toGmailFilterCriteria(criteria: Criteria): GmailFilterCriteria {
  const result: GmailFilterCriteria = {};
  if (criteria.from) result.from = orList(criteria.from);
  if (criteria.to) result.to = orList(criteria.to);
  if (criteria.subjectWords) result.subject = criteria.subjectWords;
  if (criteria.hasAttachment !== undefined) result.hasAttachment = criteria.hasAttachment;
  if (criteria.excludeChats !== undefined) result.excludeChats = criteria.excludeChats;
  if (criteria.largerThanBytes) {
    result.size = criteria.largerThanBytes;
    result.sizeComparison = "larger";
  } else if (criteria.smallerThanBytes) {
    result.size = criteria.smallerThanBytes;
    result.sizeComparison = "smaller";
  }
  const query = queryTerms(criteria).join(" ");
  if (query) result.query = query;
  if (criteria.doesNotHave) result.negatedQuery = criteria.doesNotHave;
  return result;
}

/**
 * Turns criteria into a single Gmail search string, used to preview and
 * count the messages a rule would match.
 */
export function toGmailSearchQuery(criteria: Criteria): string {
  const terms: string[] = [];
  if (criteria.from) terms.push(`from:${group(criteria.from)}`);
  if (criteria.to) terms.push(`to:${group(criteria.to)}`);
  if (criteria.subjectWords) terms.push(`subject:(${criteria.subjectWords})`);
  if (criteria.hasAttachment) terms.push("has:attachment");
  if (criteria.largerThanBytes) terms.push(`larger:${criteria.largerThanBytes}`);
  if (criteria.smallerThanBytes) terms.push(`smaller:${criteria.smallerThanBytes}`);
  terms.push(...queryTerms(criteria));
  if (criteria.doesNotHave) terms.push(`-(${criteria.doesNotHave})`);
  return terms.join(" ");
}

/**
 * Turns actions into a Gmail API filter action. Label names are resolved to
 * label IDs by the caller-supplied function.
 */
export function toGmailFilterAction(actions: Actions, labelId: (name: string) => string): GmailFilterAction {
  const add = new Set<string>();
  const remove = new Set<string>();
  for (const name of actions.addLabels ?? []) add.add(labelId(name));
  if (actions.star) add.add("STARRED");
  if (actions.trash) add.add("TRASH");
  if (actions.skipInbox) remove.add("INBOX");
  if (actions.markRead) remove.add("UNREAD");
  if (actions.neverSpam) remove.add("SPAM");
  if (actions.markNotImportant) remove.add("IMPORTANT");
  const result: GmailFilterAction = {};
  if (add.size) result.addLabelIds = [...add];
  if (remove.size) result.removeLabelIds = [...remove];
  return result;
}

function queryTerms(criteria: Criteria): string[] {
  const terms: string[] = [];
  if (criteria.listId) terms.push(`list:${group(criteria.listId)}`);
  if (criteria.deliveredTo) terms.push(`deliveredto:${group(criteria.deliveredTo)}`);
  if (criteria.cc) terms.push(`cc:${group(criteria.cc)}`);
  if (criteria.filename) terms.push(`filename:${quoteIfNeeded(criteria.filename)}`);
  if (criteria.category) terms.push(`category:${criteria.category}`);
  if (criteria.hasLinked) terms.push(`has:${criteria.hasLinked}`);
  if (criteria.header) terms.push(`header:${criteria.header.name}:${quoteIfNeeded(criteria.header.value)}`);
  if (criteria.hasWords) terms.push(criteria.hasWords);
  return terms;
}

function orList(values: readonly string[]): string {
  return values.map(quoteIfNeeded).join(" OR ");
}

function group(values: readonly string[]): string {
  return values.length === 1 ? quoteIfNeeded(values[0] ?? "") : `(${orList(values)})`;
}

function quoteIfNeeded(value: string): string {
  return /[\s()"]/.test(value) ? `"${value.replace(/"/g, "")}"` : value;
}
