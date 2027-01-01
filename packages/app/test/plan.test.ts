import { describe, expect, it } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import {
  ChangeNotPendingError,
  InMemoryChangeStore,
  InMemoryRuleStore,
  PlanError,
  createApp,
  validateRuleInput,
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
  const app = createApp({ mail, changes: store, rules: new InMemoryRuleStore(), now: () => now });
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

  it("counts and marks deleted mail still in Trash, but not Spam or Sifter's own trashed mail (#202)", async () => {
    const { app, mail } = setup();
    const headers = { From: "Shop <news@shop.example>", To: "user@example.com", Subject: "Sale" };
    mail.addMessage({ headers, labelIds: ["INBOX"], internalDate: 1 });
    // Trash wins over any other label the message still has.
    const trashed = mail.addMessage({ headers: { ...headers, Subject: "Deleted sale" }, labelIds: ["TRASH", "INBOX"], internalDate: 2 });
    mail.addMessage({ headers, labelIds: ["TRASH", mail.labelId("_sift/commands")], internalDate: 3 });
    mail.addMessage({ headers, labelIds: ["SPAM"], internalDate: 4 });
    const change = await app.planRule(ctx, { name: "Shop", criteria: { from: ["news@shop.example"] }, actions: { skipInbox: true } }, { changeId: "cmd-t", processInbox: false });
    expect(change.preview.total).toBe(2);
    expect(change.preview.rows.map((r) => [r.subject, r.location])).toEqual([["Deleted sale", "trash"], ["Sale", "inbox"]]);
    // The filter itself is unchanged.
    expect(change.preview.query).toBe("from:(news@shop.example)");
    expect((await mail.getMessage(trashed)).labelIds).toContain("TRASH");
  });

  it("applying to the inbox leaves deleted mail as it is (#202)", async () => {
    const { app, mail } = setup();
    const headers = { From: "Shop <news@shop.example>", To: "user@example.com", Subject: "Sale" };
    const live = mail.addMessage({ headers, labelIds: ["INBOX"] });
    const trashed = mail.addMessage({ headers, labelIds: ["TRASH", "UNREAD"] });
    await app.planRule(ctx, { name: "Shop", criteria: { from: ["news@shop.example"] }, actions: { skipInbox: true, markRead: true, addLabels: ["Shop"] } }, { changeId: "cmd-t", processInbox: true });
    const applied = await app.apply(ctx, "cmd-t", 1);
    expect(applied.result?.processed).toBe(1);
    expect((await mail.getMessage(live)).labelIds).not.toContain("INBOX");
    expect((await mail.getMessage(trashed)).labelIds).toEqual(["TRASH", "UNREAD"]);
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
    // Every row already shows To, so the to criterion gets no second column.
    expect(change.preview.columns).toEqual([]);
  });

  it("finds the rule's words in each message's body too, counts them and keeps the excerpts (#158)", async () => {
    const { app, mail } = setup();
    mail.addMessage({
      headers: { From: "Bank <news@bank.example>", To: "user@example.com", Subject: "Holiday Reminder" },
      snippet: "Holiday Reminder",
      text: "Branches observe these holidays. Online banking is open every holiday.",
    });
    const change = await app.planRule(
      ctx,
      { name: "Bank holidays", criteria: { from: ["news@bank.example"], hasWords: "holiday" }, actions: { skipInbox: true } },
      { changeId: "cmd-h", processInbox: false },
    );
    const found = change.preview.rows[0]!.found!;
    expect(found.count).toBe(3);
    expect(found.subject).toEqual([{ text: "Holiday", hit: true }, { text: " Reminder", hit: false }]);
    expect(found.excerpts[0]!.filter((s) => s.hit).map((s) => s.text)).toEqual(["holidays", "holiday"]);
    expect(change.preview.rows[0]!.snippet).toContain("**holidays**");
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

  it("never matches a shared mailbox domain whole, even when it is your own", () => {
    const gmailOwner = { ...ctx, ownerAddresses: ["someone@gmail.com"] };
    expect(() =>
      validateRuleInput({ name: "G", criteria: { from: ["@gmail.com"], hasWords: "Acme" }, actions: { skipInbox: true } }, gmailOwner),
    ).toThrow(/shared/);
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

  it("doesn't let search operators or a sender header stand in for a content term", async () => {
    const { app } = setup();
    const fromMe = (criteria: object) =>
      app.planRule(ctx, { name: "Me", criteria: { from: ["user@example.com"], ...criteria }, actions: { skipInbox: true } }, { changeId: "c", processInbox: false });
    await expect(fromMe({ hasWords: "from:user@example.com" })).rejects.toThrow(PlanError);
    await expect(fromMe({ hasWords: "(-list:x.example)" })).rejects.toThrow(PlanError);
    await expect(fromMe({ header: { name: "From", value: "user@example.com" } })).rejects.toThrow(PlanError);
    // Operators are refused in every free-text field, not only for 'from: me'.
    await expect(
      app.planRule(ctx, { name: "S", criteria: { listId: ["billing.acme.example"], doesNotHave: "label:Receipts" }, actions: { skipInbox: true } }, { changeId: "d", processInbox: false }),
    ).rejects.toThrow(/search operator/);
    // An ordinary "Re:" in a subject is not an operator.
    expect(
      validateRuleInput({ name: "S", criteria: { listId: ["billing.acme.example"], subjectWords: "Re: invoice" }, actions: { skipInbox: true } }, ctx)
        .criteria.subjectWords,
    ).toBe("Re: invoice");
  });

  it("accepts only plain addresses and domains as senders", () => {
    const check = (from: string) => () =>
      validateRuleInput({ name: "S", criteria: { from: [from] }, actions: { skipInbox: true } }, ctx);
    for (const bad of ["<user@example.com>", "'user@example.com'", "user@example.com,", "a@b.example,user@example.com", "user@", "*@example.com", "from:user@example.com"]) {
      expect(check(bad), bad).toThrow(PlanError);
    }
    expect(() =>
      validateRuleInput({ name: "S", criteria: { header: { name: "Sender", value: "<user@example.com>" } }, actions: { skipInbox: true } }, ctx),
    ).toThrow(PlanError);
    expect(check("billing@acme.example")()).toBeTruthy();
  });

  it("doesn't count an empty, negated or recipient term as narrowing a rule on your own address", () => {
    const fromMe = (criteria: object) => () =>
      validateRuleInput({ name: "Me", criteria: { from: ["user@example.com"], ...criteria }, actions: { skipInbox: true } }, ctx);
    for (const criteria of [
      { hasWords: "*" },
      { hasWords: "." },
      { hasWords: '""' },
      { hasWords: "()" },
      { hasWords: "OR" },
      { hasWords: "NOT zzz" },
      { hasWords: "+-zzz" },
      { hasWords: "a,-zzz" },
      { hasWords: "a|-zzz" },
      { header: { name: "DKIM-Signature", value: "v=1" } },
      { header: { name: "Received-SPF", value: "pass" } },
      { header: { name: "X-Received", value: "by" } },
      { header: { name: "Subject", value: "*" } },
      { header: { name: "X-Mailer", value: "*" } },
      { hasWords: '-"zzqq"' },
      { subjectWords: 'ab OR -"zz"' },
      { hasWords: '"ab" -"cd"' },
      { hasWords: "-+zzz" },
      { hasWords: "-_zzz" },
      { hasWords: "user@example.com" },
      { hasWords: '"example.com"' },
      { header: { name: "X-OriginatorOrg", value: "example.com" } },
      { hasWords: "-zzzqqq" },
      { subjectWords: "(-zzzqqq)" },
      { hasWords: "a OR -a" },
      { header: { name: "To", value: "user@example.com" } },
      { header: { name: "Received", value: "mx.example.com" } },
      { listId: ["*"] },
    ]) {
      expect(fromMe(criteria), JSON.stringify(criteria)).toThrow(PlanError);
    }
    // A negated word inside a quoted phrase is just a word, and a newsletter header is content.
    expect(fromMe({ hasWords: '"Acme -Weekly"' })()).toBeTruthy();
    expect(fromMe({ header: { name: "X-Newsletter", value: "acme-weekly" } })()).toBeTruthy();
    expect(fromMe({ header: { name: "List-ID", value: "weekly.acme.example" } })()).toBeTruthy();
  });

  it("refuses any search operator in free text, however it is joined on", () => {
    const words = (hasWords: string) => () =>
      validateRuleInput({ name: "S", criteria: { listId: ["billing.acme.example"], hasWords }, actions: { skipInbox: true } }, ctx);
    for (const bad of ["header:from:user", "news +from:user@example.com", "news,from:me", "x OR replyto:a", "subject :x"]) {
      expect(words(bad), bad).toThrow(/search operator/);
    }
    expect(words('"from:user" news')()).toBeTruthy();
    expect(words("Order:1234")).toThrow(/double quotes/);
    expect(words('foo:"bar"')).toThrow(/search operator/);
    expect(words("Meeting at 10:30")()).toBeTruthy();
  });

  it("holds recipient fields, file names and header values to the same rules", () => {
    const rule = (criteria: object) => () =>
      validateRuleInput({ name: "S", criteria: { listId: ["billing.acme.example"], ...criteria }, actions: { skipInbox: true } }, ctx);
    expect(rule({ to: ["x,from:first.last@corp.example"] })).toThrow(PlanError);
    expect(rule({ cc: ["<a@b.example>"] })).toThrow(PlanError);
    expect(rule({ deliveredTo: ["a@b.example,from:me"] })).toThrow(PlanError);
    expect(rule({ filename: "x,from:me" })).toThrow(PlanError);
    expect(rule({ header: { name: "X-Campaign", value: "a,from:me" } })).toThrow(PlanError);
    expect(rule({ to: ["o'brien@shop.example"], filename: "invoice.pdf" })()).toBeTruthy();
    expect(rule({ filename: "March invoice.pdf" })()).toBeTruthy();
    for (const filename of ["invoice from:me", "invoice from :me", "a b,c.pdf"]) expect(rule({ filename }), filename).toThrow(PlanError);
  });

  it("allows ordinary subjects, apostrophes, joined emoji and list IDs", () => {
    const ok = (criteria: object, from = ["billing@acme.example"]) =>
      validateRuleInput({ name: "S", criteria: { from, ...criteria }, actions: { skipInbox: true } }, ctx);
    expect(ok({ subjectWords: "Weekly digest - March" }).criteria.subjectWords).toBe("Weekly digest - March");
    expect(ok({ subjectWords: "Family \u{1F468}\u200D\u{1F469} news" })).toBeTruthy();
    expect(ok({}, ["o'brien@shop.example"])).toBeTruthy();
    expect(ok({ listId: ["acme-news"] })).toBeTruthy();
    expect(ok({ listId: ["news+daily.acme.example"] })).toBeTruthy();
  });

  it("refuses line breaks and control characters in free text", () => {
    expect(() =>
      validateRuleInput({ name: "S", criteria: { listId: ["billing.acme.example"], hasWords: "a\n\nReply yes" }, actions: { skipInbox: true } }, ctx),
    ).toThrow(PlanError);
  });

  it("treats a sender header holding your own address like 'from: me'", async () => {
    const { app } = setup();
    await expect(
      app.planRule(ctx, { name: "Me", criteria: { header: { name: "Reply-To", value: "user@example.com" } }, actions: { skipInbox: true } }, { changeId: "c", processInbox: false }),
    ).rejects.toThrow(/own address/);
  });

  it("widens to a domain only within what the evidence's DKIM signature covers", async () => {
    const { app, mail } = setup();
    const signed = mail.addMessage({
      headers: { From: "billing@mail.acme.example", "Authentication-Results": "mx.example.com; dkim=pass header.i=@mail.acme.example" },
    });
    const plan = (from: string, changeId: string) =>
      app.planRule(ctx, { name: "Acme", criteria: { from: [from] }, actions: { skipInbox: true } }, { changeId, messageId: signed, processInbox: false });
    await expect(plan("@mail.acme.example", "a")).resolves.toBeTruthy();
    await expect(plan("@news.mail.acme.example", "b")).resolves.toBeTruthy();
    // Not up to the parent or the top-level domain the signer sits under.
    await expect(plan("@acme.example", "c")).rejects.toThrow(/DKIM/);
    await expect(plan("@example", "d")).rejects.toThrow(PlanError);
    await expect(plan("me", "e")).rejects.toThrow(PlanError);
    // A public suffix or a sending platform is never matched whole, signed or not.
    for (const [domain, signer] of [
      ["co.uk", "co.uk"], ["sendgrid.net", "sendgrid.net"], ["amazonses.com", "amazonses.com"],
      // On the Public Suffix List only (a wildcard rule among them), and on the hand-kept list only.
      ["myshopify.com", "myshopify.com"], ["k12.ca.us", "k12.ca.us"], ["foo.kawasaki.jp", "foo.kawasaki.jp"], ["amazonaws.com", "amazonaws.com"],
    ]) {
      const msg = mail.addMessage({ headers: { From: `x@${domain}`, "Authentication-Results": `mx.example.com; dkim=pass header.d=${signer}` } });
      await expect(
        app.planRule(ctx, { name: "S", criteria: { from: [`@${domain}`] }, actions: { skipInbox: true } }, { changeId: `s-${domain}`, messageId: msg, processInbox: false }),
        domain,
      ).rejects.toThrow(/shared by many/);
    }
    // Any address header counts as a sender, not only the usual ones.
    await expect(
      app.planRule(ctx, { name: "S", criteria: { header: { name: "Errors-To", value: "@acme.example" } }, actions: { skipInbox: true } }, { changeId: "x", processInbox: false }),
    ).rejects.toThrow(/DKIM/);
    // A dotless signing domain covers nothing.
    const dotless = mail.addMessage({
      headers: { From: "x@acme.example", "Authentication-Results": "mx.example.com; dkim=pass header.d=example" },
    });
    await expect(
      app.planRule(ctx, { name: "Acme", criteria: { from: ["@acme.example"] }, actions: { skipInbox: true } }, { changeId: "f", messageId: dotless, processInbox: false }),
    ).rejects.toThrow(/DKIM/);
  });

  it("counts an unconfigured group the evidence came through as one of your addresses", async () => {
    const { app, mail } = setup();
    const viaGroup = mail.addMessage({
      headers: {
        From: "'Acme News' via Family <family@example.com>",
        To: "family@example.com",
        "X-Original-From": "Acme News <news@acme.example>",
        "List-Id": "<family.example.com>",
      },
    });
    await expect(
      app.planRule(ctx, { name: "Group", criteria: { from: ["family@example.com"] }, actions: { skipInbox: true } }, { changeId: "g", messageId: viaGroup, processInbox: false }),
    ).rejects.toThrow(/own address/);
  });

  it("never takes a group's own List-ID as the newsletter's", async () => {
    const { app, mail } = setup();
    const viaGroup = mail.addMessage({
      headers: {
        From: "'Acme News' via Family <family@example.com>",
        To: "family@example.com",
        "X-Original-From": "Acme News <news@acme.example>",
        "List-Id": "<family.example.com>",
      },
    });
    const plan = (criteria: object, changeId: string) =>
      app.planRule(ctx, { name: "Acme", criteria, actions: { skipInbox: true } }, { changeId, messageId: viaGroup, processInbox: false });
    await expect(plan({ listId: ["family.example.com"] }, "a")).rejects.toThrow(/group's own/);
    await expect(plan({ from: ["family@example.com"], listId: ["family.example.com"] }, "b")).rejects.toThrow(PlanError);
    await expect(plan({ from: ["news@acme.example"], listId: ["family.example.com"] }, "c")).rejects.toThrow(PlanError);
    await expect(plan({ from: ["family@example.com"], header: { name: "List-ID", value: "family.example.com" } }, "d")).rejects.toThrow(PlanError);
    await expect(plan({ from: ["family@example.com"], header: { name: "X-List", value: "family.example.com" } }, "e")).rejects.toThrow(PlanError);
    await expect(plan({ listId: ["family"] }, "f")).rejects.toThrow(/group's own/);
    await expect(plan({ listId: ["family.example"] }, "g")).rejects.toThrow(/group's own/);
    // An alternative that is your own address would match all of your group's mail.
    for (const hasWords of ["acme OR family@example.com", "acme OR example.com", '(acme) OR ("family.example.com")', "acme or family@example.com"]) {
      await expect(plan({ from: ["family@example.com"], hasWords }, `h-${hasWords}`), hasWords).rejects.toThrow(/your own address/);
    }
    // Only List-ID among the List- headers names the list; the rest are the same on every message a group sends.
    await expect(plan({ from: ["family@example.com"], header: { name: "List-Archive", value: "groups.google.com" } }, "i")).rejects.toThrow(PlanError);
    // A part of your own address is no narrower than the address.
    for (const hasWords of ["family", "acme OR family", "example", "family example com", "com"]) {
      await expect(plan({ from: ["family@example.com"], hasWords }, `p-${hasWords}`), hasWords).rejects.toThrow(PlanError);
    }
    for (const listId of ["com", "example"]) {
      await expect(plan({ from: ["family@example.com"], listId: [listId] }, `l-${listId}`), listId).rejects.toThrow(PlanError);
    }
    // A name that happens to contain a piece of your address still narrows, as long as every alternative does.
    for (const hasWords of ['"Family Handyman"', '"Acme.com Deals"', "Example Times", '"Mark\'s Deals"']) {
      const groupCtx = { ...ctx, ownerAddresses: ["user@example.com", "family@example.com"] };
      expect(validateRuleInput({ name: "N", criteria: { from: ["family@example.com"], hasWords }, actions: { skipInbox: true } }, groupCtx), hasWords).toBeTruthy();
    }
    await expect(plan({ from: ["family@example.com"], hasWords: '"acme" OR "family"' }, "n-or")).rejects.toThrow(PlanError);
    await expect(plan({ from: ["family@example.com"], header: { name: "X-BeenThere", value: "family" } }, "n-h")).rejects.toThrow(PlanError);
    // A header holding a bare domain or address names a sender, whatever it is called.
    await expect(
      plan({ header: { name: "X-Env-Sender", value: "@acme.example" } }, "n-env"),
    ).rejects.toThrow(/DKIM/);
    // A word that merely contains your domain is not your domain.
    expect(
      validateRuleInput({ name: "S", criteria: { listId: ["billing.acme.example"], hasWords: "notexample.com sale" }, actions: { skipInbox: true } }, ctx),
    ).toBeTruthy();
    // A list ID under your own domain is yours too.
    expect(() =>
      validateRuleInput({ name: "S", criteria: { listId: ["staff.example.com"] }, actions: { skipInbox: true } }, ctx),
    ).toThrow(/group's own/);
  });

  it("refuses a from list that includes a group message's original sender, unless the group narrows it", async () => {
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
    const plan = (criteria: object, changeId: string) =>
      app.planRule(ownerCtx, { name: "Acme", criteria, actions: { skipInbox: true } }, { changeId, messageId: viaGroup, processInbox: false });
    await expect(plan({ from: ["news@acme.example", "other@acme.example"] }, "a")).rejects.toThrow(/group/);
    await expect(plan({ from: ["news@acme.example"], to: ["somebody@else.example"] }, "b")).rejects.toThrow(/group/);
    await expect(plan({ from: ["news@acme.example"], to: ["family@example.com"] }, "c")).resolves.toBeTruthy();
  });

  it("skips a message deleted between search and read, and counts exactly when fewer than 20 match", async () => {
    const { app, mail } = setup();
    const search = mail.search.bind(mail);
    mail.search = async (criteria, options) => ({ ...(await search(criteria, options)), estimatedTotal: 3 });
    const get = mail.getMessage.bind(mail);
    let first = true;
    mail.getMessage = async (id, options) => {
      if (first) {
        first = false;
        throw new GmailApiError(404, "messages.get", "gone");
      }
      return get(id, options);
    };
    const change = await app.planRule(ctx, receipts, { changeId: "c", processInbox: false });
    expect(change.preview.rows).toHaveLength(19);
    // 20 found with more possible: Gmail's estimate is used, but never below what was found.
    expect(change.preview.total).toBe(20);
    const one = await app.planRule(
      ctx,
      { name: "Hello", criteria: { from: ["x@other.example"] }, actions: { skipInbox: true } },
      { changeId: "d", processInbox: false },
    );
    expect(one.preview.total).toBe(1);
  });

  it("treats an evidence message that no longer exists as no evidence", async () => {
    const { app } = setup();
    await expect(
      app.planRule(ctx, { name: "Acme", criteria: { from: ["@acme.example"] }, actions: { skipInbox: true } }, { changeId: "c", messageId: "gone", processInbox: false }),
    ).rejects.toThrow(/DKIM/);
  });

  it("refuses a rule whose filter would be over Gmail's size limit", async () => {
    const { app } = setup();
    const from = Array.from({ length: 80 }, (_, i) => `sender-number-${i}@example.org`);
    await expect(
      app.planRule(ctx, { name: "Big", criteria: { from }, actions: { skipInbox: true } }, { changeId: "c", processInbox: false }),
    ).rejects.toThrow(/too long/);
  });
});

describe("rule validation without false refusals", () => {
  const groupCtx: CallerContext = { ...ctx, ownerAddresses: ["user@example.com", "family@example.com"] };
  const rule = (criteria: object, c: CallerContext = ctx, actions: object = { skipInbox: true }) => () => validateRuleInput({ name: "R", criteria, actions }, c);

  it("doesn't take a dotted version or campaign number in a header for a sender domain", () => {
    for (const header of [{ name: "X-Mailer", value: "6.9.1" }, { name: "X-Campaign", value: "news-1.2" }]) {
      expect(rule({ from: ["billing@acme.example"], header })(), header.value).toBeTruthy();
    }
    expect(rule({ header: { name: "X-Env-Sender", value: "@acme.example" } })).toThrow(/DKIM/);
    // Anything with an @ is a sender value, whatever its top-level label, and an internationalised one may be in capitals.
    for (const value of ["@acme.XN--P1AI", "@acme.xn--p1ai"]) {
      expect(rule({ from: ["billing@acme.example"], header: { name: "X-Env-Sender", value } }), value).toThrow(/DKIM/);
    }
    for (const value of ["@1.2.3.4", "@acme.c0m"]) {
      expect(rule({ from: ["billing@acme.example"], header: { name: "X-Env-Sender", value } }), value).toThrow(/plain sender/);
    }
    expect(rule({ to: ["user@example.com"], header: { name: "X-Env-Sender", value: "@acme.Xn--p1ai" } })).toThrow(/DKIM/);
    expect(rule({ from: ["@acme.XN--P1AI"] })).toThrow(/DKIM/);
  });

  it("holds a header value that only looks like a sender once brackets, a wildcard or a trailing dot are taken off to the sender rules", () => {
    for (const value of ["*@acme.example", "acme.example.", "user@example.com.", "*.acme.example"]) {
      expect(rule({ from: ["billing@acme.example"], header: { name: "X-Env-Sender", value } }), value).toThrow(PlanError);
    }
    expect(rule({ from: ["billing@acme.example"], header: { name: "X-Env-Sender", value: "<acme.example>" } })).toThrow(/DKIM/);
  });

  it("reads only an uppercase OR or a | as an alternative, and keeps bracketed alternatives inside their brackets", () => {
    for (const hasWords of ["Family or Friends", "Handyman (tips OR family)", "(acme OR family) news", '"acme OR family"']) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx)(), hasWords).toBeTruthy();
    }
    for (const hasWords of ["acme OR family", "(acme OR family)", "acme | family", "news OR (acme OR family)", "(news (acme OR family)) OR family", "acme OR family)"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx), hasWords).toThrow(PlanError);
    }
  });

  it("doesn't count text Gmail might read as alternatives some other way", () => {
    for (const hasWords of ["acme OR, family", "acme,OR,family", "acme-OR-family", "acme OR. family", "acme (OR) family", "OR acme", "acme OR", "acme OR OR family", "family ()", "acme | | family"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx), hasWords).toThrow(/your own address/);
    }
    for (const hasWords of ["(acme | news) digest", 'acme OR "family news"', "Oregon ORDERS"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx)(), hasWords).toBeTruthy();
    }
  });

  it("holds subject words to the same alternatives rule, so they can't waive it for the other words", () => {
    for (const criteria of [{ subjectWords: "digest OR family" }, { subjectWords: "digest OR family", hasWords: "family OR example" }, { subjectWords: "(family) | news" }]) {
      expect(rule({ from: ["family@example.com"], ...criteria }, groupCtx), JSON.stringify(criteria)).toThrow(/your own address/);
    }
  });

  it("doesn't hold the words to your own address's pieces when a list ID, subject or newsletter header already narrows the rule", () => {
    for (const narrowing of [{ listId: ["news.acme.example"] }, { subjectWords: "Weekly digest" }]) {
      expect(rule({ from: ["family@example.com"], hasWords: "acme OR family", ...narrowing }, groupCtx)(), JSON.stringify(narrowing)).toBeTruthy();
    }
    expect(rule({ from: ["family@example.com"], hasWords: "acme OR family", subjectWords: "family" }, groupCtx)).toThrow(PlanError);
  });

  it("treats a recipient header naming your group as a recipient, as To does, not as a sender", () => {
    expect(rule({ from: ["billing@acme.example"], header: { name: "X-Original-To", value: "family@example.com" } }, groupCtx)()).toBeTruthy();
    expect(rule({ from: ["billing@acme.example"], to: ["family@example.com"] }, groupCtx)()).toBeTruthy();
    expect(rule({ from: ["billing@acme.example"], header: { name: "X-Original-To", value: "*@example.com" } }, groupCtx)).toThrow(PlanError);
    // A header Sifter checks itself still needs a sender, recipient or list for Sifter to find the mail to check.
    expect(rule({ header: { name: "X-Original-To", value: "fam'ily@example.com" } }, groupCtx)).toThrow(/needs a sender/);
    // Sifter matches a whole domain only as @domain, as in To.
    expect(rule({ from: ["billing@acme.example"], header: { name: "X-Original-To", value: "example.com" } }, groupCtx, { notify: true })).toThrow(/@example\.com/);
    // An own address in a recipient header is no narrower than your own address.
    expect(rule({ from: ["family@example.com"], header: { name: "X-Delivered-To", value: "family@example.com" } }, groupCtx)).toThrow(/your own address/);
  });

  it("reads look-alike and invisible characters as Gmail might fold them before the own-address checks", () => {
    for (const hasWords of [
      "acme OR \uff46\uff41\uff4d\uff49\uff4c\uff59",
      "acme OR fam\u00adily",
      "acme OR f\u200damily",
      "acme \uff2f\uff32 family",
      "acme \uff5c family",
      "acme\u3164OR\u3164family",
      "acme\u115fOR\u115ffamily",
      "acme\uffa0OR\uffa0family",
      "\uff46\uff41\uff4d\uff49\uff4c\uff59",
      "acme AROUND 10 family",
    ]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx), JSON.stringify(hasWords)).toThrow(PlanError);
    }
    // Mixed invisible characters, marks and other format characters can't hide an OR or your address either.
    for (const hasWords of [
      "acme\u3164OR\u3164fam\u00adily",
      "acme\u3164OR\u3164fam\u200dily",
      "acme\u200cOR\u200cfam\u200dily",
      "fam\u0336ily",
      "acme OR f\u00e1mily",
      "FAM\u0130LY",
      "fam\u0131ly",
      "fam\ufff9ily",
      "acme\u1160OR\u1160family",
      "fam\u{e0061}ily",
      "acm\uff45\u180e\uff2f\uff32\u180e\uff46a\uff4d\u200d\uff49ly",
      "acm\uff45\u200c\uff2f\uff32\u200c\uff46a\uff4d\u200d\uff49ly",
      "acme\ufe0f\uff2f\uff32\ufe0ffam\ufe0eily",
      "acme\ufe0f\uff2f\uff32\ufe0ff\u00e1mily",
      "acme\ufe0f\u00d3R\ufe0ffamily",
      "acme\ufe0fOR\ufe0ffamily",
      "acme OR fami\u0142y",
      "fam\u20e3ily",
      "acme O\u20e3R family",
      "acm\uff45\u034f\uff2f\uff32\u034f\uff46a\uff4d\u180b\uff49ly",
      "acm\u00e9\u034f\uff2f\uff32\u034f\uff46a\uff4d\u17b4\uff49ly",
      "acme OR \u0192amily",
      "acme\u2764\ufe0fOR\u2764\ufe0ffamily",
      "fam\u2139\ufe0fly",
      "fam\u2764\ufe0f\u200dily",
      "acme \u2139\ufe0fOR family",
    ]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx), JSON.stringify(hasWords)).toThrow(PlanError);
      expect(rule({ from: ["family@example.com"], subjectWords: hasWords }, groupCtx), `subject ${JSON.stringify(hasWords)}`).toThrow(PlanError);
    }
    for (const hasWords of ["fam\ufff9ily@example.com", "family@exam\u0336ple.com"]) {
      expect(rule({ listId: ["news.acme.example"], hasWords }, groupCtx), JSON.stringify(hasWords)).toThrow(PlanError);
    }
    // Folding applies to negation, file names, header values and the newsletter-header word too.
    expect(rule({ listId: ["news.acme.example"], hasWords: "user\u20e3@example.com" }, groupCtx)).toThrow(/your own address/);
    expect(rule({ listId: ["news.acme.example"], hasWords: "from\u20e3:boss" })).toThrow(/search operator/);
    expect(rule({ listId: ["news.acme.example"], hasWords: "sale \uff0dspam" })).toThrow(/exclude/);
    expect(rule({ listId: ["news.acme.example"], hasWords: "sale \uff2e\uff2f\uff34 spam" })).toThrow(/exclude/);
    expect(rule({ listId: ["news.acme.example"], filename: "a\uff0cb" })).toThrow(PlanError);
    expect(rule({ from: ["family@example.com"], header: { name: "X-Campaign", value: "\uff46\uff41\uff4d\uff49\uff4c\uff59" } }, groupCtx)).toThrow(/your own address/);
    expect(rule({ from: ["family@example.com"], doesNotHave: "\uff46\uff52\uff4f\uff4d\uff1aboss", hasWords: "acme" }, groupCtx)).toThrow(/search operator/);
    // Fullwidth operators and your own address in fullwidth are refused like the plain ones.
    expect(rule({ listId: ["news.acme.example"], hasWords: "\uff46\uff52\uff4f\uff4d\uff1aboss" })).toThrow(/search operator/);
    expect(rule({ listId: ["news.acme.example"], hasWords: "\uff55\uff53\uff45\uff52@example.com" })).toThrow(/your own address/);
    // Ordinary text in other scripts, and joined emoji, still narrow.
    for (const hasWords of ["\u65b0\u7740\u60c5\u5831", "Family \u{1F468}\u200D\u{1F469} news", "caf\u00e9 deals", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 news", "\u2764\ufe0f deals", "1\ufe0f\u20e3 deals", "\u0130stanbul haberleri", "#\ufe0f\u20e3 news", "\u00a9\ufe0f Acme", "na\u00efve Zo\u00eb", "\uff21\uff43\uff4d\uff45 news", "\u2708\ufe0fTravel deals", "Sale\u2764\ufe0fnow", "Acme\u2122\ufe0f news", "\u2139\ufe0f Info update", "\u{1F6CD}\ufe0f50% off"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx)(), hasWords).toBeTruthy();
    }
  });

  it("reads an emoji glued to a word, ideographic full stops, the modifier colon and ß or æ as Gmail might (#79)", () => {
    for (const hasWords of ["family\u2139\ufe0f", "acme OR1\ufe0f\u20e3 family", "acme OR\u2764\ufe0f family"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx), JSON.stringify(hasWords)).toThrow(PlanError);
    }
    for (const hasWords of ["user@example\u3002com", "user@example\uff61com"]) {
      expect(rule({ listId: ["news.acme.example"], hasWords }), JSON.stringify(hasWords)).toThrow(/your own address/);
    }
    expect(rule({ listId: ["news.acme.example"], hasWords: "from\ua789boss" })).toThrow(/search operator/);
    const jess: CallerContext = { ...ctx, ownerAddresses: ["jess@example.com", "aesop@example.com"] };
    for (const hasWords of ["acme OR je\u00df", "acme OR \u00e6sop"]) {
      expect(rule({ from: ["jess@example.com"], hasWords }, jess), JSON.stringify(hasWords)).toThrow(PlanError);
    }
    // Words in scripts that write marks between letters are real words.
    for (const hasWords of ["\u0939\u093f\u0902\u0926\u0940", "\u0e14\u0e35\u0e25", "\u0dc3\u0dd2\u0d82\u0dc4\u0dbd"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx)(), JSON.stringify(hasWords)).toBeTruthy();
    }
    // A mark touching a Latin letter or digit may still break the word there, so it can't join two pieces of your address.
    for (const hasWords of ["user\u0336family", "acme OR user\u0336family", "family\u0301example", "x\u0336family"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx), JSON.stringify(hasWords)).toThrow(PlanError);
    }
    expect(rule({ from: ["family@example.com"], header: { name: "X-Campaign", value: "user\u0336family" } }, groupCtx)).toThrow(/your own address/);
    // The other full stops, colons and letters fold too, and ordinary text with them still passes.
    expect(rule({ listId: ["news.acme.example"], hasWords: "user@example\uff0ecom" })).toThrow(/your own address/);
    expect(rule({ listId: ["news.acme.example"], hasWords: "from\u2236boss" })).toThrow(/search operator/);
    for (const hasWords of ["acme OR JE\u1e9e", "acme OR \u00c6SOP", "acme OR \u0153sop"]) {
      expect(rule({ from: ["jess@example.com"], hasWords }, { ...jess, ownerAddresses: [...jess.ownerAddresses, "oesop@example.com"] }), JSON.stringify(hasWords)).toThrow(PlanError);
    }
    for (const hasWords of ["Acme\u2122 news", "\u00a9 2024 Acme", "5\ufe0f\u20e30% off", "Stra\u00dfe", "Score 3\u22362", "\u65b0\u7740\u3002\u304a\u77e5\u3089\u305b"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx)(), JSON.stringify(hasWords)).toBeTruthy();
    }
    // An emoji beside a word still leaves the word to narrow.
    expect(rule({ from: ["family@example.com"], hasWords: "Sale\u2764\ufe0fnow" }, groupCtx)()).toBeTruthy();
  });

  it("reads fullwidth quotes, apostrophes, dropped emoji, more dots and colons, and folded letters beside a mark as Gmail might (#79)", () => {
    for (const hasWords of [
      "\uff02acme \uff2f\uff32 family\uff02", "fam'ily", "fam\u2019ily", "fam\u02bcily", "fam\u0640ily", "acme O'R family", "acme OR fam\u2764\ufe0fily",
      "f\u00e1mily\u0336user", "fam\u0131ly\u0336user", "famil\u00fd\u0336user", "fa\u0301mily\u0336user", "acme \u00d3R\u0336 family",
      "famil\u00fd\u0336\u00faser", "f\u00e1mil\u00fd\u0336\u00faser", "handyman \uff08acme \uff2f\uff32 family\uff09",
      "acme OR fam\u{1F1FA}\u{1F1F8}ily", "acme OR fam\u{1F44D}\u{1F3FD}ily", "fam\u02b0ily", "fam\u02c8ily", "fam`ily", "fam\u00b4ily", "fam\u201bily", "fam\u2032ily", "fam\u05f3ily",
    ]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx), JSON.stringify(hasWords)).toThrow(PlanError);
    }
    for (const dot of ["\u06d4", "\u2e3c", "\ua4f8"]) {
      expect(rule({ listId: ["news.acme.example"], hasWords: `user@example${dot}com` }), JSON.stringify(dot)).toThrow(/your own address/);
    }
    // A full stop beside your address, of any kind and mixed with others, leaves it your address; a longer domain isn't yours.
    for (const hasWords of ["user@example.com.", "write to .example.com. now", "user@example\u3002com\u06d4", "\u06d4user@example\u3002com", "user@example\u3002com\u2e3c", "example\u3002com\u06d4",
      "user@example\u3002com\u06d4x", "x\u06d4user@example\u3002com", "user@example\u3002com\u2e3cau", "shop\u06d4example\u3002com", "example\u3002com\u06d4au", "user@example\u06d4com\u3002x"]) {
      expect(rule({ listId: ["news.acme.example"], hasWords }), JSON.stringify(hasWords)).toThrow(/your own address/);
    }
    for (const hasWords of ["shop.example.com", "example.com.au", "user@example.com.au", "shop..example.com"]) {
      expect(rule({ listId: ["news.acme.example"], hasWords })(), hasWords).toBeTruthy();
    }
    expect(rule({ listId: ["news.acme.example"], hasWords: "from\u02d0boss" })).toThrow(/search operator/);
    // Ordinary text with the same characters still passes.
    for (const hasWords of ["Mother's Day sale", "l\u2019\u00e9quipe news", "don't miss this", "\uff02Acme news\uff02", "\u0645\u0640\u0631\u062d\u0628\u0627", "Sale\u2764\ufe0fnow", "caf\u00e9 deals", "family's recipes news", "O'Reilly", "\uff08\u65b0\u7740\uff09\u304a\u77e5\u3089\u305b", "\u{1F1FA}\u{1F1F8} news"]) {
      expect(rule({ from: ["family@example.com"], hasWords }, groupCtx)(), JSON.stringify(hasWords)).toBeTruthy();
    }
    // Refused with a way round, which the message gives: double quotes.
    expect(rule({ from: ["billing@acme.example"], subjectWords: "PR\uff1a\u65b0\u5546\u54c1" })).toThrow(/double quotes/);
    expect(rule({ from: ["billing@acme.example"], subjectWords: '"PR\uff1a\u65b0\u5546\u54c1"' })()).toBeTruthy();
    expect(rule({ from: ["billing@acme.example"], subjectWords: '"N\u00d6T happy"' })()).toBeTruthy();
  });

  it("doesn't count a recipient header as the newsletter's own content", () => {
    for (const name of ["X-Delivered-To", "X-Envelope-To"]) {
      expect(rule({ from: ["family@example.com"], header: { name, value: "other@example.com" } }, groupCtx), name).toThrow(/your own address/);
    }
  });

  it("refuses whole public suffixes and sending platforms shared by many senders", () => {
    for (const domain of ["@me.uk", "@uk.com", "@github.io", "@rsgsv.net", "@mailchimpapp.net", "@hubspotemail.net", "@bounce.rsgsv.net"]) {
      expect(rule({ from: [domain] }), domain).toThrow(/shared by many/);
    }
  });

  it("refuses every public suffix on the Public Suffix List, not only the hand-kept ones", () => {
    for (const domain of ["@myshopify.com", "@s3.amazonaws.com", "@ltd.co.im", "@k12.ca.us"]) {
      expect(rule({ from: [domain] }), domain).toThrow(/shared by many/);
    }
    // A name under a public suffix is someone's own domain: it needs DKIM evidence, as any domain does,
    // and so does an exception to a wildcard rule.
    expect(rule({ from: ["@shop.myshopify.com"] })).toThrow(/DKIM/);
    expect(rule({ from: ["@city.kawasaki.jp"] })).toThrow(/DKIM/);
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

  it("keeps the original message as evidence when a revision doesn't name one", async () => {
    const { app, mail } = setup();
    const signed = mail.addMessage({
      headers: { From: "billing@acme.example", "Authentication-Results": "mx.example.com; dkim=pass header.i=@acme.example" },
    });
    const domainRule = { name: "Acme", criteria: { from: ["@acme.example"] }, actions: { skipInbox: true } };
    await app.planRule(ctx, domainRule, { changeId: "cmd-1", messageId: signed, processInbox: false });
    const revised = await app.revise(ctx, "cmd-1", { ...domainRule, actions: { addLabels: ["Acme"] } });
    expect(revised.version).toBe(2);
    expect(revised.evidenceMessageId).toBe(signed);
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
