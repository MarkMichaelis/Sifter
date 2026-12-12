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

/** Pushover's longest message. */
const MAX_SUBJECT = 1024;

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
  const subject = (firstHeader(headers, "Subject") ?? "").replace(/\s+/g, " ").trim() || "(no subject)";
  // The message itself, by its Message-ID, anywhere in the mailbox; or else where it went.
  const id = firstHeader(headers, "Message-ID")?.trim().replace(/^<(.*)>$/, "$1");
  const url =
    (id && /^[\x21-\x7E]{1,250}$/.test(id) ? gmailSearchUrl(account, `rfc822msgid:${id} in:anywhere`) : undefined) ??
    gmailSearchUrl(account, trashed ? "in:trash" : "in:inbox");
  return {
    title,
    message: [...subject].slice(0, MAX_SUBJECT).join(""),
    ...(url ? { url, urlTitle: "Open this email in Gmail" } : {}),
  };
}
