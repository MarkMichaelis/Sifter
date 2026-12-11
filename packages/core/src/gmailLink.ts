import { toGmailSearchQuery } from "./gmailQuery.js";
import type { Criteria } from "./rules.js";

/**
 * The longest link Sifter puts in an email. Gmail web takes longer ones, but
 * a link this long is already hard to use, and a group of hundreds of senders
 * would make one too long for some mail apps (spec: How you use it).
 */
export const MAX_GMAIL_LINK_LENGTH = 2000;

export interface GmailSearchLink {
  /** Opens the search in Gmail web, in the account's own mailbox. */
  url: string;
  /** The Gmail search the link runs, to paste into a Gmail app's search box. */
  query: string;
  /** True when the rule matches a header, which Gmail search can't, so the link shows more mail than the rule matches. */
  withoutHeader: boolean;
}

/** A plain address only: nothing that could change the link's path, fragment or query. */
const ACCOUNT = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/**
 * A Gmail web link that searches for the mail the criteria match:
 * https://mail.google.com/mail/u/<account>/#search/<query>. The account
 * address, not an index, picks the mailbox when several are signed in.
 * Undefined when there is nothing to search or the link would be too long.
 */
export function gmailSearchLink(account: string, criteria: Criteria): GmailSearchLink | undefined {
  if (!ACCOUNT.test(account) || account.includes("%")) return undefined;
  const { header, ...rest } = criteria;
  const query = toGmailSearchQuery(rest as Criteria);
  if (!query.trim()) return undefined;
  const url = `https://mail.google.com/mail/u/${account}/#search/${encodeURIComponent(query)}`;
  if (url.length > MAX_GMAIL_LINK_LENGTH) return undefined;
  return { url, query, withoutHeader: header !== undefined };
}
