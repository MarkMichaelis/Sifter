import { randomUUID } from "node:crypto";
import { HistoryExpiredError } from "@sifter/gmail";
import { isHistoryId, log, RetryLaterError, type GmailNotification } from "./server.js";

export { HistoryExpiredError };

/**
 * Idempotent processing of Gmail push notifications.
 *
 * Pub/Sub delivers at least once and redelivers a notification that isn't
 * acknowledged within its deadline, even while the first delivery is still
 * running, and Cloud Run may run more than one instance. So:
 *
 * - each account keeps a history cursor that only moves forward, and a
 *   notification at or below it does nothing;
 * - within an instance, an account's notifications run one at a time;
 * - each new message is claimed by its message ID before it is handled and
 *   marked done afterwards, so no two deliveries handle it at the same time
 *   and a finished message is never handled again;
 * - messages run oldest first and processing stops at the first one that
 *   can't finish, so commands keep their order;
 * - the cursor only moves past messages that are done, so a failure or a
 *   message still being handled elsewhere is picked up by a retry.
 *
 * This is still at least once: if an instance dies after the handler's work
 * but before the message is marked done, the message runs again once its
 * claim expires. Handlers must therefore be safe to run twice.
 */

/** How long a claim lasts: well past the Cloud Run request timeout (300 s) and the handler deadline. */
export const DEFAULT_LEASE_MS = 15 * 60_000;
/**
 * How long one notification's messages may take before the processor stops
 * waiting and leaves the rest to a retry: under the Cloud Run request timeout.
 */
export const DEFAULT_HANDLER_TIMEOUT_MS = 240_000;

/** Reads what changed in a mailbox since a history ID. */
export interface MailboxHistory {
  /**
   * Returns the IDs of messages added after `startHistoryId` (all pages),
   * oldest first, and the mailbox's history ID from the list response (not
   * the last record's ID). Take that ID from the first page, so it is never
   * newer than the records listed, or a message added in between would be
   * skipped. `archivedThreadIds` lists, once each, the threads that had a
   * message taken out of the inbox in the same range. Throws HistoryExpiredError
   * when the mailbox no longer has history that far back.
   */
  listAddedMessages(account: string, startHistoryId: string): Promise<{ messageIds: string[]; archivedThreadIds?: string[]; historyId: string }>;
}

export type ClaimResult = { status: "claimed"; token: string } | { status: "done" } | { status: "busy" };

/**
 * Durable processing state, shared by every instance. Implementations must
 * make each method atomic, and completeMessage and releaseMessage must do
 * nothing when the token no longer holds the claim (it expired and someone
 * else claimed the message).
 */
export interface ProcessingStateStore {
  getCursor(account: string): Promise<string | undefined>;
  /** Sets the cursor to `historyId` unless it is already at or past it. Rejects an ID that isn't decimal. */
  advanceCursor(account: string, historyId: string): Promise<void>;
  /**
   * Claims a message until `now + leaseMs`. Returns "done" when the message
   * was already handled, and "busy" when someone else holds a claim on it
   * that hasn't expired.
   */
  claimMessage(account: string, messageId: string, now: number, leaseMs: number): Promise<ClaimResult>;
  /** Marks a claimed message as handled; it can never be claimed again. */
  completeMessage(account: string, messageId: string, token: string): Promise<void>;
  /** Gives up a claim after a failure, so a retry can claim the message at once. */
  releaseMessage(account: string, messageId: string, token: string): Promise<void>;
}

/**
 * Handles one new message. Throw on a transient failure so it is retried;
 * a permanent failure is the handler's to record (the `_sift/error` label),
 * not to throw, or it holds up every later message for the account until
 * its notification expires. Must be safe to run twice for the same message,
 * and must stop when `signal` aborts.
 */
export type MessageHandler = (account: string, messageId: string, signal: AbortSignal) => Promise<void>;

/**
 * Handles a thread that had a message taken out of the inbox (decision 80).
 * Runs with no claim, so it must be safe to run any number of times. Best
 * effort: a failure is logged, and the daily job looks for what was missed
 * (decision 123).
 */
export type ArchiveHandler = (account: string, threadId: string) => Promise<void>;

/** At most this many archived threads are checked per notification; one costs a thread read. */
export const MAX_ARCHIVED_THREADS_PER_RUN = 50;

export interface NotificationProcessorOptions {
  /** How long a claim lasts. Default DEFAULT_LEASE_MS. */
  leaseMs?: number;
  /** How long to wait for one notification's messages. Default DEFAULT_HANDLER_TIMEOUT_MS. Must be under leaseMs. */
  handlerTimeoutMs?: number;
  now?: () => number;
  /** Runs for each thread taken out of the inbox, after the new messages; none when unset. */
  onArchived?: ArchiveHandler;
}

export type ProcessResult =
  | { status: "initialized" }
  | { status: "up-to-date" }
  | { status: "history-expired" }
  | { status: "processed"; handled: number; skipped: number };

/** A message ran past the notification's time budget; Pub/Sub retries it after its backoff. */
class HandlerTimeoutError extends RetryLaterError {
  constructor(messageId: string, ms: number) {
    super(`Handling message ${messageId} took longer than ${ms} ms.`);
    this.name = "HandlerTimeoutError";
  }
}

export class NotificationProcessor {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly handlerTimeoutMs: number;
  private readonly onArchived: ArchiveHandler | undefined;

  constructor(
    private readonly history: MailboxHistory,
    private readonly store: ProcessingStateStore,
    private readonly handle: MessageHandler,
    options: NotificationProcessorOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.handlerTimeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
    this.onArchived = options.onArchived;
    if (this.handlerTimeoutMs >= this.leaseMs) throw new Error("handlerTimeoutMs must be shorter than leaseMs.");
  }

  /**
   * Processes a notification after any earlier one for the same account has
   * finished. `deadline` (epoch ms) overrides the usual budget, for a caller
   * that shares one budget across several runs (the daily job).
   */
  process(notification: GmailNotification, deadline?: number): Promise<ProcessResult> {
    if (!isHistoryId(notification.historyId)) {
      return Promise.reject(new Error(`Not a Gmail history ID: ${JSON.stringify(notification.historyId)}.`));
    }
    // The budget counts from arrival, including the wait behind earlier notifications.
    deadline ??= this.now() + this.handlerTimeoutMs;
    return this.enqueue(notification.emailAddress, () => this.processNow(notification.emailAddress, notification.historyId, deadline));
  }

  /**
   * Handles messages found some other way than history (the daily catch-up),
   * oldest first as given, in the account's queue with its notifications.
   * Each is claimed like a notified message, so one already done is skipped
   * and none is handled twice; it stops at the first that can't finish. The
   * queue orders work within this instance only: another instance can handle
   * a different command for the same account at the same time. The cursor doesn't move. `deadline` is as for `process`.
   */
  catchUp(account: string, messageIds: readonly string[], deadline?: number): Promise<{ handled: number; skipped: number }> {
    deadline ??= this.now() + this.handlerTimeoutMs;
    return this.enqueue(account, () => this.handleInOrder(account, messageIds, deadline));
  }

  /**
   * Runs `work` in the account's queue, as a message would be handled: after
   * earlier work for the account on this instance, and before later work.
   */
  exclusive<T>(account: string, work: () => Promise<T>): Promise<T> {
    return this.enqueue(account, work);
  }

  /** Runs `work` after any earlier work for the same account has finished. */
  private enqueue<T>(account: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(account) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    this.queues.set(account, run);
    // Forget the queue once it drains, so idle accounts hold no memory.
    void run
      .catch(() => undefined)
      .then(() => {
        if (this.queues.get(account) === run) this.queues.delete(account);
      });
    return run;
  }

  private async processNow(account: string, notifiedHistoryId: string, deadline: number): Promise<ProcessResult> {
    const cursor = await this.store.getCursor(account);
    if (cursor === undefined) {
      // No starting point yet: start here. Anything earlier is the daily catch-up's job.
      await this.store.advanceCursor(account, notifiedHistoryId);
      log("INFO", "Started the history cursor for an account.", { account, historyId: notifiedHistoryId });
      return { status: "initialized" };
    }
    if (BigInt(notifiedHistoryId) <= BigInt(cursor)) return { status: "up-to-date" };

    let changes: { messageIds: string[]; archivedThreadIds?: string[]; historyId: string };
    try {
      changes = await this.history.listAddedMessages(account, cursor);
    } catch (error) {
      if (!(error instanceof HistoryExpiredError)) throw error;
      await this.store.advanceCursor(account, notifiedHistoryId);
      log("WARNING", "Mailbox history expired; the daily catch-up will cover the gap.", {
        account,
        cursor,
        historyId: notifiedHistoryId,
      });
      return { status: "history-expired" };
    }
    if (!isHistoryId(changes.historyId)) throw new Error("Mailbox history returned a malformed history ID.");

    // Messages run in history order, oldest first, and the loop stops at the
    // first one that can't finish, so a later command (a "yes" after a
    // revision) never overtakes an earlier one.
    const { handled, skipped } = await this.handleInOrder(account, changes.messageIds, deadline);
    // Then archived threads, after the commands in them were handled. Best effort, so it never holds the cursor
    // or later commands: a failure is logged, and threads past the cap or the time budget are left to the daily job (decisions 80 and 123).
    if (this.onArchived) await this.cleanUpArchived(account, [...new Set(changes.archivedThreadIds ?? [])], deadline);
    // Every listed message is done, so the cursor can move up to what the listing covered.
    await this.store.advanceCursor(account, changes.historyId);
    if (BigInt(changes.historyId) < BigInt(notifiedHistoryId)) {
      throw new RetryLaterError("Mailbox history doesn't reach the notification's history ID yet.");
    }
    return { status: "processed", handled, skipped };
  }

  private async cleanUpArchived(account: string, threadIds: readonly string[], deadline: number): Promise<void> {
    let done = 0;
    for (const threadId of threadIds) {
      if (done >= MAX_ARCHIVED_THREADS_PER_RUN || deadline - this.now() <= 0) {
        log("WARNING", "Skipped the clean-up of some archived conversations.", { account, skipped: threadIds.length - done });
        return;
      }
      done++;
      try {
        await this.onArchived!(account, threadId);
      } catch (error) {
        log("WARNING", "Couldn't clean up an archived conversation; it was left as it is.", {
          account,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Claims, handles and completes each message in order, stopping at the first that can't finish. */
  private async handleInOrder(account: string, messageIds: readonly string[], deadline: number): Promise<{ handled: number; skipped: number }> {
    let handled = 0;
    let skipped = 0;
    for (const messageId of new Set(messageIds)) {
      if (deadline - this.now() <= 0) {
        throw new RetryLaterError("This run used its time budget; the rest waits for a retry.");
      }
      const claim = await this.store.claimMessage(account, messageId, this.now(), this.leaseMs);
      if (claim.status === "done") {
        skipped++;
        continue;
      }
      if (claim.status === "busy") {
        throw new RetryLaterError("A message in this run is still being handled by another delivery.");
      }
      try {
        await this.handleWithTimeout(account, messageId, claim.token, Math.max(deadline - this.now(), 1));
      } catch (error) {
        // A timed-out handler may still be running: keep its claim until the lease expires.
        if (!(error instanceof HandlerTimeoutError)) await this.release(account, messageId, claim.token);
        throw error;
      }
      await this.store.completeMessage(account, messageId, claim.token);
      handled++;
    }
    return { handled, skipped };
  }

  private async handleWithTimeout(account: string, messageId: string, token: string, ms: number): Promise<void> {
    const controller = new AbortController();
    const work = this.handle(account, messageId, controller.signal);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject first, so the race settles on the timeout even if the handler rejects as soon as it is aborted.
        reject(new HandlerTimeoutError(messageId, ms));
        controller.abort();
      }, ms);
    });
    try {
      await Promise.race([work, timeout]);
    } catch (error) {
      if (error instanceof HandlerTimeoutError) this.finishLate(account, messageId, token, work);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Marks an abandoned handler's message done if it still succeeds, so it isn't run again. */
  private finishLate(account: string, messageId: string, token: string, work: Promise<void>): void {
    work.then(
      () => this.store.completeMessage(account, messageId, token),
      (error: unknown) => {
        log("WARNING", "A message handler failed after it timed out; releasing it for a retry.", {
          account,
          messageId,
          error: error instanceof Error ? error.message : String(error),
        });
        // The handler has stopped, so the message can be retried at once.
        return this.release(account, messageId, token);
      },
    ).catch(() => undefined);
  }

  private async release(account: string, messageId: string, token: string): Promise<void> {
    try {
      await this.store.releaseMessage(account, messageId, token);
    } catch (error) {
      // The claim then simply lapses when its lease expires.
      log("WARNING", "Releasing a message claim failed.", {
        account,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

type MessageState = { done: true } | { done: false; leaseUntil: number; token: string };

/**
 * Keeps processing state in memory, for tests and local runs only. Never use
 * it on Cloud Run: it isn't shared between instances, it is lost when the
 * service scales to zero (so every cold start would skip the message that
 * woke it), and it never forgets a handled message.
 */
export class InMemoryProcessingStateStore implements ProcessingStateStore {
  private readonly cursors = new Map<string, string>();
  private readonly messages = new Map<string, MessageState>();

  async getCursor(account: string): Promise<string | undefined> {
    return this.cursors.get(account);
  }

  async advanceCursor(account: string, historyId: string): Promise<void> {
    if (!isHistoryId(historyId)) throw new Error(`Not a Gmail history ID: ${JSON.stringify(historyId)}.`);
    const current = this.cursors.get(account);
    if (current === undefined || BigInt(historyId) > BigInt(current)) this.cursors.set(account, historyId);
  }

  async claimMessage(account: string, messageId: string, now: number, leaseMs: number): Promise<ClaimResult> {
    const key = messageKey(account, messageId);
    const state = this.messages.get(key);
    if (state?.done) return { status: "done" };
    if (state && state.leaseUntil > now) return { status: "busy" };
    const token = randomUUID();
    this.messages.set(key, { done: false, leaseUntil: now + leaseMs, token });
    return { status: "claimed", token };
  }

  async completeMessage(account: string, messageId: string, token: string): Promise<void> {
    const key = messageKey(account, messageId);
    if (this.holds(key, token)) this.messages.set(key, { done: true });
  }

  async releaseMessage(account: string, messageId: string, token: string): Promise<void> {
    const key = messageKey(account, messageId);
    if (this.holds(key, token)) this.messages.delete(key);
  }

  private holds(key: string, token: string): boolean {
    const state = this.messages.get(key);
    return state !== undefined && !state.done && state.token === token;
  }
}

function messageKey(account: string, messageId: string): string {
  return `${account}\u0000${messageId}`;
}
