import { domainOf, firstHeader, gmailSearchUrl, parseAddress, verifiedSenderDomain, type HeaderMap } from "@sifter/core";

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
/** Anything a phone could open as a link: a scheme, www., or a host name with a path. */
const LINK = /[\p{L}][\p{L}\p{N}+.-]*:\/\/\S*|\bwww\.\S*|[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+\/\S*/giu;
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
export function notificationFor(account: string, headers: HeaderMap, trashed: boolean): RuleNote {
  const verified = verifiedSenderDomain(headers);
  const from = parseAddress(firstHeader(headers, "From"))?.address;
  const title = verified ? `Mail from ${verified}` : from ? `Mail from ${domainOf(from)} (not verified)` : "Mail from an unknown sender";
  const subject = cleanSubject(firstHeader(headers, "Subject") ?? "") || "(no subject)";
  // The message itself, by its Message-ID, anywhere in the mailbox; or else where it went.
  const id = firstHeader(headers, "Message-ID")?.trim().replace(/^<(.*)>$/, "$1");
  const byId = id && MESSAGE_ID.test(id) ? gmailSearchUrl(account, `rfc822msgid:${id} in:anywhere`) : undefined;
  const url = byId && byId.length <= MAX_URL ? byId : gmailSearchUrl(account, trashed ? "in:trash" : "in:inbox");
  return {
    title,
    message: [...subject].slice(0, MAX_SUBJECT).join(""),
    ...(url ? { url, urlTitle: "Open this email in Gmail" } : {}),
  };
}

/** The subject as pushed: hidden characters dropped, spacing folded, and every link replaced, since the sender wrote it. */
function cleanSubject(raw: string): string {
  const read = [...raw].slice(0, MAX_SUBJECT_READ).join("");
  return read.replace(HIDDEN, "").replace(/\s+/g, " ").replace(LINK, "[link removed]").trim();
}
