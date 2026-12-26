import { findVerificationCode, firstHeader, headersFromList, looksLikeCodeEmail, parseAddress, verifiedSenderDomain } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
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
  log?: typeof serviceLog;
}

/**
 * The push for the verification code in a new message, if it has one (spec:
 * Notifications (Pushover), decision 67): only mail received in the last 10
 * minutes, not the owner's own, that reads like a code email and is
 * DKIM-signed by its From domain. The push holds only the code and that
 * domain. Never throws and never changes the mailbox: a failure is logged.
 */
export async function verificationCodeNote(deps: Omit<CodePushDependencies, "notifier">, messageId: string): Promise<PushNote | undefined> {
  const log = deps.log ?? serviceLog;
  try {
    const message = await deps.mail.getMessage(messageId, { headers: ["From", "Subject", "Authentication-Results"] });
    // The owner's own mail, and Spam or Trash, which a sender signing with their own domain could otherwise use to push.
    if (message.labelIds.some((l) => l === "SENT" || l === "DRAFT" || l === "SPAM" || l === "TRASH")) return undefined;
    if (deps.now() - message.internalDate > CODE_MAX_AGE_MS) return undefined;
    const headers = headersFromList(message.headers);
    const from = parseAddress(firstHeader(headers, "From"))?.address?.toLowerCase();
    if (!from || deps.owner.addresses.some((a) => a.toLowerCase() === from)) return undefined;
    const subject = firstHeader(headers, "Subject") ?? "";
    if (!looksLikeCodeEmail(`${subject}\n${message.snippet}`)) return undefined;
    const domain = verifiedSenderDomain(headers);
    if (!domain) {
      log("INFO", "A code email wasn't pushed: it isn't DKIM-signed by its From domain.", { messageId });
      return undefined;
    }
    const body = await deps.mail.getMessage(messageId, { headers: [], body: true });
    const code = findVerificationCode(subject, body.text ?? "");
    if (!code) return undefined;
    return { title: `Code from ${domain}`, message: code, ttl: CODE_PUSH_TTL_SECONDS };
  } catch (error) {
    log("WARNING", "Couldn't check a message for a verification code; skipped.", { messageId, error: error instanceof Error ? error.name : "error" });
    return undefined;
  }
}

/** Pushes the verification code in a new message to the owner, if it has one. Never throws. */
export async function pushVerificationCode(deps: CodePushDependencies, messageId: string): Promise<"pushed" | "skipped"> {
  const note = await verificationCodeNote(deps, messageId);
  if (!note) return "skipped";
  try {
    await deps.notifier.notify(note);
    return "pushed";
  } catch (error) {
    (deps.log ?? serviceLog)("WARNING", "Couldn't push a verification code; skipped.", { messageId, error: error instanceof Error ? error.name : "error" });
    return "skipped";
  }
}
