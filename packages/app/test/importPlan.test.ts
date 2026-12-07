import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, type BackupStore, type CallerContext } from "../src/index.js";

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
      unmanaged: [{ filterId: fwd, reason: "It forwards mail, which Sifter never changes." }],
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

  it("refuses without a place to keep plans", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore(), backups: { save: async () => "f" } });
    await expect(app.planImport(ctx, { changeId: "imp-1" })).rejects.toThrow(/plan/i);
  });
});
