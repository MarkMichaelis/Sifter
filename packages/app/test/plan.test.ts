import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import {
  ChangeNotPendingError,
  InMemoryChangeStore,
  PlanError,
  createApp,
  type CallerContext,
} from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  for (let i = 1; i <= 25; i++) {
    mail.addMessage({
      headers: {
        From: "Acme Billing <billing@acme.example>",
        To: "user@example.com",
        Subject: `Invoice ${i} is ready`,
        "List-Id": "Acme Billing <billing.acme.example>",
        Date: "Mon, 1 Dec 2026 09:00:00 +0000",
      },
      snippet: `Your invoice number ${i} for December is attached as a PDF.`,
      labelIds: i % 2 ? ["INBOX", "UNREAD"] : [],
    });
  }
  mail.addMessage({ headers: { From: "Other <x@other.example>", Subject: "Hello" } });
  let now = Date.UTC(2026, 11, 1);
  const store = new InMemoryChangeStore();
  const app = createApp({ mail, changes: store, now: () => now });
  return { mail, app, store, advance: (ms: number) => (now += ms) };
}

const receipts = {
  name: "Acme billing",
  criteria: { listId: ["billing.acme.example"] },
  actions: { addLabels: ["Receipts"], skipInbox: true },
};

describe("planRule", () => {
  it("previews the match count, three samples and the 20 most recent rows, without touching Gmail", async () => {
    const { app, mail } = setup();
    const change = await app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    expect(change.status).toBe("pending");
    expect(change.preview.total).toBe(25);
    expect(change.preview.samples).toEqual(["Invoice 25 is ready", "Invoice 24 is ready", "Invoice 23 is ready"]);
    expect(change.preview.rows).toHaveLength(20);
    expect(change.preview.rows[0]).toMatchObject({
      sender: "billing@acme.example",
      to: "user@example.com",
      subject: "Invoice 25 is ready",
      listId: "billing.acme.example",
      location: "inbox",
      unread: true,
    });
    expect(change.preview.query).toBe("list:billing.acme.example");
    expect(change.processInbox).toBe(true);
    expect(change.enforcement).toBe("gmail");
    expect(mail.filters.size).toBe(0);
  });

  it("plans one filter per label, since a Gmail filter adds only one", async () => {
    const { app } = setup();
    const change = await app.planRule(
      ctx,
      { ...receipts, actions: { addLabels: ["Receipts", "Acme"], skipInbox: true } },
      { changeId: "cmd-1", processInbox: false },
    );
    expect(change.filters).toEqual([
      { criteria: { listId: ["billing.acme.example"] }, actions: { addLabels: ["Receipts"], skipInbox: true } },
      { criteria: { listId: ["billing.acme.example"] }, actions: { addLabels: ["Acme"], skipInbox: true } },
    ]);
  });

  it("returns the same change when the same command is planned again", async () => {
    const { app } = setup();
    const first = await app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    const again = await app.planRule(ctx, { ...receipts, name: "Other" }, { changeId: "cmd-1", processInbox: false });
    expect(again).toEqual(first);
  });

  it("shows a snippet around the matched words and a column for each other criterion used", async () => {
    const { app } = setup();
    const change = await app.planRule(
      ctx,
      { name: "PDF invoices", criteria: { from: ["billing@acme.example"], hasWords: "PDF", to: ["user@example.com"] }, actions: { skipInbox: true } },
      { changeId: "cmd-2", processInbox: false },
    );
    expect(change.preview.rows[0]?.snippet).toContain("**PDF**");
    expect(change.preview.columns).toEqual(["to"]);
  });

  it("refuses a plain 'from: me' filter", async () => {
    const { app } = setup();
    await expect(
      app.planRule(ctx, { name: "Me", criteria: { from: ["User@Example.com"] }, actions: { skipInbox: true } }, { changeId: "c", processInbox: false }),
    ).rejects.toThrow(PlanError);
    // With a distinctive term it's fine.
    await expect(
      app.planRule(
        ctx,
        { name: "Me", criteria: { from: ["user@example.com"], hasWords: "Acme Weekly" }, actions: { skipInbox: true } },
        { changeId: "c2", processInbox: false },
      ),
    ).resolves.toBeTruthy();
  });

  it("refuses a whole sender domain without DKIM evidence from a message, and allows it with evidence", async () => {
    const { app, mail } = setup();
    const domainRule = { name: "Acme", criteria: { from: ["@acme.example"] }, actions: { skipInbox: true } };
    await expect(app.planRule(ctx, domainRule, { changeId: "c", processInbox: false })).rejects.toThrow(/DKIM/);
    const signed = mail.addMessage({
      headers: {
        From: "billing@acme.example",
        "Authentication-Results": "mx.example.com; dkim=pass header.i=@acme.example",
      },
    });
    const change = await app.planRule(ctx, domainRule, { changeId: "c3", messageId: signed, processInbox: false });
    expect(change.preview.total).toBeGreaterThan(0);
    // A shared mailbox domain is never widened to, even when signed.
    const gmail = mail.addMessage({
      headers: { From: "someone@gmail.com", "Authentication-Results": "mx.example.com; dkim=pass header.i=@gmail.com" },
    });
    await expect(
      app.planRule(ctx, { ...domainRule, criteria: { from: ["@gmail.com"] } }, { changeId: "c4", messageId: gmail, processInbox: false }),
    ).rejects.toThrow(PlanError);
  });

  it("never matches only the original sender of mail that came through a group", async () => {
    const { app, mail } = setup();
    const viaGroup = mail.addMessage({
      headers: {
        From: "'Acme News' via Family <family@example.com>",
        To: "family@example.com",
        "X-Original-From": "Acme News <news@acme.example>",
        "List-Id": "<family.example.com>",
      },
    });
    const ownerCtx = { ...ctx, ownerAddresses: ["user@example.com", "family@example.com"] };
    await expect(
      app.planRule(
        ownerCtx,
        { name: "Acme", criteria: { from: ["news@acme.example"] }, actions: { skipInbox: true } },
        { changeId: "c", messageId: viaGroup, processInbox: false },
      ),
    ).rejects.toThrow(/group/);
  });

  it("refuses a rule whose filter would be over Gmail's size limit", async () => {
    const { app } = setup();
    const from = Array.from({ length: 80 }, (_, i) => `sender-number-${i}@example.org`);
    await expect(
      app.planRule(ctx, { name: "Big", criteria: { from }, actions: { skipInbox: true } }, { changeId: "c", processInbox: false }),
    ).rejects.toThrow(/too long/);
  });
});

describe("revise", () => {
  it("re-plans a pending change under the same ID with a new version", async () => {
    const { app } = setup();
    const first = await app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    const revised = await app.revise(ctx, "cmd-1", { ...receipts, actions: { addLabels: ["Bills"] } });
    expect(revised.id).toBe("cmd-1");
    expect(revised.version).toBe(first.version + 1);
    expect(revised.rule.actions).toEqual({ addLabels: ["Bills"] });
    expect(revised.processInbox).toBe(true);
  });

  it("refuses an unknown or expired change", async () => {
    const { app, advance } = setup();
    await expect(app.revise(ctx, "nope", receipts)).rejects.toThrow(ChangeNotPendingError);
    await app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    advance(7 * DAY + 1);
    await expect(app.revise(ctx, "cmd-1", receipts)).rejects.toThrow(ChangeNotPendingError);
  });

  it("keeps each account's changes apart", async () => {
    const { app } = setup();
    await app.planRule(ctx, receipts, { changeId: "cmd-1", processInbox: true });
    await expect(app.revise({ ...ctx, account: "other@example.net" }, "cmd-1", receipts)).rejects.toThrow(ChangeNotPendingError);
  });
});
