import { describe, expect, it } from "vitest";
import {
  HistoryExpiredError,
  InMemoryProcessingStateStore,
  MAX_ARCHIVED_THREADS_PER_RUN,
  NotificationProcessor,
  type MailboxHistory,
  type MessageHandler,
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
  private readonly archived: { threadId: string; at: bigint }[] = [];

  archive(threadId: string): string {
    this.latest += 10n;
    this.archived.push({ threadId, at: this.latest });
    return String(this.latest);
  }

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
      archivedThreadIds: this.archived.filter((t) => t.at > start).map((t) => t.threadId),
      historyId: String(this.latest),
    };
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(options: { now?: () => number; handlerTimeoutMs?: number; store?: InMemoryProcessingStateStore } = {}) {
  const history = new FakeHistory();
  const store = options.store ?? new InMemoryProcessingStateStore();
  const handled: string[] = [];
  let handler: MessageHandler = async (_account, messageId) => void handled.push(messageId);
  const processor = new NotificationProcessor(history, store, (a, m, signal) => handler(a, m, signal), {
    leaseMs: 15 * 60_000,
    handlerTimeoutMs: options.handlerTimeoutMs ?? 60_000,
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

  it("stops at a failing message so commands keep their order, keeps the cursor and retries from there", async () => {
    const { history, store, processor, handled, setHandler } = setup();
    const start = history.add("old");
    await store.advanceCursor(ACCOUNT, start);
    history.add("m1");
    history.add("m2");
    const latest = history.add("m3");
    setHandler(async (_a, id) => {
      if (id === "m2") throw new Error("transient");
      handled.push(id);
    });

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toThrow("transient");
    expect(handled).toEqual(["m1"]);
    expect(await store.getCursor(ACCOUNT)).toBe(start);

    setHandler(async (_a, id) => void handled.push(id));
    await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(handled).toEqual(["m1", "m2", "m3"]);
    expect(await store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("still reports the handler's failure when releasing its claim fails", async () => {
    const { history, store, processor, setHandler } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    setHandler(async () => {
      throw new Error("transient");
    });
    store.releaseMessage = async () => {
      throw new Error("store unavailable");
    };

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toThrow("transient");
  });

  it("refuses a lease that isn't longer than the handler timeout", () => {
    expect(
      () =>
        new NotificationProcessor(new FakeHistory(), new InMemoryProcessingStateStore(), async () => {}, {
          leaseMs: 1_000,
          handlerTimeoutMs: 1_000,
        }),
    ).toThrow(/shorter than leaseMs/);
  });

  it("refuses a malformed history ID from the mailbox history", async () => {
    const { history, store, processor } = setup();
    const start = history.add("old");
    await store.advanceCursor(ACCOUNT, start);
    const latest = history.add("m1");
    history.listAddedMessages = async () => ({ messageIds: ["m1"], historyId: "abc" });

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toThrow(/history ID/);
    expect(await store.getCursor(ACCOUNT)).toBe(start);
  });

  it("does not let a failed run stop the next queued notification", async () => {
    const { history, store, processor, handled, setHandler } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    const gate = deferred();
    let calls = 0;
    setHandler(async (_a, id) => {
      calls++;
      await gate.promise;
      if (calls === 1) throw new Error("transient");
      handled.push(id);
    });

    const first = processor.process({ emailAddress: ACCOUNT, historyId: latest });
    const second = processor.process({ emailAddress: ACCOUNT, historyId: latest });
    gate.resolve();

    await expect(first).rejects.toThrow("transient");
    expect((await second).status).toBe("processed");
    expect(handled).toEqual(["m1"]);
  });

  it("handles a message listed twice in one history range once", async () => {
    const { history, store, processor, handled } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    history.reReported.push("m1");
    const latest = history.add("m1");

    await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(handled).toEqual(["m1"]);
  });

  it("handles each message once when two instances share one store", async () => {
    const store = new InMemoryProcessingStateStore();
    const a = setup({ store });
    await store.advanceCursor(ACCOUNT, a.history.add("old"));
    const latest = a.history.add("m1");
    const b = setup({ store });
    b.history.add("old");
    b.history.add("m1");
    const gate = deferred();
    a.setHandler(async (_x, id) => {
      await gate.promise;
      a.handled.push(id);
    });

    const first = a.processor.process({ emailAddress: ACCOUNT, historyId: latest });
    await new Promise((r) => setTimeout(r, 0));
    await expect(b.processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toBeInstanceOf(
      RetryLaterError,
    );
    gate.resolve();
    await first;
    expect((await b.processor.process({ emailAddress: ACCOUNT, historyId: latest })).status).toBe("up-to-date");

    expect(a.handled).toEqual(["m1"]);
    expect(b.handled).toEqual([]);
  });

  it("gives up on a handler that runs too long: signals it to stop, keeps its claim and starts nothing else", async () => {
    const { history, store, processor, setHandler } = setup({ handlerTimeoutMs: 5 });
    const start = history.add("old");
    await store.advanceCursor(ACCOUNT, start);
    history.add("m1");
    const latest = history.add("m2");
    const started: string[] = [];
    let signal: AbortSignal | undefined;
    setHandler((_a, id, s) => {
      started.push(id);
      signal = s;
      return new Promise(() => {});
    });

    const run = processor.process({ emailAddress: ACCOUNT, historyId: latest });
    await expect(run).rejects.toThrow(/took longer/);
    await expect(run).rejects.toBeInstanceOf(RetryLaterError);

    expect(started).toEqual(["m1"]);
    expect(signal?.aborted).toBe(true);
    expect(await store.getCursor(ACCOUNT)).toBe(start);
    // The abandoned handler may still be running, so the claim holds until its lease expires.
    expect((await store.claimMessage(ACCOUNT, "m1", 2_000, 10)).status).toBe("busy");
  });

  it("marks a message done when its handler finishes after the timeout", async () => {
    const { history, store, processor, setHandler } = setup({ handlerTimeoutMs: 5 });
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    const gate = deferred();
    setHandler(() => gate.promise);

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toThrow(/took longer/);
    gate.resolve();
    await new Promise((r) => setTimeout(r, 0));

    expect((await store.claimMessage(ACCOUNT, "m1", 2_000, 10)).status).toBe("done");
  });

  it("releases the claim when a timed-out handler stops with an error", async () => {
    const { history, store, processor, setHandler } = setup({ handlerTimeoutMs: 5 });
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    setHandler(
      (_a, _id, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    );

    const result = processor.process({ emailAddress: ACCOUNT, historyId: latest });
    await expect(result).rejects.toBeInstanceOf(RetryLaterError);
    await new Promise((r) => setTimeout(r, 0));

    expect((await store.claimMessage(ACCOUNT, "m1", 2_000, 10)).status).toBe("claimed");
  });

  it("counts the time spent waiting behind an earlier notification against the budget", async () => {
    let now = 1_000;
    const { history, store, processor, handled, setHandler } = setup({ now: () => now, handlerTimeoutMs: 100_000 });
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const first = history.add("m1");
    const gate = deferred();
    const started = deferred();
    setHandler(async (_a, id) => {
      started.resolve();
      await gate.promise;
      handled.push(id);
      now += 100_000;
    });

    const run1 = processor.process({ emailAddress: ACCOUNT, historyId: first });
    await started.promise;
    now += 50_000;
    const second = history.add("m2");
    const run2 = processor.process({ emailAddress: ACCOUNT, historyId: second });
    gate.resolve();

    expect((await run1).status).toBe("processed");
    // run2 arrived 50 s in and waited 100 s behind run1: its 100 s budget is spent.
    await expect(run2).rejects.toBeInstanceOf(RetryLaterError);
    expect(handled).toEqual(["m1"]);
  });

  it("stops claiming new messages once the notification's time budget is spent", async () => {
    let now = 1_000;
    const { history, store, processor, handled, setHandler } = setup({ now: () => now, handlerTimeoutMs: 100_000 });
    const start = history.add("old");
    await store.advanceCursor(ACCOUNT, start);
    history.add("m1");
    const latest = history.add("m2");
    setHandler(async (_a, id) => {
      handled.push(id);
      now += 100_000;
    });

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toBeInstanceOf(
      RetryLaterError,
    );
    expect(handled).toEqual(["m1"]);
    expect(await store.getCursor(ACCOUNT)).toBe(start);

    await processor.process({ emailAddress: ACCOUNT, historyId: latest });
    expect(handled).toEqual(["m1", "m2"]);
  });

  it("runs a message again only after its lease expires when marking it done fails", async () => {
    let now = 1_000;
    const store = new InMemoryProcessingStateStore();
    const { history, processor, handled } = setup({ now: () => now, store });
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");
    const complete = store.completeMessage.bind(store);
    store.completeMessage = async () => {
      throw new Error("store unavailable");
    };

    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toThrow("store unavailable");
    store.completeMessage = complete;
    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).rejects.toBeInstanceOf(
      RetryLaterError,
    );
    now += 15 * 60_000 + 1;
    await processor.process({ emailAddress: ACCOUNT, historyId: latest });

    expect(handled).toEqual(["m1", "m1"]);
  });

  it("asks for a retry when Gmail's history is behind the notification", async () => {
    const { history, store, processor } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.add("m1");

    await expect(
      processor.process({ emailAddress: ACCOUNT, historyId: String(BigInt(latest) + 100n) }),
    ).rejects.toBeInstanceOf(RetryLaterError);
    // Everything listed is done, so the cursor can move up to what Gmail has.
    expect(await store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("refuses a history ID that isn't a decimal number, before touching the cursor", async () => {
    const { store, processor } = setup();
    for (const historyId of ["abc", "", " 12 ", "0x10", "1e+21", "1.5"]) {
      await expect(processor.process({ emailAddress: ACCOUNT, historyId })).rejects.toThrow(/history ID/);
    }
    expect(await store.getCursor(ACCOUNT)).toBeUndefined();
  });

  it("asks for a retry without moving the cursor past a message another instance is handling", async () => {
    const { history, store, processor, handled } = setup();
    const start = history.add("old");
    await store.advanceCursor(ACCOUNT, start);
    const latest = history.add("m1");
    expect((await store.claimMessage(ACCOUNT, "m1", 1_000, 15 * 60_000)).status).toBe("claimed");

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

describe("NotificationProcessor.catchUp", () => {
  it("handles the messages given, oldest first, skipping ones already done, without moving the cursor", async () => {
    const t = setup();
    await t.processor.process({ emailAddress: ACCOUNT, historyId: t.history.add("m1") });
    await t.processor.process({ emailAddress: ACCOUNT, historyId: t.history.add("m2") });
    expect(t.handled).toEqual(["m2"]);
    const cursor = await t.store.getCursor(ACCOUNT);
    expect(await t.processor.catchUp(ACCOUNT, ["m1", "m2", "m3"])).toEqual({ handled: 2, skipped: 1 });
    expect(t.handled).toEqual(["m2", "m1", "m3"]);
    expect(await t.store.getCursor(ACCOUNT)).toBe(cursor);
    expect(await t.processor.catchUp(ACCOUNT, ["m1", "m3"])).toEqual({ handled: 0, skipped: 2 });
  });

  it("stops at the first message that fails, so later commands wait for it", async () => {
    const t = setup();
    t.setHandler(async (_a, id) => {
      if (id === "m2") throw new Error("Gmail unavailable");
      t.handled.push(id);
    });
    await expect(t.processor.catchUp(ACCOUNT, ["m1", "m2", "m3"])).rejects.toThrow(/Gmail unavailable/);
    expect(t.handled).toEqual(["m1"]);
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
    const claim = await store.claimMessage(ACCOUNT, "m1", 0, 10);
    expect(claim.status).toBe("claimed");
    expect((await store.claimMessage(ACCOUNT, "m1", 5, 10)).status).toBe("busy");
    if (claim.status === "claimed") await store.completeMessage(ACCOUNT, "m1", claim.token);
    expect((await store.claimMessage(ACCOUNT, "m1", 1_000_000, 10)).status).toBe("done");
  });

  it("keeps accounts apart", async () => {
    const store = new InMemoryProcessingStateStore();
    expect((await store.claimMessage(ACCOUNT, "m1", 0, 10)).status).toBe("claimed");
    expect((await store.claimMessage("other@example.com", "m1", 0, 10)).status).toBe("claimed");
  });

  it("ignores completing or releasing a claim that someone else has since taken over", async () => {
    const store = new InMemoryProcessingStateStore();
    const stale = await store.claimMessage(ACCOUNT, "m1", 0, 10);
    const current = await store.claimMessage(ACCOUNT, "m1", 20, 10);
    if (stale.status !== "claimed" || current.status !== "claimed") throw new Error("expected claims");

    await store.releaseMessage(ACCOUNT, "m1", stale.token);
    expect((await store.claimMessage(ACCOUNT, "m1", 21, 10)).status).toBe("busy");
    await store.completeMessage(ACCOUNT, "m1", stale.token);
    expect((await store.claimMessage(ACCOUNT, "m1", 31, 10)).status).toBe("claimed");
  });

  it("refuses to store a cursor that isn't a decimal history ID", async () => {
    const store = new InMemoryProcessingStateStore();
    await expect(store.advanceCursor(ACCOUNT, "abc")).rejects.toThrow(/history ID/);
    expect(await store.getCursor(ACCOUNT)).toBeUndefined();
  });
});

describe("NotificationProcessor and archived conversations", () => {
  function withArchive(onArchived: (account: string, threadId: string) => Promise<void>, now: () => number = () => 1_000) {
    const history = new FakeHistory();
    const store = new InMemoryProcessingStateStore();
    const order: string[] = [];
    const processor = new NotificationProcessor(history, store, async (_a, m) => void order.push(`message ${m}`), {
      now,
      handlerTimeoutMs: 60_000,
      onArchived: async (account, threadId) => {
        order.push(`archived ${threadId}`);
        await onArchived(account, threadId);
      },
    });
    return { history, store, order, processor };
  }

  it("hands each archived conversation to the archive handler once, after the new messages", async () => {
    const t = withArchive(async () => undefined);
    await t.store.advanceCursor(ACCOUNT, t.history.add("old"));
    t.history.archive("t1");
    t.history.add("m1");
    t.history.archive("t2");
    const latest = t.history.archive("t1");
    await t.processor.process({ emailAddress: ACCOUNT, historyId: latest });
    expect(t.order).toEqual(["message m1", "archived t1", "archived t2"]);
    expect(await t.store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("logs a failed clean-up and moves on, so it never holds the cursor or later commands", async () => {
    const t = withArchive(async (_a, threadId) => {
      if (threadId === "t1") throw new Error("Gmail is busy");
    });
    await t.store.advanceCursor(ACCOUNT, t.history.add("old"));
    t.history.archive("t1");
    const latest = t.history.archive("t2");
    await expect(t.processor.process({ emailAddress: ACCOUNT, historyId: latest })).resolves.toMatchObject({ status: "processed" });
    expect(t.order).toEqual(["archived t1", "archived t2"]);
    expect(await t.store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("checks at most the capped number of threads per run and still moves the cursor", async () => {
    const t = withArchive(async () => undefined);
    await t.store.advanceCursor(ACCOUNT, t.history.add("old"));
    let latest = "";
    for (let i = 0; i < MAX_ARCHIVED_THREADS_PER_RUN + 5; i++) latest = t.history.archive(`t${i}`);
    await t.processor.process({ emailAddress: ACCOUNT, historyId: latest });
    expect(t.order).toHaveLength(MAX_ARCHIVED_THREADS_PER_RUN);
    expect(await t.store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("skips the remaining threads once the time budget is used, and still moves the cursor", async () => {
    let clock = 1_000;
    const t = withArchive(async () => void (clock += 70_000), () => clock);
    await t.store.advanceCursor(ACCOUNT, t.history.add("old"));
    t.history.archive("t1");
    const latest = t.history.archive("t2");
    await t.processor.process({ emailAddress: ACCOUNT, historyId: latest });
    expect(t.order).toEqual(["archived t1"]);
    expect(await t.store.getCursor(ACCOUNT)).toBe(latest);
  });

  it("ignores archived conversations when no archive handler is set", async () => {
    const { history, store, processor, handled } = setup();
    await store.advanceCursor(ACCOUNT, history.add("old"));
    const latest = history.archive("t1");
    await expect(processor.process({ emailAddress: ACCOUNT, historyId: latest })).resolves.toMatchObject({ status: "processed", handled: 0 });
    expect(handled).toEqual([]);
  });
});
