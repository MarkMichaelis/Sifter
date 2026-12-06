import { describe, expect, it } from "vitest";
import {
  HistoryExpiredError,
  InMemoryProcessingStateStore,
  NotificationProcessor,
  type MailboxHistory,
} from "../src/notifications.js";
import { RetryLaterError } from "../src/server.js";

const ACCOUNT = "user@example.com";

/** A fake mailbox history: each message was added at a history ID. */
class FakeHistory implements MailboxHistory {
  readonly calls: string[] = [];
  latest = 0n;
  expired = false;
  /** Message IDs reported again in every later range, as overlapping history records can. */
  readonly reReported: string[] = [];
  private readonly added: { id: string; at: bigint }[] = [];

  add(id: string): string {
    this.latest += 10n;
    this.added.push({ id, at: this.latest });
    return String(this.latest);
  }

  async listAddedMessages(_account: string, startHistoryId: string) {
    this.calls.push(startHistoryId);
    if (this.expired) throw new HistoryExpiredError(startHistoryId);
    const start = BigInt(startHistoryId);
    return {
      messageIds: [...this.reReported, ...this.added.filter((m) => m.at > start).map((m) => m.id)],
      historyId: String(this.latest),
    };
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(options: { now?: () => number } = {}) {
  const history = new FakeHistory();
  const store = new InMemoryProcessingStateStore();
  const handled: string[] = [];
  let handler = async (_account: string, messageId: string) => void handled.push(messageId);
  const processor = new NotificationProcessor(history, store, (a, m) => handler(a, m), {
    leaseMs: 15 * 60_000,
    now: options.now ?? (() => 1_000),
  });
  return {
    history,
    store,
    handled,
    processor,
    setHandler(h: typeof handler) {
      handler = h;
    },
  };
}

describe("NotificationProcessor", () => {
  it("starts the cursor at the first notification without reading older history", async () => {
    const { history, store, processor, handled } = setup();
    const historyId = history.add("m1");

    const result = await processor.process({ emailAddress: ACCOUNT, historyId });

    expect(result.status).toBe("initialized");
    expect(history.calls).toEqual([]);
    expect(handled).toEqual([]);
    expect(await store.getCursor(ACCOUNT)).toBe(historyId);
  });

  it("handles each new message once and advances the cursor", async () => {
    const { history, store, processor, handled } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    history.add("m1");
    const latest = history.add("m2");

    const result = await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(result).toMatchObject({ status: "processed", handled: 2 });
    expect(handled).toEqual(["m1", "m2"]);
    expect(await store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("does nothing for a redelivered notification", async () => {
    const { history, store, processor, handled } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    await processor.process({ emailAddress: ACCOUNT, historyId: latest });
    history.calls.length = 0;

    const result = await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(result.status).toBe("up-to-date");
    expect(history.calls).toEqual([]);
    expect(handled).toEqual(["m1"]);
  });

  it("never handles a message twice when history ranges overlap", async () => {
    const { history, store, processor, handled } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    await processor.process({ emailAddress: ACCOUNT, historyId: latest });
    history.reReported.push("m1");
    const next = history.add("m2");

    await processor.process({ emailAddress: ACCOUNT, historyId: next });

    expect(handled).toEqual(["m1", "m2"]);
  });

  it("serialises concurrent notifications for the same account", async () => {
    const { history, store, processor, handled, setHandler } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    const gate = deferred();
    let running = 0;
    let maxRunning = 0;
    setHandler(async (_a, id) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await gate.promise;
      handled.push(id);
      running--;
    });

    const first = processor.process({ emailAddress: ACCOUNT, historyId: latest });
    const redelivery = processor.process({ emailAddress: ACCOUNT, historyId: latest });
    await new Promise((r) => setTimeout(r, 10));
    gate.resolve();

    expect((await first).status).toBe("processed");
    expect((await redelivery).status).toBe("up-to-date");
    expect(handled).toEqual(["m1"]);
    expect(maxRunning).toBe(1);
  });

  it("does not make one account wait for another", async () => {
    const { history, store, processor, setHandler } = setup();
    const other = "other@example.com";
    await store.advanceCursor(ACCOUNT, history.add("old"));
    await store.advanceCursor(other, "10");
    const latest = history.add("m1");
    const gate = deferred();
    setHandler(async (account) => {
      if (account === ACCOUNT) await gate.promise;
    });

    const slow = processor.process({ emailAddress: ACCOUNT, historyId: latest });
    const fast = await processor.process({ emailAddress: other, historyId: latest });

    expect(fast.status).toBe("processed");
    gate.resolve();
    await slow;
  });

  it("keeps the cursor and releases the message when the handler fails, so a retry handles it", async () => {
    const { history, store, processor, handled, setHandler } = setup();
    const start = history.add("old");
    await store.advanceCursor(ACCOUNT, start);
    history.add("m1");
    const latest = history.add("m2");
    setHandler(async (_a, id) => {
      if (id === "m2") throw new Error("transient");
      handled.push(id);
    });

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toThrow("transient");
    expect(await store.getCursor(ACCOUNT)).toBe(start);

    setHandler(async (_a, id) => void handled.push(id));
    await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(handled).toEqual(["m1", "m2"]);
    expect(await store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("asks for a retry without moving the cursor past a message another instance is handling", async () => {
    const { history, store, processor, handled } = setup();
    const start = history.add("old");
    await store.advanceCursor(ACCOUNT, start);
    const latest = history.add("m1");
    expect(await store.claimMessage(ACCOUNT, "m1", 1_000, 15 * 60_000)).toBe("claimed");

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toBeInstanceOf(
      RetryLaterError,
    );

    expect(handled).toEqual([]);
    expect(await store.getCursor(ACCOUNT)).toBe(start);
  });

  it("takes over a message whose claim has expired", async () => {
    let now = 1_000;
    const { history, store, processor, handled } = setup({ now: () => now });
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    await store.claimMessage(ACCOUNT, "m1", now, 15 * 60_000);
    now += 15 * 60_000 + 1;

    await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(handled).toEqual(["m1"]);
  });

  it("jumps the cursor ahead when Gmail no longer has the history, leaving the gap to the daily catch-up", async () => {
    const { history, store, processor, handled } = setup();
    await store.advanceCursor(ACCOUNT, "5");
    const latest = history.add("m1");
    history.expired = true;

    const result = await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(result.status).toBe("history-expired");
    expect(handled).toEqual([]);
    expect(await store.getCursor(ACCOUNT)).toBe(latest);
  });
});

describe("InMemoryProcessingStateStore", () => {
  it("only moves the cursor forward, comparing history IDs as numbers", async () => {
    const store = new InMemoryProcessingStateStore();
    await store.advanceCursor(ACCOUNT, "100");
    await store.advanceCursor(ACCOUNT, "99");
    expect(await store.getCursor(ACCOUNT)).toBe("100");
    await store.advanceCursor(ACCOUNT, "1000");
    expect(await store.getCursor(ACCOUNT)).toBe("1000");
  });

  it("refuses to claim a message that is claimed or done", async () => {
    const store = new InMemoryProcessingStateStore();
    expect(await store.claimMessage(ACCOUNT, "m1", 0, 10)).toBe("claimed");
    expect(await store.claimMessage(ACCOUNT, "m1", 5, 10)).toBe("busy");
    await store.completeMessage(ACCOUNT, "m1");
    expect(await store.claimMessage(ACCOUNT, "m1", 1_000_000, 10)).toBe("done");
  });

  it("keeps accounts apart", async () => {
    const store = new InMemoryProcessingStateStore();
    expect(await store.claimMessage(ACCOUNT, "m1", 0, 10)).toBe("claimed");
    expect(await store.claimMessage("other@example.com", "m1", 0, 10)).toBe("claimed");
  });
});
