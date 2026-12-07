import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { ChangeBusyError, ChangeNotAppliedError, createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  let now = Date.UTC(2026, 11, 1);
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes, rules, now: () => now });
  return { mail, app, changes, rules, advance: (ms: number) => (now += ms) };
}

const receipts = {
  name: "Acme billing",
  criteria: { listId: ["billing.acme.example"] },
  actions: { addLabels: ["Receipts", "Acme"], skipInbox: true },
};
const archive = (from: string) => ({ name: `Archive ${from}`, criteria: { from: [from] }, actions: { skipInbox: true }, group: "Auto-archive" });

describe("undo", () => {
  it("removes the rule's own filters and its record, logs the removal, and does nothing the second time", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await t.app.apply(ctx, "cmd-1", 1);
    expect(t.mail.filters.size).toBe(2);

    const undone = await t.app.undo(ctx, "cmd-1");
    expect(undone.status).toBe("undone");
    expect(t.mail.filters.size).toBe(0);
    expect(await t.rules.getRule(ctx.account, "cmd-1")).toBeUndefined();
    expect((await t.rules.readLog(ctx.account)).map((e) => e.action)).toEqual(["created", "removed"]);

    expect((await t.app.undo(ctx, "cmd-1")).status).toBe("undone");
    expect(await t.rules.readLog(ctx.account)).toHaveLength(2);
  });

  it("never deletes a filter the rule adopted", async () => {
    const t = setup();
    const mine = await t.mail.createFilter({ listId: ["billing.acme.example"] }, { addLabels: ["Receipts"], skipInbox: true });
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await t.app.apply(ctx, "cmd-1", 1);
    await t.app.undo(ctx, "cmd-1");
    expect([...t.mail.filters.keys()]).toEqual([mine.id]);
  });

  it("takes out only the senders the change added to a group, and rebuilds the group's filters", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await t.app.planRule(ctx, { ...archive("b@two.example"), criteria: { from: ["a@one.example", "b@two.example"] } }, { changeId: "c2", processInbox: false });
    await t.app.apply(ctx, "c2", 1);

    await t.app.undo(ctx, "c2");
    const group = await t.rules.getGroup(ctx.account, "Auto-archive");
    expect(group?.members).toEqual([{ kind: "address", value: "a@one.example" }]);
    expect(t.mail.filters.size).toBe(1);
    expect([...t.mail.filters.values()][0]?.criteria).toEqual({ from: ["a@one.example"] });
    expect(group?.filterIds).toEqual([...t.mail.filters.keys()]);
    expect(await t.rules.getRule(ctx.account, "c2")).toBeUndefined();
    expect(await t.rules.getRule(ctx.account, "c1")).toBeDefined();
  });

  it("removes a group's last sender and its filters, keeping the group", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await t.app.undo(ctx, "c1");
    expect(t.mail.filters.size).toBe(0);
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members).toEqual([]);
  });

  it("remembers which senders were added even when the apply was finished by a retry", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    const putRule = t.rules.putRule.bind(t.rules);
    let fail = true;
    t.rules.putRule = async (account, rule) => {
      if (fail) {
        fail = false;
        throw new Error("sheet unavailable");
      }
      return putRule(account, rule);
    };
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/sheet unavailable/);
    expect((await t.app.apply(ctx, "c1", 1)).result?.addedMembers).toEqual([{ kind: "address", value: "a@one.example" }]);
    await t.app.undo(ctx, "c1");
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members).toEqual([]);
  });

  it("refuses a change that was never applied, and can't apply one that was undone", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await expect(t.app.undo(ctx, "cmd-1")).rejects.toThrow(ChangeNotAppliedError);
    await expect(t.app.undo(ctx, "missing")).rejects.toThrow(ChangeNotAppliedError);
    await t.app.apply(ctx, "cmd-1", 1);
    await t.app.undo(ctx, "cmd-1");
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/undone/);
  });

  it("finishes after a failure part way, rather than rolling back", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await t.app.apply(ctx, "cmd-1", 1);
    const deleteRule = t.rules.deleteRule.bind(t.rules);
    t.rules.deleteRule = async () => {
      throw new Error("sheet unavailable");
    };
    await expect(t.app.undo(ctx, "cmd-1")).rejects.toThrow(/sheet unavailable/);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("undoing");
    expect(t.mail.filters.size).toBe(0);
    t.rules.deleteRule = deleteRule;
    expect((await t.app.undo(ctx, "cmd-1")).status).toBe("undone");
    expect(await t.rules.getRule(ctx.account, "cmd-1")).toBeUndefined();
  });

  it("waits while another attempt holds the change, and finishes an apply still in progress first", async () => {
    const t = setup();
    const planned = await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await t.changes.replace({ ...planned, status: "applying", progress: { attemptId: "other", leaseUntil: Date.UTC(2026, 11, 1) + 60_000, createdFilterIds: [] } }, 1);
    await expect(t.app.undo(ctx, "cmd-1")).rejects.toThrow(ChangeBusyError);
    t.advance(2 * 60_000);
    expect((await t.app.undo(ctx, "cmd-1")).status).toBe("undone");
    expect(t.mail.filters.size).toBe(0);
    expect((await t.rules.readLog(ctx.account)).map((e) => e.action)).toEqual(["created", "removed"]);
  });
});
