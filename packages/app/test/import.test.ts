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

  it("finishes an import that stopped partway, logging each rule exactly once", async () => {
    const t = setup();
    const first = t.mail.addExistingFilter({ criteria: { from: "a@b.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const second = t.mail.addExistingFilter({ criteria: { from: "c@d.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const logChange = t.rules.logChange.bind(t.rules);
    let calls = 0;
    t.rules.logChange = async (account, entry) => {
      if (++calls === 2) throw new Error("Sheets unavailable");
      return logChange(account, entry);
    };
    await expect(t.app.importFilters(ctx)).rejects.toThrow(/Sheets unavailable/);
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
