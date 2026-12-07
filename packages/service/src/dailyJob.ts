import type { MailProvider } from "@sifter/gmail";
import { COMMAND_LABEL, commandFilter, ensureCommandFilter } from "./cleanup.js";
import type { OwnerConfig } from "./commandIntake.js";
import type { NotificationProcessor } from "./notifications.js";
import { log } from "./server.js";

/** How far back the catch-up looks for commands no notification handled: past a week-long outage. */
export const CATCH_UP_DAYS = 8;
/** At most this many commands are caught up per account per run; the rest wait for a retry or the next run. */
export const CATCH_UP_LIMIT = 500;

export interface DailyJobAccount {
  account: string;
  owner: OwnerConfig;
  mail: MailProvider;
}

export interface DailyJobDependencies {
  processor: NotificationProcessor;
  /** The Pub/Sub topic Gmail pushes notifications to. */
  topicName: string;
  now: () => number;
}

/**
 * The daily Cloud Scheduler job (spec: How new mail reaches it). For each
 * account: makes sure the command filter (and so its label) exists, renews
 * the Gmail watch on the inbox and the command label (it expires after 7
 * days), processes history since the cursor as a notification would (which
 * starts the cursor the first time), then catches up on command mail of the
 * last 8 days that no notification handled, oldest first. Every message goes
 * through the processor's claims, so one already handled is skipped. One
 * account failing doesn't stop the others; the job then fails so the
 * scheduler retries it.
 */
export async function runDailyJob(accounts: readonly DailyJobAccount[], deps: DailyJobDependencies): Promise<void> {
  const failed: string[] = [];
  for (const { account, owner, mail } of accounts) {
    try {
      await ensureCommandFilter(mail, owner);
      const { historyId } = await mail.watch(["INBOX", COMMAND_LABEL], deps.topicName);
      await deps.processor.process({ emailAddress: account, historyId });
      const since = deps.now() - CATCH_UP_DAYS * 24 * 60 * 60 * 1000;
      const { ids } = await mail.search(commandFilter(owner).criteria, { max: CATCH_UP_LIMIT, receivedSince: since });
      const result = await deps.processor.catchUp(account, [...ids].reverse());
      log("INFO", "Daily job finished for an account.", { account, ...result });
    } catch (error) {
      failed.push(account);
      log("ERROR", "Daily job failed for an account.", { account, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (failed.length) throw new Error(`The daily job failed for ${failed.join(", ")}.`);
}
