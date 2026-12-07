import { describe, expect, it } from "vitest";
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

  it("gives up after repeated contention, and reports other errors with Firestore's status", async () => {
    const { fake, store } = firestore();
    let commits = 0;
    const realFetch = fake.fetch;
    const contended = new FirestoreProcessingStateStore({
      projectId: "p",
      getToken: async () => "test-token",
      sleep: async () => {},
      fetch: async (input, init) => (String(input).endsWith(":commit") && ++commits ? new Response(JSON.stringify({ error: { status: "ABORTED" } }), { status: 409 }) : realFetch(input, init)),
    });
    await expect(contended.advanceCursor(ACCOUNT, "1")).rejects.toThrow(/409/);
    expect(commits).toBe(5);
    const denied = new FirestoreProcessingStateStore({ projectId: "p", getToken: async () => "wrong", fetch: fake.fetch, sleep: async () => {} });
    await expect(denied.getCursor(ACCOUNT)).rejects.toThrow(/401.*UNAUTHENTICATED/);
    void store;
  });
});
