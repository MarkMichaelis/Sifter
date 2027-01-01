import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { APPLY_LEASE_MS } from "../src/apply.js";
import { ChangeBusyError, createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  let now = Date.UTC(2026, 11, 1);
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes, rules, now: () => now });
  const add = async (rule: object, changeId: string) => {
    await app.planRule(ctx, rule, { changeId, processInbox: false });
    return app.apply(ctx, changeId, 1);
  };
  return { mail, app, changes, rules, add, advance: (ms: number) => (now += ms) };
}

const own = { name: "Acme", criteria: { from: ["a@acme.example"] }, actions: { addLabels: ["Receipts", "Acme"] } };
const joins = (from: string[], group = "Auto-archive") => ({ name: `Archive ${from.join()}`, criteria: { from }, actions: { skipInbox: true }, group });

/** Makes the next call of a method fail, once. */
function failOnce<T extends object>(target: T, method: keyof T, message: string, skip = 0) {
  const real = (target[method] as (...args: unknown[]) => unknown).bind(target);
  (target as Record<PropertyKey, unknown>)[method] = async (...args: unknown[]) => {
    if (skip-- === 0) throw new Error(message);
    return real(...args);
  };
}

describe("two undos of one change", () => {
  it("refuses the second while the first is at work, until its lease ends", async () => {
    const t = setup();
    await t.add(own, "c1");
    const deleteFilter = t.mail.deleteFilter.bind(t.mail);
    let second: unknown;
    t.mail.deleteFilter = async (id) => {
      second ??= await t.app.undo(ctx, "c1").catch((e: unknown) => e);
      return deleteFilter(id);
    };
    expect((await t.app.undo(ctx, "c1")).status).toBe("undone");
    expect(second).toBeInstanceOf(ChangeBusyError);
    expect(t.mail.filters.size).toBe(0);
  });

  it("lets another undo take over once the lease has ended, and stops the first", async () => {
    const t = setup();
    await t.add(own, "c1");
    const deleteFilter = t.mail.deleteFilter.bind(t.mail);
    let takeover: Promise<{ status: string }> | undefined;
    t.mail.deleteFilter = async (id) => {
      if (!takeover) {
        t.advance(APPLY_LEASE_MS - 1);
        await expect(t.app.undo(ctx, "c1")).rejects.toBeInstanceOf(ChangeBusyError);
        t.advance(1);
        takeover = t.app.undo(ctx, "c1");
        expect((await takeover).status).toBe("undone");
      }
      return deleteFilter(id);
    };
    await expect(t.app.undo(ctx, "c1")).rejects.toThrow();
    expect((await t.changes.get(ctx.account, "c1"))?.status).toBe("undone");
    expect(t.mail.filters.size).toBe(0);
  });
});

describe("undoing a delete", () => {
  it("counts filters that a failed attempt made as its own, so a later undo removes them", async () => {
    const t = setup();
    await t.add(own, "c1");
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    expect(t.mail.filters.size).toBe(0);

    failOnce(t.rules, "putRule", "sheet unavailable");
    await expect(t.app.undo(ctx, "d1")).rejects.toThrow("sheet unavailable");
    expect((await t.changes.get(ctx.account, "d1"))?.status).toBe("undoing");
    // The retry needs no wait for the lease.
    expect((await t.app.undo(ctx, "d1")).status).toBe("undone");

    const rule = await t.rules.getRule(ctx.account, "c1");
    expect(rule?.filterIds.sort()).toEqual([...t.mail.filters.keys()].sort());
    expect(rule?.adoptedFilterIds).toEqual([]);
    expect(t.mail.filters.size).toBe(2);
  });

  it("does nothing more when the rule is already back", async () => {
    const t = setup();
    await t.add(own, "c1");
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    const before = await t.changes.get(ctx.account, "d1");
    await t.app.undo(ctx, "d1");
    const filters = [...t.mail.filters.keys()];
    // The same delete, as if its undo had not been recorded.
    const undone = (await t.changes.get(ctx.account, "d1"))!;
    await t.changes.replace({ ...before! }, undone.version, () => true);
    expect((await t.app.undo(ctx, "d1")).status).toBe("undone");
    expect([...t.mail.filters.keys()]).toEqual(filters);
  });

  it("refuses when the group has filled up since, and leaves the delete applied", async () => {
    const t = setup();
    await t.add(joins(["a@one.example"]), "c1");
    await t.add(joins(["b@two.example"]), "c2");
    await t.app.planDelete(ctx, "c2", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    Object.assign(t.rules, { maxGroupMembersLength: 20 });
    await expect(t.app.undo(ctx, "d1")).rejects.toThrow(/Auto-archive/);
    expect((await t.changes.get(ctx.account, "d1"))?.status).toBe("applied");
  });
});

describe("undoing a rule that joined a group", () => {
  it("finds the group and its other rules in any case", async () => {
    const t = setup();
    await t.add(joins(["a@one.example"]), "c1");
    await t.add(joins(["a@one.example", "b@two.example"]), "c2");
    const rule = (await t.rules.getRule(ctx.account, "c1"))!;
    await t.rules.putRule(ctx.account, { ...rule, group: "AUTO-ARCHIVE" });
    const second = (await t.rules.getRule(ctx.account, "c2"))!;
    await t.rules.putRule(ctx.account, { ...second, group: "auto-archive" });
    await t.app.undo(ctx, "c2");
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members).toEqual([{ kind: "address", value: "a@one.example" }]);
  });

  it("keeps a sender out only for the rules of its own group", async () => {
    const t = setup();
    await t.add(joins(["a@one.example"]), "c1");
    await t.add({ ...joins(["a@one.example"], "Other"), actions: { markRead: true } }, "c2");
    await t.app.undo(ctx, "c1");
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members).toEqual([]);
    expect((await t.rules.getGroup(ctx.account, "Other"))?.members).toEqual([{ kind: "address", value: "a@one.example" }]);
    expect([...t.mail.filters.values()].map((f) => f.actions)).toEqual([{ markRead: true }]);
  });

  it("records what it removed, with the rule's group", async () => {
    const t = setup();
    await t.add(joins(["a@one.example"]), "c1");
    const [filterId] = [...t.mail.filters.keys()];
    await t.app.undo(ctx, "c1");
    expect((await t.rules.readLog(ctx.account)).at(-1)).toMatchObject({ action: "removed", ruleId: "c1", group: "Auto-archive", filterIds: [filterId] });
  });

  it("still removes the rule when its group is gone", async () => {
    const t = setup();
    await t.add(joins(["a@one.example"]), "c1");
    const listGroups = t.rules.listGroups.bind(t.rules);
    t.rules.listGroups = async (account) => (await listGroups(account)).filter((g) => g.name !== "Auto-archive");
    expect((await t.app.undo(ctx, "c1")).status).toBe("undone");
    expect(await t.rules.getRule(ctx.account, "c1")).toBeUndefined();
  });
});

describe("a filter handed over while another undo runs", () => {
  /** Runs `meanwhile` once, just after an undo has read the rules and groups. */
  const afterReading = (t: ReturnType<typeof setup>, meanwhile: () => Promise<unknown>) => {
    const listGroups = t.rules.listGroups.bind(t.rules);
    let ran = false;
    t.rules.listGroups = async (account) => {
      const groups = await listGroups(account);
      if (!ran) {
        ran = true;
        await meanwhile();
      }
      return groups;
    };
  };

  it("doesn't bring back a rule that another undo removed, and leaves no filter behind", async () => {
    const t = setup();
    await t.add(own, "c1");
    await t.add({ ...own, name: "Acme again" }, "c2");
    afterReading(t, () => t.app.undo(ctx, "c2"));
    await t.app.undo(ctx, "c1");
    expect(await t.rules.listRules(ctx.account)).toEqual([]);
    expect(t.mail.filters.size).toBe(0);
  });

  it("keeps what another command changed in the group that takes the filter", async () => {
    const t = setup();
    const { group, ...alone } = joins(["a@one.example"]);
    await t.add(alone, "c1");
    await t.add({ ...alone, group }, "c2");
    afterReading(t, async () => {
      const now = (await t.rules.getGroup(ctx.account, group))!;
      await t.rules.putGroup(ctx.account, { ...now, staleFilterIds: ["kept"] });
    });
    await t.app.undo(ctx, "c1");
    expect(await t.rules.getGroup(ctx.account, group)).toMatchObject({ staleFilterIds: ["kept"], adoptedFilterIds: [] });
  });
});
