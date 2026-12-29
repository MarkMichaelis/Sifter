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

/** The action object of a Gmail API filter. */
export interface GmailFilterAction {
  addLabelIds?: string[];
  removeLabelIds?: string[];
  /** The one address the filter forwards to, from a rule's validated `forwardTo` only. */
  forward?: string;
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
 * count the messages a rule would match. It is built from exactly the same
 * compiled fields as the filter, so the preview can't diverge from it.
 */
export function toGmailSearchQuery(criteria: Criteria): string {
  const filter = toGmailFilterCriteria(criteria);
  const terms: string[] = [];
  if (filter.from) terms.push(`from:(${filter.from})`);
  if (filter.to) terms.push(`to:(${filter.to})`);
  if (filter.subject) terms.push(`subject:(${filter.subject})`);
  if (filter.hasAttachment) terms.push("has:attachment");
  if (filter.size && filter.sizeComparison) terms.push(`${filter.sizeComparison}:${filter.size}`);
  if (filter.query) terms.push(filter.query);
  if (filter.negatedQuery) terms.push(`-(${filter.negatedQuery})`);
  return terms.join(" ");
}

/** The label the command filter puts on Sifter's commands and replies (spec: How you use it). */
export const COMMAND_LABEL = "_sift/commands";

/**
 * Widens a Gmail search to mail in Trash (#202), which Gmail leaves out by
 * default. Spam stays out, and so do Sifter's own commands and replies in
 * Trash: they often quote a rule's words, so they would crowd out the mail the
 * owner deleted. The braces mean "either": not in Trash, or not Sifter's.
 */
export function withTrash(query: string): string {
  // Gmail writes a nested label's "/" as "-" in a search.
  return `(${query}) in:anywhere -in:spam {-in:trash -label:${COMMAND_LABEL.replace("/", "-")}}`;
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
  if (actions.forwardTo) result.forward = actions.forwardTo;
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
  // Free text is grouped so an OR inside it can't change the precedence of the other terms.
  if (criteria.hasWords) terms.push(`(${criteria.hasWords})`);
  return terms;
}

function orList(values: readonly string[]): string {
  return values.map(quoteIfNeeded).join(" OR ");
}

function group(values: readonly string[]): string {
  return values.length === 1 ? quoteIfNeeded(values[0] ?? "") : `(${orList(values)})`;
}

/** Values are validated by the schema as single tokens; this guards direct callers too. */
function quoteIfNeeded(value: string): string {
  return /[\s(){}"]/.test(value) || value.startsWith("-") ? `"${value.replace(/"/g, "")}"` : value;
}
