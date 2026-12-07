import type { GmailFilterCriteria } from "./gmailQuery.js";

/**
 * A filter as it exists in the mailbox, read back for backup and import.
 * Labels are by name for user labels and by ID for system ones (STARRED,
 * TRASH, IMPORTANT, CATEGORY_PROMOTIONS and so on); a label that no longer
 * exists keeps its ID. `forward` is kept only so a backup is complete:
 * Sifter never creates or changes forwarding.
 */
export interface ExistingFilter {
  id: string;
  criteria: GmailFilterCriteria;
  addLabels: string[];
  removeLabels: string[];
  forward?: string;
}

/** System label IDs: everything else a filter adds is a user label. */
const SYSTEM_LABELS = new Set(["INBOX", "UNREAD", "STARRED", "IMPORTANT", "TRASH", "SPAM", "SENT", "DRAFT", "CHAT"]);

/** Gmail's export names for the inbox categories a filter can apply. */
const SMART_LABELS: Record<string, string> = {
  CATEGORY_PERSONAL: "^smartlabel_personal",
  CATEGORY_SOCIAL: "^smartlabel_social",
  CATEGORY_PROMOTIONS: "^smartlabel_promo",
  CATEGORY_UPDATES: "^smartlabel_notification",
  CATEGORY_FORUMS: "^smartlabel_group",
};

/** The backup as JSON: every field of every filter, as read. */
export function filtersToJson(filters: readonly ExistingFilter[], exportedAt: string): string {
  return `${JSON.stringify({ exportedAt, filters }, null, 2)}\n`;
}

/**
 * The backup as XML in the format Gmail's own filter export uses, so it can
 * be imported back from Gmail's settings. That format holds one label per
 * filter, so a filter adding several user labels becomes one entry per label.
 */
export function filtersToXml(filters: readonly ExistingFilter[], exportedAt: string): string {
  const entries: string[] = [];
  for (const filter of filters) {
    const userLabels = filter.addLabels.filter((l) => !SYSTEM_LABELS.has(l) && !SMART_LABELS[l]);
    for (const label of userLabels.length ? userLabels : [undefined]) entries.push(entry(filter, label));
  }
  return [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<feed xmlns='http://www.w3.org/2005/Atom' xmlns:apps='http://schemas.google.com/apps/2006'>",
    "<title>Mail Filters</title>",
    `<updated>${escape(exportedAt)}</updated>`,
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}

function entry(filter: ExistingFilter, label: string | undefined): string {
  const { criteria: c } = filter;
  const props: Array<[string, string]> = [];
  if (c.from) props.push(["from", c.from]);
  if (c.to) props.push(["to", c.to]);
  if (c.subject) props.push(["subject", c.subject]);
  if (c.query) props.push(["hasTheWord", c.query]);
  if (c.negatedQuery) props.push(["doesNotHaveTheWord", c.negatedQuery]);
  if (c.hasAttachment) props.push(["hasAttachment", "true"]);
  if (c.excludeChats) props.push(["excludeChats", "true"]);
  if (c.size && c.sizeComparison) {
    props.push(["size", String(c.size)], ["sizeOperator", c.sizeComparison === "larger" ? "s_sl" : "s_ss"], ["sizeUnit", "s_sb"]);
  }
  if (label) props.push(["label", label]);
  const adds = new Set(filter.addLabels);
  const removes = new Set(filter.removeLabels);
  if (adds.has("STARRED")) props.push(["shouldStar", "true"]);
  if (adds.has("IMPORTANT")) props.push(["shouldAlwaysMarkAsImportant", "true"]);
  if (adds.has("TRASH")) props.push(["shouldTrash", "true"]);
  for (const [id, smart] of Object.entries(SMART_LABELS)) if (adds.has(id)) props.push(["smartLabelToApply", smart]);
  if (removes.has("INBOX")) props.push(["shouldArchive", "true"]);
  if (removes.has("UNREAD")) props.push(["shouldMarkAsRead", "true"]);
  if (removes.has("SPAM")) props.push(["shouldNeverSpam", "true"]);
  if (removes.has("IMPORTANT")) props.push(["shouldNeverMarkAsImportant", "true"]);
  if (filter.forward) props.push(["forwardTo", filter.forward]);
  return [
    "<entry>",
    "<category term='filter'></category>",
    "<title>Mail Filter</title>",
    "<content></content>",
    ...props.map(([name, value]) => `<apps:property name='${name}' value='${escape(value)}'/>`),
    "</entry>",
  ].join("\n");
}

function escape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
