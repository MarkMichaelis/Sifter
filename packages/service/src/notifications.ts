import { log, RetryLaterError, type GmailNotification } from "./server.js";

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
 *   marked done afterwards, so no message is handled twice, whichever
 *   instance or delivery sees it;
 * - the cursor only moves past messages that are done, so a failure or a
 *   message still being handled elsewhere is picked up by a retry.
 */

/** Reads what changed in a mailbox since a history ID. */
export interface MailboxHistory {
  /**
   * Returns the IDs of messages added after `startHistoryId` (all pages) and
   * the mailbox's latest history ID. Throws HistoryExpiredError when the
   * mailbox no longer has history that far back.
   */
  listAddedMessages(account: string, startHistoryId: string): Promise<{ messageIds: string[]; historyId: string }>;
}

/** The mailbox's history no longer reaches back to the requested history ID. */
export class HistoryExpiredError extends Error {
  constructor(startHistoryId: string) {
    super(`Mailbox history no longer reaches back to ${startHistoryId}.`);
    this.name = "HistoryExpiredError";
  }
}

/**
 * Durable processing state, shared by every instance. Implementations must
 * make advanceCursor and claimMessage atomic.
 */
export interface ProcessingStateStore {
  getCursor(account: string): Promise<string | undefined>;
  /** Sets the cursor to `historyId` unless it is already at or past it. */
  advanceCursor(account: string, historyId: string): Promise<void>;
  /**
   * Claims a message until `now + leaseMs`. Returns "done" when the message
   * was already handled, and "busy" when someone else holds a claim on it
   * that hasn't expired.
   */
  claimMessage(account: string, messageId: string, now: number, leaseMs: number): Promise<ClaimResult>;
  /** Marks a claimed message as handled; it can never be claimed again. */
  completeMessage(account: string, messageId: string): Promise<void>;
  /** Gives up a claim after a failure, so a retry can claim the message at once. */
  releaseMessage(account: string, messageId: string): Promise<void>;
}

export type ClaimResult = "claimed" | "done" | "busy";

/** Handles one new message. Must not swallow transient failures: throw so it is retried. */
export type MessageHandler = (account: string, messageId: string) => Promise<void>;

export interface NotificationProcessorOptions {
  /**
   * How long a claim lasts. Longer than the Cloud Run request timeout, so a
   * claim only expires after the request that held it has been stopped.
   */
  leaseMs: number;
  now?: () => number;
}

export type ProcessResult =
  | { status: "initialized" }
  | { status: "up-to-date" }
  | { status: "history-expired" }
  | { status: "processed"; handled: number; skipped: number };

export class NotificationProcessor {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(
    private readonly history: MailboxHistory,
    private readonly store: ProcessingStateStore,
    private readonly handle: MessageHandler,
    private readonly options: NotificationProcessorOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  /** Processes a notification after any earlier one for the same account has finished. */
  process(notification: GmailNotification): Promise<ProcessResult> {
    const account = notification.emailAddress;
    const previous = this.queues.get(account) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.processNow(account, notification.historyId));
    this.queues.set(account, run);
    // Forget the queue once it drains, so idle accounts hold no memory.
    void run
      .catch(() => undefined)
      .then(() => {
        if (this.queues.get(account) === run) this.queues.delete(account);
      });
    return run;
  }

  private async processNow(account: string, notifiedHistoryId: string): Promise<ProcessResult> {
    const cursor = await this.store.getCursor(account);
    if (cursor === undefined) {
      // No starting point yet: start here. Anything earlier is the daily catch-up's job.
      await this.store.advanceCursor(account, notifiedHistoryId);
      log("INFO", "Started the history cursor for an account.", { account, historyId: notifiedHistoryId });
      return { status: "initialized" };
    }
    if (BigInt(notifiedHistoryId) <= BigInt(cursor)) return { status: "up-to-date" };

    let changes: { messageIds: string[]; historyId: string };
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

    let handled = 0;
    let skipped = 0;
    let busy = false;
    for (const messageId of new Set(changes.messageIds)) {
      const claim = await this.store.claimMessage(account, messageId, this.now(), this.options.leaseMs);
      if (claim === "done") {
        skipped++;
        continue;
      }
      if (claim === "busy") {
        // Another delivery is handling it right now.
        busy = true;
        continue;
      }
      try {
        await this.handle(account, messageId);
      } catch (error) {
        await this.store.releaseMessage(account, messageId);
        throw error;
      }
      await this.store.completeMessage(account, messageId);
      handled++;
    }
    if (busy) {
      // Don't move the cursor past a message that may still fail elsewhere.
      throw new RetryLaterError("A message in this notification is still being handled by another delivery.");
    }
    await this.store.advanceCursor(account, changes.historyId);
    return { status: "processed", handled, skipped };
  }
}

type MessageState = { done: true } | { done: false; leaseUntil: number };

/** Keeps processing state in memory: for tests and local runs only, since it doesn't survive a restart. */
export class InMemoryProcessingStateStore implements ProcessingStateStore {
  private readonly cursors = new Map<string, string>();
  private readonly messages = new Map<string, MessageState>();

  async getCursor(account: string): Promise<string | undefined> {
    return this.cursors.get(account);
  }

  async advanceCursor(account: string, historyId: string): Promise<void> {
    const current = this.cursors.get(account);
    if (current === undefined || BigInt(historyId) > BigInt(current)) this.cursors.set(account, historyId);
  }

  async claimMessage(account: string, messageId: string, now: number, leaseMs: number): Promise<ClaimResult> {
    const key = messageKey(account, messageId);
    const state = this.messages.get(key);
    if (state?.done) return "done";
    if (state && state.leaseUntil > now) return "busy";
    this.messages.set(key, { done: false, leaseUntil: now + leaseMs });
    return "claimed";
  }

  async completeMessage(account: string, messageId: string): Promise<void> {
    this.messages.set(messageKey(account, messageId), { done: true });
  }

  async releaseMessage(account: string, messageId: string): Promise<void> {
    const key = messageKey(account, messageId);
    if (!this.messages.get(key)?.done) this.messages.delete(key);
  }
}

function messageKey(account: string, messageId: string): string {
  return `${account}\u0000${messageId}`;
}
