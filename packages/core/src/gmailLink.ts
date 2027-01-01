import { gmailHeaderTerm, toGmailSearchQuery, withTrash } from "./gmailQuery.js";
import type { Criteria, Enforcement } from "./rules.js";

/**
 * The longest link Sifter puts in an email. Gmail web takes longer ones, but
 * a link this long is already hard to use, and a group of hundreds of senders
 * would make one too long for some mail apps (spec: How you use it).
 */
export const MAX_GMAIL_LINK_LENGTH = 2000;

/** Why there is no link: too long to use, only a header Sifter checks itself to search, or an account that isn't a plain address. */
export type NoGmailLink = { missing: "too-long" | "header-only" | "account" };

export interface GmailSearchLink {
  missing?: undefined;
  /** Opens the search in Gmail web, in the account's own mailbox. */
  url: string;
  /**
   * The same search in Gmail's mobile web format. The Gmail phone app takes over the web link and drops its search;
   * it leaves this one to the browser, which runs it (#148).
   */
  phoneUrl: string;
  /** The Gmail search both links run. */
  query: string;
  /** True when Sifter checks the rule's header itself, so the search leaves it out and the link can show more mail than the rule matches. */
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
  // The account goes in authuser: Gmail stopped accepting an address in /mail/u/<address>/ with a fragment (#134).
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#search/${encodeSearch(query)}`;
}

/**
 * The same search in Gmail's mobile web format, for a phone: the Gmail app opens the
 * inbox for a web link and drops its search, but it leaves this link to the browser,
 * which runs the search (#148, tested on the owner's phone). Undefined for an account
 * that isn't a plain address.
 */
export function gmailPhoneSearchUrl(account: string, query: string): string | undefined {
  if (!ACCOUNT.test(account)) return undefined;
  return `https://mail.google.com/mail/mu/mp/?authuser=${encodeURIComponent(account)}#tl/search/${encodeSearch(query)}`;
}

/** Fully percent-encoded, ( ) ! ' * included, so nothing in the search can change the URL or be cut by a mail app. */
const encodeSearch = (query: string) => encodeURIComponent(query).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * A Gmail web link that searches for the mail the criteria match, deleted
 * mail still in Trash included (#202):
 * https://mail.google.com/mail/?authuser=<account, percent-encoded>#search/<query>. The account
 * address, not an index, picks the mailbox when several are signed in.
 * The search is fully percent-encoded, ( ) ! ' * included, so a mail app
 * that makes the link from plain text can't drop a trailing ")" and cut it.
 * `matchedBy` says whose matching the link stands for: for Sifter's own, a
 * header is left out, since Gmail may not find it the way Sifter does.
 */
export function gmailSearchLink(account: string, criteria: Criteria, matchedBy: Enforcement = "gmail"): GmailSearchLink | NoGmailLink {
  if (!ACCOUNT.test(account)) return { missing: "account" };
  const { header, ...others } = criteria;
  const withoutHeader = header !== undefined && (matchedBy === "sifter" || !gmailHeaderTerm(header));
  const rest = withoutHeader ? others : criteria;
  // A lone surrogate can't be encoded; replacing it keeps one odd rule from failing a whole list.
  const search = toGmailSearchQuery(rest as Criteria).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  if (!search.trim()) return { missing: "header-only" };
  const query = withTrash(search);
  const url = gmailSearchUrl(account, query);
  const phoneUrl = gmailPhoneSearchUrl(account, query);
  if (!url || !phoneUrl) return { missing: "account" };
  if (Math.max(url.length, phoneUrl.length) > MAX_GMAIL_LINK_LENGTH) return { missing: "too-long" };
  return { url, phoneUrl, query, withoutHeader };
}
