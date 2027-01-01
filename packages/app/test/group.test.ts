import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup(options: { maxGroupMembersLength?: number } = {}) {
  const mail = new FakeMailProvider("user@example.com");
  mail.addMessage({ headers: { From: "news@shop.example", To: "user@example.com", Subject: "Sale" }, labelIds: ["INBOX"] });
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore(options);
  const app = createApp({ mail, changes, rules, now: () => Date.UTC(2026, 11, 1) });
  const add = async (id: string, from: string[]) => {
    await app.planRule(ctx, { name: `Archive ${from.join(" ")}`, criteria: { from }, actions: { skipInbox: true }, group: "Auto-archive" }, { changeId: id, processInbox: false });
    return app.apply(ctx, id, 1);
  };
  const members = async () => (await rules.getGroup(ctx.account, "Auto-archive"))?.members.map((m) => m.value);
  const filters = () => [...mail.filters.values()].map((f) => f.criteria);
  return { mail, app, changes, rules, add, members, filters };
}

describe("removing a sender from a group", () => {
  it("previews, then takes the sender out, deletes rules that named only it, and trims the others", async () => {
    const t = setup();
    await t.add("c1", ["news@shop.example"]);
    await t.add("c2", ["news@shop.example", "deals@acme.example"]);
    await t.add("c3", ["other@one.example"]);

    const planned = await t.app.planRemoveMember(ctx, "auto-archive", { kind: "address", value: "News@Shop.example" }, { changeId: "r1" });
    expect(planned).toMatchObject({ kind: "remove_member", status: "pending", rule: { group: "Auto-archive" } });
    expect(planned.preview.total).toBe(1);
    expect(await t.members()).toContain("news@shop.example");

    await t.app.apply(ctx, "r1", 1);
    expect(await t.members()).toEqual(["deals@acme.example", "other@one.example"]);
    expect(t.filters()).toEqual([{ from: ["deals@acme.example", "other@one.example"] }]);
    expect(await t.rules.getRule(ctx.account, "c1")).toBeUndefined();
    expect((await t.rules.getRule(ctx.account, "c2"))?.criteria).toEqual({ from: ["deals@acme.example"] });
    expect(await t.rules.getRule(ctx.account, "c3")).toBeDefined();
  });

  it("refuses a group or a sender that isn't there", async () => {
    const t = setup();
    await t.add("c1", ["news@shop.example"]);
    await expect(t.app.planRemoveMember(ctx, "Nope", { kind: "address", value: "news@shop.example" }, { changeId: "r1" })).rejects.toThrow(PlanError);
    await expect(t.app.planRemoveMember(ctx, "Auto-archive", { kind: "address", value: "x@y.example" }, { changeId: "r2" })).rejects.toThrow(PlanError);
  });

  it("matches a whole domain written with or without @", async () => {
    const t = setup();
    await t.add("c1", ["a@one.example"]);
    const group = (await t.rules.getGroup(ctx.account, "Auto-archive"))!;
    await t.rules.putGroup(ctx.account, { ...group, members: [...group.members, { kind: "domain", value: "@shop.example" }] });
    await t.app.planRemoveMember(ctx, "Auto-archive", { kind: "domain", value: "shop.example" }, { changeId: "r1" });
    await t.app.apply(ctx, "r1", 1);
    expect(await t.members()).toEqual(["a@one.example"]);
    expect(t.filters()).toEqual([{ from: ["a@one.example"] }]);
  });

  it.each([
    ["a domain called an address", "@shop.example", { kind: "address", value: "@Shop.example" }],
    ["a bare domain called an address", "@shop.example", { kind: "address", value: "shop.example" }],
    ["an address called a domain", "news@shop.example", { kind: "domain", value: "news@shop.example" }],
    ["a domain kept without its @", "shop.example", { kind: "domain", value: "@shop.example" }],
  ] as const)("goes by what the sender is, not what it was called: %s (#56)", async (_name, stored, asked) => {
    const t = setup();
    await t.add("c1", ["a@one.example"]);
    const group = (await t.rules.getGroup(ctx.account, "Auto-archive"))!;
    const member = { kind: stored.includes("@") && !stored.startsWith("@") ? ("address" as const) : ("domain" as const), value: stored };
    await t.rules.putGroup(ctx.account, { ...group, members: [...group.members, member] });
    expect((await t.app.planRemoveMember(ctx, "Auto-archive", asked, { changeId: "r1" })).member).toEqual(member);
    await t.app.apply(ctx, "r1", 1);
    expect(await t.members()).toEqual(["a@one.example"]);
  });

  it("undo puts the sender and the rules back as they were", async () => {
    const t = setup();
    await t.add("c1", ["news@shop.example"]);
    await t.add("c2", ["news@shop.example", "deals@acme.example"]);
    const before = await t.rules.listRules(ctx.account);
    await t.app.planRemoveMember(ctx, "Auto-archive", { kind: "address", value: "news@shop.example" }, { changeId: "r1" });
    await t.app.apply(ctx, "r1", 1);
    expect((await t.app.undo(ctx, "r1")).status).toBe("undone");
    expect((await t.members())?.sort()).toEqual(["deals@acme.example", "news@shop.example"]);
    const byId = (rs: { id: string }[]) => [...rs].sort((a, b) => a.id.localeCompare(b.id));
    expect(byId(await t.rules.listRules(ctx.account))).toEqual(byId(before));
    expect(t.filters()).toEqual([{ from: ["deals@acme.example", "news@shop.example"] }]);
  });

  it("refuses to undo a removal once a rule it changed has changed again, leaving it applied", async () => {
    const t = setup();
    await t.add("c1", ["news@shop.example", "deals@acme.example"]);
    await t.app.planRemoveMember(ctx, "Auto-archive", { kind: "address", value: "news@shop.example" }, { changeId: "r1" });
    await t.app.apply(ctx, "r1", 1);
    // The trimmed rule is then deleted, so restoring the old record would name a sender no filter matches.
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    await expect(t.app.undo(ctx, "r1")).rejects.toThrow(PlanError);
    expect((await t.changes.get(ctx.account, "r1"))?.status).toBe("applied");
    expect(await t.rules.getRule(ctx.account, "c1")).toBeUndefined();
    expect(await t.members()).toEqual([]);
  });

  it("finishes after a failure part way, without losing which rules it changed", async () => {
    const t = setup();
    await t.add("c1", ["news@shop.example"]);
    await t.app.planRemoveMember(ctx, "Auto-archive", { kind: "address", value: "news@shop.example" }, { changeId: "r1" });
    const putGroup = t.rules.putGroup.bind(t.rules);
    let fail = true;
    t.rules.putGroup = async (account, group) => {
      if (fail) {
        fail = false;
        throw new Error("sheet unavailable");
      }
      return putGroup(account, group);
    };
    await expect(t.app.apply(ctx, "r1", 1)).rejects.toThrow(/sheet unavailable/);
    expect((await t.changes.get(ctx.account, "r1"))?.status).toBe("applying");
    expect((await t.app.apply(ctx, "r1", 1)).status).toBe("applied");
    expect(await t.members()).toEqual([]);
    await t.app.undo(ctx, "r1");
    expect((await t.rules.getRule(ctx.account, "c1"))?.criteria).toEqual({ from: ["news@shop.example"] });
  });
});

describe("undoing a change that would make a group too big for the rule spreadsheet", () => {
  // Two senders fit; a third doesn't.
  const LIMIT = 100;

  it("refuses to put a removed sender back once the group has filled up, leaving the removal applied", async () => {
    const t = setup({ maxGroupMembersLength: LIMIT });
    await t.add("c1", ["a@one.example"]);
    await t.add("c2", ["b@two.example"]);
    await t.app.planRemoveMember(ctx, "Auto-archive", { kind: "address", value: "b@two.example" }, { changeId: "r1" });
    await t.app.apply(ctx, "r1", 1);
    await t.add("c3", ["c@three.example"]);
    const before = t.filters();
    await expect(t.app.undo(ctx, "r1")).rejects.toThrow(/second group/);
    expect((await t.changes.get(ctx.account, "r1"))?.status).toBe("applied");
    expect(t.filters()).toEqual(before);
    expect(await t.members()).toEqual(["a@one.example", "c@three.example"]);
  });

  it("refuses to bring back a deleted group entry once the group has filled up, leaving the delete applied", async () => {
    const t = setup({ maxGroupMembersLength: LIMIT });
    await t.add("c1", ["a@one.example"]);
    await t.add("c2", ["b@two.example"]);
    await t.app.planDelete(ctx, "c2", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    await t.add("c3", ["c@three.example"]);
    const before = t.filters();
    await expect(t.app.undo(ctx, "d1")).rejects.toThrow(/second group/);
    expect((await t.changes.get(ctx.account, "d1"))?.status).toBe("applied");
    expect(t.filters()).toEqual(before);
  });

  it("the test store refuses a group past its limit, as the spreadsheet would, so no unchecked path goes unnoticed", async () => {
    const rules = new InMemoryRuleStore({ maxGroupMembersLength: 10 });
    const group = { name: "G", actions: { skipInbox: true }, members: [{ kind: "address" as const, value: "a@one.example" }], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] };
    await expect(rules.putGroup(ctx.account, group)).rejects.toThrow(/too long/);
  });
});

