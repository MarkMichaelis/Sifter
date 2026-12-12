import { getDomain } from "tldts";
import { domainOf, firstHeader, gmailSearchUrl, parseAddress, verifiedSenderDomain, type HeaderMap } from "@sifter/core";
import type { MailLink } from "@sifter/gmail";

/** One Pushover notification. */
export interface RuleNote {
  title: string;
  message: string;
  url?: string;
  urlTitle?: string;
}

/** Sends a rule's notification; true when Pushover took it. Never throws. */
export interface RuleNotifier {
  notify(note: RuleNote): Promise<boolean>;
}

/** Pushover's longest message, and its longest link. */
const MAX_SUBJECT = 1024;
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
 * and a link that opens that message in Gmail web, in Trash too. No link
 * from the message's body is ever pushed: an alert is a classic phishing
 * form, and the real message's own buttons are one tap away.
 */
export function notificationFor(account: string, headers: HeaderMap, trashed: boolean, wanted?: { words: string; links: readonly MailLink[] }): RuleNote {
  const verified = verifiedSenderDomain(headers);
  const from = parseAddress(firstHeader(headers, "From"))?.address;
  const title = verified ? `Mail from ${verified}` : from ? `Mail from ${domainOf(from)} (not verified)` : "Mail from an unknown sender";
  const subject = cleanSubject(firstHeader(headers, "Subject") ?? "") || "(no subject)";
  // The message itself, by its Message-ID, anywhere in the mailbox; or else where it went.
  const id = firstHeader(headers, "Message-ID")?.trim().replace(/^<(.*)>$/, "$1");
  const byId = id && MESSAGE_ID.test(id) ? gmailSearchUrl(account, `rfc822msgid:${id} in:anywhere`) : undefined;
  const url = byId && byId.length <= MAX_URL ? byId : gmailSearchUrl(account, trashed ? "in:trash" : "in:inbox");
  // The rule's named link, only from a verified sender and only to its own domain (decision 69).
  const own = wanted && verified ? verifiedLink(verified, wanted.words, wanted.links) : undefined;
  return {
    title,
    message: [...subject].slice(0, MAX_SUBJECT).join(""),
    ...(own ? { url: own.url, urlTitle: own.text } : url ? { url, urlTitle: "Open this email in Gmail" } : {}),
  };
}

/** Link text compared with the rule's words: folded, spacing collapsed, case ignored. */
const fold = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The first link whose text is the rule's words, when it is safe to push: an
 * https address with no user name or port, on the signing domain's own
 * registrable domain, and every address inside its query (a redirect's
 * continue= and the like) on that domain too, within Pushover's 512
 * characters. A link a sender could aim elsewhere is never pushed.
 */
export function verifiedLink(signingDomain: string, words: string, links: readonly MailLink[]): MailLink | undefined {
  // Private suffixes (github.io and the like) count, so one user's site can never vouch for another's.
  const site = getDomain(signingDomain, { allowPrivateDomains: true });
  if (!site) return undefined;
  const want = fold(words);
  for (const link of links) {
    if (fold(link.text) !== want) continue;
    if (link.url.length <= MAX_URL && safeOn(site, link.url, 0)) return { url: link.url, text: [...link.text.replace(/\s+/g, " ").trim()].slice(0, 100).join("") };
  }
  return undefined;
}

function safeOn(site: string, address: string, depth: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== site && !host.endsWith(`.${site}`)) return false;
  // A value that names any other place (a URL, or // in it) must be on the site too; nested only so deep.
  for (const value of [...parsed.searchParams.values(), parsed.hash.slice(1)]) {
    if (!/[a-z][a-z0-9+.-]*:|\/\/|%2f%2f|%3a/i.test(value)) continue;
    if (depth >= 2 || !safeOn(site, value.startsWith("//") ? `https:${value}` : value, depth + 1)) return false;
  }
  return true;
}

/** The subject as pushed: hidden characters dropped, spacing folded, and every link replaced, since the sender wrote it. */
function cleanSubject(raw: string): string {
  // Folded to compatibility forms first, so a full-width "ｗｗｗ" or an ideographic full stop can't hide a link.
  // Capped again after folding, since one character can fold into several.
  const cap = (text: string) => [...text].slice(0, MAX_SUBJECT_READ).join("");
  const read = cap(cap(raw).normalize("NFKC")).replace(/[\u3002\uff61]/g, ".");
  return read.replace(/\s+/g, " ").replace(HIDDEN, "").replace(/\s+/g, " ").replace(LINK, "[link removed]").trim();
}
