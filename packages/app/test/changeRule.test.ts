import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  let now = Date.UTC(2026, 11, 1);
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes, rules, now: () => now });
  const make = async (id: string, rule: unknown) => {
    await app.planRule(ctx, rule, { changeId: id, processInbox: false });
    return app.apply(ctx, id, 1);
  };
  const change = async (id: string, ruleId: string, rule: unknown) => {
    await app.planRuleChange(ctx, ruleId, rule, { changeId: id, processInbox: false });
    return app.apply(ctx, id, 1);
  };
  /** What Gmail's filters do now, whatever their IDs. */
  const live = () => [...mail.filters.values()].map((f) => JSON.stringify(f)).sort();
  return { mail, app, changes, rules, make, change, live, advance: (ms: number) => (now += ms) };
}

const acme = { name: "Acme", criteria: { from: ["billing@acme.example"] }, actions: { addLabels: ["Receipts"], skipInbox: true } };
const onlyReceipts = { ...acme, criteria: { ...acme.criteria, subjectWords: "receipt" } };
const grouped = (from: string) => ({ name: from, criteria: { from: [from] }, actions: { skipInbox: true }, group: "Quiet" });

describe("changing an applied rule (#222)", () => {
  it("plans the new version beside the old one and touches nothing until it is applied", async () => {
    const t = setup();
    await t.make("r1", acme);
    const before = t.live();
    const planned = await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: true });
    expect(planned).toMatchObject({ kind: "change", status: "pending", ruleId: "r1", before: { id: "r1", criteria: acme.criteria }, rule: onlyReceipts });
    expect(t.live()).toEqual(before);
    expect(await t.rules.getRule(ctx.account, "r1")).toMatchObject({ criteria: acme.criteria });
  });

  it("replaces the old filter with the new one, under the same rule ID, and logs the change", async () => {
    const t = setup();
    await t.make("r1", acme);
    const applied = await t.change("c1", "r1", onlyReceipts);
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([onlyReceipts.criteria]);
    expect(await t.rules.listRules(ctx.account)).toEqual([expect.objectContaining({ id: "r1", criteria: onlyReceipts.criteria, filterIds: applied.result!.filterIds, adoptedFilterIds: [], changeId: "c1" })]);
    expect((await t.rules.readLog(ctx.account)).map((e) => [e.action, e.ruleId])).toEqual([["created", "r1"], ["changed", "r1"]]);
  });

  it("creates the new filter before it deletes the old one", async () => {
    const t = setup();
    await t.make("r1", acme);
    const order: string[] = [];
    const [create, remove] = [t.mail.createFilter.bind(t.mail), t.mail.deleteFilter.bind(t.mail)];
    t.mail.createFilter = async (c, a) => (order.push("create"), create(c, a));
    t.mail.deleteFilter = async (id) => (order.push("delete"), remove(id));
    await t.change("c1", "r1", onlyReceipts);
    expect(order).toEqual(["create", "delete"]);
  });

  it("keeps a filter both versions use, as Sifter's own", async () => {
    const t = setup();
    await t.make("r1", acme);
    const [kept] = [...t.mail.filters.keys()];
    await t.change("c1", "r1", { ...acme, actions: { ...acme.actions, addLabels: ["Receipts", "Bills"] } });
    expect(t.mail.filters.size).toBe(2);
    expect(t.mail.filters.has(kept!)).toBe(true);
    expect((await t.rules.getRule(ctx.account, "r1"))?.adoptedFilterIds).toEqual([]);
    await t.app.undo(ctx, "r1");
    expect(t.mail.filters.size).toBe(0);
  });

  it("leaves a filter that existed before Sifter's rule", async () => {
    const t = setup();
    const mine = await t.mail.createFilter(acme.criteria, acme.actions);
    await t.make("r1", acme);
    await t.change("c1", "r1", onlyReceipts);
    expect(t.mail.filters.has(mine.id)).toBe(true);
    expect(t.mail.filters.size).toBe(2);
  });

  it("acts on matching mail in the inbox, unless told not to, and never moves back what the old version sorted", async () => {
    const t = setup();
    const receipt = t.mail.addMessage({ threadId: "a", headers: { From: "billing@acme.example", To: "user@example.com", Subject: "Your receipt" }, text: "x" });
    const sorted = t.mail.addMessage({ threadId: "b", labelIds: ["Receipts"], headers: { From: "billing@acme.example", To: "user@example.com", Subject: "News" }, text: "x" });
    await t.make("r1", acme);
    await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: true });
    expect((await t.app.apply(ctx, "c1", 1)).result?.processed).toBe(1);
    expect((await t.mail.getMessage(receipt, { headers: [] })).labelIds).not.toContain("INBOX");
    expect((await t.mail.getMessage(sorted, { headers: [] })).labelIds).toEqual(["Receipts"]);
  });

  it("undo brings the earlier version back, and then the change before it can be undone too", async () => {
    const t = setup();
    await t.make("r1", acme);
    const first = t.live();
    await t.change("c1", "r1", onlyReceipts);
    const second = t.live();
    await t.change("c2", "r1", { ...onlyReceipts, actions: { trash: true } });
    await expect(t.app.undo(ctx, "c1")).rejects.toThrow(/changed again since/);
    await t.app.undo(ctx, "c2");
    expect(t.live()).toEqual(second);
    expect((await t.app.undo(ctx, "c1")).status).toBe("undone");
    expect(t.live()).toEqual(first);
    expect(await t.rules.getRule(ctx.account, "r1")).toMatchObject({ criteria: acme.criteria, changeId: "r1", adoptedFilterIds: [] });
    expect((await t.app.undo(ctx, "c1")).status).toBe("undone");
  });

  it("undoing the rule itself after a change removes the changed rule, and the change can't be undone then", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.change("c1", "r1", onlyReceipts);
    await t.app.undo(ctx, "r1");
    expect(t.mail.filters.size).toBe(0);
    expect(await t.rules.listRules(ctx.account)).toEqual([]);
    await expect(t.app.undo(ctx, "c1")).rejects.toThrow(/removed since/);
    expect((await t.changes.get(ctx.account, "c1"))?.status).toBe("applied");
  });

  it("applies nothing when the rule changed or went after the preview", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: false });
    await t.change("c2", "r1", { ...acme, actions: { star: true } });
    const live = t.live();
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/changed since the preview/);
    expect(t.live()).toEqual(live);
    await t.app.undo(ctx, "r1");
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/no longer exists/);
    expect(t.mail.filters.size).toBe(0);
  });

  it("doesn't delete a rule that changed after the delete's preview", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.app.planDelete(ctx, "r1", { changeId: "d1" });
    await t.change("c1", "r1", onlyReceipts);
    await expect(t.app.apply(ctx, "d1", 1)).rejects.toThrow(/changed since the preview/);
    expect(t.mail.filters.size).toBe(1);
  });

  it("refuses a change that changes nothing, and one of a rule that isn't there", async () => {
    const t = setup();
    await t.make("r1", acme);
    await expect(t.app.planRuleChange(ctx, "r1", { ...acme, actions: { ...acme.actions, star: false } }, { changeId: "c1", processInbox: false })).rejects.toThrow(/does that already/);
    await expect(t.app.planRuleChange(ctx, "r2", acme, { changeId: "c1", processInbox: false })).rejects.toThrow(/doesn't exist/);
  });

  it("is revised while pending, against the same earlier version", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: false });
    const revised = await t.app.revise(ctx, "c1", { ...onlyReceipts, actions: { star: true } });
    expect(revised).toMatchObject({ kind: "change", version: 2, ruleId: "r1", before: { criteria: acme.criteria }, rule: { actions: { star: true } } });
    await t.app.apply(ctx, "c1", 2);
    expect([...t.mail.filters.values()]).toEqual([expect.objectContaining({ actions: { star: true } })]);
  });

  it("keeps a whole domain the rule already matches without asking for evidence again, but not a new one", async () => {
    const t = setup();
    await t.rules.putRule(ctx.account, { id: "r1", ...acme, criteria: { from: ["@acme.example"] }, enforcement: "gmail", filterIds: [], adoptedFilterIds: [], changeId: "r1" });
    const narrowed = { ...acme, criteria: { from: ["@acme.example"], subjectWords: "receipt" } };
    expect((await t.app.planRuleChange(ctx, "r1", narrowed, { changeId: "c1", processInbox: false })).status).toBe("pending");
    await expect(t.app.planRuleChange(ctx, "r1", { ...acme, criteria: { from: ["@acme.example", "@other.example"] } }, { changeId: "c2", processInbox: false })).rejects.toThrow(/DKIM-signed by other\.example/);
  });
});

describe("changing a rule in a group (#222)", () => {
  async function inGroup() {
    const t = setup();
    await t.make("a", grouped("a@one.example"));
    await t.make("b", grouped("b@two.example"));
    return t;
  }
  const members = async (t: ReturnType<typeof setup>) => (await t.rules.getGroup(ctx.account, "Quiet"))?.members.map((m) => m.value);

  it("refuses other actions for one rule of the group", async () => {
    const t = await inGroup();
    await expect(t.app.planRuleChange(ctx, "a", { ...grouped("a@one.example"), actions: { star: true } }, { changeId: "c1", processInbox: false })).rejects.toThrow(/every sender in a group gets the group's actions/);
  });

  it("swaps its sender, leaves the group, and comes back on undo", async () => {
    const t = await inGroup();
    const start = t.live();
    await t.change("c1", "a", grouped("c@three.example"));
    expect(await members(t)).toEqual(["b@two.example", "c@three.example"]);
    expect(t.mail.filters.size).toBe(1);
    await t.change("c2", "a", { name: "C", criteria: { from: ["c@three.example"] }, actions: { star: true } });
    expect(await members(t)).toEqual(["b@two.example"]);
    expect(t.mail.filters.size).toBe(2);
    await t.app.undo(ctx, "c2");
    await t.app.undo(ctx, "c1");
    expect((await members(t))?.sort()).toEqual(["a@one.example", "b@two.example"]);
    expect(t.mail.filters.size).toBe(1);
    expect(start).toHaveLength(1);
  });

  it("moves a rule of its own into the group, which then sets its actions", async () => {
    const t = await inGroup();
    await t.make("r1", acme);
    const applied = await t.change("c1", "r1", { ...acme, group: "Quiet" });
    expect(applied.rule.actions).toEqual({ skipInbox: true });
    expect(await members(t)).toEqual(["a@one.example", "b@two.example", "billing@acme.example"]);
    expect([...t.mail.filters.keys()]).toEqual(applied.result!.filterIds);
  });

  it("keeps a sender another rule of the group also names, and a filter the rule takes over from the group", async () => {
    const t = setup();
    await t.make("a", grouped("a@one.example"));
    await t.make("a2", grouped("a@one.example"));
    await t.change("c1", "a", { ...grouped("a@one.example"), group: undefined, actions: { star: true } });
    expect(await members(t)).toEqual(["a@one.example"]);
    // The only sender leaves, with a filter of its own that is the same as the group's.
    await t.change("c2", "a2", { name: "a", criteria: { from: ["a@one.example"] }, actions: { skipInbox: true } });
    expect(await members(t)).toEqual([]);
    expect(t.mail.filters.size).toBe(2);
    await t.app.undo(ctx, "a2");
    expect([...t.mail.filters.values()].map((f) => f.actions)).toEqual([{ star: true }]);
  });
});

describe("a change that forwards (#222)", () => {
  const forwards = { ...acme, actions: { forwardTo: "books@other.example" } };
  async function forwarding() {
    const t = setup();
    t.mail.forwardingAddresses.push({ address: "books@other.example", accepted: true }, { address: "new@other.example", accepted: true });
    await t.app.planRule(ctx, forwards, { changeId: "r1", processInbox: false, ownWords: ["forward to books@other.example"] });
    await t.app.apply(ctx, "r1", 1);
    return t;
  }

  it("keeps the address the rule's own filter forwards to, but takes a new one only from the owner's words", async () => {
    const t = await forwarding();
    const narrowed = { ...forwards, criteria: onlyReceipts.criteria };
    expect((await t.app.planRuleChange(ctx, "r1", narrowed, { changeId: "c1", processInbox: false })).status).toBe("pending");
    const moved = { ...forwards, actions: { forwardTo: "new@other.example" } };
    await expect(t.app.planRuleChange(ctx, "r1", moved, { changeId: "c2", processInbox: false })).rejects.toThrow(/address you write yourself/);
    expect((await t.app.planRuleChange(ctx, "r1", moved, { changeId: "c3", processInbox: false, ownWords: ["use new@other.example"] })).status).toBe("pending");
  });

  it("doesn't take forwarding written into the rules Sheet by hand as the owner's word", async () => {
    const t = setup();
    t.mail.forwardingAddresses.push({ address: "books@other.example", accepted: true });
    const { result } = await t.make("r1", acme);
    await t.rules.putRule(ctx.account, { id: "r1", ...forwards, enforcement: "gmail", filterIds: result!.filterIds, adoptedFilterIds: [], changeId: "r1" });
    await expect(t.app.planRuleChange(ctx, "r1", { ...forwards, criteria: onlyReceipts.criteria }, { changeId: "c1", processInbox: false })).rejects.toThrow(/address you write yourself/);
  });

  it("reports what still forwards to the earlier address, and undo needs that address accepted", async () => {
    const t = await forwarding();
    const applied = await t.change("c1", "r1", { ...acme, actions: { skipInbox: true } });
    expect(await t.app.filtersStillForwarding(ctx, applied)).toEqual([]);
    const other = t.mail.addExistingFilter({ criteria: { from: "x@y.example" }, addLabels: [], removeLabels: [], forward: "books@other.example" });
    expect(await t.app.filtersStillForwarding(ctx, applied)).toHaveLength(1);
    await t.mail.deleteFilter(other);
    t.mail.forwardingAddresses.length = 0;
    await expect(t.app.undo(ctx, "c1")).rejects.toThrow(/Add books@other\.example in Gmail first/);
    expect((await t.changes.get(ctx.account, "c1"))?.status).toBe("applied");
  });

  it("waits with the old rule in place while a new address has to confirm", async () => {
    const t = await forwarding();
    t.mail.mayAddForwarding = true;
    const live = t.live();
    await t.app.planRuleChange(ctx, "r1", { ...forwards, actions: { forwardTo: "late@other.example" } }, { changeId: "c1", processInbox: false, ownWords: ["late@other.example"] });
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/hasn't confirmed/);
    expect(t.live()).toEqual(live);
    expect((await t.changes.get(ctx.account, "c1"))?.waitingSince).toBeDefined();
  });
});

describe("other work on a rule whose change stopped halfway (#222)", () => {
  /** Makes one call of a method fail, the nth from now. */
  function failOnce(target: object, name: string, nth = 1) {
    const methods = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = methods[name]!;
    let calls = 0;
    methods[name] = async (...args) => {
      if (++calls === nth) throw new Error("refused");
      return real.apply(target, args);
    };
  }
  const starred = { ...acme, actions: { star: true } };

  it("holds off a delete, an undo of the rule and another change until the change is finished", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.app.planDelete(ctx, "r1", { changeId: "d1" });
    await t.app.planRuleChange(ctx, "r1", starred, { changeId: "c2", processInbox: false });
    await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: false });
    failOnce(t.mail, "deleteFilter");
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("refused");
    await expect(t.app.undo(ctx, "r1")).rejects.toThrow(/isn't finished/);
    await expect(t.app.planRuleChange(ctx, "r1", starred, { changeId: "c3", processInbox: false })).rejects.toThrow(/isn't finished/);
    await expect(t.app.apply(ctx, "c2", 1)).rejects.toThrow(/changed since/);
    await t.app.planDelete(ctx, "r1", { changeId: "d2" });
    await expect(t.app.apply(ctx, "d2", 1)).rejects.toThrow(/isn't finished/);
    expect((await t.app.apply(ctx, "c1", 1)).status).toBe("applied");
    await t.app.apply(ctx, "d2", 1);
    expect(t.live()).toEqual([]);
  });

  it("rolls back a change that stopped before its first record, once the rule has been changed or deleted", async () => {
    for (const between of ["change", "delete"] as const) {
      const t = setup();
      await t.make("r1", acme);
      await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: false });
      failOnce(t.rules, "putRule");
      await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("refused");
      if (between === "change") await t.change("c2", "r1", starred);
      else {
        await t.app.planDelete(ctx, "r1", { changeId: "d1" });
        await t.app.apply(ctx, "d1", 1);
      }
      await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(between === "change" ? /changed since the preview/ : /no longer exists/);
      expect((await t.changes.get(ctx.account, "c1"))?.status).toBe("pending");
      expect([...t.mail.filters.values()].map((f) => f.actions)).toEqual(between === "change" ? [{ star: true }] : []);
    }
  });

  it("holds other work off an undo that stopped, and leaves later work alone when only its last note was missing", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.change("c1", "r1", onlyReceipts);
    failOnce(t.mail, "deleteFilter");
    await expect(t.app.undo(ctx, "c1")).rejects.toThrow("refused");
    await expect(t.app.planRuleChange(ctx, "r1", starred, { changeId: "c2", processInbox: false })).rejects.toThrow(/reply "undo"/);
    // Now everything but marking the change undone goes through.
    const replace = t.changes.replace.bind(t.changes);
    t.changes.replace = async (change, ...rest) => {
      if (change.status === "undone") throw new Error("refused");
      return replace(change, ...rest);
    };
    await expect(t.app.undo(ctx, "c1")).rejects.toThrow("refused");
    t.changes.replace = replace;
    await t.change("c2", "r1", starred);
    expect((await t.app.undo(ctx, "c1")).status).toBe("undone");
    expect([...t.mail.filters.values()].map((f) => f.actions)).toEqual([{ star: true }]);
    expect((await t.rules.getRule(ctx.account, "r1"))?.changeId).toBe("c2");
  });

  it("gives the rule back when the change can never finish, because the group does something else now", async () => {
    const t = setup();
    await t.make("r1", { ...acme, name: "Acme" });
    await t.make("q", grouped("q@other.example"));
    const before = t.live();
    await t.app.planRuleChange(ctx, "r1", { ...acme, actions: { skipInbox: true }, group: "Quiet" }, { changeId: "c1", processInbox: false });
    failOnce(t.rules, "putGroup");
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("refused");
    expect((await t.rules.getRule(ctx.account, "r1"))?.changeId).toBe("c1");
    const group = (await t.rules.getGroup(ctx.account, "Quiet"))!;
    await t.rules.putGroup(ctx.account, { ...group, actions: { skipInbox: true, markRead: true } });
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/group Quiet has changed/);
    expect((await t.changes.get(ctx.account, "c1"))?.status).toBe("pending");
    expect(await t.rules.getRule(ctx.account, "r1")).toMatchObject({ criteria: acme.criteria, changeId: "r1" });
    expect(t.live()).toEqual(before);
    expect((await t.change("c2", "r1", starred)).status).toBe("applied");
  });

  it("keeps the rule while its group already holds the new version, which only a retry can record", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.make("q", grouped("q@other.example"));
    await t.app.planRuleChange(ctx, "r1", { ...acme, actions: { skipInbox: true }, group: "Quiet" }, { changeId: "c1", processInbox: false });
    // The first write of the rule names the change; the second records the new version.
    failOnce(t.rules, "putRule", 2);
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("refused");
    const group = (await t.rules.getGroup(ctx.account, "Quiet"))!;
    await t.rules.putGroup(ctx.account, { ...group, actions: { skipInbox: true, markRead: true } });
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/group Quiet has changed/);
    await expect(t.app.undo(ctx, "r1")).rejects.toThrow(/delete the rule's row/);
    await t.rules.putGroup(ctx.account, group);
    expect((await t.app.apply(ctx, "c1", 1)).status).toBe("applied");
    expect(t.live()).toHaveLength(1);
  });

  it("holds off a change planned on the unfinished record, and taking a sender out of a group", async () => {
    const t = setup();
    await t.make("a", grouped("a@one.example"));
    await t.app.planRuleChange(ctx, "a", { ...acme, criteria: { from: ["a@one.example"] } }, { changeId: "c1", processInbox: false });
    await t.app.planRuleChange(ctx, "a", grouped("c@three.example"), { changeId: "c2", processInbox: false });
    await t.app.planRemoveMember(ctx, "Quiet", { kind: "address", value: "a@one.example" }, { changeId: "m1" });
    failOnce(t.rules, "putRule", 2);
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("refused");
    const live = t.live();
    await expect(t.app.apply(ctx, "m1", 1)).rejects.toThrow(/isn't finished/);
    // A preview made while it was unfinished is refused too, whatever let it be planned.
    const c2 = (await t.changes.get(ctx.account, "c2"))!;
    await t.changes.replace({ ...c2, before: { ...c2.before!, changeId: "c1" } }, c2.version);
    const replanned = (await t.changes.get(ctx.account, "c2"))!;
    await expect(t.app.apply(ctx, "c2", replanned.version)).rejects.toThrow(/isn't finished/);
    expect(t.live()).toEqual(live);
    expect((await t.app.apply(ctx, "c1", 1)).status).toBe("applied");
  });

  it("asks Gmail for no new forwarding address when the rule has changed since the preview", async () => {
    const t = setup();
    t.mail.mayAddForwarding = true;
    await t.make("r1", acme);
    await t.app.planRuleChange(ctx, "r1", { ...acme, actions: { forwardTo: "new@other.example" } }, { changeId: "c1", processInbox: false, ownWords: ["new@other.example"] });
    await t.change("c2", "r1", starred);
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/changed since/);
    expect(t.mail.forwardingAddresses).toEqual([]);
  });

  it("refuses at the last moment when the rule changes while the new filters are made", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: false });
    const create = t.mail.createFilter.bind(t.mail);
    t.mail.createFilter = async (c, a) => {
      t.mail.createFilter = create;
      const made = await create(c, a);
      await t.rules.putRule(ctx.account, { ...(await t.rules.getRule(ctx.account, "r1"))!, actions: { star: true } });
      return made;
    };
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/changed since/);
    expect(t.mail.filters.size).toBe(1);
    expect((await t.rules.getRule(ctx.account, "r1"))?.actions).toEqual({ star: true });
  });
});

describe("what a change keeps in step (#222)", () => {
  it("tells versions with the same content apart", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.app.planRuleChange(ctx, "r1", onlyReceipts, { changeId: "c1", processInbox: false });
    await t.change("c2", "r1", { ...acme, name: "Renamed" });
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/changed since/);
  });

  it("can be undone after the rule was deleted and brought back", async () => {
    const t = setup();
    await t.make("r1", acme);
    await t.change("c1", "r1", onlyReceipts);
    await t.app.planDelete(ctx, "r1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    await t.app.undo(ctx, "d1");
    expect((await t.rules.getRule(ctx.account, "r1"))?.changeId).toBe("c1");
    await t.app.undo(ctx, "c1");
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([acme.criteria]);
  });

  it("starts no forwarding on undo that only the rules Sheet held", async () => {
    const t = setup();
    t.mail.forwardingAddresses.push({ address: "books@other.example", accepted: true });
    await t.make("r1", acme);
    await t.rules.putRule(ctx.account, { ...(await t.rules.getRule(ctx.account, "r1"))!, actions: { ...acme.actions, forwardTo: "books@other.example" } });
    await t.change("c1", "r1", { ...acme, actions: { star: true } });
    // Its address being gone from Gmail doesn't matter, as the undo forwards nothing.
    t.mail.forwardingAddresses.length = 0;
    await t.app.undo(ctx, "c1");
    expect([...t.mail.filters.values()].map((f) => f.actions)).toEqual([acme.actions]);
  });

  it("says when an adopted filter goes on acting, the group's included, and not when only Sifter's own goes", async () => {
    const t = setup();
    await t.mail.createFilter({ from: ["a@one.example"] }, { skipInbox: true });
    await t.make("a", grouped("a@one.example"));
    const swapped = await t.app.planRuleChange(ctx, "a", grouped("c@three.example"), { changeId: "c1", processInbox: false });
    expect(swapped.earlierFilterStays).toBe(true);
    await t.mail.createFilter(acme.criteria, { ...acme.actions, addLabels: ["One"] });
    await t.make("r1", { ...acme, actions: { ...acme.actions, addLabels: ["One", "Two"] } });
    const keepsOne = await t.app.planRuleChange(ctx, "r1", { ...acme, actions: { ...acme.actions, addLabels: ["One"] } }, { changeId: "c2", processInbox: false });
    expect(keepsOne.earlierFilterStays).toBeUndefined();
    expect((await t.app.revise(ctx, "c2", { ...acme, actions: { ...acme.actions, addLabels: ["Two"] } })).earlierFilterStays).toBe(true);
  });

  it("holds a revision to the same rules as the change", async () => {
    const t = setup();
    t.mail.forwardingAddresses.push({ address: "books@other.example", accepted: true });
    await t.make("a", grouped("a@one.example"));
    await t.app.planRuleChange(ctx, "a", grouped("c@three.example"), { changeId: "c1", processInbox: false });
    await expect(t.app.revise(ctx, "c1", { ...grouped("c@three.example"), actions: { star: true } })).rejects.toThrow(/group's actions/);
    await expect(t.app.revise(ctx, "c1", grouped("a@one.example"))).rejects.toThrow(/does that already/);
    // The address the rule forwards to now may come back, though the pending version had dropped it.
    const forwards = { ...acme, actions: { forwardTo: "books@other.example" } };
    await t.app.planRule(ctx, forwards, { changeId: "f", processInbox: false, ownWords: ["books@other.example"] });
    await t.app.apply(ctx, "f", 1);
    await t.app.planRuleChange(ctx, "f", acme, { changeId: "c2", processInbox: false });
    expect((await t.app.revise(ctx, "c2", { ...forwards, criteria: onlyReceipts.criteria })).rule.actions.forwardTo).toBe("books@other.example");
  });

  it("uses the email the rule was made from as evidence, without checking the new version against it, and narrows to its sender only when told to", async () => {
    const t = setup();
    const original = t.mail.addMessage({
      threadId: "n",
      headers: { From: "news@acme.example", To: "user@example.com", Subject: "Sale", "Authentication-Results": "mx.google.com; dkim=pass header.i=@acme.example header.s=s1", "Return-Path": "<news@acme.example>" },
      text: "x",
    });
    await t.app.planRule(ctx, { ...acme, criteria: { from: ["news@acme.example"] } }, { changeId: "r1", processInbox: false, messageId: original });
    await t.app.apply(ctx, "r1", 1);
    const wide = { ...acme, criteria: { from: ["@acme.example"], subjectWords: "receipt" } };
    const planned = await t.app.planRuleChange(ctx, "r1", wide, { changeId: "c1", processInbox: false, senderWords: ["also star mail from this sender"] });
    expect(planned).toMatchObject({ evidenceMessageId: original, rule: { criteria: wide.criteria } });
    expect(planned.missesRepliedTo).toBeUndefined();
    const only = await t.app.planRuleChange(ctx, "r1", wide, { changeId: "c2", processInbox: false, senderWords: ["only this sender, when the subject says receipt"] });
    expect(only.rule.criteria.from).toEqual(["news@acme.example"]);
  });

  it("leaves a header rule with Sifter when that is who checks it, and makes a Gmail filter of one it can't check (#33)", async () => {
    const t = setup();
    const header = { name: "X-Kind", value: "offer" };
    const byHeader = { name: "Offers", criteria: { from: ["news@air.example"], header }, actions: { skipInbox: true } };
    await t.make("r1", byHeader);
    // As a rule applied before header rules became Gmail filters.
    const record = (await t.rules.getRule(ctx.account, "r1"))!;
    t.mail.filters.clear();
    await t.rules.putRule(ctx.account, { ...record, enforcement: "sifter", filterIds: [], adoptedFilterIds: [] });
    const plan = (id: string, rule: unknown) => t.app.planRuleChange(ctx, "r1", rule, { changeId: id, processInbox: false });
    expect(await plan("same", { ...byHeader, actions: { star: true } })).toMatchObject({ enforcement: "sifter", filters: [] });
    expect((await t.app.revise(ctx, "same", { ...byHeader, actions: { markRead: true } })).enforcement).toBe("sifter");
    expect((await plan("words", { ...byHeader, criteria: { ...byHeader.criteria, hasWords: "seat" } })).enforcement).toBe("gmail");
    const wide = await plan("other", { ...byHeader, criteria: { header: { name: "X-Kind", value: "bill" } } });
    expect(wide).toMatchObject({ enforcement: "gmail", reliesOnHeader: true });
    expect((await t.app.revise(ctx, "other", { ...byHeader, criteria: { from: ["news@air.example"] } })).reliesOnHeader).toBeUndefined();
  });

  it("finishes deleting the group's old filters before the change counts as done", async () => {
    const t = setup();
    await t.make("a", grouped("a@one.example"));
    await t.app.planRuleChange(ctx, "a", grouped("c@three.example"), { changeId: "c1", processInbox: false });
    const remove = t.mail.deleteFilter.bind(t.mail);
    t.mail.deleteFilter = async () => {
      throw new Error("refused");
    };
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("refused");
    t.mail.deleteFilter = remove;
    expect((await t.app.apply(ctx, "c1", 1)).status).toBe("applied");
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([{ from: ["c@three.example"] }]);
  });
});

describe("a failure at any step of a change (#222)", () => {
  const own = { name: "x", criteria: { from: ["a@one.example"], subjectWords: "sale" }, actions: { addLabels: ["Two", "Three"] } };
  const cases: Array<[string, unknown, unknown]> = [
    ["a rule of its own", { ...acme, actions: { addLabels: ["One", "Two"] } }, { ...onlyReceipts, actions: { addLabels: ["Two", "Three"] } }],
    ["leaving a group", grouped("a@one.example"), own],
    ["joining a group", own, grouped("a@one.example")],
    ["another sender in the group", grouped("a@one.example"), grouped("c@three.example")],
  ];
  it.each(cases)("never leaves the owner without the rule, nor finished with both: %s", async (_name, from, to) => {
    for (const step of ["apply", "undo"] as const) {
      for (let failAt = 1; ; failAt++) {
        const t = setup();
        await t.make("b", grouped("b@two.example"));
        await t.make("r1", from);
        const old = t.live();
        await t.app.planRuleChange(ctx, "r1", to, { changeId: "c1", processInbox: false });
        // What the new version looks like, from a run without failures.
        const clean = setup();
        await clean.make("b", grouped("b@two.example"));
        await clean.make("r1", from);
        await clean.change("c1", "r1", to);
        const changed = clean.live();
        if (step === "undo") await t.app.apply(ctx, "c1", 1);

        // The nth write fails, before it does anything.
        let calls = 0;
        let failed = "";
        const wrap = (target: object, names: string[]) => {
          for (const name of names) {
            const real = (target as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!.bind(target);
            (target as Record<string, unknown>)[name] = async (...args: unknown[]) => {
              if (++calls === failAt) {
                failed = name;
                throw new Error("unavailable");
              }
              return real(...args);
            };
          }
        };
        wrap(t.mail, ["createFilter", "deleteFilter"]);
        wrap(t.rules, ["putRule", "putGroup", "logChange"]);
        wrap(t.changes, ["replace"]);
        const go = () => (step === "apply" ? t.app.apply(ctx, "c1", 1) : t.app.undo(ctx, "c1"));
        await go().catch(() => undefined);
        const sees = (from: string, subject: string) => [...t.mail.filters.values()].some((f) => JSON.stringify(f.criteria.from)?.includes(from) && (!f.criteria.subjectWords || subject.includes(f.criteria.subjectWords)));
        const someVersion = JSON.stringify([from, to]).match(/[a-z]+@(acme|one|three)\.example/g)!.some((s) => sees(s, "sale receipt"));
        expect(someVersion, `${step}, write ${failAt}`).toBe(true);
        t.advance(10 * 60_000);
        for (let i = 0; i < 3; i++) await go();
        calls = Number.POSITIVE_INFINITY;
        // A group's old filter, whose senders its new one covers, may wait for the next rebuild, as for any rule that joins.
        const stale = new Set((await t.rules.getGroup(ctx.account, "Quiet"))?.staleFilterIds);
        const acting = [...t.mail.filters].filter(([id]) => !stale.has(id)).map(([, f]) => JSON.stringify(f));
        const sorted = (filters: string[]) => filters.map((f) => f.replace(/"from":\[([^\]]*)\]/, (_m, l: string) => `"from":[${l.split(",").sort().join()}]`)).sort();
        expect(sorted(acting), `${step}, write ${failAt} (${failed})`).toEqual(sorted(step === "apply" ? changed : old));
        expect((await t.changes.get(ctx.account, "c1"))?.status).toBe(step === "apply" ? "applied" : "undone");
        if (!failed) break;
        // A filter made just before its note on the change failed counts as hand-made, as for any change.
        if (failed === "replace") continue;
        // Sifter still counts every filter as its own, so nothing is left behind when the rules go.
        if (step === "undo") await t.app.undo(ctx, "r1");
        else await t.app.undo(ctx, "c1").then(() => t.app.undo(ctx, "r1"));
        await t.app.undo(ctx, "b");
        expect(t.live(), `${step}, write ${failAt} (${failed}), all undone`).toEqual([]);
      }
    }
  });
});
