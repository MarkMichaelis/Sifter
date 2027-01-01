import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, ImportUnfinishedError, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, type BackupStore, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  const rules = new InMemoryRuleStore();
  const saved: string[] = [];
  const backups: BackupStore = { save: async (_account, name) => (saved.push(name), `file-${saved.length}`) };
  const plans = new InMemoryImportPlanStore();
  let time = Date.UTC(2026, 11, 7);
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules, backups, importPlans: plans, now: () => time });
  return { mail, rules, saved, plans, app, advance: (ms: number) => (time += ms), now: () => time };
}

describe("planning the takeover of existing filters", () => {
  it("backs up, imports and analyzes, and stores a numbered plan without touching a filter", async () => {
    const t = setup();
    const keep = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const dup = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const fwd = t.mail.addExistingFilter({ criteria: { from: "x@two.example" }, addLabels: [], removeLabels: [], forward: "y@three.example" });
    t.mail.addMessage({ headers: { From: "a@one.example" }, internalDate: t.now() - DAY });

    const plan = await t.app.planImport(ctx, { changeId: "imp-1" });
    expect(t.saved).toHaveLength(2);
    expect(plan).toMatchObject({
      id: "imp-1",
      account: ctx.account,
      status: "pending",
      version: 1,
      backupFileIds: ["file-1", "file-2"],
      unmanaged: [{ filterId: fwd, reason: "It forwards mail, which Sifter never changes.", search: "from:(x@two.example)" }],
      plan: { before: 3, after: 2, items: [{ number: 1, kind: "duplicate", remove: [`import-${dup}`], related: [`import-${keep}`], approvable: true }] },
      ruleNames: { [`import-${keep}`]: "Imported filter: from:(a@one.example)", [`import-${dup}`]: "Imported filter: from:(a@one.example)" },
      expiresAt: t.now() + 7 * DAY,
    });
    expect(await t.plans.get(ctx.account, "imp-1")).toEqual(plan);
    expect(t.mail.existingFilters.size).toBe(3);
  });

  it("uses a backup already made rather than making another", async () => {
    const t = setup();
    t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const plan = await t.app.planImport(ctx, { changeId: "imp-1", backupFileIds: ["earlier-json", "earlier-xml"] });
    expect(t.saved).toHaveLength(0);
    expect(plan.backupFileIds).toEqual(["earlier-json", "earlier-xml"]);
  });

  it("returns the pending plan rather than making a new backup, until it expires", async () => {
    const t = setup();
    t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const first = await t.app.planImport(ctx, { changeId: "imp-1" });
    expect(await t.app.planImport(ctx, { changeId: "imp-2" })).toEqual(first);
    expect(t.saved).toHaveLength(2);
    t.advance(8 * DAY);
    const fresh = await t.app.planImport(ctx, { changeId: "imp-2" });
    expect(fresh.id).toBe("imp-2");
    expect(t.saved).toHaveLength(4);
  });

  it("returns the plan a change ID already has, whatever its state, without another backup", async () => {
    const t = setup();
    t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const first = await t.app.planImport(ctx, { changeId: "imp-1" });
    t.advance(8 * DAY);
    expect(await t.app.planImport(ctx, { changeId: "imp-1" })).toEqual(first);
    expect(t.saved).toHaveLength(2);
  });

  it("merges through to a group whose domain members are stored as groups store them", async () => {
    const t = setup();
    t.mail.addExistingFilter({ criteria: { from: "@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    t.mail.addExistingFilter({ criteria: { from: "b@two.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    t.mail.addMessage({ headers: { From: "x@one.example" }, internalDate: t.now() - DAY });
    t.mail.addMessage({ headers: { From: "b@two.example" }, internalDate: t.now() - DAY });
    const { plan } = await t.app.planImport(ctx, { changeId: "imp-1" });
    expect(plan).toMatchObject({ before: 2, after: 1, items: [{ kind: "merge", group: { members: [{ kind: "domain", value: "@one.example" }, { kind: "address", value: "b@two.example" }] } }] });
  });

  it("names only the 20 filters left alone that are listed, and cuts a long search", async () => {
    const t = setup();
    for (let i = 0; i < 21; i++) t.mail.addExistingFilter({ criteria: { query: `n${i} ${"x".repeat(300)}` }, addLabels: [], removeLabels: [], forward: "y@three.example" });
    const { unmanaged } = await t.app.planImport(ctx, { changeId: "imp-1" });
    expect(unmanaged.map((u) => u.search?.length)).toEqual([...Array<number>(20).fill(200), undefined]);
  });

  it("leaves out the merges that would make the plan too large to keep, and keeps the rest", async () => {
    const t = setup();
    // Four merges of two filters each, and a duplicate.
    for (const label of ["SPAM", "UNREAD", "IMPORTANT", "INBOX"]) {
      for (const n of [1, 2]) t.mail.addExistingFilter({ criteria: { from: `${label.toLowerCase()}${n}@one.example` }, addLabels: [], removeLabels: [{ id: label }] });
    }
    for (let i = 0; i < 2; i++) t.mail.addExistingFilter({ criteria: { from: "dup@one.example" }, addLabels: [{ id: "STARRED" }], removeLabels: [] });
    for (const from of ["spam1", "spam2", "unread1", "unread2", "important1", "important2", "inbox1", "inbox2", "dup"]) t.mail.addMessage({ headers: { From: `${from}@one.example` }, internalDate: t.now() - DAY });
    const size = (plan: unknown) => Buffer.byteLength(JSON.stringify(plan));
    const whole = await t.app.planImport(ctx, { changeId: "imp-1" });
    expect(whole.plan.items.map((i) => i.kind)).toEqual(["duplicate", "merge", "merge", "merge", "merge"]);

    // Exactly enough room, then each time a byte less than the last plan took.
    let maxPlanBytes = size(whole);
    for (const merges of [4, 3, 2, 1, 0]) {
      t.advance(8 * DAY);
      Object.assign(t.plans, { maxPlanBytes });
      const plan = await t.app.planImport(ctx, { changeId: `imp-${9 - merges}` });
      expect(plan.plan.items.map((i) => i.kind)).toEqual(["duplicate", ...Array<string>(merges).fill("merge")]);
      expect(plan.plan.mergesLeftOut).toBe(merges === 4 ? undefined : 4 - merges);
      expect(Object.keys(plan.snapshot)).toHaveLength(2 + 2 * merges);
      expect(size(plan)).toBeLessThanOrEqual(maxPlanBytes);
      maxPlanBytes = size(plan) - 1;
    }
  });

  it("refuses without a place to keep plans", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore(), backups: { save: async () => "f" } });
    await expect(app.planImport(ctx, { changeId: "imp-1" })).rejects.toThrow(/plan/i);
  });
});

describe("planning in several runs", () => {
  /** `count` filters, each from its own sender; searching takes a second of the clock. */
  function many(count: number) {
    const t = setup();
    for (let i = 0; i < count; i++) t.mail.addExistingFilter({ criteria: { from: `a${i}@one.example` }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const searched: string[] = [];
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async (criteria, options) => {
      t.advance(1000);
      searched.push(criteria.from![0]!);
      return search(criteria, options);
    };
    return { ...t, searched };
  }
  const backupFileIds = ["json", "xml"];

  it("stops at its deadline, and the next run searches only for the filters not yet checked", async () => {
    const t = many(10);
    await expect(t.app.planImport(ctx, { changeId: "imp-1", backupFileIds, deadline: t.now() + 6000 })).rejects.toThrow(ImportUnfinishedError);
    expect(t.searched).toHaveLength(6);
    expect(await t.plans.get(ctx.account, "imp-1")).toBeUndefined();
    const plan = await t.app.planImport(ctx, { changeId: "imp-1", backupFileIds, deadline: t.now() + 6000 });
    expect(new Set(t.searched).size).toBe(10);
    expect(t.searched).toHaveLength(10);
    // The results of both runs count.
    expect(plan.plan.items.filter((i) => i.kind === "unused")).toHaveLength(10);
  });

  it("keeps the results it has when a search fails", async () => {
    const t = many(4);
    const search = t.mail.search;
    t.mail.search = async (criteria, options) => {
      if (criteria.from![0] === "a2@one.example") throw new Error("Gmail is busy");
      return search(criteria, options);
    };
    await expect(t.app.planImport(ctx, { changeId: "imp-1", backupFileIds })).rejects.toThrow(/busy/);
    t.mail.search = search;
    await t.app.planImport(ctx, { changeId: "imp-1", backupFileIds });
    expect(t.searched).toHaveLength(4);
  });

  it("saves its results while it runs, so a run that is killed loses little", async () => {
    const t = many(120);
    const saved: number[] = [];
    const saveChecks = t.plans.saveChecks.bind(t.plans);
    t.plans.saveChecks = async (account, checks) => (saved.push(Object.keys(checks).length), saveChecks(account, checks));
    await t.app.planImport(ctx, { changeId: "imp-1", backupFileIds });
    expect(saved).toEqual([50, 100, 120]);
  });

  it("imports no more filters once its deadline has passed", async () => {
    const t = many(3);
    await expect(t.app.planImport(ctx, { changeId: "imp-1", backupFileIds, deadline: t.now() })).rejects.toThrow(ImportUnfinishedError);
    expect(await t.rules.listRules(ctx.account)).toEqual([]);
  });

  it("checks a filter again once its result is old: 7 days for no mail found, 30 days for mail found", async () => {
    const t = many(2);
    t.mail.addMessage({ headers: { From: "a0@one.example" }, internalDate: t.now() - DAY });
    await t.app.planImport(ctx, { changeId: "imp-1", backupFileIds });
    t.searched.length = 0;
    t.mail.addMessage({ headers: { From: "a1@one.example" }, internalDate: t.now() });
    t.advance(8 * DAY);
    const plan = await t.app.planImport(ctx, { changeId: "imp-2", backupFileIds });
    expect(t.searched).toEqual(["a1@one.example"]);
    expect(plan.plan.items.filter((i) => i.kind === "unused")).toEqual([]);
    t.searched.length = 0;
    t.advance(23 * DAY);
    await t.app.planImport(ctx, { changeId: "imp-3", backupFileIds });
    expect(t.searched).toEqual(["a0@one.example"]);
  });
});
