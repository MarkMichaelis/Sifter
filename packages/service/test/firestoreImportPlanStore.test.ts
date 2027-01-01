import { ChangeConflictError, InMemoryImportPlanStore, type ImportPlan, type ImportPlanStore } from "@sifter/app";
import { describe, expect, it } from "vitest";
import { FirestoreImportPlanStore, IMPORT_PLANS_COLLECTION, MAX_NEW_RECORD_BYTES, RecordTooLargeError } from "../src/firestoreStore.js";
import { FakeFirestore } from "./fakeFirestore.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2026, 11, 7);
const DAY = 24 * 60 * 60 * 1000;
const DB = "projects/p/databases/(default)/documents";

function firestore() {
  const fake = new FakeFirestore();
  const store = new FirestoreImportPlanStore({ projectId: "p", getToken: async () => "test-token", fetch: fake.fetch, sleep: async () => {} });
  return { fake, store };
}

function plan(overrides: Partial<ImportPlan> = {}): ImportPlan {
  return {
    id: "imp-1",
    account: ACCOUNT,
    status: "pending",
    version: 1,
    createdAt: NOW,
    expiresAt: NOW + 7 * DAY,
    backupFileIds: ["f1"],
    unmanaged: [],
    plan: { before: 2, after: 1, items: [{ number: 1, kind: "unused", remove: ["r1"], related: [], approvable: true }] },
    ruleNames: { r1: "Old" },
    snapshot: { r1: { criteria: { from: ["old@news.example"] }, actions: { skipInbox: true }, filterIds: ["f9"] } },
    ...overrides,
  };
}

describe.each([
  ["in memory", (): ImportPlanStore => new InMemoryImportPlanStore()],
  ["Firestore", (): ImportPlanStore => firestore().store],
])("an import plan store (%s)", (_, make) => {
  it("creates a plan once, returns whichever is stored, and finds it again by account in any case", async () => {
    const store = make();
    expect(await store.createIfAbsent(plan())).toEqual(plan());
    expect((await store.createIfAbsent(plan({ backupFileIds: ["other"] }))).backupFileIds).toEqual(["f1"]);
    expect(await store.get("User@Example.com", "imp-1")).toEqual(plan());
    expect(await store.get("other@example.com", "imp-1")).toBeUndefined();
  });

  it("gives the newest pending plan that hasn't expired", async () => {
    const store = make();
    expect(await store.getPending(ACCOUNT, NOW)).toBeUndefined();
    await store.createIfAbsent(plan());
    await store.createIfAbsent(plan({ id: "imp-2", createdAt: NOW + 1 }));
    expect((await store.getPending(ACCOUNT, NOW))?.id).toBe("imp-2");
    expect(await store.getPending(ACCOUNT, NOW + 8 * DAY)).toBeUndefined();
    await store.replace(plan({ id: "imp-2", createdAt: NOW + 1, status: "applied", version: 2 }), 1);
    // Only the newest plan is ever looked for: planning returns a pending plan rather than making another.
    expect(await store.getPending(ACCOUNT, NOW)).toBeUndefined();
    expect(await store.getNewest("User@Example.com")).toMatchObject({ id: "imp-2", status: "applied" });
    expect(await store.getNewest("other@example.com")).toBeUndefined();
  });

  it("keeps the latest search results of an account, in any case of its address", async () => {
    const store = make();
    expect(await store.getChecks(ACCOUNT)).toEqual({});
    await store.saveChecks(ACCOUNT, { a: { at: NOW, found: true } });
    await store.saveChecks(ACCOUNT, { b: { at: NOW, found: false } });
    expect(await store.getChecks("User@Example.com")).toEqual({ b: { at: NOW, found: false } });
    expect(await store.getChecks("other@example.com")).toEqual({});
  });

  it("replaces a plan only at the expected version", async () => {
    const store = make();
    await store.createIfAbsent(plan());
    await expect(store.replace(plan({ version: 3 }), 2)).rejects.toBeInstanceOf(ChangeConflictError);
    await store.replace(plan({ version: 2, status: "applying" }), 1);
    expect((await store.get(ACCOUNT, "imp-1"))?.status).toBe("applying");
    await expect(store.replace(plan({ id: "missing" }), 1)).rejects.toBeInstanceOf(ChangeConflictError);
  });
});

describe("the Firestore import plan store", () => {
  const pointer = `${DB}/sifterAccounts/${ACCOUNT}/settings/importPlan`;
  const planDoc = (id: string) => `${DB}/sifterAccounts/${ACCOUNT}/${IMPORT_PLANS_COLLECTION}/${id}`;

  it("moves the pointer only for a new pending plan", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(plan());
    await store.createIfAbsent(plan({ id: "imp-2", createdAt: NOW + 1, status: "applied" }));
    expect(fake.docs.get(pointer)?.fields).toEqual({ pendingId: { stringValue: "imp-1" } });
    await store.createIfAbsent(plan({ id: "imp-3", createdAt: NOW + 2 }));
    await store.createIfAbsent(plan());
    expect(fake.docs.get(pointer)?.fields).toEqual({ pendingId: { stringValue: "imp-3" } });
    expect((await store.getPending("USER@example.com", NOW))?.id).toBe("imp-3");
  });

  it("finds no pending plan when the one the pointer names is gone", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(plan());
    fake.docs.delete(planDoc("imp-1"));
    expect(await store.getPending(ACCOUNT, NOW)).toBeUndefined();
  });

  it("never takes a stored plan it can't read for an absent one", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(plan());
    fake.docs.get(planDoc("imp-1"))!.fields = {};
    await expect(store.getPending(ACCOUNT, NOW)).rejects.toThrow(/no json/);
    await expect(store.createIfAbsent(plan())).rejects.toThrow(/no json/);
  });

  it("keeps each plan under its account, with a TTL only while it is pending", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(plan());
    const name = `${DB}/sifterAccounts/${ACCOUNT}/${IMPORT_PLANS_COLLECTION}/imp-1`;
    const fields = fake.docs.get(name)?.fields as Record<string, { timestampValue?: string }>;
    expect(fields.expireAt?.timestampValue).toBe(new Date(NOW + 7 * DAY + 30 * DAY).toISOString());
    await store.replace(plan({ version: 2, status: "applied" }), 1);
    // An applied plan is kept, since "undo" needs it.
    expect((fake.docs.get(name)?.fields as Record<string, unknown>).expireAt).toBeUndefined();
  });

  it("takes a replace whose commit landed but whose reply was lost as done", async () => {
    const { fake, store } = firestore();
    await store.createIfAbsent(plan());
    fake.loseNextCommitReply = true;
    await expect(store.replace(plan({ version: 2, status: "applying" }), 1)).resolves.toBeUndefined();
  });
});

/** A plan shaped as planning makes it, every one of `rules` filters unused, each matching `senders` senders. */
function bigPlan(rules: number, senders: number): ImportPlan {
  const ids = Array.from({ length: rules }, (_, i) => `import-filter${String(i).padStart(12, "0")}`);
  const from = (i: number) => Array.from({ length: senders }, (_, s) => `sender${s}.list${i}@newsletters${i}.example.com`);
  return plan({
    plan: { before: rules, after: 0, items: ids.map((id, i) => ({ number: i + 1, kind: "unused" as const, remove: [id], related: [], approvable: true })) },
    ruleNames: Object.fromEntries(ids.map((id, i) => [id, `Imported filter ${i + 1} (newsletters)`])),
    snapshot: Object.fromEntries(ids.map((id, i) => [id, { criteria: { from: from(i) }, actions: { skipInbox: true, addLabels: ["Newsletters/Weekly"] }, filterIds: [`filter${String(i).padStart(16, "0")}`] }])),
  });
}

describe("the size of a stored record", () => {
  // Gmail filter IDs are 39 characters; a name is capped at 100 characters, here each 3 bytes in UTF-8.
  const rules = 1000;
  const ids = Array.from({ length: rules }, (_, i) => `import-ANe1Bmh${String(i).padStart(25, "0")}`);
  const filterId = (id: string) => id.slice("import-".length);
  const make = (senders: number) => plan({
    plan: { before: rules, after: 0, items: ids.map((id, i) => ({ number: i + 1, kind: "unused" as const, remove: [id], related: [], approvable: true })) },
    ruleNames: Object.fromEntries(ids.map((id, i) => [id, `${i}`.padEnd(100, "\u65b0")])),
    snapshot: Object.fromEntries(ids.map((id, i) => [id, {
      criteria: { from: Array.from({ length: senders }, (_, s) => `s${s}.${i}@news.example.com`) },
      actions: { skipInbox: true },
      filterIds: [filterId(id)],
    }])),
  });
  /** The largest such plan a new record may be. */
  function largest(): ImportPlan {
    let senders = 1;
    while (Buffer.byteLength(JSON.stringify(make(senders + 1))) <= MAX_NEW_RECORD_BYTES) senders++;
    return make(senders);
  }
  const selected = ids.map((_, i) => i + 1);
  /** As applying and undoing each record Gmail's 1,000 filters, and the filter being made. */
  const filtersBefore = Array.from({ length: 1000 }, (_, i) => `${i}`.padEnd(10, "x"));
  const creating = { criteria: { from: ["x".repeat(1500)] }, actions: { skipInbox: true } };

  it("leaves room to record every item skipped, though the names are long and non-Latin", async () => {
    const { store } = firestore();
    const big = largest();
    await store.createIfAbsent(big);
    await store.replace({
      ...big, version: 2, status: "applied",
      progress: {
        selected, applied: [], groupsCreated: [], removedRules: [], createdFilterIds: [], filtersBefore, creating,
        // The longest reason applying gives; reasons name the rule by ID, never by name.
        skipped: ids.map((id, i) => ({ number: i + 1, reason: "A Gmail filter of a rule it names has changed or gone since the plan was made. Part of it was done before that: 499 of the 500 rules it replaces are removed.", ruleId: id })),
      },
    }, 1);
    expect((await store.get(ACCOUNT, "imp-1"))?.status).toBe("applied");
  });

  it("leaves room to record every item applied and then undone", async () => {
    const { store } = firestore();
    const big = largest();
    await store.createIfAbsent(big);
    await store.replace({
      ...big, version: 2, status: "undone",
      progress: { selected, applied: selected, skipped: [], groupsCreated: [], removedRules: [...ids], createdFilterIds: [], filtersBefore },
      undo: { restoredRules: [...ids], groupsRemoved: [], createdFilterIds: ids.map(filterId), filtersBefore, creating },
    }, 1);
    expect((await store.get(ACCOUNT, "imp-1"))?.status).toBe("undone");
  });

  it("refuses to create a plan too large to leave that room, and writes nothing", async () => {
    const { fake, store } = firestore();
    const error = await store.createIfAbsent(bigPlan(1000, 40)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RecordTooLargeError);
    // What planning keeps its plans under.
    expect(store.maxPlanBytes).toBe((error as RecordTooLargeError).limit);
    expect((error as Error).message).toMatch(/imp-1/);
    expect(await store.get(ACCOUNT, "imp-1")).toBeUndefined();
    expect(await store.getPending(ACCOUNT, NOW)).toBeUndefined();
    expect([...fake.docs.keys()]).toEqual([]);
  });

  it("refuses a replace past Firestore's document limit rather than sending it", async () => {
    const { store } = firestore();
    await store.createIfAbsent(plan());
    const huge = plan({ version: 2, unmanaged: [{ filterId: "f", reason: "x".repeat(1_100_000) }] });
    await expect(store.replace(huge, 1)).rejects.toBeInstanceOf(RecordTooLargeError);
    expect((await store.get(ACCOUNT, "imp-1"))?.version).toBe(1);
  });
});
