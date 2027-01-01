import { findVerificationCode, firstHeader, headersFromList, isReplySubject, looksLikeCodeEmail, parseAddress, quotesAnother, verifiedSenderDomain } from "@sifter/core";
import { emailOf, notificationStatus, type StatusLog, type StatusRow } from "@sifter/app";
import { GmailApiError, type MailProvider } from "@sifter/gmail";
import type { OwnerConfig } from "./commandIntake.js";
import type { Notifier, PushNote } from "./pushover.js";
import { log as serviceLog } from "./server.js";

/** A code older than this isn't pushed, so the daily catch-up never sends a stale one. */
export const CODE_MAX_AGE_MS = 10 * 60 * 1000;
/** How long the pushed code stays on the owner's devices. */
export const CODE_PUSH_TTL_SECONDS = 15 * 60;

export interface CodePushDependencies {
  mail: MailProvider;
  owner: OwnerConfig;
  notifier: Notifier;
  now: () => number;
  /** Records what became of a code email. */
  status?: StatusLog;
  log?: typeof serviceLog;
}

/**
 * The push for the verification code in a new message, if it has one (spec:
 * Notifications (Pushover), decision 67): only mail received in the last 10
 * minutes, not the owner's own, nor a reply or a forward (#217), that reads
 * like a code email and is DKIM-signed by its From domain. The push holds only the code and that
 * domain. Never throws and never changes the mailbox: a failure is logged,
 * and so is why a code email gives no push, without its content (#197).
 */
export async function verificationCodeNote(deps: Omit<CodePushDependencies, "notifier" | "status">, messageId: string): Promise<PushNote | undefined> {
  return (await findCode(deps, messageId))?.note;
}

/** A code email: the push for its code, or why there is none; `row` makes its Status row. */
interface CodeEmail {
  note?: PushNote;
  missing?: string;
  row: (status: string) => StatusRow;
}

/** What verificationCodeNote found; undefined for mail that isn't a code email, or that couldn't be read. */
async function findCode(deps: Omit<CodePushDependencies, "notifier" | "status">, messageId: string): Promise<CodeEmail | undefined> {
  const log = deps.log ?? serviceLog;
  try {
    const message = await deps.mail.getMessage(messageId, { headers: ["From", "Subject", "Authentication-Results", "Message-ID", "In-Reply-To", "References"] });
    // The owner's own mail, and Spam or Trash, which a sender signing with their own domain could otherwise use to push.
    if (message.labelIds.some((l) => l === "SENT" || l === "DRAFT" || l === "SPAM" || l === "TRASH")) return undefined;
    const headers = headersFromList(message.headers);
    const from = parseAddress(firstHeader(headers, "From"))?.address?.toLowerCase();
    if (!from || deps.owner.addresses.some((a) => a.toLowerCase() === from)) return undefined;
    const subject = firstHeader(headers, "Subject") ?? "";
    if (!looksLikeCodeEmail(`${subject}\n${message.snippet}`)) return undefined;
    const row = (status: string): StatusRow => ({
      id: `${messageId} code`,
      ...emailOf(deps.owner.addresses[0]!, message, headers),
      what: "Phone notification",
      rule: "Verification code",
      status,
    });
    const fields = { messageId, ageSeconds: Math.round((deps.now() - message.internalDate) / 1000) };
    const quoted = (): CodeEmail => {
      log("INFO", "No code was pushed from a code email: it is a reply or a forward.", fields);
      return { row, missing: "Not sent: the email is a reply or a forward, so the code in it may be an old one." };
    };
    if (isReplySubject(subject)) return quoted();
    if (deps.now() - message.internalDate > CODE_MAX_AGE_MS) {
      log("INFO", "No code was pushed from a code email: it reached Sifter too late.", fields);
      return { row, missing: "Not sent: the email reached Sifter more than 10 minutes after it arrived." };
    }
    const domain = verifiedSenderDomain(headers);
    if (!domain) {
      log("INFO", "No code was pushed from a code email: it isn't DKIM-signed by its From domain.", fields);
      return { row, missing: "Not sent: the email isn't signed by its sender's domain, so it could be forged." };
    }
    const body = await deps.mail.getMessage(messageId, { headers: [], body: true });
    if (quotesAnother(headers, body.text ?? "")) return quoted();
    const code = findVerificationCode(subject, body.text ?? "");
    if (!code) {
      log("INFO", "No code was pushed from a code email: no single code was found in it.", fields);
      return { row, missing: "Not sent: Sifter found no single code in the email." };
    }
    log("INFO", "A verification code was found; pushing it.", fields);
    return { row, note: { title: `Code from ${domain}`, message: code, ttl: CODE_PUSH_TTL_SECONDS } };
  } catch (error) {
    // Gone already, such as a draft that Gmail has saved again since: nothing to check.
    if (error instanceof GmailApiError && error.status === 404) return undefined;
    log("WARNING", "Couldn't check a message for a verification code; skipped.", {
      messageId,
      error: error instanceof Error ? error.name : "error",
      ...(error instanceof GmailApiError ? { status: error.status } : {}),
    });
    return undefined;
  }
}

/** Pushes the verification code in a new message to the owner, if it has one. Never throws. */
export async function pushVerificationCode(deps: CodePushDependencies, messageId: string): Promise<"pushed" | "skipped"> {
  const log = deps.log ?? serviceLog;
  const email = await findCode(deps, messageId);
  if (!email) return "skipped";
  if (!email.note) {
    deps.status?.((put) => put(email.row(email.missing!)));
    return "skipped";
  }
  let reason: string | undefined;
  try {
    const taken = await deps.notifier.notify(email.note, (why) => void (reason = why));
    log(taken ? "INFO" : "WARNING", taken ? "Pushover took a verification code." : "Pushover didn't take a verification code.", { messageId });
    deps.status?.((put) => put(email.row(notificationStatus(taken, reason))));
    return taken ? "pushed" : "skipped";
  } catch (error) {
    log("WARNING", "Couldn't push a verification code; skipped.", { messageId, error: error instanceof Error ? error.name : "error" });
    deps.status?.((put) => put(email.row(notificationStatus(false))));
    return "skipped";
  }
}
