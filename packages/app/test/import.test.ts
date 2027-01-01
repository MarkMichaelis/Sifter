import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules, now: () => Date.UTC(2026, 11, 7) });
  return { mail, rules, app };
}

describe("importing existing filters", () => {
  it("records each filter as a rule that owns it, without touching Gmail, and marks the ones it can't manage", async () => {
    const t = setup();
    const plain = t.mail.addExistingFilter({ criteria: { from: "a@b.example" }, addLabels: [{ id: "Label_1", name: "Receipts" }], removeLabels: [{ id: "INBOX" }] });
    const forwarding = t.mail.addExistingFilter({ criteria: { query: "invoice" }, addLabels: [], removeLabels: [], forward: "x@y.example" });
    const result = await t.app.importFilters(ctx);
    expect(result).toEqual({ imported: [plain], alreadyManaged: 0, unmanaged: [{ filterId: forwarding, reason: "It forwards mail, which Sifter never changes." }] });

    const rule = await t.rules.getRule(ctx.account, `import-${plain}`);
    expect(rule).toMatchObject({
      enforcement: "gmail",
      criteria: { from: ["a@b.example"] },
      actions: { addLabels: ["Receipts"], skipInbox: true },
      filterIds: [plain],
      adoptedFilterIds: [],
      changeId: `import-${plain}`,
    });
    expect(await t.rules.listUnmanaged(ctx.account)).toEqual([
      { filterId: forwarding, reason: "It forwards mail, which Sifter never changes.", filter: expect.objectContaining({ forward: "x@y.example" }) },
    ]);
    expect((await t.rules.readLog(ctx.account)).map((e) => [e.action, e.ruleId])).toEqual([["created", `import-${plain}`]]);
    expect(t.mail.existingFilters.size).toBe(2);
  });

  it("skips filters Sifter already manages, so importing again changes nothing", async () => {
    const t = setup();
    await t.app.planRule(ctx, { name: "Mine", criteria: { from: ["c@d.example"] }, actions: { skipInbox: true } }, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    t.mail.addExistingFilter({ criteria: { from: "a@b.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    t.mail.addExistingFilter({ criteria: { query: "x" }, addLabels: [], removeLabels: [], forward: "x@y.example" });
    const first = await t.app.importFilters(ctx);
    expect(first.imported).toHaveLength(1);
    expect(first.alreadyManaged).toBe(1);
    const again = await t.app.importFilters(ctx);
    expect(again).toEqual({ imported: [], alreadyManaged: 3, unmanaged: [] });
    expect(await t.rules.listUnmanaged(ctx.account)).toHaveLength(1);
  });

  it("records filters up to 200 at a time, because the rules Sheet allows few calls a minute", async () => {
    const t = setup();
    for (let i = 0; i < 450; i++) t.mail.addExistingFilter({ criteria: { from: `a${i}@b.example` }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const calls = { putRules: [] as number[], logChanges: [] as number[] };
    const { putRules, logChanges } = t.rules;
    t.rules.putRules = async (account, rules) => (calls.putRules.push(rules.length), putRules.call(t.rules, account, rules));
    t.rules.logChanges = async (account, entries) => (calls.logChanges.push(entries.length), logChanges.call(t.rules, account, entries));
    expect((await t.app.importFilters(ctx)).imported).toHaveLength(450);
    expect(calls).toEqual({ putRules: [200, 200, 50], logChanges: [200, 200, 50] });
    expect(await t.rules.listRules(ctx.account)).toHaveLength(450);
  });

  it("finishes an import that stopped partway, logging each rule exactly once", async () => {
    const t = setup();
    const first = t.mail.addExistingFilter({ criteria: { from: "a@b.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const second = t.mail.addExistingFilter({ criteria: { from: "c@d.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    // The log rows are written and one rule, then the Sheet fails.
    const putRules = t.rules.putRules.bind(t.rules);
    t.rules.putRules = async (account, rules) => {
      await putRules(account, rules.slice(0, 1));
      throw new Error("Sheets unavailable");
    };
    await expect(t.app.importFilters(ctx)).rejects.toThrow(/Sheets unavailable/);
    t.rules.putRules = putRules;
    const again = await t.app.importFilters(ctx);
    expect(again).toEqual({ imported: [second], alreadyManaged: 1, unmanaged: [] });
    expect((await t.rules.readLog(ctx.account)).map((e) => e.ruleId)).toEqual([`import-${first}`, `import-${second}`]);
  });

  it("an imported rule can be deleted like any other, which removes its filter", async () => {
    const t = setup();
    const id = t.mail.addExistingFilter({ criteria: { from: "a@b.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    await t.app.importFilters(ctx);
    await t.app.planDelete(ctx, `import-${id}`, { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    expect(t.mail.existingFilters.has(id)).toBe(false);
  });
});

describe("analyzing imported filters", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 7);

  it("finds what can be consolidated, counting a filter unused when it matched no mail in a year", async () => {
    const t = setup();
    const dup1 = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const dup2 = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const old = t.mail.addExistingFilter({ criteria: { from: "old@two.example" }, addLabels: [{ id: "Label_1", name: "Old" }], removeLabels: [] });
    const binned = t.mail.addExistingFilter({ criteria: { from: "spam@three.example" }, addLabels: [{ id: "TRASH" }], removeLabels: [] });
    t.mail.addMessage({ headers: { From: "a@one.example" }, internalDate: now - 10 * DAY });
    t.mail.addMessage({ headers: { From: "old@two.example" }, internalDate: now - 400 * DAY });
    await t.app.planRule(ctx, { name: "Mine", criteria: { from: ["mine@four.example"] }, actions: { skipInbox: true } }, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await t.app.importFilters(ctx);

    const result = await t.app.analyzeImport(ctx);
    expect(result).toEqual({
      analyzed: 4,
      findings: [
        { kind: "unused", ruleId: `import-${old}` },
        { kind: "duplicate", keep: `import-${dup1}`, remove: [`import-${dup2}`] },
      ],
    });
    // A filter that moves mail to Trash can't be judged unused: Trash empties after 30 days.
    expect(JSON.stringify(result)).not.toContain(`import-${binned}"`);
  });

  it("changes nothing", async () => {
    const t = setup();
    t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    await t.app.importFilters(ctx);
    const before = JSON.stringify([[...t.mail.existingFilters], await t.rules.listRules(ctx.account), await t.rules.readLog(ctx.account)]);
    await t.app.analyzeImport(ctx);
    expect(JSON.stringify([[...t.mail.existingFilters], await t.rules.listRules(ctx.account), await t.rules.readLog(ctx.account)])).toBe(before);
  });
});
