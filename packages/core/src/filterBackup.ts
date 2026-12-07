import type { GmailFilterCriteria } from "./gmailQuery.js";

/**
 * A label a filter adds or removes: its Gmail ID, and its name when it is a
 * user label that still exists. System labels (STARRED, TRASH, IMPORTANT,
 * CATEGORY_PROMOTIONS and so on) have only an ID, as does a deleted label.
 */
export interface FilterLabel {
  id: string;
  name?: string;
}

/**
 * A filter as it exists in the mailbox, read back for backup and import.
 * `forward` is kept only so a backup is complete: Sifter never creates or
 * changes forwarding.
 */
export interface ExistingFilter {
  id: string;
  criteria: GmailFilterCriteria;
  addLabels: FilterLabel[];
  removeLabels: FilterLabel[];
  forward?: string;
}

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
 * filter, so a filter adding several user labels becomes one entry per label,
 * with forwarding on the first only. A label that no longer exists is left
 * out (the JSON keeps it), so importing can't create one named by its old ID.
 */
export function filtersToXml(filters: readonly ExistingFilter[], exportedAt: string): string {
  const entries: string[] = [];
  for (const filter of filters) {
    const userLabels = filter.addLabels.flatMap((l) => (l.name ? [l.name] : []));
    (userLabels.length ? userLabels : [undefined]).forEach((label, i) => entries.push(entry(filter, label, i === 0)));
  }
  return [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<feed xmlns='http://www.w3.org/2005/Atom' xmlns:apps='http://schemas.google.com/apps/2006'>",
    "<title>Mail Filters</title>",
    `<updated>${escapeXml(exportedAt)}</updated>`,
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}

function entry(filter: ExistingFilter, label: string | undefined, first: boolean): string {
  const { criteria: c } = filter;
  const props: Array<[string, string]> = [];
  if (c.from) props.push(["from", c.from]);
  if (c.to) props.push(["to", c.to]);
  if (c.subject) props.push(["subject", c.subject]);
  if (c.query) props.push(["hasTheWord", c.query]);
  if (c.negatedQuery) props.push(["doesNotHaveTheWord", c.negatedQuery]);
  if (c.hasAttachment) props.push(["hasAttachment", "true"]);
  if (c.excludeChats) props.push(["excludeChats", "true"]);
  if (c.size && (c.sizeComparison === "larger" || c.sizeComparison === "smaller")) {
    props.push(["size", String(c.size)], ["sizeOperator", c.sizeComparison === "larger" ? "s_sl" : "s_ss"], ["sizeUnit", "s_sb"]);
  }
  if (label) props.push(["label", label]);
  // System labels by ID; a user label can't stand in for one, since it has a name.
  const adds = new Set(filter.addLabels.filter((l) => !l.name).map((l) => l.id));
  const removes = new Set(filter.removeLabels.filter((l) => !l.name).map((l) => l.id));
  if (adds.has("STARRED")) props.push(["shouldStar", "true"]);
  if (adds.has("IMPORTANT")) props.push(["shouldAlwaysMarkAsImportant", "true"]);
  if (adds.has("TRASH")) props.push(["shouldTrash", "true"]);
  for (const [id, smart] of Object.entries(SMART_LABELS)) if (adds.has(id)) props.push(["smartLabelToApply", smart]);
  if (removes.has("INBOX")) props.push(["shouldArchive", "true"]);
  if (removes.has("UNREAD")) props.push(["shouldMarkAsRead", "true"]);
  if (removes.has("SPAM")) props.push(["shouldNeverSpam", "true"]);
  if (removes.has("IMPORTANT")) props.push(["shouldNeverMarkAsImportant", "true"]);
  if (filter.forward && first) props.push(["forwardTo", filter.forward]);
  return [
    "<entry>",
    "<category term='filter'></category>",
    "<title>Mail Filter</title>",
    "<content></content>",
    ...props.map(([name, value]) => `<apps:property name='${name}' value='${escapeXml(value)}'/>`),
    "</entry>",
  ].join("\n");
}

/** Safe in an XML 1.0 attribute: characters XML forbids are dropped, and tab and line breaks kept as references. */
function escapeXml(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/\t/g, "&#9;")
    .replace(/\n/g, "&#10;")
    .replace(/\r/g, "&#13;");
}
