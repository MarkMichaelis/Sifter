import { afterEach, describe, expect, it, vi } from "vitest";
import { FirestoreProcessingStateStore, PROCESSED_RETENTION_MS } from "../src/firestoreStore.js";
import { InMemoryProcessingStateStore, type ProcessingStateStore } from "../src/notifications.js";
import { FakeFirestore } from "./fakeFirestore.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2026, 11, 7);
const LEASE = 60_000;
const DB = "projects/p/databases/(default)/documents";

function firestore(now = () => NOW) {
  const fake = new FakeFirestore();
  const store = new FirestoreProcessingStateStore({ projectId: "p", getToken: async () => "test-token", fetch: fake.fetch, now, sleep: async () => {} });
  return { fake, store };
}

/** A store whose requests pass through `intercept` first; undefined lets the fake Firestore answer. */
function intercepted(intercept: (operation: string) => Response | undefined | Promise<Response | undefined>) {
  const { fake } = firestore();
  const operations: string[] = [];
  const clock = { now: NOW };
  const store = new FirestoreProcessingStateStore({
    projectId: "p",
    getToken: async () => "test-token",
    now: () => clock.now,
    sleep: async (ms) => void (clock.now += ms),
    fetch: async (input, init) => {
      const operation = String(input).split(":").at(-1)!;
      operations.push(operation);
      return (await intercept(operation)) ?? fake.fetch(input, init);
    },
  });
  return { fake, store, operations, clock };
}

/** Answers with `response()` the first time `operation` is called, and lets the fake answer from then on. */
function once(operation: string, response: () => Response) {
  let used = false;
  return (called: string) => (called === operation && !used ? ((used = true), response()) : undefined);
}

const errorResponse = (code: number, status: string) => new Response(JSON.stringify({ error: { code, status } }), { status: code });

// The same behavior is required of every store.
describe.each([
  ["in memory", (): ProcessingStateStore => new InMemoryProcessingStateStore()],
  ["Firestore", (): ProcessingStateStore => firestore().store],
])("the %s processing store", (_name, make) => {
  it("keeps a cursor that only moves forward, comparing history IDs as numbers", async () => {
    const store = make();
    expect(await store.getCursor(ACCOUNT)).toBeUndefined();
    await store.advanceCursor(ACCOUNT, "9");
    await store.advanceCursor(ACCOUNT, "10");
    await store.advanceCursor(ACCOUNT, "8");
    expect(await store.getCursor(ACCOUNT)).toBe("10");
    expect(await store.getCursor("other@example.com")).toBeUndefined();
    await expect(store.advanceCursor(ACCOUNT, "1e3")).rejects.toThrow(/history ID/);
  });

  it("claims a message once, reports it busy while the lease holds, and done once completed", async () => {
    const store = make();
    const first = await store.claimMessage(ACCOUNT, "m1", NOW, LEASE);
    expect(first.status).toBe("claimed");
    expect(await store.claimMessage(ACCOUNT, "m1", NOW + LEASE - 1, LEASE)).toEqual({ status: "busy" });
    expect((await store.claimMessage("other@example.com", "m1", NOW, LEASE)).status).toBe("claimed");
    if (first.status !== "claimed") throw new Error("unreachable");
    await store.completeMessage(ACCOUNT, "m1", first.token);
    expect(await store.claimMessage(ACCOUNT, "m1", NOW + 10 * LEASE, LEASE)).toEqual({ status: "done" });
  });

  it("lets a message be claimed again after its lease expires or it is released, and ignores a stale token", async () => {
    const store = make();
    const first = await store.claimMessage(ACCOUNT, "m1", NOW, LEASE);
    if (first.status !== "claimed") throw new Error("expected a claim");
    const second = await store.claimMessage(ACCOUNT, "m1", NOW + LEASE, LEASE);
    if (second.status !== "claimed") throw new Error("expected a claim after the lease");
    // The first holder's token no longer counts.
    await store.completeMessage(ACCOUNT, "m1", first.token);
    await store.releaseMessage(ACCOUNT, "m1", first.token);
    expect(await store.claimMessage(ACCOUNT, "m1", NOW + LEASE + 1, LEASE)).toEqual({ status: "busy" });
    await store.releaseMessage(ACCOUNT, "m1", second.token);
    expect((await store.claimMessage(ACCOUNT, "m1", NOW + LEASE + 2, LEASE)).status).toBe("claimed");
  });
});

describe("the Firestore processing store", () => {
  it("keeps one document per account and one per message, with an expiry for Firestore's TTL policy", async () => {
    const { fake, store } = firestore();
    await store.advanceCursor(ACCOUNT, "42");
    const claim = await store.claimMessage(ACCOUNT, "m1", NOW, LEASE);
    if (claim.status !== "claimed") throw new Error("expected a claim");
    expect(fake.docs.get(`${DB}/sifterAccounts/${ACCOUNT}`)?.fields).toEqual({ historyId: { stringValue: "42" } });
    const claimed = fake.docs.get(`${DB}/sifterAccounts/${ACCOUNT}/messages/m1`)?.fields;
    expect(claimed).toMatchObject({ state: { stringValue: "claimed" }, token: { stringValue: claim.token }, leaseUntil: { integerValue: String(NOW + LEASE) } });
    await store.completeMessage(ACCOUNT, "m1", claim.token);
    expect(fake.docs.get(`${DB}/sifterAccounts/${ACCOUNT}/messages/m1`)?.fields).toEqual({
      state: { stringValue: "done" },
      expireAt: { timestampValue: new Date(NOW + PROCESSED_RETENTION_MS).toISOString() },
    });
  });

  it("keeps handled messages well past the daily catch-up's 8 days", () => {
    expect(PROCESSED_RETENTION_MS).toBeGreaterThanOrEqual(30 * 24 * 60 * 60 * 1000);
  });

  it("retries a transaction that lost a race, and sees the winner's write", async () => {
    const { fake, store } = firestore();
    fake.beforeCommit = () =>
      fake.put(`${DB}/sifterAccounts/${ACCOUNT}/messages/m1`, {
        state: { stringValue: "claimed" },
        token: { stringValue: "theirs" },
        leaseUntil: { integerValue: String(NOW + LEASE) },
      });
    expect(await store.claimMessage(ACCOUNT, "m1", NOW, LEASE)).toEqual({ status: "busy" });
    expect(fake.requests.filter((r) => r === "commit")).toHaveLength(1);
    expect(fake.requests.filter((r) => r === "beginTransaction")).toHaveLength(2);
  });

  it("rolls back a transaction that writes nothing, so it holds no locks", async () => {
    const { fake, store } = firestore();
    await store.advanceCursor(ACCOUNT, "10");
    await store.advanceCursor(ACCOUNT, "5");
    expect(await store.getCursor(ACCOUNT)).toBe("10");
    expect(fake.rolledBack).toHaveLength(1);
  });

  it("refuses account and message IDs that aren't safe Firestore document IDs", async () => {
    const { store } = firestore();
    await expect(store.advanceCursor("a/b@example.com", "1")).rejects.toThrow(/document ID/);
    await expect(store.claimMessage(ACCOUNT, "..", NOW, LEASE)).rejects.toThrow(/document ID/);
    await expect(store.claimMessage(ACCOUNT, "__x__", NOW, LEASE)).rejects.toThrow(/document ID/);
  });

  it("gives up after repeated contention", async () => {
    const { fake } = firestore();
    let commits = 0;
    const contended = new FirestoreProcessingStateStore({
      projectId: "p",
      getToken: async () => "test-token",
      sleep: async () => {},
      fetch: async (input, init) => (String(input).endsWith(":commit") && ++commits ? new Response(JSON.stringify({ error: { status: "ABORTED" } }), { status: 409 }) : fake.fetch(input, init)),
    });
    await expect(contended.advanceCursor(ACCOUNT, "1")).rejects.toThrow(/409/);
    expect(commits).toBe(5);
  });

  it("reports other errors with Firestore's status, including a streamed method's error", async () => {
    const { fake } = firestore();
    const denied = new FirestoreProcessingStateStore({ projectId: "p", getToken: async () => "wrong", fetch: fake.fetch, sleep: async () => {} });
    await expect(denied.getCursor(ACCOUNT)).rejects.toThrow(/401.*UNAUTHENTICATED/);
    const streamed = new FirestoreProcessingStateStore({
      projectId: "p",
      getToken: async () => "test-token",
      fetch: async () => new Response(JSON.stringify([{ error: { status: "PERMISSION_DENIED", message: "no" } }]), { status: 403 }),
    });
    await expect(streamed.getCursor(ACCOUNT)).rejects.toThrow(/403.*PERMISSION_DENIED/);
  });

  it("rolls back an attempt that failed, before trying again", async () => {
    const { fake, store } = firestore();
    fake.failNextCommit = true;
    await store.advanceCursor(ACCOUNT, "5");
    expect(await store.getCursor(ACCOUNT)).toBe("5");
    // The first transaction's read locks are released rather than left to idle out.
    expect(fake.rolledBack).toEqual([Buffer.from("tx1").toString("base64")]);
  });

  it("never treats an incomplete read as a missing document", async () => {
    const { fake, store } = firestore();
    const claim = await store.claimMessage(ACCOUNT, "m1", NOW, LEASE);
    if (claim.status !== "claimed") throw new Error("expected a claim");
    await store.completeMessage(ACCOUNT, "m1", claim.token);
    fake.emptyNextBatchGet = true;
    // The empty answer is retried, and the retry sees the done mark.
    expect(await store.claimMessage(ACCOUNT, "m1", NOW, LEASE)).toEqual({ status: "done" });
  });

  it("retries a network failure or timeout like an unavailable Firestore", async () => {
    const { fake } = firestore();
    let failures = 0;
    const flaky = new FirestoreProcessingStateStore({
      projectId: "p",
      getToken: async () => "test-token",
      sleep: async () => {},
      fetch: async (input, init) => {
        if (String(input).endsWith(":commit") && failures++ === 0) throw new TypeError("fetch failed");
        return fake.fetch(input, init);
      },
    });
    const claim = await flaky.claimMessage(ACCOUNT, "m1", NOW, LEASE);
    expect(claim.status).toBe("claimed");
  });

  it("finds its own work when a commit landed but its reply was lost", async () => {
    const { fake, store } = firestore();
    const name = `${DB}/sifterAccounts/${ACCOUNT}/messages/m1`;
    fake.loseNextCommitReply = true;
    const claim = await store.claimMessage(ACCOUNT, "m1", NOW, LEASE);
    if (claim.status !== "claimed") throw new Error("expected a claim");
    expect(fake.docs.get(name)?.fields.token).toEqual({ stringValue: claim.token });
    fake.loseNextCommitReply = true;
    await store.completeMessage(ACCOUNT, "m1", claim.token);
    expect(fake.docs.get(name)?.fields.state).toEqual({ stringValue: "done" });
    const other = await store.claimMessage(ACCOUNT, "m2", NOW, LEASE);
    if (other.status !== "claimed") throw new Error("expected a claim");
    fake.loseNextCommitReply = true;
    await store.releaseMessage(ACCOUNT, "m2", other.token);
    expect(fake.docs.has(`${DB}/sifterAccounts/${ACCOUNT}/messages/m2`)).toBe(false);
  });

  it("uses the account address in lower case, so one mailbox has one cursor", async () => {
    const { store } = firestore();
    await store.advanceCursor("User@Example.com", "7");
    expect(await store.getCursor(ACCOUNT)).toBe("7");
  });

  it("retries when a successful answer's body can't be read, and finds the commit that landed", async () => {
    const { fake } = firestore();
    let broken = 0;
    const store = new FirestoreProcessingStateStore({
      projectId: "p",
      getToken: async () => "test-token",
      sleep: async () => {},
      fetch: async (input, init) => {
        const response = await fake.fetch(input, init);
        if (!String(input).endsWith(":commit") || broken++ > 0) return response;
        return new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: 200 });
      },
    });
    expect((await store.claimMessage(ACCOUNT, "m1", NOW, LEASE)).status).toBe("claimed");
    expect(broken).toBe(1);
  });

  it("retries a transaction that Firestore gave up on (504), and releases its locks first", async () => {
    const { fake, store } = intercepted(once("commit", () => errorResponse(504, "DEADLINE_EXCEEDED")));
    await store.advanceCursor(ACCOUNT, "7");
    expect(await store.getCursor(ACCOUNT)).toBe("7");
    expect(fake.rolledBack).toHaveLength(1);
  });

  it("retries a plain read that failed for a moment, but not one that was refused", async () => {
    const brief = intercepted(once("batchGet", () => errorResponse(503, "UNAVAILABLE")));
    brief.fake.put(`${DB}/sifterAccounts/${ACCOUNT}`, { historyId: { stringValue: "42" } });
    expect(await brief.store.getCursor(ACCOUNT)).toBe("42");

    const refused = intercepted(() => errorResponse(403, "PERMISSION_DENIED"));
    await expect(refused.store.getCursor(ACCOUNT)).rejects.toThrow(/403.*PERMISSION_DENIED/);
    expect(refused.operations).toHaveLength(1);
  });

  it("retries when its access token can't be read for a moment", async () => {
    const { fake } = firestore();
    let calls = 0;
    const store = new FirestoreProcessingStateStore({
      projectId: "p",
      getToken: async () => {
        if (calls++ === 0) throw new Error("metadata server unavailable");
        return "test-token";
      },
      sleep: async () => {},
      fetch: fake.fetch,
    });
    expect(await store.getCursor(ACCOUNT)).toBeUndefined();
  });

  it("names the error Firestore streamed in place of a document, and retries only a passing one", async () => {
    const streamed = (code: number, status: string) => () => new Response(JSON.stringify([{ error: { code, status, message: "why" } }]), { status: 200 });
    const refused = intercepted((operation) => (operation === "batchGet" ? streamed(403, "PERMISSION_DENIED")() : undefined));
    await expect(refused.store.advanceCursor(ACCOUNT, "1")).rejects.toThrow(/403.*PERMISSION_DENIED: why/);
    expect(refused.operations.filter((o) => o === "batchGet")).toHaveLength(1);

    const brief = intercepted(once("batchGet", streamed(14, "UNAVAILABLE")));
    await brief.store.advanceCursor(ACCOUNT, "1");
    expect(await brief.store.getCursor(ACCOUNT)).toBe("1");
  });

  describe("when Firestore doesn't answer", () => {
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ["a read", (store: FirestoreProcessingStateStore) => store.getCursor(ACCOUNT)],
      ["a transaction", (store: FirestoreProcessingStateStore) => store.advanceCursor(ACCOUNT, "1")],
    ])("gives up on %s within its 30-second budget", async (_name, run) => {
      const timeouts: number[] = [];
      const real = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (timeouts.push(ms), real(ms)));
      // Every request hangs until its own timeout.
      const hung = intercepted(() => {
        hung.clock.now += timeouts.at(-1)!;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      });
      await expect(run(hung.store)).rejects.toThrow(/timeout/);
      expect(hung.clock.now - NOW).toBeLessThanOrEqual(30_000);
      expect(Math.max(...timeouts)).toBeLessThanOrEqual(10_000);
      expect(hung.operations.length).toBeGreaterThan(1);
    });

    it("releases the locks of a transaction whose commit used up the budget, in 2 more seconds at most", async () => {
      const timeouts: number[] = [];
      const real = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (timeouts.push(ms), real(ms)));
      const rollbacks: number[] = [];
      const hung = intercepted((operation) => {
        if (operation === "rollback") rollbacks.push(timeouts.at(-1)!);
        if (operation !== "commit" && operation !== "rollback") return undefined;
        hung.clock.now += timeouts.at(-1)!;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      });
      await expect(hung.store.advanceCursor(ACCOUNT, "1")).rejects.toThrow(/commit.*timeout/);
      const commits = hung.operations.filter((o) => o === "commit").length;
      expect(commits).toBeGreaterThan(1);
      expect(rollbacks).toEqual(Array(commits).fill(2_000));
      expect(hung.clock.now - NOW).toBeLessThanOrEqual(32_000);
    });
  });
});
