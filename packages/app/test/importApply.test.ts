import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const DAY = 24 * 60 * 60 * 1000;
const inbox = { addLabels: [], removeLabels: [{ id: "INBOX" }] };

function setup(options: { maxGroupMembersLength?: number } = {}) {
  const mail = new FakeMailProvider("user@example.com");
  const rules = new InMemoryRuleStore(options);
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

/** Two duplicates, two mergeable senders and a Trash conflict, all with recent mail. */
async function planned(t: ReturnType<typeof setup>) {
  const keep = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, ...inbox });
  const dup = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, ...inbox });
  const m1 = t.mail.addExistingFilter({ criteria: { from: "b@two.example" }, addLabels: [{ id: "Label_1", name: "News" }], removeLabels: [] });
  const m2 = t.mail.addExistingFilter({ criteria: { from: "@three.example" }, addLabels: [{ id: "Label_1", name: "News" }], removeLabels: [] });
  const bin = t.mail.addExistingFilter({ criteria: { from: "@four.example" }, addLabels: [{ id: "TRASH" }], removeLabels: [] });
  const kept = t.mail.addExistingFilter({ criteria: { from: "x@four.example" }, addLabels: [{ id: "STARRED" }], removeLabels: [] });
  for (const from of ["a@one.example", "b@two.example", "c@three.example", "y@four.example", "x@four.example"]) t.recent(from);
  const plan = await t.app.planImport(ctx, { changeId: "imp-1" });
  return { plan, keep, dup, m1, m2, bin, kept };
}

describe("applying an approved import plan", () => {
  it("applies every proposed item on a plain yes, creating a merge's filters before deleting the old ones, and leaves conflicts alone", async () => {
    const t = setup();
    const { plan, keep, dup, m1, m2, bin, kept } = await planned(t);
    expect(plan.plan.items.map((i) => i.kind)).toEqual(["duplicate", "merge", "conflict"]);
    t.calls.length = 0;

    const result = await t.app.applyImport(ctx, "imp-1");
    expect(result).toMatchObject({ status: "applied", progress: { applied: [1, 2], skipped: [] } });
    expect(t.calls.indexOf("create")).toBeLessThan(t.calls.indexOf(`delete ${m1}`));
    expect([...t.mail.existingFilters.keys()].sort()).toEqual([keep, bin, kept].sort());
    expect(t.mail.existingFilters.has(dup) || t.mail.existingFilters.has(m2)).toBe(false);
    expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toBeUndefined();
    expect(await t.rules.getRule(ctx.account, `import-${m1}`)).toBeUndefined();
    expect(await t.rules.getRule(ctx.account, `import-${bin}`)).toBeDefined();
    const group = await t.rules.getGroup(ctx.account, "Imported: label News");
    expect(group).toMatchObject({ actions: { addLabels: ["News"] }, members: [{ kind: "domain", value: "@three.example" }, { kind: "address", value: "b@two.example" }] });
    expect(group!.filterIds).toHaveLength(1);
    expect(t.mail.filters.get(group!.filterIds[0]!)).toEqual({ criteria: { from: ["@three.example", "b@two.example"] }, actions: { addLabels: ["News"] } });
    const log = await t.rules.readLog(ctx.account);
    expect(log.filter((e) => e.action === "removed").map((e) => e.ruleId).sort()).toEqual([`import-${dup}`, `import-${m1}`, `import-${m2}`].sort());
  });

  it("applies only the numbers named, and refuses a number that isn't a proposed change", async () => {
    const t = setup();
    const { dup, m1 } = await planned(t);
    await expect(t.app.applyImport(ctx, "imp-1", [3])).rejects.toThrow(PlanError);
    await expect(t.app.applyImport(ctx, "imp-1", [9])).rejects.toThrow(PlanError);
    expect(t.mail.existingFilters.has(dup)).toBe(true);
    const result = await t.app.applyImport(ctx, "imp-1", [1]);
    expect(result).toMatchObject({ progress: { applied: [1], skipped: [] } });
    expect(t.mail.existingFilters.has(dup)).toBe(false);
    expect(t.mail.existingFilters.has(m1)).toBe(true);
  });

  it("skips an item whose rules changed since the plan, and one whose group name is now taken", async () => {
    const t = setup();
    const { dup, m1 } = await planned(t);
    const rule = await t.rules.getRule(ctx.account, `import-${dup}`);
    await t.rules.putRule(ctx.account, { ...rule!, actions: { skipInbox: true, markRead: true } });
    await t.rules.putGroup(ctx.account, { name: "imported: LABEL News", actions: { star: true }, members: [], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
    const result = await t.app.applyImport(ctx, "imp-1");
    expect(result).toMatchObject({ status: "applied", progress: { applied: [], skipped: [{ number: 1, reason: expect.stringMatching(/changed/), ruleId: `import-${dup}` }, { number: 2, reason: expect.stringMatching(/group/) }] } });
    // A reason never quotes a name, so recording skips can't outgrow the stored plan; the rule's ID says which rule.
    const named = Object.values(result.ruleNames).concat(result.plan.items.flatMap((i) => (i.group ? [i.group.name] : [])));
    for (const { reason } of result.progress!.skipped) for (const name of named) expect(reason).not.toContain(name);
    expect(t.mail.existingFilters.has(dup)).toBe(true);
    expect(t.mail.existingFilters.has(m1)).toBe(true);
  });

  it("applies once: asking again returns the result and changes nothing", async () => {
    const t = setup();
    await planned(t);
    const first = await t.app.applyImport(ctx, "imp-1");
    t.calls.length = 0;
    expect(await t.app.applyImport(ctx, "imp-1", [1])).toEqual(first);
    expect(t.calls).toEqual([]);
  });

  it("finishes an apply that stopped partway, without redoing finished items", async () => {
    const t = setup();
    const { m1 } = await planned(t);
    const remove = t.mail.deleteFilter;
    t.mail.deleteFilter = async (id) => {
      if (id === m1) throw new Error("Gmail unavailable");
      return remove(id);
    };
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/Gmail unavailable/);
    expect((await t.plans.get(ctx.account, "imp-1"))?.status).toBe("applying");
    t.mail.deleteFilter = remove;
    t.calls.length = 0;
    const result = await t.app.applyImport(ctx, "imp-1", [1]);
    expect(result).toMatchObject({ status: "applied", progress: { applied: [1, 2] } });
    expect(t.mail.existingFilters.has(m1)).toBe(false);
    expect((await t.rules.listGroups(ctx.account)).map((g) => g.name)).toEqual(["Imported: label News"]);
  });

  it("skips an item whose kept rule's filter is gone from Gmail, such as after a hand edit", async () => {
    const t = setup();
    const { keep, dup } = await planned(t);
    t.mail.existingFilters.delete(keep);
    const result = await t.app.applyImport(ctx, "imp-1", [1]);
    expect(result).toMatchObject({ progress: { applied: [], skipped: [{ number: 1, reason: expect.stringMatching(/Gmail/), ruleId: `import-${keep}` }] } });
    expect(t.mail.existingFilters.has(dup)).toBe(true);
  });

  it("refuses an empty choice rather than using up the plan", async () => {
    const t = setup();
    await planned(t);
    await expect(t.app.applyImport(ctx, "imp-1", [])).rejects.toThrow(PlanError);
    expect((await t.plans.get(ctx.account, "imp-1"))?.status).toBe("pending");
  });

  for (const step of ["putGroup", "group log", "removal log"] as const) {
    it(`finishes a merge that stopped at the ${step}, keeping its filters its own and logging everything once`, async () => {
      const t = setup();
      const { m1, m2 } = await planned(t);
      let fail = true;
      if (step === "putGroup") {
        const put = t.rules.putGroup.bind(t.rules);
        t.rules.putGroup = async (account, group) => {
          if (fail) {
            fail = false;
            throw new Error("Sheets unavailable");
          }
          return put(account, group);
        };
      } else {
        const log = t.rules.logChange.bind(t.rules);
        t.rules.logChange = async (account, entry) => {
          if (fail && entry.action === (step === "group log" ? "created" : "removed") && (step === "group log" || entry.ruleId === `import-${m1}`)) {
            fail = false;
            throw new Error("Sheets unavailable");
          }
          return log(account, entry);
        };
      }
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Sheets unavailable/);
      const result = await t.app.applyImport(ctx, "imp-1");
      expect(result).toMatchObject({ status: "applied", progress: { applied: [2], skipped: [] } });
      const group = await t.rules.getGroup(ctx.account, "Imported: label News");
      expect(group).toMatchObject({ adoptedFilterIds: [] });
      expect(group!.filterIds).toHaveLength(1);
      expect(t.mail.existingFilters.has(m1) || t.mail.existingFilters.has(m2)).toBe(false);
      const log = await t.rules.readLog(ctx.account);
      expect(log.filter((e) => e.action === "created" && e.group).length).toBe(1);
      expect(log.filter((e) => e.action === "removed").map((e) => e.ruleId).sort()).toEqual([`import-${m1}`, `import-${m2}`].sort());
      expect(log.find((e) => e.ruleId === `import-${m1}`)?.filterIds).toEqual([m1]);
    });
  }

  it("doesn't remove a rule changed after an attempt stopped partway through removing it", async () => {
    const t = setup();
    const { dup } = await planned(t);
    const remove = t.mail.deleteFilter;
    t.mail.deleteFilter = async () => {
      throw new Error("Gmail unavailable");
    };
    await expect(t.app.applyImport(ctx, "imp-1", [1])).rejects.toThrow(/Gmail unavailable/);
    t.mail.deleteFilter = remove;
    const rule = await t.rules.getRule(ctx.account, `import-${dup}`);
    await t.rules.putRule(ctx.account, { ...rule!, actions: { star: true } });
    const result = await t.app.applyImport(ctx, "imp-1");
    expect(result).toMatchObject({ progress: { applied: [], skipped: [{ number: 1, reason: expect.stringMatching(/changed/) }] } });
    expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toBeDefined();
    expect(t.mail.existingFilters.has(dup)).toBe(true);
  });

  it("doesn't take over a different group with the merge's name when resuming", async () => {
    const t = setup();
    const { m1 } = await planned(t);
    const create = t.mail.createFilter;
    t.mail.createFilter = async () => {
      throw new Error("Gmail unavailable");
    };
    await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Gmail unavailable/);
    t.mail.createFilter = create;
    await t.rules.putGroup(ctx.account, { name: "Imported: label News", actions: { trash: true }, members: [{ kind: "address", value: "z@nine.example" }], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
    const result = await t.app.applyImport(ctx, "imp-1");
    expect(result).toMatchObject({ progress: { applied: [], skipped: [{ number: 2, reason: expect.stringMatching(/group/) }] } });
    expect(await t.rules.getGroup(ctx.account, "Imported: label News")).toMatchObject({ actions: { trash: true }, members: [{ value: "z@nine.example" }] });
    expect(t.mail.existingFilters.has(m1)).toBe(true);
  });

  it("refuses a plan that expired, was replaced by a newer one, or doesn't exist", async () => {
    const t = setup();
    await planned(t);
    t.advance(8 * DAY);
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/expired/);
    await t.app.planImport(ctx, { changeId: "imp-2" });
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/expired|newer/);
    await expect(t.app.applyImport(ctx, "imp-9")).rejects.toThrow(/no longer has that plan/i);
  });

  it("refuses an older pending plan once a newer one exists", async () => {
    const t = setup();
    await planned(t);
    t.advance(1000);
    await t.plans.createIfAbsent({ ...(await t.plans.get(ctx.account, "imp-1"))!, id: "imp-2", createdAt: Date.UTC(2026, 11, 7) + 1000 });
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/newer/);
  });

  it("doesn't propose a merge too big for one group in the rule spreadsheet", async () => {
    const t = setup({ maxGroupMembersLength: 60 });
    const { plan } = await planned(t);
    expect(plan.plan.items.map((i) => i.kind)).toEqual(["duplicate", "conflict"]);
  });

  it("skips, before touching Gmail, a planned merge the rule spreadsheet can no longer hold", async () => {
    const t = setup();
    const { plan, m1 } = await planned(t);
    // The store's limit tightens after planning (a different store, say).
    (t.rules as { maxGroupMembersLength?: number }).maxGroupMembersLength = 60;
    t.calls.length = 0;
    const result = await t.app.applyImport(ctx, plan.id);
    expect(result.progress?.applied).toEqual([1]);
    expect(result.progress?.skipped).toEqual([{ number: 2, reason: expect.stringMatching(/too many senders/) }]);
    expect(t.calls).not.toContain("create");
    expect(t.mail.existingFilters.has(m1)).toBe(true);
  });
});
