import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, FORWARDING_WAIT_MS, ForwardingWaitError, holdsAddress, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext, type Change, type RuleNote } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com", "family@example.com"], channel: "email" };
const BOOKS = "books@else.example";
const SAID = [`Forward Acme's mail to ${BOOKS}`];
const rule = { name: "Acme to books", criteria: { from: ["billing@acme.example"] }, actions: { forwardTo: BOOKS } };

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  mail.forwardingAddresses.push({ address: BOOKS, accepted: true }, { address: "new@else.example", accepted: false }, { address: "user@example.com", accepted: true });
  const clock = { now: Date.UTC(2026, 11, 23) };
  const notes: RuleNote[] = [];
  const push = { works: true };
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules, notifier: { notify: async (note) => (notes.push(note), push.works) }, now: () => clock.now });
  const plan = (input: object, ownWords: string[] | undefined = SAID, changeId = "c1") => app.planRule(ctx, input, { changeId, processInbox: true, ...(ownWords ? { ownWords } : {}) });
  return { mail, app, rules, plan, clock, notes, push };
}

describe("a rule that forwards", () => {
  it("forwards by one Gmail filter, new mail only, and undo stops it", async () => {
    const t = setup();
    const old = t.mail.addMessage({ headers: { From: "billing@acme.example" } });
    const change = await t.plan({ ...rule, actions: { ...rule.actions, addLabels: ["Bills", "Acme"], skipInbox: true } });
    // Two labels need two filters; only one forwards, so nothing is sent twice.
    expect(change.filters.map((f) => f.actions.forwardTo)).toEqual([BOOKS, undefined]);
    const applied = await t.app.apply(ctx, "c1", 1);
    expect(applied.result?.processed).toBe(1);
    expect((await t.mail.getMessage(old)).labelIds).not.toContain("INBOX");
    expect(t.mail.sent).toEqual([]);
    expect((await t.mail.listFilters()).filter((f) => f.forward)).toHaveLength(1);
    await t.app.undo(ctx, "c1");
    expect(await t.mail.listFilters()).toEqual([]);
  });

  it("matches a header in the Gmail filter that forwards, also when Sifter notifies (#33)", async () => {
    const t = setup();
    const criteria = { from: ["billing@acme.example"], header: { name: "X-Kind", value: "invoice" } };
    t.mail.addMessage({ headers: { From: "billing@acme.example", "X-Kind": "invoice", Subject: "Bill" } });
    t.mail.addMessage({ headers: { From: "billing@acme.example", "X-Kind": "offer", Subject: "Sale" } });
    const change = await t.plan({ ...rule, criteria });
    expect(change.enforcement).toBe("gmail");
    expect(change.filters).toEqual([{ criteria, actions: expect.objectContaining({ forwardTo: BOOKS }) }]);
    expect(change.preview.rows.map((r) => r.subject)).toEqual(["Bill"]);
    const both = await t.plan({ ...rule, criteria, actions: { forwardTo: BOOKS, notify: true, trash: true } }, SAID, "c2");
    expect(both.enforcement).toBe("sifter");
    expect(both.filters).toEqual([{ criteria, actions: { forwardTo: BOOKS } }]);
    expect(both.preview.rows.map((r) => r.subject)).toEqual(["Bill"]);
  });

  it("warns, and never hands the rule to Sifter, when Gmail misses the replied-to email by its header", async () => {
    const t = setup();
    const messageId = t.mail.addMessage({ headers: { From: "billing@acme.example", "X-Kind": "invoice" } });
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async (c, o) => (c.header ? { ids: [], estimatedTotal: 0 } : search(c, o));
    const change = await t.app.planRule(ctx, { ...rule, criteria: { from: ["billing@acme.example"], header: { name: "X-Kind", value: "invoice" } } }, { changeId: "c1", messageId, processInbox: true, ownWords: SAID });
    expect(change.enforcement).toBe("gmail");
    expect(change.missesRepliedTo).toEqual(["header"]);
  });

  it("touches no existing mail when forwarding is all it does", async () => {
    const t = setup();
    const old = t.mail.addMessage({ headers: { From: "billing@acme.example" } });
    await t.plan(rule);
    expect((await t.app.apply(ctx, "c1", 1)).result?.processed).toBe(0);
    expect((await t.mail.getMessage(old)).labelIds).toEqual(["INBOX", "UNREAD"]);
  });

  it("needs the address in the owner's own words", async () => {
    const t = setup();
    for (const words of [[], ["Forward Acme's mail to my accountant"], [`Forward to my${BOOKS}`], [`Forward to ${BOOKS}.evil.example`]]) {
      await expect(t.plan(rule, words)).rejects.toThrow(/only to an address you write/);
    }
    await expect(t.app.planRule(ctx, rule, { changeId: "c1", processInbox: true })).rejects.toThrow(PlanError);
  });

  it("needs an address Gmail lists, that isn't this mailbox, when Sifter may not add one", async () => {
    const t = setup();
    const to = (address: string) => t.plan({ ...rule, actions: { forwardTo: address } }, [`Forward it to ${address}`]);
    await expect(to("other@else.example")).rejects.toThrow(/Add other@else\.example in Gmail first/);
    await expect(to("user+x@example.com")).rejects.toThrow(/own address/);
  });

  it("refuses to forward nearly everything, to join a group, or to match a header Gmail can't check", async () => {
    const t = setup();
    for (const criteria of [{ to: ["user@example.com"] }, { deliveredTo: ["shop@else.example", "User@example.com"] }, { to: ["@example.com"] }, { hasAttachment: true }, { largerThanBytes: 1 }, { category: "primary" }]) {
      await expect(t.plan({ ...rule, criteria }), JSON.stringify(criteria)).rejects.toThrow(/nearly all your mail/);
    }
    await expect(t.plan({ ...rule, group: "Books" })).rejects.toThrow(/can't join a group/);
    // A filter that read the header some other way would forward too much.
    for (const value of ["a|b", "invoice*", "OR", "from:x"]) {
      await expect(t.plan({ ...rule, criteria: { ...rule.criteria, header: { name: "X-Kind", value } } }), value).rejects.toThrow(PlanError);
    }
    // Some headers are on nearly all mail.
    for (const criteria of [{}, { to: ["user@example.com"] }]) {
      await expect(t.plan({ ...rule, criteria: { ...criteria, header: { name: "MIME-Version", value: "1.0" } } })).rejects.toThrow(/A header alone isn't enough/);
    }
    // Nor does your own address as the sender, or the group an email came through, narrow it.
    for (const from of ["user@example.com", "user+shop@example.com", "@example.com"]) {
      await expect(t.plan({ ...rule, criteria: { from: [from], header: { name: "X-Campaign", value: "spring" } } }), from).rejects.toThrow(/A header alone isn't enough/);
    }
    const messageId = t.mail.addMessage({ headers: { From: "'Shop' via Family <family@example.org>", To: "family@example.org", "X-Original-From": "news@shop.example" } });
    for (const criteria of [
      { from: ["family@example.org"], header: { name: "X-Original-From", value: "news@shop.example" } },
      { from: ["@example.org"], header: { name: "X-Campaign", value: "spring" } },
    ]) {
      await expect(t.app.planRule(ctx, { ...rule, criteria }, { changeId: "c9", messageId, processInbox: false, ownWords: SAID }), criteria.from[0]).rejects.toThrow(/A header alone isn't enough/);
    }
    expect((await t.plan({ ...rule, criteria: { to: ["user+shop@example.com"] } })).status).toBe("pending");
  });

  it("keeps the approved address through a revision, but takes no new one from the AI", async () => {
    const t = setup();
    t.mail.forwardingAddresses.push({ address: "x@evil.example", accepted: true });
    await t.plan(rule);
    const revised = await t.app.revise(ctx, "c1", { ...rule, actions: { forwardTo: BOOKS, markRead: true } }, { ownWords: ["also mark them read"] });
    expect(revised.version).toBe(2);
    await expect(t.app.revise(ctx, "c1", { ...rule, actions: { forwardTo: "x@evil.example" } }, { ownWords: ["also mark them read"] })).rejects.toThrow(/only to an address you write/);
  });

  it("applies, or brings back a deleted rule, only while Gmail still accepts the address", async () => {
    const t = setup();
    await t.plan(rule);
    const accepted = t.mail.forwardingAddresses.splice(0);
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/no longer one of your Gmail forwarding addresses/);
    expect((await t.app.getChange(ctx, "c1"))?.status).toBe("pending");
    t.mail.forwardingAddresses.push(...accepted);
    await t.app.apply(ctx, "c1", 1);

    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    expect(t.mail.filters.size).toBe(0);
    t.mail.forwardingAddresses.length = 0;
    await expect(t.app.undo(ctx, "d1")).rejects.toThrow(/in Gmail first/);
    expect((await t.app.getChange(ctx, "d1"))?.status).toBe("applied");
    t.mail.forwardingAddresses.push(...accepted);
    await t.app.undo(ctx, "d1");
    expect((await t.mail.listFilters()).map((f) => f.forward)).toEqual([BOOKS]);
  });

  it("doesn't bring back a rule edited by hand in the Sheet to forward nearly everything", async () => {
    const mail = new FakeMailProvider("user@example.com");
    mail.forwardingAddresses.push({ address: BOOKS, accepted: true });
    const rules = new InMemoryRuleStore();
    const app = createApp({ mail, changes: new InMemoryChangeStore(), rules });
    await rules.putRule(ctx.account, { id: "r1", name: "Edited", criteria: { to: ["user@example.com"] }, actions: { forwardTo: BOOKS }, enforcement: "gmail", filterIds: [], adoptedFilterIds: [], changeId: "r1" });
    await app.planDelete(ctx, "r1", { changeId: "d1" });
    await app.apply(ctx, "d1", 1);
    await expect(app.undo(ctx, "d1")).rejects.toThrow(/nearly all your mail/);
    expect(mail.filters.size).toBe(0);
  });

  it("is not imported again as someone else's forwarding filter", async () => {
    const t = setup();
    await t.plan(rule);
    await t.app.apply(ctx, "c1", 1);
    expect(await t.app.importFilters(ctx)).toEqual({ imported: [], alreadyManaged: 1, unmanaged: [] });
  });
});

describe("what still forwards after a rule is gone (decision 86)", () => {
  it("names another rule's filter, one handed over included, but not the filter just removed", async () => {
    const t = setup();
    await t.plan(rule);
    await t.app.apply(ctx, "c1", 1);
    // The same mail, so the same filter; and other mail to the same address.
    await t.plan({ ...rule, name: "Acme and tell me", actions: { forwardTo: BOOKS, notify: true } }, SAID, "c2");
    await t.app.apply(ctx, "c2", 1);
    await t.plan({ ...rule, name: "Shop", criteria: { from: ["shop@other.example"] } }, SAID, "c3");
    await t.app.apply(ctx, "c3", 1);
    const names = async (change: Change) => (await t.app.filtersStillForwarding(ctx, change)).map((f) => f.rule);
    expect(await names(await t.app.undo(ctx, "c1"))).toEqual(["Acme and tell me", "Shop"]);
    await t.app.planDelete(ctx, "c3", { changeId: "d3" });
    expect(await names(await t.app.apply(ctx, "d3", 1))).toEqual(["Acme and tell me"]);
    // Gmail may list a deleted filter for a moment.
    const stale = await t.mail.listFilters();
    const undone = await t.app.undo(ctx, "c2");
    t.mail.listFilters = async () => stale;
    expect(await names(undone)).toEqual([]);
  });

  it("names a filter the owner made, which Sifter used and left", async () => {
    const t = setup();
    await t.mail.createFilter(rule.criteria, rule.actions);
    await t.plan(rule);
    await t.app.apply(ctx, "c1", 1);
    expect(await t.app.filtersStillForwarding(ctx, await t.app.undo(ctx, "c1"))).toEqual([{ criteria: { from: "billing@acme.example" } }]);
  });
});

describe("a rule that forwards and notifies (decision 84)", () => {
  const both = { ...rule, actions: { forwardTo: BOOKS, notify: true, trash: true, addLabels: ["Bills"] } };
  const message = { headers: { From: "billing@acme.example", Subject: "Invoice" } };

  it("is one rule: Gmail only forwards, and Sifter does the rest after the push", async () => {
    const t = setup();
    const old = t.mail.addMessage(message);
    const change = await t.plan(both);
    expect(change).toMatchObject({ enforcement: "sifter", filters: [{ criteria: both.criteria, actions: { forwardTo: BOOKS } }] });
    // A filter that also trashed the mail would hide it from Sifter.
    expect(Object.keys(change.filters[0]!.actions)).toEqual(["forwardTo"]);
    await t.app.apply(ctx, "c1", 1);
    expect([...t.mail.filters.values()].map((f) => f.actions)).toEqual([{ forwardTo: BOOKS }]);
    // Old mail gets the other actions only: no push.
    expect((await t.mail.getMessage(old)).labelIds).toContain("TRASH");
    expect(t.notes).toEqual([]);

    const id = t.mail.addMessage(message);
    t.push.works = false;
    await t.app.enforceRules(ctx, id);
    expect((await t.mail.getMessage(id)).labelIds).toContain("INBOX");
    t.push.works = true;
    expect(await t.app.enforceRules(ctx, id)).toEqual(["c1"]);
    expect(t.notes).toHaveLength(2);
    expect((await t.mail.getMessage(id)).labelIds).toContain("TRASH");
    expect(t.mail.sent).toEqual([]);
  });

  it("stops both parts with one undo, or one delete, whose undo brings both back", async () => {
    const t = setup();
    await t.plan(both);
    await t.app.apply(ctx, "c1", 1);
    const working = async () => ({ forwards: (await t.mail.listFilters()).map((f) => f.forward), acted: await t.app.enforceRules(ctx, t.mail.addMessage(message)) });
    expect(await working()).toEqual({ forwards: [BOOKS], acted: ["c1"] });
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    expect(await working()).toEqual({ forwards: [], acted: [] });
    await t.app.undo(ctx, "d1");
    expect(await working()).toEqual({ forwards: [BOOKS], acted: ["c1"] });
    await t.app.undo(ctx, "c1");
    expect(await working()).toEqual({ forwards: [], acted: [] });
  });

  it("previews what Gmail will forward, not only what Sifter would check", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.mail.addMessage(message);
    const scanned: unknown[] = [];
    const search = t.mail.search.bind(t.mail);
    t.mail.search = async (criteria, options) => (scanned.push(options?.max), search(criteria, options));
    expect((await t.plan(both)).preview.total).toBe(3);
    const forwardOnly = [...scanned];
    scanned.length = 0;
    await t.plan(rule, SAID, "c2");
    expect(forwardOnly).toEqual(scanned);
  });

  it("keeps every forwarding check, and can start from a pending rule that only forwards", async () => {
    const t = setup();
    await expect(t.plan(both, ["Forward it to my accountant and tell me"])).rejects.toThrow(/only to an address you write/);
    await expect(t.plan({ ...both, criteria: { to: ["user@example.com"] } })).rejects.toThrow(/nearly all your mail/);
    await t.plan(rule);
    expect((await t.app.revise(ctx, "c1", both, { ownWords: ["also notify me"] })).enforcement).toBe("sifter");
  });

  it("waits as a whole for an address that hasn't confirmed", async () => {
    const t = setup();
    await t.plan({ ...both, actions: { ...both.actions, forwardTo: "new@else.example" } }, ["to new@else.example"]);
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toBeInstanceOf(ForwardingWaitError);
    expect(await t.app.enforceRules(ctx, t.mail.addMessage(message))).toEqual([]);
    expect(t.notes).toEqual([]);
    expect(t.mail.filters.size).toBe(0);
  });

  it("shares its filter with a rule that only forwards the same mail, and the last one removed takes it", async () => {
    const t = setup();
    await t.plan(rule);
    await t.app.apply(ctx, "c1", 1);
    await t.plan(both, SAID, "c2");
    await t.app.apply(ctx, "c2", 1);
    expect(t.mail.filters.size).toBe(1);
    await t.app.undo(ctx, "c1");
    expect(t.mail.filters.size).toBe(1);
    await t.app.undo(ctx, "c2");
    expect(t.mail.filters.size).toBe(0);
  });

  it("never starts forwarding that was only written into the rules Sheet, when a delete is undone", async () => {
    const t = setup();
    await t.plan({ ...rule, actions: { notify: true } });
    await t.app.apply(ctx, "c1", 1);
    const stored = (await t.rules.listRules(ctx.account))[0]!;
    await t.rules.putRule(ctx.account, { ...stored, actions: { ...stored.actions, forwardTo: BOOKS } });
    await t.app.planDelete(ctx, "c1", { changeId: "d1" });
    await t.app.apply(ctx, "d1", 1);
    await t.app.undo(ctx, "d1");
    expect(t.mail.filters.size).toBe(0);
  });
});

describe("a rule that forwards to an address Gmail doesn't accept yet (decision 82)", () => {
  const NEW = "accountant@else.example";
  const toNew = { ...rule, actions: { forwardTo: NEW } };
  const said = [`Forward Acme's mail to ${NEW}`];
  function ready() {
    const t = setup();
    t.mail.mayAddForwarding = true;
    return t;
  }
  const accept = (t: ReturnType<typeof setup>, address = NEW) => {
    const i = t.mail.forwardingAddresses.findIndex((f) => f.address === address);
    t.mail.forwardingAddresses[i] = { address, accepted: true };
  };

  it("adds it only on the owner's yes, and forwards nothing until it confirms", async () => {
    const t = ready();
    const change = await t.plan(toNew, said);
    expect(change.forwarding).toBe("missing");
    expect(t.mail.confirmationsSent).toEqual([]);

    await expect(t.app.apply(ctx, "c1", 1)).rejects.toMatchObject({ name: "ForwardingWaitError", address: NEW, emailed: true });
    expect(t.mail.confirmationsSent).toEqual([NEW]);
    expect(t.mail.filters.size).toBe(0);
    expect(await t.app.getChange(ctx, "c1")).toMatchObject({ status: "pending", version: 1, waitingSince: t.clock.now, expiresAt: t.clock.now + FORWARDING_WAIT_MS });
    expect(await t.app.listWaiting(ctx)).toMatchObject([{ id: "c1", expired: false }]);

    // Asking again emails nobody a second time.
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toMatchObject({ emailed: false });
    expect(t.mail.confirmationsSent).toEqual([NEW]);

    accept(t);
    expect((await t.app.apply(ctx, "c1", 1, { finishing: true })).status).toBe("applied");
    expect((await t.mail.listFilters()).map((f) => f.forward)).toEqual([NEW]);
  });

  it("applies at once when Gmail accepts the address at once", async () => {
    const t = ready();
    const own = "books@example.com";
    await t.plan({ ...rule, actions: { forwardTo: own } }, [`Forward it to ${own}`]);
    expect((await t.app.apply(ctx, "c1", 1)).status).toBe("applied");
    expect(t.mail.confirmationsSent).toEqual([]);
  });

  it("still takes the address only from the owner's own words", async () => {
    const t = ready();
    await expect(t.plan(toNew, ["Forward it to my accountant"])).rejects.toThrow(/only to an address you write/);
    expect(t.mail.confirmationsSent).toEqual([]);
  });

  it("waits for a listed address without needing the permission to add one", async () => {
    const t = setup();
    const change = await t.plan({ ...rule, actions: { forwardTo: "new@else.example" } }, ["to new@else.example"]);
    expect(change.forwarding).toBe("unconfirmed");
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toBeInstanceOf(ForwardingWaitError);
  });

  it("never adds an address back while finishing, once the owner took it off Gmail's list", async () => {
    const t = ready();
    await t.plan(toNew, said);
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toBeInstanceOf(ForwardingWaitError);
    t.mail.forwardingAddresses.length = 0;
    // Nor does a later yes: the owner took it off, and no preview said it would be added again.
    for (const finishing of [true, false]) await expect(t.app.apply(ctx, "c1", 1, { finishing })).rejects.toThrow(/no longer one of/);
    expect(t.mail.confirmationsSent).toEqual([NEW]);
  });

  it("emails no one on a yes when the preview showed the address as already in Gmail", async () => {
    const t = ready();
    await t.plan(rule);
    t.mail.forwardingAddresses.length = 0;
    await expect(t.app.apply(ctx, "c1", 1)).rejects.toThrow(/no longer one of/);
    expect(t.mail.confirmationsSent).toEqual([]);
  });

  it("counts the wait from the first yes", async () => {
    const t = ready();
    await t.plan(toNew, said);
    const first = t.clock.now;
    for (let i = 0; i < 2; i++) {
      await expect(t.app.apply(ctx, "c1", 1)).rejects.toBeInstanceOf(ForwardingWaitError);
      t.clock.now += 5 * 24 * 60 * 60 * 1000;
    }
    expect(await t.app.getChange(ctx, "c1")).toMatchObject({ waitingSince: first, expiresAt: first + FORWARDING_WAIT_MS });
  });

  it("waits no longer once revised, stopped or out of time", async () => {
    const revised = ready();
    await revised.plan(toNew, said);
    await expect(revised.app.apply(ctx, "c1", 1)).rejects.toBeInstanceOf(ForwardingWaitError);
    const next = await revised.app.revise(ctx, "c1", { ...toNew, actions: { forwardTo: NEW, markRead: true } }, {});
    expect(next).toMatchObject({ version: 2, forwarding: "unconfirmed" });
    expect(next.waitingSince).toBeUndefined();

    const stopped = ready();
    await stopped.plan(toNew, said);
    await expect(stopped.app.apply(ctx, "c1", 1)).rejects.toBeInstanceOf(ForwardingWaitError);
    await stopped.app.stopWaiting(ctx, "c1");
    accept(stopped);
    expect(await stopped.app.getChange(ctx, "c1")).toBeUndefined();
    expect(await stopped.app.listWaiting(ctx)).toEqual([]);
    await expect(stopped.app.apply(ctx, "c1", 2)).rejects.toThrow(/expired/);

    const late = ready();
    await late.plan(toNew, said);
    await expect(late.app.apply(ctx, "c1", 1)).rejects.toBeInstanceOf(ForwardingWaitError);
    late.clock.now += FORWARDING_WAIT_MS + 1;
    expect(await late.app.listWaiting(ctx)).toMatchObject([{ id: "c1", expired: true }]);
  });
});

describe("holdsAddress", () => {
  it("finds the whole address only, in any case and ordinary punctuation", () => {
    for (const text of [BOOKS, "Books@Else.Example.", `to <mailto:${BOOKS}>, please`, `"${BOOKS}"`, `'${BOOKS}'`, `(${BOOKS})`]) expect(holdsAddress(text, BOOKS), text).toBe(true);
    for (const text of ["", `x.${BOOKS}`, `x+${BOOKS}`, `o'${BOOKS}`, `é${BOOKS}`, `${BOOKS}.uk`, `${BOOKS}-x`, "booksXelse.example"]) expect(holdsAddress(text, BOOKS), text).toBe(false);
    expect(holdsAddress("books@elseXexample", BOOKS)).toBe(false);
  });
});
