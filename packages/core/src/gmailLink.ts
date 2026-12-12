import { toGmailSearchQuery } from "./gmailQuery.js";
import type { Criteria } from "./rules.js";

/**
 * The longest link Sifter puts in an email. Gmail web takes longer ones, but
 * a link this long is already hard to use, and a group of hundreds of senders
 * would make one too long for some mail apps (spec: How you use it).
 */
export const MAX_GMAIL_LINK_LENGTH = 2000;

/** Why there is no link: too long to use, only a header to search (Gmail search can't), or an account that isn't a plain address. */
export type NoGmailLink = { missing: "too-long" | "header-only" | "account" };

export interface GmailSearchLink {
  missing?: undefined;
  /** Opens the search in Gmail web, in the account's own mailbox. */
  url: string;
  /** The Gmail search the link runs, to paste into a Gmail app's search box. */
  query: string;
  /** True when the rule matches a header, which Gmail search can't, so the link shows more mail than the rule matches. */
  withoutHeader: boolean;
}

/** A plain address only: nothing that could change the link's path, fragment or query. */
const ACCOUNT = /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/**
 * The Gmail web URL that runs a search in the account's own mailbox, or
 * undefined for an account that isn't a plain address. The search is fully
 * percent-encoded, so nothing in it can change the URL.
 */
export function gmailSearchUrl(account: string, query: string): string | undefined {
  if (!ACCOUNT.test(account)) return undefined;
  const encoded = encodeURIComponent(query).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  // The account goes in authuser: Gmail stopped accepting an address in /mail/u/<address>/ with a fragment (#134).
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#search/${encoded}`;
}

/**
 * A Gmail web link that searches for the mail the criteria match:
 * https://mail.google.com/mail/?authuser=<account, percent-encoded>#search/<query>. The account
 * address, not an index, picks the mailbox when several are signed in.
 * The search is fully percent-encoded, ( ) ! ' * included, so a mail app
 * that makes the link from plain text can't drop a trailing ")" and cut it.
 */
export function gmailSearchLink(account: string, criteria: Criteria): GmailSearchLink | NoGmailLink {
  if (!ACCOUNT.test(account)) return { missing: "account" };
  const { header, ...rest } = criteria;
  // A lone surrogate can't be encoded; replacing it keeps one odd rule from failing a whole list.
  const query = toGmailSearchQuery(rest as Criteria).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  if (!query.trim()) return { missing: "header-only" };
  const url = gmailSearchUrl(account, query);
  if (!url || url.length > MAX_GMAIL_LINK_LENGTH) return { missing: url ? "too-long" : "account" };
  return { url, query, withoutHeader: header !== undefined };
}
