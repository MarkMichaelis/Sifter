import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  mail.addMessage({ headers: { From: "billing@acme.example", To: "user@example.com", Subject: "Invoice", "List-Id": "<billing.acme.example>" }, labelIds: ["INBOX"] });
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes, rules, now: () => Date.UTC(2026, 11, 1) });
  const add = async (id: string, input: unknown) => {
    await app.planRule(ctx, input, { changeId: id, processInbox: false });
    return app.apply(ctx, id, 1);
  };
  return { mail, app, changes, rules, add };
}

const receipts = { name: "Acme billing", criteria: { listId: ["billing.acme.example"] }, actions: { addLabels: ["Receipts"], skipInbox: true } };
const archive = (from: string) => ({ name: `Archive ${from}`, criteria: { from: [from] }, actions: { skipInbox: true }, group: "Auto-archive" });

describe("delete", () => {
  it("previews deleting a rule without touching Gmail, then deletes its filters and record when applied", async () => {
    const t = setup();
    await t.add("c1", receipts);
    const planned = await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    expect(planned).toMatchObject({ kind: "delete", ruleId: "c1", status: "pending", rule: { name: "Acme billing" } });
    expect(planned.preview.total).toBe(1);
    expect(t.mail.filters.size).toBe(1);

    const applied = await t.app.apply(ctx, "d1", 1);
    expect(applied.status).toBe("applied");
    expect(t.mail.filters.size).toBe(0);
    expect(await t.rules.getRule(ctx.account, "c1")).toBeUndefined();
    expect((await t.rules.readLog(ctx.account)).map((e) => [e.changeId, e.action, e.ruleId])).toEqual([
      ["c1", "created", "c1"],
      ["d1", "removed", "c1"],
    ]);
  });

  it("refuses to plan deleting a rule that doesn't exist, and to revise a delete", async () => {
    const t = setup();
    await expect(t.app.planDelete(ctx, "nope", { changeId: "d1" })).rejects.toThrow(PlanError);
    await t.add("c1", receipts);
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await expect(t.app.revise(ctx, "d1", receipts)).rejects.toThrow(PlanError);
  });

  it("takes a group member's senders out of its group, keeping those another rule names", async () => {
    const t = setup();
    await t.add("c1", archive("a@one.example"));
    await t.add("c2", { ...archive("b@two.example"), criteria: { from: ["a@one.example", "b@two.example"] } });
    await t.app.planDelete(ctx, "c2", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members.map((m) => m.value)).toEqual(["a@one.example"]);
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([{ from: ["a@one.example"] }]);
  });

  it("refuses to apply a delete whose rule is already gone", async () => {
    const t = setup();
    await t.add("c1", receipts);
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.undo(ctx, "c1");
    await expect(t.app.apply(ctx, "d1", 1)).rejects.toThrow(PlanError);
    expect((await t.changes.get(ctx.account, "d1"))?.status).toBe("pending");
  });

  it("finishes a delete after a failure part way, rather than restoring anything", async () => {
    const t = setup();
    await t.add("c1", receipts);
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    const deleteRule = t.rules.deleteRule.bind(t.rules);
    t.rules.deleteRule = async () => {
      throw new Error("sheet unavailable");
    };
    await expect(t.app.apply(ctx, "d1", 1)).rejects.toThrow(/sheet unavailable/);
    expect((await t.changes.get(ctx.account, "d1"))?.status).toBe("applying");
    t.rules.deleteRule = deleteRule;
    expect((await t.app.apply(ctx, "d1", 1)).status).toBe("applied");
    expect(await t.rules.getRule(ctx.account, "c1")).toBeUndefined();
  });

  it("undoing a delete brings the rule back under its own ID, with new filters", async () => {
    const t = setup();
    await t.add("c1", receipts);
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    expect((await t.app.undo(ctx, "d1")).status).toBe("undone");
    const rule = await t.rules.getRule(ctx.account, "c1");
    expect(rule).toMatchObject({ id: "c1", name: "Acme billing" });
    expect(rule?.filterIds).toEqual([...t.mail.filters.keys()]);
    expect(rule?.adoptedFilterIds).toEqual([]);
    // The restored rule can be undone through the change that created it.
    await t.app.undo(ctx, "c1");
    expect(t.mail.filters.size).toBe(0);
  });

  it("refuses to undo a delete whose group's actions changed since, leaving it applied", async () => {
    const t = setup();
    await t.add("c1", archive("a@one.example"));
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    const group = (await t.rules.getGroup(ctx.account, "Auto-archive"))!;
    await t.rules.putGroup(ctx.account, { ...group, actions: { skipInbox: true, markRead: true } });
    await expect(t.app.undo(ctx, "d1")).rejects.toThrow(PlanError);
    expect((await t.changes.get(ctx.account, "d1"))?.status).toBe("applied");
    expect(await t.rules.getRule(ctx.account, "c1")).toBeUndefined();
  });

  it("undoing a delete of a group member puts its senders back", async () => {
    const t = setup();
    await t.add("c1", archive("a@one.example"));
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    expect(t.mail.filters.size).toBe(0);
    await t.app.undo(ctx, "d1");
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members.map((m) => m.value)).toEqual(["a@one.example"]);
    expect(t.mail.filters.size).toBe(1);
  });
});
