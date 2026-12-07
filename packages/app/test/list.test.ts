import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

async function setup() {
  const mail = new FakeMailProvider("user@example.com");
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules, now: () => Date.UTC(2026, 11, 1) });
  const add = async (id: string, input: unknown) => {
    await app.planRule(ctx, input, { changeId: id, processInbox: false });
    await app.apply(ctx, id, 1);
  };
  await add("c1", { name: "Acme billing", criteria: { listId: ["billing.acme.example"] }, actions: { addLabels: ["Receipts"] } });
  await add("c2", { name: "Shop news", criteria: { from: ["news@shop.example"] }, actions: { skipInbox: true }, group: "Auto-archive" });
  await add("c3", { name: "Acme deals", criteria: { from: ["deals@acme.example"] }, actions: { skipInbox: true }, group: "Auto-archive" });
  return { app, rules };
}

describe("listing", () => {
  it("lists every rule by name, and the groups", async () => {
    const t = await setup();
    expect((await t.app.listRules(ctx)).map((r) => r.name)).toEqual(["Acme billing", "Acme deals", "Shop news"]);
    const groups = await t.app.listGroups(ctx);
    expect(groups.map((g) => [g.name, g.members.length])).toEqual([["Auto-archive", 2]]);
  });

  it("narrows the list to rules whose name, group, senders, lists or labels contain every word, whatever the case", async () => {
    const t = await setup();
    expect((await t.app.listRules(ctx, "acme")).map((r) => r.id)).toEqual(["c1", "c3"]);
    expect((await t.app.listRules(ctx, "receipts")).map((r) => r.id)).toEqual(["c1"]);
    expect((await t.app.listRules(ctx, "auto-archive shop")).map((r) => r.id)).toEqual(["c2"]);
    expect(await t.app.listRules(ctx, "nothing-matches")).toEqual([]);
    // Field names aren't words of the rule: "list" doesn't find every list rule, nor "from" every sender rule.
    expect(await t.app.listRules(ctx, "listid")).toEqual([]);
    expect(await t.app.listRules(ctx, "from")).toEqual([]);
  });

  it("finds a group by name whatever the case", async () => {
    const t = await setup();
    expect((await t.app.getGroup(ctx, "auto-archive"))?.name).toBe("Auto-archive");
    expect(await t.app.getGroup(ctx, "Missing")).toBeUndefined();
  });
});
