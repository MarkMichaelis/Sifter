import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { ChangeBusyError, createApp, IMPORT_LEASE_MS, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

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

  it("skips an item that names a rule whose change stopped halfway (#222)", async () => {
    const t = setup();
    const { dup } = await planned(t);
    const rule = (await t.rules.getRule(ctx.account, `import-${dup}`))!;
    await t.app.planRuleChange(ctx, rule.id, { name: rule.name, criteria: rule.criteria, actions: { star: true } }, { changeId: "c1", processInbox: false });
    const put = t.rules.putRule.bind(t.rules);
    let writes = 0;
    t.rules.putRule = async (...args) => {
      if (++writes === 2) throw new Error("refused");
      return put(...args);
    };
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("refused");
    const result = await t.app.applyImport(ctx, "imp-1", [1]);
    expect(result.progress).toMatchObject({ applied: [], skipped: [{ number: 1, reason: expect.stringMatching(/isn't finished/), ruleId: rule.id }] });
    expect(t.mail.existingFilters.has(dup)).toBe(true);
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
      expect(result.progress!.creating).toBeUndefined();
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
    // It is that command's now, filters and all.
    expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toMatchObject({ actions: { star: true }, filterIds: [dup] });
    expect(t.mail.existingFilters.has(dup)).toBe(true);
    expect(t.mail.filters.size).toBe(0);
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

  describe("one attempt at a time", () => {
    /** An apply held inside its first Gmail change, and a way to let it go on. */
    async function held(t: ReturnType<typeof setup>) {
      const remove = t.mail.deleteFilter;
      let go!: () => void;
      const gate = new Promise<void>((resolve) => (go = resolve));
      let reached!: () => void;
      const there = new Promise<void>((resolve) => (reached = resolve));
      t.mail.deleteFilter = async (id) => {
        reached();
        await gate;
        return remove(id);
      };
      const first = t.app.applyImport(ctx, "imp-1");
      await there;
      t.mail.deleteFilter = remove;
      return { first, go };
    }

    it("keeps a second delivery, and an undo, out while an apply is running", async () => {
      const t = setup();
      await planned(t);
      const { first, go } = await held(t);
      t.calls.length = 0;
      await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(ChangeBusyError);
      await expect(t.app.undoImport(ctx, "imp-1")).rejects.toThrow(ChangeBusyError);
      expect(t.calls).toEqual([]);
      go();
      const result = await first;
      expect(result).toMatchObject({ status: "applied", progress: { applied: [1, 2] } });
      expect(result.attempt).toBeUndefined();
      expect(await t.app.applyImport(ctx, "imp-1")).toEqual(result);
    });

    it("lets another attempt take over once one has stalled past its lease, and the stalled one then stops", async () => {
      const t = setup();
      await planned(t);
      const { first, go } = await held(t);
      t.advance(IMPORT_LEASE_MS + 1);
      expect(await t.app.applyImport(ctx, "imp-1")).toMatchObject({ status: "applied", progress: { applied: [1, 2], skipped: [] } });
      go();
      await expect(first).rejects.toThrow(/modified concurrently/);
      expect((await t.plans.get(ctx.account, "imp-1"))?.status).toBe("applied");
    });

    it("has only one of two deliveries that read the plan together start", async () => {
      const t = setup();
      await planned(t);
      const results = await Promise.allSettled([t.app.applyImport(ctx, "imp-1"), t.app.applyImport(ctx, "imp-1")]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(ChangeBusyError);
    });
  });

  describe("a filter whose ID was lost after Gmail made it", () => {
    /** Makes the save of the merge's new filter's ID fail, once. */
    function loseId(t: ReturnType<typeof setup>) {
      const replace = t.plans.replace.bind(t.plans);
      let lost = false;
      t.plans.replace = async (plan, version) => {
        if (!lost && plan.progress?.createdFilterIds.length) {
          lost = true;
          throw new Error("Firestore unavailable");
        }
        // The process is gone, so the lease isn't given back either.
        if (lost && plan.attempt === undefined && plan.status === "applying") throw new Error("Firestore unavailable");
        return replace(plan, version);
      };
    }

    it("is the merge's own on the retry, not taken for one that was there before", async () => {
      const t = setup();
      await planned(t);
      loseId(t);
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Firestore unavailable/);
      await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(ChangeBusyError);
      t.advance(IMPORT_LEASE_MS + 1);
      expect(await t.app.applyImport(ctx, "imp-1")).toMatchObject({ progress: { applied: [2] } });
      expect(await t.rules.getGroup(ctx.account, "Imported: label News")).toMatchObject({ filterIds: [expect.any(String)], adoptedFilterIds: [] });
    });

    it("counts as the merge's own too when Gmail's answer was lost and the same call found it", async () => {
      const t = setup();
      await planned(t);
      const create = t.mail.createFilter;
      t.mail.createFilter = async (criteria, actions) => ({ ...(await create(criteria, actions)), existed: true });
      await t.app.applyImport(ctx, "imp-1", [2]);
      expect(await t.rules.getGroup(ctx.account, "Imported: label News")).toMatchObject({ adoptedFilterIds: [] });
    });

    it("is deleted when the merge is then skipped", async () => {
      const t = setup();
      const { m1, m2 } = await planned(t);
      loseId(t);
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Firestore unavailable/);
      expect(t.mail.filters.size).toBe(1);
      t.advance(IMPORT_LEASE_MS + 1);
      const rule = await t.rules.getRule(ctx.account, `import-${m2}`);
      await t.rules.putRule(ctx.account, { ...rule!, actions: { star: true } });
      expect(await t.app.applyImport(ctx, "imp-1")).toMatchObject({ progress: { applied: [], skipped: [{ number: 2 }] } });
      expect(t.mail.filters.size).toBe(0);
      expect(t.mail.existingFilters.has(m1)).toBe(true);
    });

    it("leaves a hand-made filter that was there before, and one a rule uses, as they are", async () => {
      for (const madeBy of ["hand", "rule"] as const) {
        const t = setup();
        await planned(t);
        const create = t.mail.createFilter;
        const criteria = { from: ["@three.example", "b@two.example"] };
        const actions = { addLabels: ["News"] };
        let id = "";
        const make = async () => ({ id } = await create(criteria, actions));
        if (madeBy === "hand") await make();
        else {
          // Another command makes the same filter while this apply is running.
          t.mail.createFilter = async (c, a) => {
            await make();
            await t.rules.putRule(ctx.account, { id: "cmd-1", name: "x", criteria, actions, enforcement: "gmail", filterIds: [id], adoptedFilterIds: [], changeId: "cmd-1" });
            return create(c, a);
          };
        }
        await t.app.applyImport(ctx, "imp-1", [2]);
        expect(await t.rules.getGroup(ctx.account, "Imported: label News"), madeBy).toMatchObject({ filterIds: [id], adoptedFilterIds: [id] });
      }
    });
  });

  it("takes a hand-made filter for what it is when it was there before, or came while the apply was stopped before it", async () => {
    const criteria = { from: ["@three.example", "b@two.example"] };
    const actions = { addLabels: ["News"] };
    for (const made of ["before the apply", "while it was stopped"] as const) {
      const t = setup();
      await planned(t);
      const create = t.mail.createFilter;
      let id = "";
      if (made === "before the apply") ({ id } = await create(criteria, actions));
      const replace = t.plans.replace.bind(t.plans);
      const putGroup = t.rules.putGroup.bind(t.rules);
      // Stops when the filter found is about to be recorded, or else before the filter is first asked for.
      t.plans.replace = async (plan, version) => {
        if (plan.progress?.groupStarted && (made === "before the apply" ? "creating" in plan.progress && !plan.progress.creating : plan.progress.creating)) throw new Error("Firestore unavailable");
        return replace(plan, version);
      };
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Firestore unavailable/);
      t.plans.replace = replace;
      if (!id) ({ id } = await create(criteria, actions));
      t.rules.putGroup = async () => {
        throw new Error("Sheets unavailable");
      };
      await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/Sheets unavailable/);
      t.rules.putGroup = putGroup;
      await t.app.applyImport(ctx, "imp-1");
      expect(await t.rules.getGroup(ctx.account, "Imported: label News"), made).toMatchObject({ filterIds: [id], adoptedFilterIds: [id] });
    }
  });

  it("doesn't claim a hand-made filter made between two attempts, when the second stopped at that filter", async () => {
    const t = setup();
    await planned(t);
    const remove = t.mail.deleteFilter;
    const create = t.mail.createFilter;
    t.mail.deleteFilter = async () => {
      throw new Error("Gmail unavailable");
    };
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/Gmail unavailable/);
    t.mail.deleteFilter = remove;
    const { id } = await create({ from: ["@three.example", "b@two.example"] }, { addLabels: ["News"] });
    t.mail.createFilter = async () => {
      throw new Error("Gmail unavailable");
    };
    await expect(t.app.applyImport(ctx, "imp-1")).rejects.toThrow(/Gmail unavailable/);
    expect((await t.plans.get(ctx.account, "imp-1"))?.progress?.creating).toBeDefined();
    t.mail.createFilter = create;
    await t.app.applyImport(ctx, "imp-1");
    expect(await t.rules.getGroup(ctx.account, "Imported: label News")).toMatchObject({ filterIds: [id], adoptedFilterIds: [id] });
    await t.app.undoImport(ctx, "imp-1");
    expect(t.mail.filters.has(id)).toBe(true);
  });

  it("holds the plan for the whole lease from each step it records, not only from its start", async () => {
    const t = setup();
    await planned(t);
    const remove = t.mail.deleteFilter;
    const busy: unknown[] = [];
    let asked = 0;
    t.mail.deleteFilter = async (id) => {
      t.advance(IMPORT_LEASE_MS - 1);
      // Counted first, so an attempt let in by mistake fails the test rather than asking forever.
      if (asked++ < 3) busy.push(await t.app.applyImport(ctx, "imp-1").catch((e: unknown) => e));
      return remove(id);
    };
    expect((await t.app.applyImport(ctx, "imp-1")).status).toBe("applied");
    expect(busy).toHaveLength(3);
    for (const e of busy) expect(e).toBeInstanceOf(ChangeBusyError);
  });

  it("leaves a duplicate its own filter when its stopped removal is taken back", async () => {
    const t = setup();
    const { keep, dup } = await planned(t);
    const remove = t.mail.deleteFilter;
    t.mail.deleteFilter = async () => {
      throw new Error("Gmail unavailable");
    };
    await expect(t.app.applyImport(ctx, "imp-1", [1])).rejects.toThrow(/Gmail unavailable/);
    t.mail.deleteFilter = remove;
    // Like Gmail, asking for a filter that exists twice finds the first.
    t.mail.createFilter = async () => ({ id: keep, existed: true });
    const kept = (await t.rules.getRule(ctx.account, `import-${keep}`))!;
    await t.rules.putRule(ctx.account, { ...kept, actions: { star: true } });
    await t.app.applyImport(ctx, "imp-1");
    expect(await t.rules.getRule(ctx.account, `import-${dup}`)).toMatchObject({ filterIds: [dup], adoptedFilterIds: [] });
  });

  describe("a merge that stopped partway and can't go on", () => {
    const GROUP = "Imported: label News";
    /** Applies item 2 and stops it where `stop` says. */
    async function stopped(t: ReturnType<typeof setup>, at: "before the group is marked made" | "before the first removal" | "after the first removal", ids: { m1: string; m2: string }) {
      const replace = t.plans.replace.bind(t.plans);
      let down = false;
      t.plans.replace = async (plan, version) => {
        const p = plan.progress;
        const reached =
          at === "before the group is marked made" ? p?.groupsCreated.includes(2) : at === "before the first removal" ? p?.removing !== undefined : p?.removedRules.length === 1 && p.removing !== undefined;
        if (reached && !down) {
          down = true;
          throw new Error("Firestore unavailable");
        }
        return replace(plan, version);
      };
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Firestore unavailable/);
      expect(await t.rules.getGroup(ctx.account, GROUP)).toBeDefined();
      t.plans.replace = replace;
      return ids;
    }

    for (const at of ["before the group is marked made", "before the first removal"] as const) {
      it(`leaves no group behind when a rule changed after it stopped ${at}`, async () => {
        const t = setup();
        const { m1, m2 } = await stopped(t, at, await planned(t));
        const rule = await t.rules.getRule(ctx.account, `import-${m2}`);
        await t.rules.putRule(ctx.account, { ...rule!, actions: { star: true } });
        const result = await t.app.applyImport(ctx, "imp-1");
        expect(result).toMatchObject({ status: "applied", progress: { applied: [], groupsCreated: [], skipped: [{ number: 2, reason: "A rule it names has changed or gone since the plan was made." }] } });
        expect(await t.rules.getGroup(ctx.account, GROUP)).toBeUndefined();
        expect(t.mail.filters.size).toBe(0);
        expect(t.mail.existingFilters.has(m1) && t.mail.existingFilters.has(m2)).toBe(true);
        expect((await t.rules.readLog(ctx.account)).filter((e) => e.group === GROUP).map((e) => e.action)).toEqual(["created", "removed"]);
        expect((await t.app.undoImport(ctx, "imp-1")).status).toBe("undone");
      });
    }

    it("keeps the group, says what was done, and can be undone when a rule was already removed", async () => {
      const t = setup();
      const { m1, m2 } = await stopped(t, "after the first removal", await planned(t));
      const [gone, left] = (await t.rules.getRule(ctx.account, `import-${m1}`)) ? [m2, m1] : [m1, m2];
      const rule = await t.rules.getRule(ctx.account, `import-${left}`);
      await t.rules.putRule(ctx.account, { ...rule!, actions: { star: true } });
      const result = await t.app.applyImport(ctx, "imp-1");
      expect(result.progress?.skipped).toEqual([{ number: 2, reason: expect.stringMatching(/changed.*Part of it was done before that: 1 of the 2 rules it replaces is removed\./), ruleId: `import-${left}` }]);
      expect(await t.rules.getGroup(ctx.account, GROUP)).toBeDefined();
      await t.app.undoImport(ctx, "imp-1");
      expect(await t.rules.getGroup(ctx.account, GROUP)).toBeUndefined();
      expect(await t.rules.getRule(ctx.account, `import-${gone}`)).toBeDefined();
    });

    it("gives a rule half removed its filters again when the item is skipped", async () => {
      const t = setup();
      const { m1, m2 } = await planned(t);
      const removeRule = t.rules.deleteRule.bind(t.rules);
      t.rules.deleteRule = async () => {
        throw new Error("Sheets unavailable");
      };
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Sheets unavailable/);
      t.rules.deleteRule = removeRule;
      const [half, other] = t.mail.existingFilters.has(m1) ? [m2, m1] : [m1, m2];
      expect(t.mail.existingFilters.has(half)).toBe(false);
      const rule = await t.rules.getRule(ctx.account, `import-${other}`);
      await t.rules.putRule(ctx.account, { ...rule!, actions: { star: true } });
      const result = await t.app.applyImport(ctx, "imp-1");
      expect(result.progress).toMatchObject({ applied: [], removedRules: [], groupsCreated: [], skipped: [{ number: 2 }] });
      const restored = (await t.rules.getRule(ctx.account, `import-${half}`))!;
      expect(restored).toMatchObject({ adoptedFilterIds: [], filterIds: [expect.any(String)] });
      expect(t.mail.filters.get(restored.filterIds[0]!)).toEqual({ criteria: restored.criteria, actions: restored.actions });
      expect([...t.mail.filters.keys()]).toEqual(restored.filterIds);
    });

    it("keeps a rule's filter its own when the stopped removal hadn't deleted it", async () => {
      const t = setup();
      const { m1, m2 } = await planned(t);
      const remove = t.mail.deleteFilter;
      let half = "";
      t.mail.deleteFilter = async (id) => {
        half = id;
        throw new Error("Gmail unavailable");
      };
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Gmail unavailable/);
      t.mail.deleteFilter = remove;
      // Like Gmail, asking for the filter that is still there finds it.
      t.mail.createFilter = async () => ({ id: half, existed: true });
      const other = (await t.rules.getRule(ctx.account, `import-${half === m1 ? m2 : m1}`))!;
      await t.rules.putRule(ctx.account, { ...other, actions: { star: true } });
      await t.app.applyImport(ctx, "imp-1");
      expect(await t.rules.getRule(ctx.account, `import-${half}`)).toMatchObject({ filterIds: [half], adoptedFilterIds: [] });
      expect(t.mail.existingFilters.has(half)).toBe(true);
    });

    it("finishes the removal of a rule whose record is already gone, and keeps the group for it", async () => {
      const t = setup();
      const { m1, m2 } = await planned(t);
      const log = t.rules.logChange.bind(t.rules);
      t.rules.logChange = async (account, entry) => {
        if (entry.action === "removed") throw new Error("Sheets unavailable");
        return log(account, entry);
      };
      await expect(t.app.applyImport(ctx, "imp-1", [2])).rejects.toThrow(/Sheets unavailable/);
      t.rules.logChange = log;
      const [gone, left] = (await t.rules.getRule(ctx.account, `import-${m1}`)) ? [m2, m1] : [m1, m2];
      const rule = await t.rules.getRule(ctx.account, `import-${left}`);
      await t.rules.putRule(ctx.account, { ...rule!, actions: { star: true } });
      const result = await t.app.applyImport(ctx, "imp-1");
      expect(result.progress).toMatchObject({ applied: [], removedRules: [`import-${gone}`], groupsCreated: [2] });
      expect(await t.rules.getGroup(ctx.account, GROUP)).toBeDefined();
      expect((await t.rules.readLog(ctx.account)).filter((e) => e.ruleId === `import-${gone}` && e.action === "removed")).toHaveLength(1);
    });

    for (const [what, change] of [
      ["lost one of its senders", async (t: ReturnType<typeof setup>) => {
        const group = (await t.rules.getGroup(ctx.account, GROUP))!;
        await t.rules.putGroup(ctx.account, { ...group, members: group.members.slice(0, 1) });
      }],
      ["lost its Gmail filter", async (t: ReturnType<typeof setup>) => {
        const group = (await t.rules.getGroup(ctx.account, GROUP))!;
        t.mail.filters.delete(group.filterIds[0]!);
      }],
    ] as const) {
      for (const at of ["before the group is marked made", "before the first removal"] as const) {
        // Stopped before the group was marked made, its filters are made again, so a missing one is no reason to stop.
        if (what === "lost its Gmail filter" && at === "before the group is marked made") continue;
        it(`keeps the old rules when the group ${what} after it stopped ${at}`, async () => {
          const t = setup();
          const { m1, m2 } = await stopped(t, at, await planned(t));
          await change(t);
          const result = await t.app.applyImport(ctx, "imp-1");
          expect(result.progress).toMatchObject({ applied: [], removedRules: [], groupsCreated: [], skipped: [{ number: 2, reason: expect.stringMatching(/group/) }] });
          for (const id of [m1, m2]) expect(t.mail.existingFilters.has(id)).toBe(true);
          // A group a command changed is that command's, and stays.
          expect((await t.rules.getGroup(ctx.account, GROUP))?.members.length).toBe(what === "lost one of its senders" ? 1 : undefined);
        });
      }
    }
  });
});
