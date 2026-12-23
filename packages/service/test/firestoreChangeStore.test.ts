import { ChangeConflictError, InMemoryChangeStore, type Change, type ChangeStore } from "@sifter/app";
import { describe, expect, it } from "vitest";
import { CHANGES_COLLECTION, FirestoreChangeStore } from "../src/firestoreStore.js";
import { FakeFirestore } from "./fakeFirestore.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2026, 11, 7);
const DB = "projects/p/databases/(default)/documents";

function firestore() {
  const fake = new FakeFirestore();
  const store = new FirestoreChangeStore({ projectId: "p", getToken: async () => "test-token", fetch: fake.fetch, now: () => NOW, sleep: async () => {} });
  return { fake, store };
}

function change(overrides: Partial<Change> = {}): Change {
  return {
    id: "m1",
    account: ACCOUNT,
    kind: "rule",
    status: "pending",
    version: 1,
    rule: { name: "Receipts", criteria: { from: ["billing@acme.example"] }, actions: { addLabels: ["Receipts"] } },
    enforcement: "gmail",
    filters: [],
    processInbox: true,
    preview: { rows: [], total: 0 },
    channel: "email",
    createdAt: NOW,
    expiresAt: NOW + 7 * 24 * 60 * 60 * 1000,
    ...overrides,
  } as Change;
}

// The same behavior is required of every store.
describe.each([
  ["in memory", (): ChangeStore => new InMemoryChangeStore()],
  ["Firestore", (): ChangeStore => firestore().store],
])("the %s change store", (_name, make) => {
  it("creates a change once and returns whichever is stored", async () => {
    const store = make();
    expect(await store.get(ACCOUNT, "m1")).toBeUndefined();
    expect(await store.createIfAbsent(change())).toEqual(change());
    // A second plan with the same ID gets the first one back, unchanged.
    expect(await store.createIfAbsent(change({ rule: { ...change().rule, name: "Other" } }))).toEqual(change());
    expect(await store.get(ACCOUNT, "m1")).toEqual(change());
    // Accounts are separate, and the account is matched without regard to case.
    expect(await store.get("other@example.com", "m1")).toBeUndefined();
    expect(await store.get("User@Example.com", "m1")).toEqual(change());
  });

  it("lists the changes that wait, per account, each once", async () => {
    const store = make();
    expect(await store.listWaiting(ACCOUNT)).toEqual([]);
    for (const id of ["m1", "m2", "m1"]) await store.setWaiting(ACCOUNT, id, true);
    expect([...(await store.listWaiting("User@Example.com"))].sort()).toEqual(["m1", "m2"]);
    expect(await store.listWaiting("other@example.com")).toEqual([]);
    await store.setWaiting(ACCOUNT, "m1", false);
    await store.setWaiting(ACCOUNT, "gone", false);
    expect(await store.listWaiting(ACCOUNT)).toEqual(["m2"]);
  });

  it("replaces a change only at the expected version and when the guard accepts it", async () => {
    const store = make();
    await store.createIfAbsent(change());
    await store.replace(change({ version: 2 }), 1);
    expect((await store.get(ACCOUNT, "m1"))?.version).toBe(2);
    await expect(store.replace(change({ version: 3 }), 1)).rejects.toBeInstanceOf(ChangeConflictError);
    await expect(store.replace(change({ version: 2, status: "applying" }), 2, (stored) => stored.status === "applied")).rejects.toBeInstanceOf(ChangeConflictError);
    await store.replace(change({ version: 2, status: "applying" }), 2, (stored) => stored.status === "pending");
    expect((await store.get(ACCOUNT, "m1"))?.status).toBe("applying");
    // A change that was never stored can't be replaced.
    await expect(store.replace(change({ id: "m2" }), 1)).rejects.toBeInstanceOf(ChangeConflictError);
  });

  it("keeps fields that only some changes have, and leaves out the ones a change doesn't have", async () => {
    const store = make();
    const applied = change({ status: "applied", ruleId: "r1", result: { filterIds: ["f1"], processed: 3 } as unknown as Change["result"] });
    await store.createIfAbsent(applied);
    const stored = await store.get(ACCOUNT, "m1");
    expect(stored).toEqual(applied);
    expect(stored && "progress" in stored).toBe(false);
  });
});

describe("the Firestore change store", () => {
  it("keeps each change in the account's changes collection, with a TTL only while it is pending", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(change());
    const name = `${DB}/sifterAccounts/${ACCOUNT}/${CHANGES_COLLECTION}/m1`;
    const pending = fake.docs.get(name)?.fields as Record<string, { timestampValue?: string }>;
    // A pending change that is never answered is forgotten 30 days after it expires.
    expect(pending.expireAt?.timestampValue).toBe(new Date(change().expiresAt + 30 * 24 * 60 * 60 * 1000).toISOString());
    await store.replace(change({ status: "applied" }), 1);
    // An applied change is kept, since "undo" needs it.
    expect((fake.docs.get(name)?.fields as Record<string, unknown>).expireAt).toBeUndefined();
  });

  it("refuses a replace that loses a race to another instance, after reading the change again", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(change());
    const name = `${DB}/sifterAccounts/${ACCOUNT}/${CHANGES_COLLECTION}/m1`;
    // Another instance applies the change between this replace's read and its commit.
    fake.beforeCommit = () => {
      fake.beforeCommit = undefined;
      fake.put(name, { json: { stringValue: JSON.stringify(change({ status: "applying" })) } });
    };
    await expect(store.replace(change({ status: "applying" }), 1, (stored) => stored.status === "pending")).rejects.toBeInstanceOf(ChangeConflictError);
    expect((await store.get(ACCOUNT, "m1"))?.status).toBe("applying");
  });

  it("takes a replace whose commit landed but whose reply was lost as done, not as a conflict", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(change());
    // A revision: the commit lands, its reply is lost, and the retry reads version 2.
    fake.loseNextCommitReply = true;
    await expect(store.replace(change({ version: 2, processInbox: false }), 1)).resolves.toBeUndefined();
    // The final write of an apply, guarded on the attempt that holds it.
    fake.loseNextCommitReply = true;
    await expect(store.replace(change({ version: 2, status: "applied" }), 2, (s) => s.status === "pending")).resolves.toBeUndefined();
    expect((await store.get(ACCOUNT, "m1"))?.status).toBe("applied");
  });

  it("still refuses a replace after a lost reply when the stored change is not the one it wrote", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(change());
    const name = `${DB}/sifterAccounts/${ACCOUNT}/${CHANGES_COLLECTION}/m1`;
    // The commit is refused (503, nothing applied), and another instance revises the change before the retry.
    fake.failNextCommit = true;
    fake.beforeCommit = () => {
      fake.beforeCommit = undefined;
      fake.put(name, { json: { stringValue: JSON.stringify(change({ version: 2, processInbox: false })) } });
    };
    await expect(store.replace(change({ version: 2, status: "applying" }), 1)).rejects.toBeInstanceOf(ChangeConflictError);
  });

  it("gives back the winner's change when two instances create the same change", async () => {
    const { fake, store } = firestore();
    const name = `${DB}/sifterAccounts/${ACCOUNT}/${CHANGES_COLLECTION}/m1`;
    fake.beforeCommit = () => {
      fake.beforeCommit = undefined;
      fake.put(name, { json: { stringValue: JSON.stringify(change({ processInbox: false })) } });
    };
    expect((await store.createIfAbsent(change())).processInbox).toBe(false);
  });

  it("puts the TTL back when an apply rolls a change back to pending", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(change());
    await store.replace(change({ version: 2, status: "applying" }), 1);
    await store.replace(change({ version: 3 }), 2);
    const name = `${DB}/sifterAccounts/${ACCOUNT}/${CHANGES_COLLECTION}/m1`;
    expect((fake.docs.get(name)?.fields as Record<string, unknown>).expireAt).toBeDefined();
  });

  it("never takes a change document it can't read as absent", async () => {
    const { fake, store } = firestore();
    fake.put(`${DB}/sifterAccounts/${ACCOUNT}/${CHANGES_COLLECTION}/m1`, { other: { stringValue: "x" } });
    await expect(store.createIfAbsent(change())).rejects.toThrow();
  });
});
