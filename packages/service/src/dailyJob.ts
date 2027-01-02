import { MailboxDisconnectedError, type MailProvider } from "@sifter/gmail";
import { cleanUpMissedThreads, COMMAND_LABEL, commandFilter, ensureCommandFilter } from "./cleanup.js";
import type { OwnerConfig } from "./commandIntake.js";
import type { NotificationProcessor } from "./notifications.js";
import { log, RetryLaterError } from "./server.js";

/** How far back the catch-up looks for commands no notification handled: past a week-long outage. */
export const CATCH_UP_DAYS = 8;
/**
 * The most command messages one account's catch-up search returns. Handled
 * ones still count, so reaching it means the oldest may be missed: the
 * account is then reported as failed so the job's failure shows in the logs.
 */
export const CATCH_UP_LIMIT = 500;
/**
 * The whole job's time budget, from its start. It runs in one request, which
 * the scheduler gives up on after 300 s, so it stops in time to answer.
 */
export const DAILY_JOB_BUDGET_MS = 240_000;

/** How long one account's filter check and watch may take; the accounts run side by side, so this bounds the whole first pass. */
export const WATCH_TIMEOUT_MS = 60_000;

/** How long one account's look for missed clean-ups may take, within the job's budget. */
export const MISSED_CLEAN_UP_MS = 45_000;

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
  /** Told when an account's watch ends, once it was renewed. */
  onWatched?(account: string, until: number): Promise<void>;
  /** Told when an account's command mail is all handled. */
  onCaughtUp?(account: string): void;
  /** Overrides CATCH_UP_LIMIT (tests). */
  catchUpLimit?: number;
  /** Overrides WATCH_TIMEOUT_MS (tests). */
  watchTimeoutMs?: number;
}

/**
 * The daily Cloud Scheduler job (spec: How new mail reaches it). First, for
 * every account, it makes sure the command filter (and so its label) exists
 * and renews the Gmail watch on the inbox and the command label (it expires
 * after 7 days); that is cheap, so no backlog can stop a watch from being
 * renewed. The accounts do this side by side, each within WATCH_TIMEOUT_MS, so
 * one that Gmail doesn't answer for holds up no other. Then, for each account whose watch was renewed, it processes
 * history since the cursor as a notification would (which starts the cursor
 * the first time) and catches up on command mail of the last 8 days that no
 * notification handled, oldest first. Every message goes through the
 * processor's claims, so one already handled is skipped. The second pass
 * shares one time budget. One account failing doesn't stop the others; the
 * job then fails so the scheduler retries it, as retry-later when every
 * failure was only a busy message or the budget running out.
 */
export async function runDailyJob(accounts: readonly DailyJobAccount[], deps: DailyJobDependencies): Promise<void> {
  const deadline = deps.now() + DAILY_JOB_BUDGET_MS;
  const limit = deps.catchUpLimit ?? CATCH_UP_LIMIT;
  const failed: string[] = [];
  let retryOnly = true;
  const fail = (account: string, error: unknown) => {
    if (error instanceof MailboxDisconnectedError) {
      // Its owner ended Sifter's access: there is nothing left to do for it, so nothing to retry.
      log("WARNING", "The daily job left out a mailbox that is no longer connected.", { account });
      return;
    }
    failed.push(account);
    const later = error instanceof RetryLaterError;
    if (!later) retryOnly = false;
    log(later ? "WARNING" : "ERROR", later ? "Daily job will retry an account." : "Daily job failed for an account.", {
      account,
      error: error instanceof Error ? error.message : String(error),
    });
  };

  const watched = await Promise.allSettled(accounts.map((entry) => renewWatch(entry, deps)));

  for (const [i, { account, owner, mail }] of accounts.entries()) {
    const watch = watched[i]!;
    if (watch.status === "rejected") {
      fail(account, watch.reason);
      continue;
    }
    const { historyId } = watch.value;
    try {
      if (deps.now() >= deadline) throw new RetryLaterError("The daily job used its time budget; this account waits for a retry.");
      await deps.processor.process({ emailAddress: account, historyId }, deadline);
      const since = deps.now() - CATCH_UP_DAYS * 24 * 60 * 60 * 1000;
      const { ids } = await mail.search(commandFilter(owner).criteria, { max: limit, receivedSince: since });
      // Gmail lists newest first; commands run oldest first.
      const result = await deps.processor.catchUp(account, [...ids].reverse(), deadline);
      log("INFO", "Daily job finished for an account.", { account, ...result });
      if (ids.length >= limit) {
        throw new Error(`The catch-up search reached its limit of ${limit} messages; older commands may have been missed.`);
      }
      deps.onCaughtUp?.(account);
    } catch (error) {
      fail(account, error);
    }
  }
  if (failed.length) {
    const message = `The daily job failed for ${failed.join(", ")}.`;
    throw retryOnly ? new RetryLaterError(message) : new Error(message);
  }
}

/**
 * Cleans up archived conversations that no notification cleaned up (decision
 * 123). Give it only accounts whose command mail is all handled: a reply that
 * Sifter couldn't put in the inbox yet fails the catch-up, and must not count
 * as one the owner archived. Best effort, so it throws nothing. Runs in each
 * account's queue, so it doesn't meet a reply on its way to the inbox.
 */
export async function finishMissedCleanUps(accounts: readonly DailyJobAccount[], { processor, now, deadline }: { processor: NotificationProcessor; now: () => number; deadline: number }): Promise<void> {
  for (const { account, owner, mail } of accounts) {
    try {
      const cleaned = await processor.exclusive(account, () => cleanUpMissedThreads(mail, owner, { now, deadline: Math.min(deadline, now() + MISSED_CLEAN_UP_MS) }));
      if (cleaned) log("INFO", "Cleaned up archived conversations a notification had missed.", { account, cleaned });
    } catch (error) {
      log("WARNING", "Couldn't look for missed clean-ups; the next daily job tries again.", { account, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** Makes sure the command filter (and so its label) exists, and starts or renews the account's watch. */
export function renewWatch({ account, mail, owner }: DailyJobAccount, deps: Pick<DailyJobDependencies, "topicName" | "onWatched" | "watchTimeoutMs">): Promise<{ historyId: string }> {
  const renew = async () => {
    await ensureCommandFilter(mail, owner);
    const watch = await mail.watch(["INBOX", COMMAND_LABEL], deps.topicName);
    await deps.onWatched?.(account, watch.expiration);
    return watch;
  };
  return within(renew(), deps.watchTimeoutMs ?? WATCH_TIMEOUT_MS);
}

/** The work's result, or a failure once `ms` are over. The work isn't stopped: renewing a watch late does no harm. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Renewing the watch took over ${ms / 1000} seconds.`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
