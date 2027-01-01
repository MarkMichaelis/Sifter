import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
// Gmail's search might not read an apostrophe as text, so Sifter checks this header itself (decision 113).
const rule = {
  name: "Shop news through the family group",
  criteria: { from: ["family@example.org"], header: { name: "X-Original-From", value: "o'news@shop.example" } },
  actions: { skipInbox: true, addLabels: ["Shop"] },
};

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  const viaGroup = (original: string, subject: string) =>
    mail.addMessage({ headers: { From: "Family <family@example.org>", To: "family@example.org", "X-Original-From": original, Subject: subject }, labelIds: ["INBOX", "UNREAD"] });
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes, rules, now: () => Date.UTC(2026, 11, 1) });
  return { mail, rules, app, viaGroup };
}

describe("rules Sifter enforces itself", () => {
  it("plans a header rule with no Gmail filter, previewing only the mail the header picks out", async () => {
    const t = setup();
    t.viaGroup("Shop <o'news@shop.example>", "Sale");
    t.viaGroup("Aunt <aunt@example.net>", "Photos");
    const change = await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: true });
    expect(change.enforcement).toBe("sifter");
    expect(change.filters).toEqual([]);
    expect(change.preview.total).toBe(1);
    expect(change.preview.rows.map((r) => r.subject)).toEqual(["Sale"]);
  });

  it("previews deleted mail the header picks out too, and leaves it alone on apply (#202)", async () => {
    const t = setup();
    const sale = t.viaGroup("o'news@shop.example", "Sale");
    await t.mail.trash([sale]);
    const change = await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: true });
    expect(change.preview.rows.map((r) => [r.subject, r.location])).toEqual([["Sale", "trash"]]);
    expect((await t.app.apply(ctx, "c1", 1)).result?.processed).toBe(0);
  });

  it("applies it to the inbox and records it without creating a filter", async () => {
    const t = setup();
    const sale = t.viaGroup("o'news@shop.example", "Sale");
    const photos = t.viaGroup("aunt@example.net", "Photos");
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: true });
    const applied = await t.app.apply(ctx, "c1", 1);
    expect(applied.result?.processed).toBe(1);
    expect(t.mail.filters.size).toBe(0);
    expect((await t.rules.getRule(ctx.account, "c1"))?.enforcement).toBe("sifter");
    expect((await t.mail.getMessage(sale)).labelIds).not.toContain("INBOX");
    expect((await t.mail.getMessage(photos)).labelIds).toContain("INBOX");
  });

  it("keeps a rule stored before Gmail filters matched headers as it is: run, deleted and brought back (#33)", async () => {
    const t = setup();
    const plain = { from: ["family@example.org"], header: { name: "X-Original-From", value: "news@shop.example" } };
    await t.rules.putRule(ctx.account, { id: "old", name: "Old", criteria: plain, actions: { star: true }, enforcement: "sifter", filterIds: [], adoptedFilterIds: [], changeId: "old" });
    expect(await t.app.enforceRules(ctx, t.viaGroup("Shop <news@shop.example>", "Sale"))).toEqual(["old"]);
    expect(await t.app.enforceRules(ctx, t.viaGroup("more-news@shop.example", "Other"))).toEqual([]);
    expect(await t.app.planDelete(ctx, "old", { changeId: "d1" })).toMatchObject({ enforcement: "sifter", filters: [], preview: { total: 1 } });
    await t.app.apply(ctx, "d1", 1);
    await t.app.undo(ctx, "d1");
    expect((await t.rules.getRule(ctx.account, "old"))?.enforcement).toBe("sifter");
    expect(t.mail.filters.size).toBe(0);
  });

  it("acts on a new inbox message that matches, once, and leaves others alone", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const sale = t.viaGroup("o'news@shop.example", "Sale");
    const photos = t.viaGroup("aunt@example.net", "Photos");
    expect(await t.app.enforceRules(ctx, sale)).toEqual(["c1"]);
    expect((await t.mail.getMessage(sale)).labelIds).not.toContain("INBOX");
    expect(await t.app.enforceRules(ctx, sale)).toEqual([]);
    expect(await t.app.enforceRules(ctx, photos)).toEqual([]);
    expect((await t.mail.getMessage(photos)).labelIds).toContain("INBOX");
  });

  it("refuses a header rule with criteria it can't check from headers, or with nothing but the header", async () => {
    const t = setup();
    await expect(t.app.planRule(ctx, { ...rule, criteria: { ...rule.criteria, hasWords: "sale" } }, { changeId: "c1", processInbox: false })).rejects.toThrow(PlanError);
    await expect(t.app.planRule(ctx, { ...rule, criteria: { header: { name: "X-Campaign", value: "spring*" } } }, { changeId: "c2", processInbox: false })).rejects.toThrow(PlanError);
  });

  it("a revision that drops the header goes back to a Gmail filter", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    const revised = await t.app.revise(ctx, "c1", { ...rule, criteria: { from: ["o'news@shop.example"] } });
    expect(revised.enforcement).toBe("gmail");
    expect(revised.filters).toHaveLength(1);
  });

  it("plans the group address together with the original sender, with the message that came through the group as evidence", async () => {
    const t = setup();
    const evidence = t.mail.addMessage({
      headers: {
        From: "'Shop News' via Family <family@example.org>",
        To: "family@example.org",
        "X-Original-From": "Shop News <o'news@shop.example>",
        Subject: "Sale",
      },
      labelIds: ["INBOX"],
    });
    const change = await t.app.planRule({ ...ctx, ownerAddresses: [...ctx.ownerAddresses, "family@example.org"] }, rule, { changeId: "c1", messageId: evidence, processInbox: false });
    expect(change.enforcement).toBe("sifter");
    // Matching the forgeable original sender alone is still refused.
    await expect(
      t.app.planRule(ctx, { ...rule, criteria: { from: ["o'news@shop.example"] } }, { changeId: "c2", messageId: evidence, processInbox: false }),
    ).rejects.toThrow(PlanError);
  });

  it("refuses never-spam and a group for a rule Sifter checks itself", async () => {
    const t = setup();
    await expect(t.app.planRule(ctx, { ...rule, actions: { neverSpam: true } }, { changeId: "c1", processInbox: false })).rejects.toThrow(/spam/);
    await expect(t.app.planRule(ctx, { ...rule, group: "Auto-archive" }, { changeId: "c2", processInbox: false })).rejects.toThrow(/group/);
  });

  it("says when the preview's count stopped at the newest messages it checked", async () => {
    const t = setup();
    for (let i = 0; i < 201; i++) t.viaGroup("o'news@shop.example", `Sale ${i}`);
    const change = await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    expect(change.preview.total).toBe(200);
    expect(change.preview.checkedNewest).toBe(200);
  });

  it("doesn't let your own From be narrowed by a recipient header", async () => {
    const t = setup();
    for (const name of ["To", "Cc"]) {
      await expect(
        t.app.planRule(ctx, { ...rule, criteria: { from: ["user@example.com"], header: { name, value: "friend@x.example" } } }, { changeId: `c-${name}`, processInbox: false }),
      ).rejects.toThrow(/your own address/);
    }
  });

  it("refuses the original sender's domain alone for mail that came through a group", async () => {
    const t = setup();
    const evidence = t.mail.addMessage({
      headers: {
        From: "'Shop' via Family <family@example.org>",
        To: "family@example.org",
        "X-Original-From": "o'news@shop.example",
        Subject: "Sale",
        "Authentication-Results": "mx.google.com; dkim=pass header.i=@shop.example header.s=s1 header.b=abc",
      },
      labelIds: ["INBOX"],
    });
    await expect(
      t.app.planRule(ctx, { ...rule, criteria: { to: ["user@example.com"], header: { name: "X-Original-From", value: "@shop.example" } } }, { changeId: "c1", messageId: evidence, processInbox: false }),
    ).rejects.toThrow(/came through the group/);
  });

  it("asks for a whole domain to be written with @, since Sifter matches it only that way", async () => {
    const t = setup();
    await expect(t.app.planRule(ctx, { ...rule, criteria: { ...rule.criteria, to: ["example.org"] } }, { changeId: "c1", processInbox: false })).rejects.toThrow(/@example\.org/);
  });

  it("goes on to the other rules when one fails on a message, and reports the failure after", async () => {
    // (The failing call here is the first rule's label; the star still goes on.)
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await t.app.planRule(ctx, { ...rule, name: "Star it", actions: { star: true } }, { changeId: "c2", processInbox: false });
    await t.app.apply(ctx, "c2", 1);
    const sale = t.viaGroup("o'news@shop.example", "Sale");
    const real = t.mail.applyActions.bind(t.mail);
    let first = true;
    t.mail.applyActions = async (ids, actions) => {
      if (first) {
        first = false;
        throw new Error("boom");
      }
      return real(ids, actions);
    };
    await expect(t.app.enforceRules(ctx, sale)).rejects.toThrow("boom");
    expect((await t.mail.getMessage(sale)).labelIds).toContain("STARRED");
  });

  it("narrows your own From by a sender header only for the group a message came through, and only by the original-sender headers", async () => {
    const t = setup();
    for (const name of ["Reply-To", "Mail-Followup-To", "Errors-To", "X-Original-From"]) {
      await expect(
        t.app.planRule(ctx, { ...rule, criteria: { from: ["user@example.com"], header: { name, value: "list@lists.example" } } }, { changeId: `c-${name}`, processInbox: false }),
      ).rejects.toThrow(/your own address/);
    }
  });

  it("reads a header value in angle brackets as the address inside", async () => {
    const t = setup();
    const evidence = t.mail.addMessage({
      headers: { From: "'Shop' via Family <family@example.org>", To: "family@example.org", "X-Original-From": "o'news@shop.example", Subject: "Sale" },
      labelIds: ["INBOX"],
    });
    await expect(
      t.app.planRule(ctx, { ...rule, criteria: { to: ["user@example.com"], header: { name: "Resent-Reply-To", value: "<o'news@shop.example>" } } }, { changeId: "c1", messageId: evidence, processInbox: false }),
    ).rejects.toThrow(/came through the group/);
  });

  it("takes a message out of the inbox only after every matching rule's other actions worked, so a retry finishes them", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    await t.app.planRule(ctx, { ...rule, name: "Star it", actions: { star: true } }, { changeId: "c2", processInbox: false });
    await t.app.apply(ctx, "c2", 1);
    const sale = t.viaGroup("o'news@shop.example", "Sale");
    const real = t.mail.applyActions.bind(t.mail);
    let failStar = true;
    t.mail.applyActions = async (ids, actions) => {
      if (actions.star && failStar) {
        failStar = false;
        throw Object.assign(new Error("busy"), { status: 429 });
      }
      return real(ids, actions);
    };
    await expect(t.app.enforceRules(ctx, sale)).rejects.toThrow("busy");
    expect((await t.mail.getMessage(sale)).labelIds).toContain("INBOX");
    expect((await t.app.enforceRules(ctx, sale)).sort()).toEqual(["c1", "c2"]);
    const labels = (await t.mail.getMessage(sale)).labelIds;
    expect(labels).toContain("STARRED");
    expect(labels).not.toContain("INBOX");
  });

  it("trashes in a single call when a rule both archives and trashes, so a retry after a failure still trashes", async () => {
    const t = setup();
    await t.app.planRule(ctx, { ...rule, actions: { skipInbox: true, trash: true } }, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const sale = t.viaGroup("o'news@shop.example", "Sale");
    const calls: unknown[] = [];
    const real = t.mail.applyActions.bind(t.mail);
    t.mail.applyActions = async (ids, actions) => {
      calls.push(actions);
      return real(ids, actions);
    };
    await t.app.enforceRules(ctx, sale);
    expect(calls).toEqual([{ trash: true }]);
  });

  it("narrows your own From only by the original sender of the message it came through", async () => {
    const t = setup();
    const evidence = t.mail.addMessage({
      headers: { From: "'Shop' via Family <family@example.org>", To: "family@example.org", "X-Original-From": "o'news@shop.example", Subject: "Sale" },
      labelIds: ["INBOX"],
    });
    const viaCtx = { ...ctx, ownerAddresses: [...ctx.ownerAddresses, "family@example.org"] };
    await expect(
      t.app.planRule(viaCtx, { ...rule, criteria: { from: ["family@example.org"], header: { name: "X-Original-From", value: "someone@else.example" } } }, { changeId: "c1", messageId: evidence, processInbox: false }),
    ).rejects.toThrow(/your own address/);
  });

  it("matches a bracketed header value as the address inside, display name or not", async () => {
    const t = setup();
    await t.app.planRule(ctx, { ...rule, criteria: { from: ["family@example.org"], header: { name: "X-Original-From", value: "<o'news@shop.example>" } } }, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const sale = t.viaGroup("Shop <o'news@shop.example>", "Sale");
    expect(await t.app.enforceRules(ctx, sale)).toEqual(["c1"]);
  });
});

