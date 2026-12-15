import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, verifiedLink, type CallerContext, type RuleNote } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const CHECK = "https://accounts.google.com/AccountChooser?Email=user%40example.com&continue=https://myaccount.google.com/alert/nt/1?rfn%3D31";
const rule = {
  name: "Security alerts to Pushover",
  criteria: { from: ["no-reply@accounts.google.com"], subjectWords: "Security alert" },
  actions: { notify: true, notifyLink: "Check activity", trash: true },
};

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  const notes: RuleNote[] = [];
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore(), notifier: { notify: async (n) => (notes.push(n), true) }, now: () => Date.UTC(2026, 11, 12) });
  const alert = (signedBy: string | undefined, html: string) =>
    mail.addMessage({
      headers: {
        From: "Google <no-reply@accounts.google.com>",
        To: "user@example.com",
        Subject: "Security alert",
        "Message-ID": "<a1@accounts.google.com>",
        ...(signedBy ? { "Authentication-Results": `mx.google.com; dkim=pass header.i=@${signedBy} header.s=s1` } : {}),
      },
      text: "New sign-in",
      html,
      labelIds: ["INBOX", "UNREAD"],
    });
  return { mail, notes, app, alert };
}

describe("a notification with the email's own link", () => {
  it("pushes the named link from a verified sender, named by its text, then trashes the email", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const id = t.alert("accounts.google.com", `<a href="https://support.google.com/help">Help</a><a href="${CHECK.replace(/&/g, "&amp;")}"><span>Check activity</span></a>`);
    expect(await t.app.enforceRules(ctx, id)).toEqual(["c1"]);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.url).toBe(CHECK);
    expect(t.notes[0]!.urlTitle).toBe("Check activity");
    expect((await t.mail.getMessage(id)).labelIds).toContain("TRASH");
  });

  it("falls back to the Gmail link when the sender isn't verified or no link fits", async () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, `<a href="${CHECK}">Check activity</a>`],
      ["accounts.google.com", `<a href="https://evil.example/x">Check activity</a>`],
      ["accounts.google.com", `<a href="${CHECK}">Something else</a>`],
    ];
    for (const [signedBy, html] of cases) {
      const t = setup();
      await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
      await t.app.apply(ctx, "c1", 1);
      const id = t.alert(signedBy, html);
      await t.app.enforceRules(ctx, id);
      expect(t.notes[0]!.url).toMatch(/^https:\/\/mail\.google\.com\/mail\/mu\/mp\/\?authuser=user%40example\.com#tl\/search\/rfc822msgid/);
      expect(t.notes[0]!.urlTitle).toBe("Open this email in Gmail");
    }
  });

  it("doesn't read the body of mail from an unverified sender", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const id = t.alert(undefined, `<a href="${CHECK}">Check activity</a>`);
    const read = t.mail.getMessage.bind(t.mail);
    const bodies: string[] = [];
    t.mail.getMessage = async (m, o) => (o?.body && bodies.push(m), read(m, o));
    await t.app.enforceRules(ctx, id);
    expect(bodies).toEqual([]);
    expect(t.notes).toHaveLength(1);
  });

  it("pushes with the Gmail link when reading the body fails", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const id = t.alert("accounts.google.com", `<a href="${CHECK}">Check activity</a>`);
    const read = t.mail.getMessage.bind(t.mail);
    t.mail.getMessage = async (m, o) => (o?.body ? Promise.reject(new Error("boom")) : read(m, o));
    await t.app.enforceRules(ctx, id);
    expect(t.notes[0]!.urlTitle).toBe("Open this email in Gmail");
    expect((await t.mail.getMessage(id)).labelIds).toContain("TRASH");
  });

  it("is refused without a notification", async () => {
    const t = setup();
    await expect(t.app.planRule(ctx, { ...rule, actions: { trash: true, notifyLink: "Check activity" } }, { changeId: "c1", processInbox: false })).rejects.toThrow(PlanError);
  });
});

describe("verifiedLink", () => {
  const link = (url: string, text = "Check activity") => verifiedLink("accounts.google.com", "check  ACTIVITY", [{ url, text }]);

  it("accepts https links on the signing domain's own site, redirects included when they stay there", () => {
    expect(link(CHECK)?.url).toBe(CHECK);
    expect(link("https://myaccount.google.com/notifications")?.url).toBe("https://myaccount.google.com/notifications");
    expect(link("https://google.com/x#https://accounts.google.com/y")?.url).toBeDefined();
    expect(link("https://accounts.google.com/x?continue=https://google.com/y?next=https://google.com/z")?.url).toBeDefined();
    expect(link("https://accounts.google.com/x?t=12:30")?.url).toBeDefined();
    expect(verifiedLink("accounts.google.com", ["Other", "Check activity"], [{ url: CHECK, text: "Check activity" }])?.url).toBe(CHECK);
  });

  it("refuses anything a sender could aim elsewhere", () => {
    for (const url of [
      "http://myaccount.google.com/x",
      "https://myaccount.google.com.evil.example/x",
      "https://evilgoogle.com/x",
      "https://user@myaccount.google.com/x",
      "https://myaccount.google.com:8443/x",
      "https://www.google.com/url?q=https://evil.example/login",
      "https://www.google.com/url?q=//evil.example/login",
      "https://www.google.com/url?q=https%3A%2F%2Fevil.example",
      "https://accounts.google.com/x?continue=https://google.com/y?next=https://evil.example/z",
      "https://accounts.google.com\\@evil.example/x",
      "https:\\\\accounts.google.com/x",
      "https:accounts.google.com/x",
      "https:///accounts.google.com/x",
      "https://accounts.google.com/x\ty",
      "https://\uff41ccounts.google.com/x",
      "HTTPS://evil.example@accounts.google.com/x",
      "https://accounts.google.com/x?https://evil.example",
      "https://accounts.google.com/x?//evil.example",
      "https://accounts.google.com/x?next=/\\evil.example",
      "https://accounts.google.com/x?next=\\\\evil.example",
      "https://accounts.google.com/x?u=/%5Cevil.example",
      "https://accounts.google.com/x?u=/%09/evil.example",
      "https://accounts.google.com/x#/\\evil.example",
      "https://accounts.google.com/redirect/https://evil.example",
      "https://accounts.google.com/x;next=https://evil.example",
      "https://accounts.google.com/x?u=%2568ttps%253A%252F%252Fevil.example",
      "https://accounts.google.com/x?u=javascript://alert(1)",
      "https://accounts.google.com/x?next=//x.google.com;@evil.com",
      "https://accounts.google.com/x?next=//x.google.com=@evil.com",
      "https://accounts.google.com/x?next=//x.google.com%26@evil.com",
      "https://accounts.google.com/x?next=https://x.google.com;@evil.com/p",
      "https://accounts.google.com/x?next=//x.google.com;%40evil.com",
      "https://accounts.google.com/x?next=//x.google.com;.evil.com",
      "https://accounts.google.com/x?next=http:evil.com",
      "https://accounts.google.com/x?next=http:/evil.com",
      "https://accounts.google.com/x?next=http:%2Fevil.com",
      "https://accounts.google.com/x?next=javascript:alert(1)",
      "https://accounts.google.com/x?next=data:text/html,x",
      "https://accounts.google.com/x?next=intent:evil.com",
      "https://accounts.google.com/r?n=%20http:evil.com",
      "https://accounts.google.com/r?n=+http:evil.com",
      "https://accounts.google.com/r?n=%20javascript:alert(1)",
      "https://accounts.google.com/r?n=%00http:evil.com",
      "https://accounts.google.com/r?n=%0bhttp:evil.com",
      "https://accounts.google.com/r?n=,http:evil.com",
      "https://accounts.google.com/r?n=(http:evil.com",
      "https://accounts.google.com/r?n=%7B%22u%22:%22http:evil.com%22%7D",
      "javascript:alert(1)",
      `https://myaccount.google.com/${"x".repeat(520)}`,
      "not a url",
    ]) {
      expect(link(url), url).toBeUndefined();
    }
  });

  it("refuses a sender whose domain is a public suffix", () => {
    expect(verifiedLink("github.io", "Go", [{ url: "https://evil.github.io/x", text: "Go" }])).toBeUndefined();
  });
});
