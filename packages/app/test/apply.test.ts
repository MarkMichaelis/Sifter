import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import {
  ChangeBusyError,
  ChangeConflictError,
  ChangeNotPendingError,
  PlanError,
  createApp,
  InMemoryChangeStore,
  InMemoryRuleStore,
  type CallerContext,
} from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup(options: { maxGroupMembersLength?: number } = {}) {
  const mail = new FakeMailProvider("user@example.com");
  const news = (from: string, labelIds: string[], threadId?: string) =>
    mail.addMessage({
      ...(threadId ? { threadId } : {}),
      headers: { From: from, To: "user@example.com", Subject: `From ${from}`, "List-Id": "<billing.acme.example>" },
      labelIds,
    });
  const inbox = news("billing@acme.example", ["INBOX", "UNREAD"], "t-news");
  const archived = news("billing@acme.example", ["UNREAD"]);
  const reply = mail.addMessage({ threadId: "t-news", headers: { From: "user@example.com", Subject: "Re: hi" }, labelIds: ["SENT", "UNREAD"] });
  let now = Date.UTC(2026, 11, 1);
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore(options);
  const app = createApp({ mail, changes, rules, now: () => now });
  return { mail, app, changes, rules, inbox, archived, reply, advance: (ms: number) => (now += ms) };
}

const receipts = {
  name: "Acme billing",
  criteria: { listId: ["billing.acme.example"] },
  actions: { addLabels: ["Receipts", "Acme"], skipInbox: true },
};

describe("apply", () => {
  it("creates one filter per label, processes matching inbox mail, marks the original thread read and records the rule", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", messageId: t.inbox, processInbox: true });
    const applied = await t.app.apply(ctx, "cmd-1", 1);

    expect(applied.status).toBe("applied");
    expect(t.mail.filters.size).toBe(2);
    const inbox = await t.mail.getMessage(t.inbox);
    expect(inbox.labelIds).not.toContain("INBOX");
    expect(inbox.labelIds).not.toContain("UNREAD");
    // Mail already archived is left alone; processing is for the inbox.
    expect((await t.mail.getMessage(t.archived)).labelIds).toEqual(["UNREAD"]);
    // The thread the command was about is marked read.
    expect((await t.mail.getMessage(t.reply)).labelIds).not.toContain("UNREAD");

    const rule = await t.rules.getRule(ctx.account, "cmd-1");
    expect(rule).toMatchObject({ id: "cmd-1", name: "Acme billing", enforcement: "gmail", changeId: "cmd-1" });
    expect(rule?.filterIds).toEqual([...t.mail.filters.keys()]);
    expect(rule?.adoptedFilterIds).toEqual([]);
    expect(applied.result).toMatchObject({ filterIds: rule?.filterIds, processed: 1 });
    // One log row for the change, which a repeat doesn't add again.
    await t.app.apply(ctx, "cmd-1", 1);
    expect(await t.rules.readLog(ctx.account)).toEqual([
      {
        time: Date.UTC(2026, 11, 1),
        changeId: "cmd-1",
        action: "created",
        ruleId: "cmd-1",
        name: "Acme billing",
        criteria: { listId: ["billing.acme.example"] },
        actions: { addLabels: ["Receipts", "Acme"], skipInbox: true },
        filterIds: rule?.filterIds,
      },
    ]);
  });

  it("leaves existing mail alone for new-mail-only rules", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await t.app.apply(ctx, "cmd-1", 1);
    expect((await t.mail.getMessage(t.inbox)).labelIds).toContain("INBOX");
  });

  it("applies once: a repeat reports the applied change and touches nothing", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    await t.app.apply(ctx, "cmd-1", 1);
    const later = t.mail.addMessage({ headers: { From: "billing@acme.example", "List-Id": "<billing.acme.example>" }, labelIds: ["INBOX"] });
    const again = await t.app.apply(ctx, "cmd-1", 1);
    expect(again.status).toBe("applied");
    expect(t.mail.filters.size).toBe(2);
    expect((await t.mail.getMessage(later)).labelIds).toContain("INBOX");
  });

  it("finishes an apply that stopped part way, without duplicating anything", async () => {
    const t = setup();
    const planned = await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    await t.changes.replace({ ...planned, status: "applying" }, 1);
    // One of its filters was created before it stopped.
    const first = planned.filters[0]!;
    await t.mail.createFilter(first.criteria, first.actions);
    const applied = await t.app.apply(ctx, "cmd-1", 1);
    expect(applied.status).toBe("applied");
    expect(t.mail.filters.size).toBe(2);
  });

  it("refuses another version, and a change that is gone", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    await expect(t.app.apply(ctx, "cmd-1", 2)).rejects.toThrow(ChangeConflictError);
    await expect(t.app.apply(ctx, "nope", 1)).rejects.toThrow(ChangeNotPendingError);
    t.advance(8 * 24 * 3600_000);
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(ChangeNotPendingError);
    expect(t.mail.filters.size).toBe(0);
  });

  it("records a filter that already existed as adopted, not as Sifter's", async () => {
    const t = setup();
    const { id: handMade } = await t.mail.createFilter({ listId: ["billing.acme.example"] }, { addLabels: ["Receipts"], skipInbox: true });
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await t.app.apply(ctx, "cmd-1", 1);
    const rule = await t.rules.getRule(ctx.account, "cmd-1");
    expect(rule?.filterIds).toContain(handMade);
    expect(rule?.adoptedFilterIds).toEqual([handMade]);
  });

  it("removes the filters it created when applying fails, and leaves the change pending", async () => {
    const t = setup();
    const { id: handMade } = await t.mail.createFilter({ listId: ["billing.acme.example"] }, { addLabels: ["Receipts"], skipInbox: true });
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    t.mail.applyActions = async () => {
      throw new Error("Gmail is down");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/Gmail is down/);
    expect([...t.mail.filters.keys()]).toEqual([handMade]);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("pending");
    expect(await t.rules.getRule(ctx.account, "cmd-1")).toBeUndefined();
  });
});

describe("apply to a group", () => {
  const archive = (from: string) => ({ name: `Archive ${from}`, criteria: { from: [from] }, actions: { skipInbox: true, markRead: true }, group: "Auto-archive" });

  it("adds a sender to the group and rebuilds the group's filters, removing the old ones", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const first = [...t.mail.filters.keys()];
    expect(first).toHaveLength(1);

    await t.app.planRule(ctx, archive("b@two.example"), { changeId: "c2", processInbox: false });
    await t.app.apply(ctx, "c2", 1);
    const group = await t.rules.getGroup(ctx.account, "Auto-archive");
    expect(group?.members).toEqual([
      { kind: "address", value: "a@one.example" },
      { kind: "address", value: "b@two.example" },
    ]);
    expect([...t.mail.filters.values()]).toEqual([{ criteria: { from: ["a@one.example", "b@two.example"] }, actions: { skipInbox: true, markRead: true } }]);
    expect(group?.filterIds).toEqual([...t.mail.filters.keys()]);
    expect(t.mail.filters.has(first[0]!)).toBe(false);
  });

  it("refuses, at the preview, a sender that would make the group too big for the rule spreadsheet", async () => {
    const t = setup({ maxGroupMembersLength: 60 });
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await expect(t.app.planRule(ctx, archive("b@two.example"), { changeId: "c2", processInbox: false })).rejects.toThrow(PlanError);
    await expect(t.app.planRule(ctx, archive("b@two.example"), { changeId: "c2", processInbox: false })).rejects.toThrow(/second group/);
  });

  it("refuses to apply, before touching Gmail, a sender that no longer fits because the group grew since the preview", async () => {
    const t = setup({ maxGroupMembersLength: 100 });
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await t.app.planRule(ctx, archive("b@two.example"), { changeId: "c2", processInbox: false });
    await t.app.planRule(ctx, archive("c@three.example"), { changeId: "c3", processInbox: false });
    await t.app.apply(ctx, "c2", 1);
    const before = [...t.mail.filters.keys()];
    await expect(t.app.apply(ctx, "c3", 1)).rejects.toThrow(/second group/);
    expect([...t.mail.filters.keys()]).toEqual(before);
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members).toHaveLength(2);
  });

  it("plans a new member with the group's own actions", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const planned = await t.app.planRule(ctx, { ...archive("b@two.example"), actions: { addLabels: ["Other"] } }, { changeId: "c2", processInbox: false });
    expect(planned.rule.actions).toEqual({ skipInbox: true, markRead: true });
  });

  it("gives an entry with extra conditions its own filter, tagged with the group", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const conditional = { ...archive("c@three.example"), criteria: { from: ["c@three.example"], subjectWords: "invoice" } };
    await t.app.planRule(ctx, conditional, { changeId: "c3", processInbox: false });
    await t.app.apply(ctx, "c3", 1);
    const group = await t.rules.getGroup(ctx.account, "Auto-archive");
    expect(group?.members).toEqual([{ kind: "address", value: "a@one.example" }]);
    const rule = await t.rules.getRule(ctx.account, "c3");
    expect(rule).toMatchObject({ group: "Auto-archive" });
    expect(rule?.filterIds).toHaveLength(1);
    expect(t.mail.filters.size).toBe(2);
  });
});

describe("apply when something fails part way", () => {
  const archive = (from: string) => ({ name: `Archive ${from}`, criteria: { from: [from] }, actions: { skipInbox: true }, group: "Auto-archive" });

  it("keeps the filters once the rule is recorded, and a retry finishes the change", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const replace = t.changes.replace.bind(t.changes);
    let failApplied = true;
    t.changes.replace = async (change, version, guard) => {
      if (change.status === "applied" && failApplied) {
        failApplied = false;
        throw new Error("store unavailable");
      }
      return replace(change, version, guard);
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/store unavailable/);
    expect(t.mail.filters.size).toBe(2);
    expect((await t.rules.getRule(ctx.account, "cmd-1"))?.filterIds).toHaveLength(2);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("applying");
    const applied = await t.app.apply(ctx, "cmd-1", 1);
    expect(applied.status).toBe("applied");
    expect(t.mail.filters.size).toBe(2);
    expect(applied.result?.adoptedFilterIds).toEqual([]);
  });

  it("never rolls back a change whose recording started, even when a later attempt fails before reaching it", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    const logChange = t.rules.logChange.bind(t.rules);
    t.rules.logChange = async () => {
      throw new Error("log unavailable");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/log unavailable/);
    expect(await t.rules.getRule(ctx.account, "cmd-1")).toBeDefined();
    t.rules.logChange = logChange;

    const search = t.mail.search.bind(t.mail);
    t.mail.search = async () => {
      throw new Error("search unavailable");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/search unavailable/);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("applying");
    expect(t.mail.filters.size).toBe(2);
    t.mail.search = search;

    const applied = await t.app.apply(ctx, "cmd-1", 1);
    expect(applied.status).toBe("applied");
    expect((await t.rules.getRule(ctx.account, "cmd-1"))?.filterIds).toEqual([...t.mail.filters.keys()]);
  });

  it("doesn't roll back filters another attempt took over after this one's time ran out", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    const search = t.mail.search.bind(t.mail);
    let first = true;
    t.mail.search = async (criteria, options) => {
      if (first) {
        first = false;
        t.advance(6 * 60_000);
        t.mail.search = search;
        expect((await t.app.apply(ctx, "cmd-1", 1)).status).toBe("applied");
      }
      return search(criteria, options);
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow();
    expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("applied");
    expect(t.mail.filters.size).toBe(2);
    expect((await t.rules.getRule(ctx.account, "cmd-1"))?.filterIds).toEqual([...t.mail.filters.keys()]);
  });

  it("only finishes a change an interrupted attempt marked as recording, even if this attempt fails early", async () => {
    const t = setup();
    const planned = await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    const ids = [(await t.mail.createFilter({ listId: ["billing.acme.example"] }, { addLabels: ["Receipts"], skipInbox: true })).id];
    await t.changes.replace({ ...planned, status: "applying", progress: { attemptId: "crashed", leaseUntil: 0, createdFilterIds: ids, commitStarted: true } }, 1);
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async () => {
      throw new Error("search unavailable");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/search unavailable/);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("applying");
    expect(t.mail.filters.has(ids[0]!)).toBe(true);
    t.mail.search = search;
    expect((await t.app.apply(ctx, "cmd-1", 1)).status).toBe("applied");
  });

  it("refuses a revision that read the change before an apply took it, leaving the apply's filters recorded", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async (criteria, options) => {
      t.mail.search = search;
      expect((await t.app.apply(ctx, "cmd-1", 1)).status).toBe("applied");
      return search(criteria, options);
    };
    await expect(t.app.revise(ctx, "cmd-1", { ...receipts, actions: { addLabels: ["Other"] } })).rejects.toThrow(ChangeConflictError);
    const stored = await t.changes.get(ctx.account, "cmd-1");
    expect(stored?.status).toBe("applied");
    expect((await t.rules.getRule(ctx.account, "cmd-1"))?.filterIds).toEqual([...t.mail.filters.keys()]);
  });

  it("keeps its filters for a later attempt when it can't confirm it still holds the change", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    const replace = t.changes.replace.bind(t.changes);
    t.mail.search = async () => {
      t.changes.replace = async () => {
        throw new Error("store unavailable");
      };
      throw new Error("search unavailable");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/search unavailable/);
    t.changes.replace = replace;
    expect(t.mail.filters.size).toBe(2);
    const stored = await t.changes.get(ctx.account, "cmd-1");
    expect(stored?.status).toBe("applying");
    expect(stored?.progress?.createdFilterIds).toHaveLength(2);
  });

  it("makes another attempt wait while one holds the change, and lets it take over once that one's time is up", async () => {
    const t = setup();
    const planned = await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    await t.changes.replace({ ...planned, status: "applying", progress: { attemptId: "other", leaseUntil: Date.UTC(2026, 11, 1) + 60_000, createdFilterIds: [] } }, 1);
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(ChangeBusyError);
    t.advance(2 * 60_000);
    expect((await t.app.apply(ctx, "cmd-1", 1)).status).toBe("applied");
  });

  it("counts the filters an interrupted group apply made as its own, not adopted", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    const putGroup = t.rules.putGroup.bind(t.rules);
    let fail = true;
    t.rules.putGroup = async (account, group) => {
      if (fail) {
        fail = false;
        throw new Error("sheet unavailable");
      }
      return putGroup(account, group);
    };
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/sheet unavailable/);
    t.advance(10 * 60_000);
    await t.app.apply(ctx, "c1", 1);
    const group = await t.rules.getGroup(ctx.account, "Auto-archive");
    expect(group?.filterIds).toHaveLength(1);
    expect(group?.adoptedFilterIds).toEqual([]);
  });

  it("remembers a filter it couldn't delete while rolling back, and treats it as its own next time", async () => {
    const t = setup();
    await t.app.planRule(ctx, { ...receipts, actions: { addLabels: ["Receipts"] } }, { changeId: "cmd-1", processInbox: true });
    const applyActions = t.mail.applyActions.bind(t.mail);
    const deleteFilter = t.mail.deleteFilter.bind(t.mail);
    t.mail.applyActions = async () => {
      throw new Error("rate limited");
    };
    t.mail.deleteFilter = async () => {
      throw new Error("rate limited");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
    expect(t.mail.filters.size).toBe(1);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("pending");
    t.mail.applyActions = applyActions;
    t.mail.deleteFilter = deleteFilter;
    const applied = await t.app.apply(ctx, "cmd-1", 1);
    expect(applied.result?.adoptedFilterIds).toEqual([]);
  });

  it("deletes a filter left by a rolled-back attempt once a revised change applies without it", async () => {
    const t = setup();
    await t.app.planRule(ctx, { ...receipts, actions: { addLabels: ["Receipts"] } }, { changeId: "cmd-1", processInbox: true });
    const applyActions = t.mail.applyActions.bind(t.mail);
    const deleteFilter = t.mail.deleteFilter.bind(t.mail);
    t.mail.applyActions = async () => {
      throw new Error("rate limited");
    };
    t.mail.deleteFilter = async () => {
      throw new Error("rate limited");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
    const [leftover] = [...t.mail.filters.keys()];
    t.mail.applyActions = applyActions;
    t.mail.deleteFilter = deleteFilter;
    // The revision has different filters, so the leftover one isn't reused.
    await t.app.revise(ctx, "cmd-1", { ...receipts, actions: { addLabels: ["Bills"] } });
    const applied = await t.app.apply(ctx, "cmd-1", 2);
    expect(t.mail.filters.has(leftover!)).toBe(false);
    expect([...t.mail.filters.keys()]).toEqual(applied.result?.filterIds);
  });

  it("reports losing the race to take a change as busy, to be retried, not as a change that can't be applied", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const replace = t.changes.replace.bind(t.changes);
    let raced = false;
    t.changes.replace = async (change, version, guard) => {
      if (!raced) {
        // Another attempt takes the change just before this one does.
        raced = true;
        const stored = (await t.changes.get(ctx.account, "cmd-1"))!;
        await replace({ ...stored, status: "applying", progress: { attemptId: "other", leaseUntil: Date.UTC(2026, 11, 1) + 60_000, createdFilterIds: [] } }, 1);
      }
      return replace(change, version, guard);
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(ChangeBusyError);
  });

  it("keeps a leftover filter that another rule has adopted meanwhile", async () => {
    const t = setup();
    const labelled = { ...receipts, actions: { addLabels: ["Receipts"] } };
    await t.app.planRule(ctx, labelled, { changeId: "cmd-1", processInbox: true });
    const applyActions = t.mail.applyActions.bind(t.mail);
    const deleteFilter = t.mail.deleteFilter.bind(t.mail);
    t.mail.applyActions = async () => {
      throw new Error("rate limited");
    };
    t.mail.deleteFilter = async () => {
      throw new Error("rate limited");
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
    const [leftover] = [...t.mail.filters.keys()];
    t.mail.applyActions = applyActions;
    t.mail.deleteFilter = deleteFilter;
    // A second command asks for the identical filter, and adopts the leftover.
    await t.app.planRule(ctx, labelled, { changeId: "cmd-2", processInbox: false });
    expect((await t.app.apply(ctx, "cmd-2", 1)).result?.adoptedFilterIds).toEqual([leftover]);
    await t.app.revise(ctx, "cmd-1", { ...receipts, actions: { addLabels: ["Bills"] } });
    await t.app.apply(ctx, "cmd-1", 2);
    expect(t.mail.filters.has(leftover!)).toBe(true);
  });

  it("returns the change when the attempt that won the race to take it has already applied it", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const replace = t.changes.replace.bind(t.changes);
    let raced = false;
    t.changes.replace = async (change, version, guard) => {
      if (!raced) {
        raced = true;
        const stored = (await t.changes.get(ctx.account, "cmd-1"))!;
        await replace({ ...stored, status: "applied", result: { filterIds: [], adoptedFilterIds: [], processed: 0 } }, 1);
      }
      return replace(change, version, guard);
    };
    expect((await t.app.apply(ctx, "cmd-1", 1)).status).toBe("applied");
  });

  it("still refuses when the change was revised just before this attempt could take it", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const replace = t.changes.replace.bind(t.changes);
    let raced = false;
    t.changes.replace = async (change, version, guard) => {
      if (!raced) {
        raced = true;
        const stored = (await t.changes.get(ctx.account, "cmd-1"))!;
        await replace({ ...stored, version: 2 }, 1);
      }
      return replace(change, version, guard);
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(ChangeConflictError);
    expect(t.mail.filters.size).toBe(0);
  });

  describe("leftovers another rule adopted, and rule-store lookups that fail", () => {
    const labelled = { ...receipts, actions: { addLabels: ["Receipts"] } };
    /** cmd-1's first apply fails and its rollback can't delete its filter, which stays recorded on it. */
    async function leftover(t: ReturnType<typeof setup>) {
      await t.app.planRule(ctx, labelled, { changeId: "cmd-1", processInbox: true });
      const applyActions = t.mail.applyActions.bind(t.mail);
      const deleteFilter = t.mail.deleteFilter.bind(t.mail);
      t.mail.applyActions = async () => {
        throw new Error("rate limited");
      };
      t.mail.deleteFilter = async () => {
        throw new Error("rate limited");
      };
      await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
      t.mail.deleteFilter = deleteFilter;
      return { id: [...t.mail.filters.keys()][0]!, restore: () => (t.mail.applyActions = applyActions) };
    }

    it("keeps everything recorded when a rollback can't check which filters are in use", async () => {
      const t = setup();
      await t.app.planRule(ctx, labelled, { changeId: "cmd-1", processInbox: true });
      t.mail.applyActions = async () => {
        throw new Error("rate limited");
      };
      t.rules.listRules = async () => {
        throw new Error("sheet unavailable");
      };
      await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
      const stored = await t.changes.get(ctx.account, "cmd-1");
      expect(stored?.status).toBe("pending");
      expect(stored?.progress?.createdFilterIds).toEqual([...t.mail.filters.keys()]);
      expect(t.mail.filters.size).toBe(1);
    });

    it("treats a leftover another rule has adopted as that rule's, on a retry and on its rollback", async () => {
      const t = setup();
      const { id, restore } = await leftover(t);
      await t.app.planRule(ctx, labelled, { changeId: "cmd-2", processInbox: false });
      expect((await t.app.apply(ctx, "cmd-2", 1)).result?.adoptedFilterIds).toEqual([id]);
      // Retried unrevised and failing again: the rollback leaves the adopted filter alone and stops claiming it.
      await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
      expect(t.mail.filters.has(id)).toBe(true);
      expect((await t.changes.get(ctx.account, "cmd-1"))?.progress?.createdFilterIds ?? []).not.toContain(id);
      restore();
    });

    it("records a leftover another rule has adopted as adopted when the change is then applied, so undoing it can't delete it", async () => {
      const t = setup();
      const { id, restore } = await leftover(t);
      await t.app.planRule(ctx, labelled, { changeId: "cmd-2", processInbox: false });
      await t.app.apply(ctx, "cmd-2", 1);
      restore();
      expect((await t.app.apply(ctx, "cmd-1", 1)).result?.adoptedFilterIds).toEqual([id]);
      await t.app.undo(ctx, "cmd-1");
      expect(t.mail.filters.has(id)).toBe(true);
    });

    it("keeps a leftover when it can't check, after applying, whether another rule uses it", async () => {
      const t = setup();
      const { id, restore } = await leftover(t);
      restore();
      await t.app.revise(ctx, "cmd-1", { ...receipts, actions: { addLabels: ["Bills"] } });
      const listGroups = t.rules.listGroups.bind(t.rules);
      let calls = 0;
      t.rules.listGroups = async (account) => {
        // The take-time check reads fine; the clean-up's lookup fails.
        if (++calls > 1) throw new Error("sheet unavailable");
        return listGroups(account);
      };
      await t.app.apply(ctx, "cmd-1", 2);
      expect(t.mail.filters.has(id)).toBe(true);
    });
  });

  describe("a leftover another rule adopts while this attempt runs", () => {
    const labelled = { ...receipts, actions: { addLabels: ["Receipts"] } };
    /** cmd-1 fails once leaving its filter recorded; on its next attempt, another rule adopts that filter just as it is re-created. */
    async function adoptedMidway(t: ReturnType<typeof setup>) {
      await t.app.planRule(ctx, labelled, { changeId: "cmd-1", processInbox: true });
      const applyActions = t.mail.applyActions.bind(t.mail);
      const deleteFilter = t.mail.deleteFilter.bind(t.mail);
      t.mail.applyActions = async () => {
        throw new Error("rate limited");
      };
      t.mail.deleteFilter = async () => {
        throw new Error("rate limited");
      };
      await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
      t.mail.deleteFilter = deleteFilter;
      const id = [...t.mail.filters.keys()][0]!;
      const create = t.mail.createFilter.bind(t.mail);
      t.mail.createFilter = async (criteria, actions) => {
        const result = await create(criteria, actions);
        if (result.id === id) {
          await t.rules.putRule(ctx.account, { id: "other", name: "Other", enforcement: "gmail", criteria: labelled.criteria, actions: labelled.actions, filterIds: [id], adoptedFilterIds: [id], changeId: "other" });
        }
        return result;
      };
      return { id, restore: () => (t.mail.applyActions = applyActions) };
    }

    it("leaves it alone, and stops claiming it, when the attempt then rolls back", async () => {
      const t = setup();
      const { id } = await adoptedMidway(t);
      await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/rate limited/);
      expect(t.mail.filters.has(id)).toBe(true);
      expect((await t.changes.get(ctx.account, "cmd-1"))?.progress?.createdFilterIds ?? []).not.toContain(id);
    });

    it("leaves it alone when a revised version applies without it", async () => {
      const t = setup();
      const { id, restore } = await adoptedMidway(t);
      restore();
      await t.app.revise(ctx, "cmd-1", { ...receipts, actions: { addLabels: ["Bills"] } });
      // The revision never re-creates the filter, so adopt it as the apply starts making its own.
      const create = t.mail.createFilter;
      t.mail.createFilter = async (criteria, actions) => {
        await t.rules.putRule(ctx.account, { id: "other", name: "Other", enforcement: "gmail", criteria: labelled.criteria, actions: labelled.actions, filterIds: [id], adoptedFilterIds: [id], changeId: "other" });
        return create(criteria, actions);
      };
      await t.app.apply(ctx, "cmd-1", 2);
      expect(t.mail.filters.has(id)).toBe(true);
    });

    it("doesn't take the change when it can't check which of its leftovers others have adopted", async () => {
      const t = setup();
      await adoptedMidway(t);
      t.rules.listRules = async () => {
        throw new Error("sheet unavailable");
      };
      await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(/sheet unavailable/);
      expect((await t.changes.get(ctx.account, "cmd-1"))?.status).toBe("pending");
    });
  });

  it("reports busy when the attempt that won the race has already put the change back to pending", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const replace = t.changes.replace.bind(t.changes);
    let raced = false;
    t.changes.replace = async (change, version, guard) => {
      if (!raced) {
        raced = true;
        // The take loses (as if the winner took it); the second look finds it pending, as after the winner rolled back.
        throw new ChangeConflictError(change.id);
      }
      return replace(change, version, guard);
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(ChangeBusyError);
  });

  it("doesn't undo an apply because marking the original thread read failed", async () => {
    const t = setup();
    await t.app.planRule(ctx, receipts, { changeId: "cmd-1", messageId: t.inbox, processInbox: false });
    t.mail.getThread = async () => {
      throw new Error("thread unavailable");
    };
    expect((await t.app.apply(ctx, "cmd-1", 1)).status).toBe("applied");
  });

  it("refuses, creating nothing, when the group's actions changed since the preview", async () => {
    const t = setup();
    await t.app.planRule(ctx, archive("a@one.example"), { changeId: "c1", processInbox: false });
    await t.app.planRule(ctx, { ...archive("b@two.example"), actions: { skipInbox: true, markRead: true } }, { changeId: "c2", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const before = t.mail.filters.size;
    await expect(t.app.apply(ctx, "c2", 1)).rejects.toThrow(PlanError);
    expect(t.mail.filters.size).toBe(before);
    expect((await t.changes.get(ctx.account, "c2"))?.status).toBe("pending");
  });

  it("gives a bare domain its own filter rather than widening it in a group", async () => {
    const t = setup();
    const signed = t.mail.addMessage({ headers: { From: "x@acme.example", "Authentication-Results": "mx.example.com; dkim=pass header.d=acme.example" } });
    await t.app.planRule(ctx, { ...archive("acme.example") }, { changeId: "c1", messageId: signed, processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    expect((await t.rules.getGroup(ctx.account, "Auto-archive"))?.members).toEqual([]);
    expect([...t.mail.filters.values()][0]?.criteria).toEqual({ from: ["acme.example"] });
  });

  it("hands a group's old filter to a rule that adopted it, when a sender joins the group (#56)", async () => {
    const t = setup();
    const join = async (changeId: string, from: string) => {
      await t.app.planRule(ctx, { name: from, criteria: { from: [from] }, actions: { skipInbox: true }, group: "Quiet" }, { changeId, processInbox: false });
      await t.app.apply(ctx, changeId, 1);
    };
    await join("g1", "a@one.example");
    const [shared] = [...t.mail.filters.keys()];
    await t.app.planRule(ctx, { name: "Own", criteria: { from: ["a@one.example"] }, actions: { skipInbox: true } }, { changeId: "own", processInbox: false });
    await t.app.apply(ctx, "own", 1);
    expect((await t.rules.getRule(ctx.account, "own"))?.adoptedFilterIds).toEqual([shared]);

    await join("g2", "b@two.example");
    expect(t.mail.filters.has(shared!)).toBe(true);
    // It is the rule's own now, so deleting the rule removes it.
    expect(await t.rules.getRule(ctx.account, "own")).toMatchObject({ filterIds: [shared], adoptedFilterIds: [] });
    expect((await t.rules.getGroup(ctx.account, "Quiet"))?.staleFilterIds).toEqual([]);

    // When the other rules can't be read, no old filter is deleted; it stays listed for the next rebuild.
    const before = [...t.mail.filters.keys()];
    await t.app.planRule(ctx, { name: "c", criteria: { from: ["c@three.example"] }, actions: { skipInbox: true }, group: "Quiet" }, { changeId: "g3", processInbox: false });
    t.rules.listRules = async () => {
      throw new Error("Backend error");
    };
    await t.app.apply(ctx, "g3", 1);
    for (const id of before) expect(t.mail.filters.has(id)).toBe(true);
    expect((await t.rules.getGroup(ctx.account, "Quiet"))?.staleFilterIds).toHaveLength(1);
  });

  it("doesn't take over a change whose attempt started recording after it was read (#56)", async () => {
    const t = setup();
    const planned = await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const progress = { attemptId: "slow", leaseUntil: 0, createdFilterIds: [] };
    await t.changes.replace({ ...planned, status: "applying", progress }, 1);
    const replace = t.changes.replace.bind(t.changes);
    let first = true;
    t.changes.replace = async (change, version, guard) => {
      if (first) {
        first = false;
        await replace({ ...planned, status: "applying", progress: { ...progress, commitStarted: true } }, 1);
      }
      return replace(change, version, guard);
    };
    await expect(t.app.apply(ctx, "cmd-1", 1)).rejects.toThrow(ChangeBusyError);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.progress).toMatchObject({ attemptId: "slow", commitStarted: true });
  });

  it("refuses a revision that would forget a filter a rolled-back apply left behind (#56)", async () => {
    const t = setup();
    const planned = await t.app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: false });
    const replace = t.changes.replace.bind(t.changes);
    t.changes.replace = async (change, version, guard) => {
      t.changes.replace = replace;
      await replace({ ...planned, progress: { createdFilterIds: ["left"] } }, 1);
      return replace(change, version, guard);
    };
    await expect(t.app.revise(ctx, "cmd-1", receipts)).rejects.toThrow(ChangeConflictError);
    expect((await t.changes.get(ctx.account, "cmd-1"))?.progress?.createdFilterIds).toEqual(["left"]);
  });

  it("moves inbox mail to Trash without archiving it first, so a retry still finds it in the inbox (#56)", async () => {
    const t = setup();
    await t.app.planRule(ctx, { ...receipts, actions: { trash: true, skipInbox: true } }, { changeId: "cmd-1", processInbox: true });
    const calls: unknown[] = [];
    const applyActions = t.mail.applyActions.bind(t.mail);
    t.mail.applyActions = async (ids, actions) => {
      calls.push(actions);
      return applyActions(ids, actions);
    };
    await t.app.apply(ctx, "cmd-1", 1);
    expect(calls[0]).toEqual({ trash: true });
  });
});
