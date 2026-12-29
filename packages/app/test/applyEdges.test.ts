import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import type { Actions, Criteria, GroupMember } from "@sifter/core";
import { APPLY_LEASE_MS, checkGroupFits, filtersFor, groupFits, groupMembers, mergeMembers, rebuildGroup, sameActions } from "../src/apply.js";
import { ChangeBusyError, ChangeNotPendingError, createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext, type StoredGroup } from "../src/index.js";

// Edge cases of applying a change that mutation testing found no test for.

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const own = { name: "Acme", criteria: { from: ["a@acme.example"] }, actions: { skipInbox: true } };

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  let now = Date.UTC(2026, 11, 1);
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes, rules, now: () => now });
  return { mail, app, changes, rules, now: () => now, advance: (ms: number) => (now += ms) };
}

const member = (value: string, kind: GroupMember["kind"] = "address"): GroupMember => ({ kind, value });

describe("a change that can't be applied", () => {
  it("says why: missing, expired, or undone", async () => {
    const t = setup();
    await expect(t.app.apply(ctx, "none", 1)).rejects.toThrow(/none.*doesn't exist/);
    await t.app.planRule(ctx, own, { changeId: "c1", processInbox: false });
    const { expiresAt } = (await t.changes.get(ctx.account, "c1"))!;
    t.advance(expiresAt + 1 - t.now());
    const expired = await t.app.apply(ctx, "c1", 1).catch((e: unknown) => e);
    expect(expired).toBeInstanceOf(ChangeNotPendingError);
    expect((expired as Error).message).toContain("has expired");
    expect(t.mail.filters.size).toBe(0);
  });

  it("can still be applied at the very moment it expires", async () => {
    const t = setup();
    await t.app.planRule(ctx, own, { changeId: "c1", processInbox: false });
    t.advance((await t.changes.get(ctx.account, "c1"))!.expiresAt - t.now());
    expect((await t.app.apply(ctx, "c1", 1)).status).toBe("applied");
  });

  it("names the state of a change that was undone", async () => {
    const t = setup();
    await t.app.planRule(ctx, own, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await t.app.undo(ctx, "c1");
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow("is undone");
  });
});

describe("the time an attempt holds a change", () => {
  it("ends exactly at its limit", async () => {
    const t = setup();
    await t.app.planRule(ctx, own, { changeId: "c1", processInbox: false });
    const create = t.mail.createFilter.bind(t.mail);
    let early: unknown;
    let onTime: unknown;
    t.mail.createFilter = async (...args) => {
      t.mail.createFilter = create;
      t.advance(APPLY_LEASE_MS - 1);
      early = await t.app.apply(ctx, "c1", 1).catch((e: unknown) => e);
      t.advance(1);
      onTime = await t.app.apply(ctx, "c1", 1);
      return create(...args);
    };
    await t.app.apply(ctx, "c1", 1).catch(() => undefined);
    expect(early).toBeInstanceOf(ChangeBusyError);
    expect(onTime).toMatchObject({ status: "applied" });
  });
});

describe("filtersFor", () => {
  it("makes one filter per label and forwards from the first only", () => {
    const criteria = { from: ["a@acme.example"] } as Criteria;
    expect(filtersFor(criteria, { addLabels: ["A", "B"], markRead: true, forwardTo: "b@example.com" } as Actions)).toEqual([
      { criteria, actions: { addLabels: ["A"], markRead: true, forwardTo: "b@example.com" } },
      { criteria, actions: { addLabels: ["B"], markRead: true } },
    ]);
  });
});

describe("groupMembers", () => {
  it("reads addresses, domains and list IDs, in lower case", () => {
    expect(groupMembers({ from: ["Ann@Acme.example", "@Acme.example"] } as Criteria)).toEqual([member("ann@acme.example"), member("@acme.example", "domain")]);
    expect(groupMembers({ listId: ["News.Example"] } as Criteria)).toEqual([member("news.example", "listId")]);
  });

  it.each([
    [{ from: ["ann@acme.example", "acme.example"] }],
    [{ from: ["ann@acme.example"], subject: "x" }],
    [{ subject: "x" }],
    [{}],
  ])("is undefined for criteria a group can't hold: %j", (criteria) => {
    expect(groupMembers(criteria as unknown as Criteria)).toBeUndefined();
  });
});

describe("the size of a group", () => {
  const two = [member("a@x.example"), member("b@x.example")];
  const limit = (maxGroupMembersLength?: number) => ({ maxGroupMembersLength }) as InMemoryRuleStore;

  it("may be exactly the limit of the rule store, not one more", () => {
    let max = 0;
    while (!groupFits(limit(max), two)) max++;
    expect(max).toBeGreaterThan("a@x.exampleb@x.example".length);
    expect(() => checkGroupFits(limit(max), "G", two)).not.toThrow();
    expect(() => checkGroupFits(limit(max - 1), "G", two)).toThrow(PlanError);
    expect(() => checkGroupFits(limit(max - 1), "G", two)).toThrow(/"G" would have 2 members/);
  });

  it("has no limit when the store sets none", () => {
    expect(groupFits(limit(undefined), two)).toBe(true);
  });
});

describe("mergeMembers", () => {
  it("adds only members that are new, whatever their case, and tells kinds apart", () => {
    expect(mergeMembers([member("a@x.example")], [member("A@X.example"), member("a@x.example", "listId"), member("b@x.example")])).toEqual([
      member("a@x.example"),
      member("a@x.example", "listId"),
      member("b@x.example"),
    ]);
  });
});

describe("sameActions", () => {
  it("ignores order and actions that are switched off, and sees every other difference", () => {
    expect(sameActions({ markRead: true, star: true, trash: false } as Actions, { star: true, skipInbox: undefined, markRead: true } as Actions)).toBe(true);
    expect(sameActions({ markRead: true } as Actions, { star: true } as Actions)).toBe(false);
    expect(sameActions({ addLabels: ["A"] } as Actions, { addLabels: ["B"] } as Actions)).toBe(false);
    expect(sameActions({ markRead: true } as Actions, { markRead: true, star: true } as Actions)).toBe(false);
  });
});

describe("rebuildGroup", () => {
  const group = (over: Partial<StoredGroup>): StoredGroup => ({
    name: "G",
    actions: { skipInbox: true } as Actions,
    members: [member("a@x.example")],
    filterIds: [],
    adoptedFilterIds: [],
    staleFilterIds: [],
    ...over,
  });
  const members = [member("a@x.example"), member("b@x.example")];

  it("marks its own old filters for deletion, once each, but never one it adopted", async () => {
    const rebuilt = await rebuildGroup(group({ filterIds: ["old", "theirs"], adoptedFilterIds: ["theirs"], staleFilterIds: ["old", "older"] }), members, async () => ({ id: "new", existed: false }));
    expect(rebuilt).toMatchObject({ members, filterIds: ["new"], adoptedFilterIds: [], staleFilterIds: ["old", "older"] });
  });

  it.each([
    ["the group's own", { filterIds: ["f"] }, []],
    ["one the group had adopted", { filterIds: ["f"], adoptedFilterIds: ["f"] }, ["f"]],
    ["someone else's", {}, ["f"]],
  ])("counts a filter that existed already as adopted unless it is the group's own: %s", async (_what, over, adopted) => {
    const rebuilt = await rebuildGroup(group(over), members, async () => ({ id: "f", existed: true }));
    expect(rebuilt).toMatchObject({ filterIds: ["f"], adoptedFilterIds: adopted, staleFilterIds: [] });
  });
});

describe("old filters of a group", () => {
  const joins = (from: string) => ({ name: `Archive ${from}`, criteria: { from: [from] }, actions: { skipInbox: true }, group: "Quiet" });

  it("stay listed for the next rebuild when Gmail doesn't delete them, and are then deleted", async () => {
    const t = setup();
    await t.app.planRule(ctx, joins("a@x.example"), { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const [first] = (await t.rules.getGroup(ctx.account, "Quiet"))!.filterIds;
    const remove = t.mail.deleteFilter.bind(t.mail);
    t.mail.deleteFilter = async () => {
      throw new Error("Gmail is down");
    };
    await t.app.planRule(ctx, joins("b@x.example"), { changeId: "c2", processInbox: false });
    expect((await t.app.apply(ctx, "c2", 1)).status).toBe("applied");
    expect((await t.rules.getGroup(ctx.account, "Quiet"))!.staleFilterIds).toEqual([first]);
    expect(t.mail.filters.has(first!)).toBe(true);
    t.mail.deleteFilter = remove;
    await t.app.planRule(ctx, joins("c@x.example"), { changeId: "c3", processInbox: false });
    await t.app.apply(ctx, "c3", 1);
    const after = (await t.rules.getGroup(ctx.account, "Quiet"))!;
    expect(after.staleFilterIds).toEqual([]);
    expect([...t.mail.filters.keys()]).toEqual(after.filterIds);
  });
});
