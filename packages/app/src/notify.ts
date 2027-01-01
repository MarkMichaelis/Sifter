import { getDomain } from "tldts";
import { canonicalAddress, domainOf, firstHeader, gmailPhoneSearchUrl, gmailSearchUrl, parseAddress, parseAddressList, verifiedSenderDomain, type HeaderMap } from "@sifter/core";
import type { MailLink } from "@sifter/gmail";
import { NOTIFICATION_TAKEN, type StatusRow } from "./ruleStore.js";

/** One Pushover notification. */
export interface RuleNote {
  title: string;
  message: string;
  url?: string;
  urlTitle?: string;
  /** Seconds until Pushover deletes it from the owner's devices. */
  ttl?: number;
}

/** Verification codes in the mail a notifying rule matches, so one push carries the code (decision 85). */
export interface RuleCodes {
  /** The push for the message's code, when it has one that may be pushed (decision 67). Never throws. */
  find(messageId: string): Promise<Pick<RuleNote, "title" | "message" | "ttl"> | undefined>;
  /** Told once Pushover took the code, so it isn't pushed again on its own. */
  sent(messageId: string): void;
}

/** Sends a rule's notification; true when Pushover took it, else `failed` is told why. Never throws. */
export interface RuleNotifier {
  notify(note: RuleNote, failed?: (reason: string) => void): Promise<boolean>;
}

/** The Status tab's words for a phone notification (spec: The Status tab). Taking it isn't showing it on a phone. */
export function notificationStatus(taken: boolean, reason?: string): string {
  return taken ? NOTIFICATION_TAKEN : `Failed: ${reason ? `Pushover said "${reason}"` : "Pushover didn't take the notification"}.`;
}

/** Which email a status row is about: when it came, its sender's address, and a link that opens it in Gmail. */
export function emailOf(account: string, message: { internalDate: number }, headers: HeaderMap): Pick<StatusRow, "received" | "from" | "link"> {
  const id = messageIdOf(headers);
  const link = id ? gmailSearchUrl(account, `rfc822msgid:${id} in:anywhere`) : undefined;
  // No real address is longer; a sender could otherwise write one too long for a cell.
  return { received: message.internalDate, from: parseAddress(firstHeader(headers, "From"))?.address.slice(0, 254) ?? "(unknown)", ...(link ? { link } : {}) };
}

/** The Message-ID, when it is safe to search for. */
export function messageIdOf(headers: HeaderMap): string | undefined {
  const id = firstHeader(headers, "Message-ID")?.trim().replace(/^<(.*)>$/, "$1");
  return id && MESSAGE_ID.test(id) ? id : undefined;
}

/** Pushover's longest message (subject and recipient line together), and its longest link. */
const MAX_MESSAGE = 1024;
const MAX_URL = 512;
/** Read no more of a subject than this, so the clean-up below stays cheap on a huge header. */
const MAX_SUBJECT_READ = 2048;
/**
 * Anything a phone could open as a link: a scheme (https://, mailto:, tel:, sms:), www., a bare IPv4 address,
 * a bare domain (a dotted name ending in a top-level label of letters or xn--), or a host with a path; each
 * with any port, path, query or fragment. Each alternative starts only where a run of letters and digits
 * starts, so a long run is scanned once, not once per letter.
 */
const LINK = new RegExp(
  [
    String.raw`(?<![\p{L}\p{N}+.-])[\p{L}\p{N}+.-]*:\/\/\S*`,
    String.raw`(?<![\p{L}\p{N}])(?:mailto|tel|sms|callto|facetime|skype):\S*`,
    String.raw`(?<![\p{L}\p{N}.])www\.\S*`,
    String.raw`(?<![\p{L}\p{N}])(?<!\p{N}\.)\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#]\S*)?(?![\p{L}\p{N}])`,
    String.raw`(?<![\p{L}\p{N}-])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:xn--[\p{L}\p{N}-]+|\p{L}{2,})(?::\d+)?(?:[/?#]\S*)?(?![\p{L}\p{N}])`,
    String.raw`(?<![\p{L}\p{N}-])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+\/\S*`,
  ].join("|"),
  "giu",
);
/** Invisible and control characters, such as a right-to-left override that would reverse what the push shows. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** A Message-ID Sifter will search for: a plain id@domain, with nothing Gmail search might read as syntax. */
const MESSAGE_ID = /^[A-Za-z0-9._%+=$#-]+@[A-Za-z0-9._-]+$/;

/**
 * The notification a rule that notifies sends for one message (spec:
 * Notifications (Pushover), decision 68): "Mail from" the domain that
 * DKIM-signed it (or the From domain, marked not verified), its subject,
 * and a link that opens that message in Gmail web, in Trash too. A link
 * from the message's body is pushed instead only when the rule names it and
 * it passes verifiedLink (decision 69): an alert is a classic phishing form.
 * `details` are lines Sifter made itself, such as "Amount: 96.51".
 */
export function notificationFor(
  account: string,
  headers: HeaderMap,
  trashed: boolean,
  wanted?: { words: readonly string[]; links: readonly MailLink[] },
  owners: readonly string[] = [],
  details: readonly string[] = [],
): RuleNote {
  const verified = verifiedSenderDomain(headers);
  const from = parseAddress(firstHeader(headers, "From"))?.address;
  const title = verified ? `Mail from ${verified}` : from ? `Mail from ${domainOf(from)} (not verified)` : "Mail from an unknown sender";

  // The message itself, by its Message-ID, anywhere in the mailbox; or else where it went.
  const id = messageIdOf(headers);
  const byId = id ? gmailPhoneSearchUrl(account, `rfc822msgid:${id} in:anywhere`) : undefined;
  // The inbox needs no search, and the Gmail app opens it, so it keeps the web link; the rest need the phone link (#148).
  const url = byId && byId.length <= MAX_URL ? byId : trashed ? gmailPhoneSearchUrl(account, "in:trash") : gmailSearchUrl(account, "in:inbox");
  // The rule's named link, only from a verified sender and only to its own domain (decision 69).
  const own = wanted && verified ? verifiedLink(verified, wanted.words, wanted.links) : undefined;
  // Who it was sent to, so mail for each of the owner's accounts can be told apart (decision 70).
  const to = recipientOf(headers, !!verified, owners);
  // The values the rule asks for, which Sifter's own code read from the text (decision 93), then the recipient.
  const lastLines = [...details, ...(to ? [`To: ${to}`] : [])].map((line) => `\n${line}`).join("");
  const subject = cleanSubject(firstHeader(headers, "Subject") ?? "", !!verified, MAX_MESSAGE - lastLines.length) || "(no subject)";
  return {
    title,
    message: subject + lastLines,
    ...(own ? { url: own.url, urlTitle: own.text } : url ? { url, urlTitle: "Open this email in Gmail" } : {}),
  };
}

/** A plain address: nothing in it can hide text or change how the push reads. */
const PLAIN_ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

/**
 * Who the email was sent to: one of the owner's own To addresses first, else
 * the first plain To address a DKIM-verified sender wrote, else the topmost
 * Delivered-To, which Gmail writes. From an unverified sender, an owner address
 * is shown without its plus tag, so that sender never chooses the text.
 */
function recipientOf(headers: HeaderMap, verified: boolean, owners: readonly string[]): string | undefined {
  const own = new Set(owners.map(canonicalAddress));
  const plain = (a: string) => a.length <= 254 && PLAIN_ADDRESS.test(a);
  const to = parseAddressList(firstHeader(headers, "To")).map((a) => a.address).filter(plain);
  const mine = to.find((a) => own.has(canonicalAddress(a)));
  if (mine) return verified ? mine : canonicalAddress(mine);
  if (verified && to[0]) return to[0];
  const delivered = firstHeader(headers, "Delivered-To")?.trim().toLowerCase();
  return delivered && plain(delivered) ? delivered : undefined;
}

/** Link text compared with the rule's words: folded, spacing collapsed, case ignored. */
const fold = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The first link whose text is one of the rule's words, when it is safe to
 * push (decision 69), as the URL that was checked. A link a sender could aim
 * elsewhere is never pushed.
 */
export function verifiedLink(signingDomain: string, words: string | readonly string[], links: readonly MailLink[]): MailLink | undefined {
  // Private suffixes (github.io and the like) count, so one user's site can never vouch for another's.
  const site = getDomain(signingDomain, { allowPrivateDomains: true });
  if (!site) return undefined;
  for (const want of (typeof words === "string" ? [words] : words).map(fold)) {
    for (const link of links) {
      if (fold(link.text) !== want) continue;
      const url = safeUrl(site, link.url);
      if (url) return { url, text: [...link.text.replace(/\s+/g, " ").trim()].slice(0, 100).join("") };
    }
  }
  return undefined;
}

/** A plain https link: an ASCII host with no user name or port, then printable ASCII only (no spaces). */
const PLAIN_HTTPS = /^https:\/\/([A-Za-z0-9.-]+)(?:[/?#][\x21-\x7E]*)?$/;
/**
 * A place named inside a link (a redirect target), read as a browser reads it: a scheme wherever a run of
 * letters starts (browsers skip leading spaces and controls), with or without slashes after it, or // with
 * no scheme; then the authority, up to /, ? or #.
 */
const NESTED = /(?:(?<![A-Za-z0-9.-])([A-Za-z][A-Za-z0-9+.-]*):\/*|\/\/+)([^/?#]*)/g;

const onSite = (site: string, host: string) => {
  const h = host.toLowerCase();
  return h === site || h.endsWith(`.${site}`);
};

/**
 * The link as parsed, when it is safe: a plain https link on the site, whose
 * path, query and fragment, as written and decoded up to three times (with
 * backslashes read as slashes and tabs and line breaks dropped, as browsers
 * do), name no place (`//host`, with or without a scheme) off the site and no
 * scheme but http or https, within Pushover's 512 characters.
 */
function safeUrl(site: string, raw: string): string | undefined {
  const plain = raw.length <= MAX_URL && !raw.includes("\\") ? PLAIN_HTTPS.exec(raw) : null;
  if (!plain || !onSite(site, plain[1]!)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (!onSite(site, parsed.hostname) || parsed.href.length > MAX_URL) return undefined;
  let rest = raw.slice(`https://${plain[1]}`.length);
  for (let round = 0; round < 4; round++) {
    const read = rest.replace(/\\/g, "/").replace(/[\t\r\n]/g, "");
    for (const m of read.matchAll(NESTED)) {
      // Any scheme but http or https is refused; the host is what follows the authority's last @, without a port.
      if (m[1] !== undefined && !/^https?$/i.test(m[1])) return undefined;
      const host = m[2]!.slice(m[2]!.lastIndexOf("@") + 1).replace(/:\d*$/, "");
      if (!host || !onSite(site, host) || !/^[A-Za-z0-9.-]+$/.test(host)) return undefined;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      decoded = rest.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    }
    if (decoded === rest) break;
    rest = decoded;
  }
  return parsed.href;
}

/**
 * A whole plain email address in running text: nothing address-like touching it on either side, a domain
 * ending in a label of letters, and no "www." host, so a phone shows it as an address, not a web link.
 */
const ADDRESS_IN_TEXT = /(?<![\p{L}\p{N}\p{M}._%+@:/\\-])(?![Ww]{3}\.)[A-Za-z0-9._%+-]{1,64}@(?![Ww]{3}\.)(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?![\p{L}\p{N}\p{M}_%+@/:?#\\-]|\.[\p{L}\p{N}/:?#])/gu;

/**
 * The subject as pushed: hidden characters dropped, spacing folded, and every link replaced, since the sender
 * wrote it; from a DKIM-verified sender, whole plain email addresses are kept.
 */
function cleanSubject(raw: string, keepAddresses = false, budget = Number.POSITIVE_INFINITY): string {
  // Folded to compatibility forms first, so a full-width "ｗｗｗ" or an ideographic full stop can't hide a link.
  // Capped again after folding, since one character can fold into several.
  const cap = (text: string) => [...text].slice(0, MAX_SUBJECT_READ).join("");
  const read = cap(cap(raw).normalize("NFKC")).replace(/[\u3002\uff61]/g, ".");
  const text = read.replace(/\s+/g, " ").replace(HIDDEN, "").replace(/\s+/g, " ").trim();
  const unlinked = (part: string) => part.replace(LINK, "[link removed]");
  // From a signed sender, a whole plain address stays as one unit, so "Security alert for someone@example.org"
  // names the account (decision 73); links are removed from the text around it.
  const parts: { text: string; whole: boolean }[] = [];
  let last = 0;
  if (keepAddresses) {
    for (const match of text.matchAll(ADDRESS_IN_TEXT)) {
      if (match[0].length > 254) continue;
      parts.push({ text: unlinked(text.slice(last, match.index)), whole: false }, { text: match[0], whole: true });
      last = match.index + match[0].length;
    }
  }
  parts.push({ text: unlinked(text.slice(last)), whole: false });
  // Cut to the budget in characters; a kept address is never cut, so no part of one is left as a bare host.
  let out = "";
  let room = budget;
  for (const part of parts) {
    const chars = [...part.text];
    if (chars.length <= room) {
      out += part.text;
      room -= chars.length;
      continue;
    }
    if (!part.whole) {
      // A cut inside a word that could hold a host drops that word, so "evil.com1" cut before its "1" can't
      // leave a bare host; a plain word is just cut.
      const kept = chars.slice(0, room).join("");
      const tail = /\s/.test(chars[room]!) ? "" : (/\S+$/.exec(kept)?.[0] ?? "");
      out += /[.:/@]/.test(tail) ? kept.slice(0, kept.length - tail.length) : kept;
    }
    break;
  }
  return out.trim();
}
