import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const rule = {
  name: "Shop news through the family group",
  criteria: { from: ["family@example.org"], header: { name: "X-Original-From", value: "news@shop.example" } },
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
    t.viaGroup("Shop <news@shop.example>", "Sale");
    t.viaGroup("Aunt <aunt@example.net>", "Photos");
    const change = await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: true });
    expect(change.enforcement).toBe("sifter");
    expect(change.filters).toEqual([]);
    expect(change.preview.total).toBe(1);
    expect(change.preview.rows.map((r) => r.subject)).toEqual(["Sale"]);
  });

  it("applies it to the inbox and records it without creating a filter", async () => {
    const t = setup();
    const sale = t.viaGroup("news@shop.example", "Sale");
    const photos = t.viaGroup("aunt@example.net", "Photos");
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: true });
    const applied = await t.app.apply(ctx, "c1", 1);
    expect(applied.result?.processed).toBe(1);
    expect(t.mail.filters.size).toBe(0);
    expect((await t.rules.getRule(ctx.account, "c1"))?.enforcement).toBe("sifter");
    expect((await t.mail.getMessage(sale)).labelIds).not.toContain("INBOX");
    expect((await t.mail.getMessage(photos)).labelIds).toContain("INBOX");
  });

  it("acts on a new inbox message that matches, once, and leaves others alone", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const sale = t.viaGroup("news@shop.example", "Sale");
    const photos = t.viaGroup("aunt@example.net", "Photos");
    expect(await t.app.enforceRules(ctx, sale)).toEqual(["c1"]);
    expect((await t.mail.getMessage(sale)).labelIds).not.toContain("INBOX");
    expect(await t.app.enforceRules(ctx, sale)).toEqual([]);
    expect(await t.app.enforceRules(ctx, photos)).toEqual([]);
    expect((await t.mail.getMessage(photos)).labelIds).toContain("INBOX");
  });

  it("refuses a header rule with criteria it can't check from headers, or with nothing but the header", async () => {
    const t = setup();
    await expect(t.app.planRule(ctx, { ...rule, criteria: { ...rule.criteria, subjectWords: "sale" } }, { changeId: "c1", processInbox: false })).rejects.toThrow(PlanError);
    await expect(t.app.planRule(ctx, { ...rule, criteria: { header: { name: "X-Campaign", value: "spring" } } }, { changeId: "c2", processInbox: false })).rejects.toThrow(PlanError);
  });

  it("a revision that drops the header goes back to a Gmail filter", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    const revised = await t.app.revise(ctx, "c1", { ...rule, criteria: { from: ["news@shop.example"] } });
    expect(revised.enforcement).toBe("gmail");
    expect(revised.filters).toHaveLength(1);
  });

  it("plans the group address together with the original sender, with the message that came through the group as evidence", async () => {
    const t = setup();
    const evidence = t.mail.addMessage({
      headers: {
        From: "'Shop News' via Family <family@example.org>",
        To: "family@example.org",
        "X-Original-From": "Shop News <news@shop.example>",
        Subject: "Sale",
      },
      labelIds: ["INBOX"],
    });
    const change = await t.app.planRule({ ...ctx, ownerAddresses: [...ctx.ownerAddresses, "family@example.org"] }, rule, { changeId: "c1", messageId: evidence, processInbox: false });
    expect(change.enforcement).toBe("sifter");
    // Matching the forgeable original sender alone is still refused.
    await expect(
      t.app.planRule(ctx, { ...rule, criteria: { from: ["news@shop.example"] } }, { changeId: "c2", messageId: evidence, processInbox: false }),
    ).rejects.toThrow(PlanError);
  });

  it("refuses never-spam and a group for a rule Sifter checks itself", async () => {
    const t = setup();
    await expect(t.app.planRule(ctx, { ...rule, actions: { neverSpam: true } }, { changeId: "c1", processInbox: false })).rejects.toThrow(/spam/);
    await expect(t.app.planRule(ctx, { ...rule, group: "Auto-archive" }, { changeId: "c2", processInbox: false })).rejects.toThrow(/group/);
  });

  it("says when the preview's count stopped at the newest messages it checked", async () => {
    const t = setup();
    for (let i = 0; i < 201; i++) t.viaGroup("news@shop.example", `Sale ${i}`);
    const change = await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    expect(change.preview.total).toBe(200);
    expect(change.preview.checkedNewest).toBe(200);
  });
});

