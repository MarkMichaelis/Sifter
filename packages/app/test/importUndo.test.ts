import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { ChangeBusyError, createApp, IMPORT_LEASE_MS, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const DAY = 24 * 60 * 60 * 1000;
const inbox = { addLabels: [], removeLabels: [{ id: "INBOX" }] };
const GROUP = "Imported: label News";

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  const rules = new InMemoryRuleStore();
  const plans = new InMemoryImportPlanStore();
  let time = Date.UTC(2026, 11, 7);
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules, backups: { save: async () => "file" }, importPlans: plans, now: () => time });
  const calls: string[] = [];
  const create = mail.createFilter.bind(mail);
  const remove = mail.deleteFilter.bind(mail);
  mail.createFilter = async (criteria, actions) => (calls.push("create"), create(criteria, actions));
  mail.deleteFilter = async (id) => (calls.push(`delete ${id}`), remove(id));
  const recent = (from: string) => mail.addMessage({ headers: { From: from }, internalDate: time - DAY });
  return { mail, rules, plans, app, calls, recent, advance: (ms: number) => (time += ms) };
}

/** A duplicate (item 1), a merge of two senders into a group (item 2) and a Trash conflict (item 3). */
async function planned(t: ReturnType<typeof setup>) {
  const keep = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, ...inbox });
  const dup = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, ...inbox });
  const m1 = t.mail.addExistingFilter({ criteria: { from: "b@two.example" }, addLabels: [{ id: "Label_1", name: "News" }], removeLabels: [] });
  const m2 = t.mail.addExistingFilter({ criteria: { from: "@three.example" }, addLabels: [{ id: "Label_1", name: "News" }], removeLabels: [] });
  const bin = t.mail.addExistingFilter({ criteria: { from: "@four.example" }, addLabels: [{ id: "TRASH" }], removeLabels: [] });
  const kept = t.mail.addExistingFilter({ criteria: { from: "x@four.example" }, addLabels: [{ id: "STARRED" }], removeLabels: [] });
  for (const from of ["a@one.example", "b@two.example", "c@three.example", "y@four.example", "x@four.example"]) t.recent(from);
  await t.app.planImport(ctx, { changeId: "imp-1" });
  const before = { dup: await t.rules.getRule(ctx.account, `import-${dup}`), m1: await t.rules.getRule(ctx.account, `import-${m1}`), m2: await t.rules.getRule(ctx.account, `import-${m2}`) };
  return { keep, dup, m1, m2, bin, kept, before };
}

/** The live filters, as criteria and actions, so recreated ones compare with the originals whatever their new IDs. */
async function liveFilters(t: ReturnType<typeof setup>) {
  const name = (l: { id: string; name?: string }) => l.name ?? l.id;
  return (await t.mail.listFilters()).map((f) => JSON.stringify({ criteria: f.criteria, add: f.addLabels.map(name), remove: f.removeLabels.map(name) })).sort();
}

describe("undoing an applied import plan", () => {
  it("brings back every removed rule with its own filter and removes the merge's group, creating filters before deleting any", async () => {
    const t = setup();
    const { dup, m1, m2, before } = await planned(t);
    const original = await liveFilters(t);
    await t.app.applyImport(ctx, "imp-1");
    const group = (await t.rules.getGroup(ctx.account, GROUP))!;
    t.calls.length = 0;

    const result = await t.app.undoImport(ctx, "imp-1");

    expect(result.status).toBe("undone");
    expect(await t.rules.getGroup(ctx.account, GROUP)).toBeUndefined();
    expect(t.mail.filters.has(group.filterIds[0]!)).toBe(false);
    expect(t.calls.lastIndexOf("create")).toBeLessThan(t.calls.findIndex((c) => c.startsWith("delete")));
    for (const [id, rule] of [[dup, before.dup], [m1, before.m1], [m2, before.m2]] as const) {
      const restored = await t.rules.getRule(ctx.account, `import-${id}`);
      expect(restored).toMatchObject({ name: rule!.name, criteria: rule!.criteria, actions: rule!.actions, enforcement: "gmail", adoptedFilterIds: [] });
      expect(restored!.filterIds).toHaveLength(1);
      expect(t.mail.filters.has(restored!.filterIds[0]!)).toBe(true);
    }
    // Gmail ends up filtering exactly as before the plan was applied.
    expect(await liveFilters(t)).toEqual(original);
    const log = (await t.rules.readLog(ctx.account)).filter((e) => e.changeId.startsWith("imp-1#undo"));
    expect(log.filter((e) => e.action === "created").map((e) => e.ruleId).sort()).toEqual([`import-${dup}`, `import-${m1}`, `import-${m2}`].sort());
    expect(log.filter((e) => e.action === "removed")).toMatchObject([{ group: GROUP, filterIds: group.filterIds }]);
  });

  it("undoes only the items that were applied", async () => {
    const t = setup();
    const { dup, m1 } = await planned(t);
    await t.app.applyImport(ctx, "imp-1", [1]);
    const result = await t.app.undoImport(ctx, "imp-1");
    expect(result.status).toBe("undone");
    expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toMatchObject({ filterIds: [expect.any(String)] });
    expect(await t.rules.getRule(ctx.account, `import-${m1}`)).toMatchObject({ filterIds: [m1] });
  });

  it("undoes once: asking again returns the result and changes nothing", async () => {
    const t = setup();
    await planned(t);
    await t.app.applyImport(ctx, "imp-1");
    const first = await t.app.undoImport(ctx, "imp-1");
    t.calls.length = 0;
    expect(await t.app.undoImport(ctx, "imp-1")).toEqual(first);
    expect(t.calls).toEqual([]);
  });

  it("refuses a plan never applied or that doesn't exist, and an undone plan can't be applied again", async () => {
    const t = setup();
    await planned(t);
    await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(PlanError);
    await expect(t.app.undoImport(ctx, "imp-9")).rejects.toThrow(/no import plan/i);
    await t.app.applyImport(ctx, "imp-1");
    await t.app.undoImport(ctx, "imp-1");
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/undone/);
  });

  it("finishes a plan still applying before undoing it", async () => {
    const t = setup();
    const { m1 } = await planned(t);
    const original = await liveFilters(t);
    const remove = t.mail.deleteFilter;
    t.mail.deleteFilter = async (id) => {
      if (id === m1) throw new Error("Gmail unavailable");
      return remove(id);
    };
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/Gmail unavailable/);
    t.mail.deleteFilter = remove;
    expect((await t.app.undoImport(ctx, "imp-1")).status).toBe("undone");
    expect(await liveFilters(t)).toEqual(original);
    expect(await t.rules.listGroups(ctx.account)).toEqual([]);
  });

  for (const [what, change] of [
    ["a sender was added to the merge's group", async (t: ReturnType<typeof setup>) => {
      const group = (await t.rules.getGroup(ctx.account, GROUP))!;
      await t.rules.putGroup(ctx.account, { ...group, members: [...group.members, { kind: "address", value: "z@nine.example" }] });
    }],
    ["a rule joined the merge's group", async (t: ReturnType<typeof setup>) => {
      await t.rules.putRule(ctx.account, { id: "cmd-1", name: "z", criteria: { from: ["z@nine.example"] }, actions: { addLabels: ["News"] }, enforcement: "gmail", group: GROUP, filterIds: [], adoptedFilterIds: [], changeId: "cmd-1" });
    }],
    ["the merge's group is gone", async (t: ReturnType<typeof setup>) => {
      const group = (await t.rules.getGroup(ctx.account, GROUP))!;
      await t.rules.deleteGroup(ctx.account, group.name);
    }],
  ] as const) {
    it(`refuses, changing nothing, when ${what} since the apply`, async () => {
      const t = setup();
      const { dup } = await planned(t);
      await t.app.applyImport(ctx, "imp-1");
      await change(t);
      t.calls.length = 0;
      await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(PlanError);
      expect(t.calls).toEqual([]);
      expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toBeUndefined();
      expect((await t.plans.get(ctx.account, "imp-1"))?.status).toBe("applied");
    });
  }

  it("finishes an undo that stopped partway, keeping the filters it made its own", async () => {
    const t = setup();
    await planned(t);
    const original = await liveFilters(t);
    await t.app.applyImport(ctx, "imp-1");
    const groupFilter = (await t.rules.getGroup(ctx.account, GROUP))!.filterIds[0]!;
    const remove = t.mail.deleteFilter;
    t.mail.deleteFilter = async (id) => {
      if (id === groupFilter) throw new Error("Gmail unavailable");
      return remove(id);
    };
    await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(/Gmail unavailable/);
    expect((await t.plans.get(ctx.account, "imp-1"))?.status).toBe("undoing");
    t.mail.deleteFilter = remove;
    expect((await t.app.undoImport(ctx, "imp-1")).status).toBe("undone");
    expect(await liveFilters(t)).toEqual(original);
    for (const rule of await t.rules.listRules(ctx.account)) expect(rule.adoptedFilterIds).toEqual([]);
    const log = (await t.rules.readLog(ctx.account)).filter((e) => e.changeId.startsWith("imp-1#undo"));
    expect(log).toHaveLength(4);
  });

  it("keeps a group a command changed while a stopped undo waited for its retry, and finishes the rest", async () => {
    const t = setup();
    const { dup } = await planned(t);
    await t.app.applyImport(ctx, "imp-1");
    const group = (await t.rules.getGroup(ctx.account, GROUP))!;
    const remove = t.mail.deleteFilter;
    t.mail.deleteFilter = async () => {
      throw new Error("Gmail unavailable");
    };
    await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(/Gmail unavailable/);
    expect((await t.plans.get(ctx.account, "imp-1"))?.status).toBe("undoing");
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/being undone/);
    t.mail.deleteFilter = remove;
    const joined = { kind: "address" as const, value: "z@nine.example" };
    await t.rules.putGroup(ctx.account, { ...group, members: [...group.members, joined] });
    const result = await t.app.undoImport(ctx, "imp-1");
    expect(result).toMatchObject({ status: "undone", undo: { groupsRemoved: [], groupsKept: [{ number: 2, reason: expect.stringMatching(/changed/) }] } });
    // A recorded reason never quotes a name, so it can't outgrow the stored plan.
    for (const item of result.plan.items) if (item.group) expect(result.undo!.groupsKept![0]!.reason).not.toContain(item.group.name);
    expect((await t.rules.getGroup(ctx.account, GROUP))?.members).toContainEqual(joined);
    expect(t.mail.filters.has(group.filterIds[0]!)).toBe(true);
    expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toBeDefined();
  });

  it("refuses when a removed rule's ID is in use again", async () => {
    const t = setup();
    const { dup, before } = await planned(t);
    await t.app.applyImport(ctx, "imp-1");
    await t.rules.putRule(ctx.account, { ...before.dup!, actions: { star: true } });
    await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(PlanError);
    expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toMatchObject({ actions: { star: true } });
  });

  it("keeps a second delivery out while an undo is running", async () => {
    const t = setup();
    await planned(t);
    await t.app.applyImport(ctx, "imp-1");
    const results = await Promise.allSettled([t.app.undoImport(ctx, "imp-1"), t.app.undoImport(ctx, "imp-1")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(ChangeBusyError);
    expect((await t.app.undoImport(ctx, "imp-1")).status).toBe("undone");
  });

  it("doesn't claim a hand-made filter made between two attempts, when the second stopped at that filter", async () => {
    const t = setup();
    const { before } = await planned(t);
    await t.app.applyImport(ctx, "imp-1", [1]);
    const create = t.mail.createFilter;
    const replace = t.plans.replace.bind(t.plans);
    // Stops before the first filter is recorded as in the making, then before Gmail is asked.
    t.plans.replace = async (plan, version) => {
      if (plan.undo?.creating) throw new Error("Firestore unavailable");
      return replace(plan, version);
    };
    await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(/Firestore unavailable/);
    t.plans.replace = replace;
    const { id } = await create(before.dup!.criteria, before.dup!.actions);
    t.mail.createFilter = async () => {
      throw new Error("Gmail unavailable");
    };
    await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(/Gmail unavailable/);
    t.mail.createFilter = create;
    await t.app.undoImport(ctx, "imp-1");
    expect(await t.rules.getRule(ctx.account, before.dup!.id)).toMatchObject({ filterIds: [id], adoptedFilterIds: [id] });
  });

  it("owns a filter it made even if its ID was lost before it was recorded", async () => {
    const t = setup();
    await planned(t);
    await t.app.applyImport(ctx, "imp-1", [2]);
    const replace = t.plans.replace.bind(t.plans);
    t.plans.replace = async (plan, version) => {
      if (plan.undo?.createdFilterIds.length || (plan.status === "undoing" && !plan.attempt)) throw new Error("Firestore unavailable");
      return replace(plan, version);
    };
    await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(/Firestore unavailable/);
    t.plans.replace = replace;
    t.advance(IMPORT_LEASE_MS + 1);
    expect((await t.app.undoImport(ctx, "imp-1")).status).toBe("undone");
    for (const rule of await t.rules.listRules(ctx.account)) expect(rule.adoptedFilterIds).toEqual([]);
  });
});
