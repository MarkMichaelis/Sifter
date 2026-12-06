import { randomUUID } from "node:crypto";
import { isHistoryId, log, RetryLaterError, type GmailNotification } from "./server.js";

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
 * - the cursor only moves past messages that are done, so a failure or a
 *   message still being handled elsewhere is picked up by a retry.
 *
 * This is still at least once: if an instance dies after the handler's work
 * but before the message is marked done, the message runs again once its
 * claim expires. Handlers must therefore be safe to run twice.
 */

/** How long a claim lasts: well past the Cloud Run request timeout (300 s) and the handler deadline. */
export const DEFAULT_LEASE_MS = 15 * 60_000;
/** How long one message may take before the processor stops waiting for it: under the request timeout. */
export const DEFAULT_HANDLER_TIMEOUT_MS = 240_000;

/** Reads what changed in a mailbox since a history ID. */
export interface MailboxHistory {
  /**
   * Returns the IDs of messages added after `startHistoryId` (all pages) and
   * the history ID the listing covers up to. That ID must not be newer than
   * the records listed (take it from the first page, or before reading), or
   * a message added in between would be skipped. Throws HistoryExpiredError
   * when the mailbox no longer has history that far back.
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
 * not to throw, or the message is retried until its notification expires.
 * Must be safe to run twice for the same message, and should stop when
 * `signal` aborts.
 */
export type MessageHandler = (account: string, messageId: string, signal: AbortSignal) => Promise<void>;

export interface NotificationProcessorOptions {
  /** How long a claim lasts. Default DEFAULT_LEASE_MS. */
  leaseMs?: number;
  /** How long to wait for one message. Default DEFAULT_HANDLER_TIMEOUT_MS. Must be well under leaseMs. */
  handlerTimeoutMs?: number;
  now?: () => number;
}

export type ProcessResult =
  | { status: "initialized" }
  | { status: "up-to-date" }
  | { status: "history-expired" }
  | { status: "processed"; handled: number; skipped: number };

class HandlerTimeoutError extends Error {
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

  constructor(
    private readonly history: MailboxHistory,
    private readonly store: ProcessingStateStore,
    private readonly handle: MessageHandler,
    options: NotificationProcessorOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.handlerTimeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
    if (this.handlerTimeoutMs >= this.leaseMs) throw new Error("handlerTimeoutMs must be shorter than leaseMs.");
  }

  /** Processes a notification after any earlier one for the same account has finished. */
  process(notification: GmailNotification): Promise<ProcessResult> {
    if (!isHistoryId(notification.historyId)) {
      return Promise.reject(new Error(`Not a Gmail history ID: ${JSON.stringify(notification.historyId)}.`));
    }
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
    if (!isHistoryId(changes.historyId)) throw new Error("Mailbox history returned a malformed history ID.");

    let handled = 0;
    let skipped = 0;
    let busy = false;
    let failure: unknown;
    for (const messageId of new Set(changes.messageIds)) {
      const claim = await this.store.claimMessage(account, messageId, this.now(), this.leaseMs);
      if (claim.status === "done") {
        skipped++;
        continue;
      }
      if (claim.status === "busy") {
        // Another delivery is handling it right now.
        busy = true;
        continue;
      }
      try {
        await this.handleWithTimeout(account, messageId);
      } catch (error) {
        // Keep going, so one failing message doesn't hold up the rest.
        failure ??= error;
        log("WARNING", "Handling a message failed; it will be retried.", {
          account,
          messageId,
          error: error instanceof Error ? error.message : String(error),
        });
        // A timed-out handler may still be running: keep its claim until the lease expires.
        if (!(error instanceof HandlerTimeoutError)) await this.release(account, messageId, claim.token);
        continue;
      }
      await this.store.completeMessage(account, messageId, claim.token);
      handled++;
    }
    // The cursor never moves past a message that isn't done.
    if (failure !== undefined) throw failure;
    if (busy) throw new RetryLaterError("A message in this notification is still being handled by another delivery.");
    if (BigInt(changes.historyId) < BigInt(notifiedHistoryId)) {
      throw new RetryLaterError("Mailbox history doesn't reach the notification's history ID yet.");
    }
    await this.store.advanceCursor(account, changes.historyId);
    return { status: "processed", handled, skipped };
  }

  private async handleWithTimeout(account: string, messageId: string): Promise<void> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new HandlerTimeoutError(messageId, this.handlerTimeoutMs));
      }, this.handlerTimeoutMs);
    });
    try {
      await Promise.race([this.handle(account, messageId, controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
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
