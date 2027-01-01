import { InMemoryRewriteStore, type RewriteChange, type RewritePlan, type RewriteStore } from "@sifter/app";
import { describe, expect, it } from "vitest";
import { FirestoreRewriteStore } from "../src/firestoreRewriteStore.js";
import { FakeFirestore } from "./fakeFirestore.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2027, 0, 1);
const DAY = 24 * 60 * 60 * 1000;

function firestore() {
  const fake = new FakeFirestore();
  return { fake, store: new FirestoreRewriteStore({ projectId: "p", getToken: async () => "test-token", fetch: fake.fetch, now: () => NOW, sleep: async () => {} }) };
}
const change = (over: Partial<RewriteChange> = {}): RewriteChange => ({ id: "m1", account: ACCOUNT, kind: "on", rewriter: "zillow-listings", approval: "abc", status: "pending", version: 1, createdAt: NOW, expiresAt: NOW + 7 * DAY, ...over });
const plan = (over: Partial<RewritePlan> = {}): RewritePlan => ({ key: "a".repeat(40), messageId: "m1", rewriter: "zillow-listings", version: "v", signingDomain: "mail.zillow.com", outcome: "replace", removed: [{ index: 0, item: "h1" }], blocks: 2, items: ["h1", "h2"], receivedAt: NOW, status: "planned", expiresAt: NOW + 90 * DAY, ...over });

// The same behavior is required of every store.
describe.each([
  ["in memory", (): RewriteStore => new InMemoryRewriteStore()],
  ["Firestore", (): RewriteStore => firestore().store],
])("the %s rewrite store", (_name, make) => {
  it("updates one rule's state and leaves the others", async () => {
    const store = make();
    expect(await store.listRules(ACCOUNT)).toEqual([]);
    await store.updateRule(ACCOUNT, "one", (s) => ({ ...s, approval: "a" }));
    await store.updateRule(ACCOUNT, "two", (s) => ({ ...s, approval: "b" }));
    expect(await store.updateRule("User@Example.com", "one", (s) => ({ ...s, paused: "layout" }))).toEqual({ rewriter: "one", approval: "a", paused: "layout" });
    expect((await store.listRules(ACCOUNT)).sort((a, b) => a.rewriter.localeCompare(b.rewriter))).toEqual([{ rewriter: "one", approval: "a", paused: "layout" }, { rewriter: "two", approval: "b" }]);
    expect(await store.listRules("other@example.com")).toEqual([]);
  });

  it("creates a change and a plan once, and records how each went", async () => {
    const store = make();
    expect(await store.createChange(change())).toEqual(change());
    expect(await store.createChange(change({ approval: "other" }))).toEqual(change());
    await store.putChangeStatus(ACCOUNT, "m1", "applied");
    expect(await store.getChange(ACCOUNT, "m1")).toEqual(change({ status: "applied" }));
    expect(await store.getChange(ACCOUNT, "m2")).toBeUndefined();

    expect(await store.createPlan(ACCOUNT, plan())).toEqual(plan());
    expect(await store.createPlan(ACCOUNT, plan({ outcome: "trash" }))).toEqual(plan());
    await store.updatePlan(ACCOUNT, plan().key, { copyId: "c1" });
    await store.updatePlan(ACCOUNT, plan().key, { status: "done" });
    expect(await store.getPlan(ACCOUNT, plan().key)).toEqual(plan({ copyId: "c1", status: "done" }));
    expect(await store.getPlan("other@example.com", plan().key)).toBeUndefined();
  });

  it("keeps the newest time each item was seen", async () => {
    const store = make();
    await store.recordSeen(ACCOUNT, ["h1", "h2"], NOW);
    await store.recordSeen(ACCOUNT, ["h1"], NOW - DAY);
    await store.recordSeen(ACCOUNT, [], NOW);
    expect(await store.lastSeen(ACCOUNT, ["h1", "h2", "h3"])).toEqual(new Map([["h1", NOW], ["h2", NOW]]));
    expect(await store.lastSeen("other@example.com", ["h1"])).toEqual(new Map());
    expect(await store.lastSeen(ACCOUNT, [])).toEqual(new Map());
  });
});

describe("the Firestore rewrite store", () => {
  it("lets Firestore delete a plan after 90 days, an item a year after it was last seen and an unanswered preview, but no applied change", async () => {
    const { fake, store } = firestore();
    const expiry = (part: string) => [...fake.docs].filter(([name]) => name.includes(part)).map(([, d]) => (d.fields["expireAt"] as { timestampValue: string } | undefined)?.timestampValue);
    await store.createPlan(ACCOUNT, plan());
    await store.recordSeen(ACCOUNT, ["h1"], NOW);
    await store.createChange(change());
    expect(expiry("/rewritePlans/")).toEqual([new Date(NOW + 90 * DAY).toISOString()]);
    expect(expiry("/rewriteSeen/")).toEqual([new Date(NOW + 365 * DAY).toISOString()]);
    expect(expiry("/changes/")).toEqual([new Date(NOW + 37 * DAY).toISOString()]);
    await store.putChangeStatus(ACCOUNT, "m1", "applied");
    expect(expiry("/changes/")).toEqual([undefined]);
  });

  it("writes an item once when a commit's answer is lost", async () => {
    const { fake, store } = firestore();
    fake.loseNextCommitReply = true;
    await store.createPlan(ACCOUNT, plan());
    expect(await store.getPlan(ACCOUNT, plan().key)).toEqual(plan());
  });
});
