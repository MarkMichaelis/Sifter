import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext, type RuleNote } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const rule = {
  name: "Water payments",
  criteria: { from: ["billing@pay.example"], subjectWords: "Payment Water" },
  actions: { notify: true, notifyDetails: ["amount", "date"] },
};
const BODY = "Payment date:\n\nDec 21, 2026\n\nTotal amount charged:\n\n96.51\n\nhttps://evil.example";

async function setup(actions: object = rule.actions, options: { taken?: boolean; code?: string } = {}) {
  const mail = new FakeMailProvider("user@example.com");
  const notes: RuleNote[] = [];
  const app = createApp({
    mail,
    changes: new InMemoryChangeStore(),
    rules: new InMemoryRuleStore(),
    notifier: { notify: async (n) => (notes.push(n), options.taken ?? true) },
    ...(options.code ? { codes: { find: async () => ({ title: "Code from pay.example", message: options.code! }), sent: () => undefined } } : {}),
  });
  await app.planRule(ctx, { ...rule, actions }, { changeId: "c1", processInbox: false });
  await app.apply(ctx, "c1", 1);
  const receive = (labelIds: string[], text = BODY, extra: Record<string, string> = {}) =>
    mail.addMessage({ headers: { From: "billing@pay.example", To: "user@example.com", Subject: "Payment for Water", "Message-ID": "<w1@pay.example>", ...extra }, text, labelIds });
  const bodies: string[] = [];
  const read = mail.getMessage.bind(mail);
  mail.getMessage = async (id, o) => (o?.body && bodies.push(id), read(id, o));
  return { mail, notes, app, receive, bodies };
}

describe("a notifying rule and mail a Gmail filter archived (#214)", () => {
  it("notifies about new mail that isn't in the inbox", async () => {
    const t = await setup({ notify: true });
    expect(await t.app.enforceRules(ctx, t.receive(["UNREAD"]))).toEqual(["c1"]);
    expect(t.notes).toHaveLength(1);
    expect(t.bodies).toEqual([]);
  });

  it("does the rule's other actions there too, after the push", async () => {
    const t = await setup({ notify: true, trash: true });
    const id = t.receive(["UNREAD"]);
    await t.app.enforceRules(ctx, id);
    expect((await t.mail.getMessage(id)).labelIds).toContain("TRASH");
    expect(await t.app.enforceRules(ctx, id)).toEqual([]);
    expect(t.notes).toHaveLength(1);
  });

  it("leaves it where it is when Pushover doesn't take the notification", async () => {
    const t = await setup({ notify: true, trash: true }, { taken: false });
    const id = t.receive(["UNREAD"]);
    await t.app.enforceRules(ctx, id);
    expect((await t.mail.getMessage(id)).labelIds).toEqual(["UNREAD"]);
  });

  it("stays silent for sent, draft, spam and deleted mail", async () => {
    const t = await setup({ notify: true });
    for (const label of ["SENT", "DRAFT", "SPAM", "TRASH"]) expect(await t.app.enforceRules(ctx, t.receive([label])), label).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  it("leaves archived mail alone for a rule that doesn't notify", async () => {
    const t = await setup({ notify: true });
    const header = { name: "Tagged", criteria: { from: ["billing@pay.example"], header: { name: "X-Kind", value: "bill!" } }, actions: { star: true } };
    await t.app.planRule(ctx, header, { changeId: "c2", processInbox: false });
    await t.app.apply(ctx, "c2", 1);
    const archived = t.receive(["UNREAD"], BODY, { "X-Kind": "bill!" });
    expect(await t.app.enforceRules(ctx, archived)).toEqual(["c1"]);
    expect((await t.mail.getMessage(archived)).labelIds).not.toContain("STARRED");
    expect((await t.app.enforceRules(ctx, t.receive(["INBOX"], BODY, { "X-Kind": "bill!" }))).sort()).toEqual(["c1", "c2"]);
  });
});

describe("a notification with the amount and date from the email", () => {
  it("adds only those two values, also when the sender isn't verified", async () => {
    const t = await setup();
    await t.app.enforceRules(ctx, t.receive(["INBOX"]));
    expect(t.notes[0]!.title).toBe("Mail from pay.example (not verified)");
    expect(t.notes[0]!.message).toBe("Payment for Water\nAmount: 96.51\nDate: Dec 21, 2026\nTo: user@example.com");
  });

  it("adds only what the rule asks for, and says when it isn't in the email", async () => {
    const t = await setup({ notify: true, notifyDetails: ["amount"] });
    await t.app.enforceRules(ctx, t.receive(["INBOX"], "Thank you"));
    expect(t.notes[0]!.message).toBe("Payment for Water\nAmount: not found\nTo: user@example.com");
  });

  it("still notifies when the body can't be read", async () => {
    const t = await setup();
    const id = t.receive(["INBOX"]);
    const read = t.mail.getMessage.bind(t.mail);
    t.mail.getMessage = async (m, o) => (o?.body ? Promise.reject(new Error("boom")) : read(m, o));
    await t.app.enforceRules(ctx, id);
    expect(t.notes[0]!.message).toContain("Amount: not found\nDate: not found");
  });

  it("keeps the details when the subject is very long", async () => {
    const t = await setup();
    await t.app.enforceRules(ctx, t.receive(["INBOX"], BODY, { Subject: `Payment Water ${"long ".repeat(400)}` }));
    expect([...t.notes[0]!.message].length).toBeLessThanOrEqual(1024);
    expect(t.notes[0]!.message).toMatch(/\nAmount: 96\.51\nDate: Dec 21, 2026\nTo: user@example\.com$/);
  });

  it("shows a verification code alone", async () => {
    const t = await setup(rule.actions, { code: "482913" });
    await t.app.enforceRules(ctx, t.receive(["INBOX"]));
    expect(t.notes[0]!.message).toBe("482913");
    expect(t.bodies).toEqual([]);
  });

  it("reads the body once for both a link and the details", async () => {
    const t = await setup({ ...rule.actions, notifyLink: "View" });
    await t.app.enforceRules(ctx, t.receive(["INBOX"], BODY, { "Authentication-Results": "mx.google.com; dkim=pass header.i=@pay.example header.s=s1" }));
    expect(t.bodies).toHaveLength(1);
    expect(t.notes[0]!.message).toContain("Amount: 96.51");
  });

  it("is refused without a notification", async () => {
    const t = await setup();
    await expect(t.app.planRule(ctx, { ...rule, actions: { trash: true, notifyDetails: ["amount"] } }, { changeId: "c2", processInbox: false })).rejects.toThrow(PlanError);
  });

  it("never reaches Gmail as an action on mail already in the inbox", async () => {
    const t = await setup();
    const old = t.receive(["INBOX", "UNREAD"]);
    await t.app.planRule(ctx, { ...rule, name: "Again" }, { changeId: "c2", processInbox: true });
    expect((await t.app.apply(ctx, "c2", 1)).result?.processed).toBe(0);
    expect((await t.mail.getMessage(old)).labelIds).toEqual(["INBOX", "UNREAD"]);
    expect(t.notes).toEqual([]);
  });
});
