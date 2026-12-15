import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, notificationFor, PlanError, type CallerContext, type RuleNote } from "../src/index.js";
import { headersFromList } from "@sifter/core";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
/** The owner's ask: push security alerts from the account provider, then trash them. */
const rule = {
  name: "Security alerts to Pushover",
  criteria: { from: ["no-reply@accounts.provider.example"], subjectWords: "Security alert" },
  actions: { notify: true, trash: true },
};
const SIGNED = "mx.google.com; dkim=pass header.i=@accounts.provider.example header.s=s1; spf=pass";

function setup(answer: boolean | "throw" = true, withNotifier = true) {
  const mail = new FakeMailProvider("user@example.com");
  const notes: RuleNote[] = [];
  const notifier = {
    async notify(note: RuleNote) {
      notes.push(note);
      if (answer === "throw") throw new Error("boom");
      return answer;
    },
  };
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules, ...(withNotifier ? { notifier } : {}), now: () => Date.UTC(2026, 11, 12) });
  const alert = (subject: string, extra: Record<string, string> = {}) =>
    mail.addMessage({
      headers: { From: "Provider <no-reply@accounts.provider.example>", To: "user@example.com", Subject: subject, "Message-ID": "<alert-1@accounts.provider.example>", "Authentication-Results": SIGNED, ...extra },
      labelIds: ["INBOX", "UNREAD"],
    });
  return { mail, notes, rules, app, alert };
}

describe("rules that send a Pushover notification", () => {
  it("are enforced by Sifter itself, with no Gmail filter", async () => {
    const t = setup();
    t.alert("Security alert");
    const change = await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    expect(change.enforcement).toBe("sifter");
    expect(change.filters).toEqual([]);
    expect(change.preview.total).toBe(1);
  });

  it("are refused when the mailbox has no Pushover keys", async () => {
    const t = setup(true, false);
    await expect(t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false })).rejects.toThrow(/Pushover isn't set up/);
  });

  it("name one of the owner's addresses from unsigned mail, so each account's alerts can be told apart", async () => {
    const t = setup();
    const owner: CallerContext = { ...ctx, ownerAddresses: ["user@example.com", "alias@example.org"] };
    await t.app.planRule(owner, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(owner, "c1", 1);
    const id = t.alert("Security alert", { To: "alias@example.org", "Delivered-To": "user@example.com", "Authentication-Results": "mx.google.com; dkim=none" });
    await t.app.enforceRules(owner, id);
    expect(t.notes[0]!.message).toBe("Security alert\nTo: alias@example.org");
  });

  it("push a new matching message once, then move it to Trash", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const id = t.alert("Security alert");
    expect(await t.app.enforceRules(ctx, id)).toEqual(["c1"]);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.title).toBe("Mail from accounts.provider.example");
    expect(t.notes[0]!.message).toBe("Security alert\nTo: user@example.com");
    expect(t.notes[0]!.url).toBe("https://mail.google.com/mail/mu/mp/?authuser=user%40example.com#tl/search/rfc822msgid%3Aalert-1%40accounts.provider.example%20in%3Aanywhere");
    const after = await t.mail.getMessage(id);
    expect(after.labelIds).toContain("TRASH");
    expect(after.labelIds).not.toContain("INBOX");
    // Out of the inbox, so a second run pushes nothing.
    expect(await t.app.enforceRules(ctx, id)).toEqual([]);
    expect(t.notes).toHaveLength(1);
  });

  it("leave the message in the inbox when the push didn't go out, so an alert is never trashed unseen", async () => {
    for (const answer of [false, "throw"] as const) {
      const t = setup(answer);
      await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
      await t.app.apply(ctx, "c1", 1);
      const id = t.alert("Security alert");
      await t.app.enforceRules(ctx, id);
      expect((await t.mail.getMessage(id)).labelIds).toContain("INBOX");
    }
  });

  it("match subject words as whole words, in any case and order, and leave other mail alone", async () => {
    const t = setup();
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const match = t.alert("Critical security ALERT for your account");
    const partial = t.alert("Security alerts digest");
    const other = t.alert("Your weekly summary");
    expect(await t.app.enforceRules(ctx, match)).toEqual(["c1"]);
    expect(await t.app.enforceRules(ctx, partial)).toEqual([]);
    expect(await t.app.enforceRules(ctx, other)).toEqual([]);
    expect(t.notes).toHaveLength(1);
    expect((await t.mail.getMessage(other)).labelIds).toContain("INBOX");
  });

  it("mark the message read only once the push went out, so an unpushed alert stays unread", async () => {
    for (const answer of [false, true]) {
      const t = setup(answer);
      await t.app.planRule(ctx, { ...rule, actions: { notify: true, markRead: true, addLabels: ["Alerts"] } }, { changeId: "c1", processInbox: false });
      await t.app.apply(ctx, "c1", 1);
      const id = t.alert("Security alert");
      await t.app.enforceRules(ctx, id);
      const labels = (await t.mail.getMessage(id)).labelIds;
      expect(labels.includes("UNREAD")).toBe(!answer);
      expect(labels).toContain("INBOX");
    }
  });

  it("mark read in the same step that moves the message to Trash, after the push", async () => {
    const t = setup();
    await t.app.planRule(ctx, { ...rule, actions: { notify: true, markRead: true, trash: true } }, { changeId: "c1", processInbox: false });
    await t.app.apply(ctx, "c1", 1);
    const id = t.alert("Security alert");
    await t.app.enforceRules(ctx, id);
    const labels = (await t.mail.getMessage(id)).labelIds;
    expect(labels).toContain("TRASH");
    expect(labels).not.toContain("UNREAD");
  });

  it("never push mail already in the inbox when applied to it, but still act on it", async () => {
    const t = setup();
    const old = t.alert("Security alert");
    await t.app.planRule(ctx, rule, { changeId: "c1", processInbox: true });
    const applied = await t.app.apply(ctx, "c1", 1);
    expect(t.notes).toEqual([]);
    expect(applied.result?.processed).toBe(1);
    expect((await t.mail.getMessage(old)).labelIds).toContain("TRASH");
  });

  it("with no other action, apply to the inbox without touching existing mail", async () => {
    const t = setup();
    const old = t.alert("Security alert");
    await t.app.planRule(ctx, { ...rule, actions: { notify: true } }, { changeId: "c1", processInbox: true });
    const applied = await t.app.apply(ctx, "c1", 1);
    expect(applied.result?.processed).toBe(0);
    expect(t.notes).toEqual([]);
    expect((await t.mail.getMessage(old)).labelIds).toContain("INBOX");
  });

  it("refuse subject words Sifter can't check as plain words, and criteria it can't read from headers", async () => {
    const t = setup();
    for (const subjectWords of ['"Security alert"', "security OR alert", "alert*"]) {
      await expect(t.app.planRule(ctx, { ...rule, criteria: { ...rule.criteria, subjectWords } }, { changeId: "c1", processInbox: false })).rejects.toThrow(PlanError);
    }
    await expect(t.app.planRule(ctx, { ...rule, criteria: { ...rule.criteria, hasWords: "password" } }, { changeId: "c2", processInbox: false })).rejects.toThrow(/sends a notification/);
    await expect(t.app.planRule(ctx, { ...rule, criteria: { subjectWords: "Security alert" } }, { changeId: "c3", processInbox: false })).rejects.toThrow(/needs a sender/);
    await expect(t.app.planRule(ctx, { ...rule, group: "Alerts" }, { changeId: "c4", processInbox: false })).rejects.toThrow(/group/);
  });
});

describe("notificationFor", () => {
  const headers = (h: Record<string, string>) => headersFromList(Object.entries(h).map(([name, value]) => ({ name, value })));

  it("names an unsigned sender's domain as not verified, and never pushes the body or its links", () => {
    const note = notificationFor("user@example.com", headers({ From: "x@phish.example", Subject: "Security  alert\r\n click", "Message-ID": "<m1@phish.example>" }), true);
    expect(note.title).toBe("Mail from phish.example (not verified)");
    expect(note.message).toBe("Security alert click");
    expect(note.url).toMatch(/^https:\/\/mail\.google\.com\/mail\/mu\/mp\/\?authuser=user%40example\.com#tl\/search\/rfc822msgid%3Am1%40phish\.example%20in%3Aanywhere$/);
  });

  it("never pushes a link, or a hidden direction change, written in the subject", () => {
    const note = notificationFor("user@example.com", headers({ From: "x@phish.example", Subject: "Security alert: verify at https://evil.example/login or www.evil.example now\u202e\u200b", "Message-ID": "<m1@phish.example>" }), true);
    expect(note.message).toBe("Security alert: verify at [link removed] or [link removed] now");
    const bare = notificationFor("user@example.com", headers({ From: "x@phish.example", Subject: "Sign in at evil.example/reset today", "Message-ID": "<m1@phish.example>" }), true);
    expect(bare.message).toBe("Sign in at [link removed] today");
    expect(notificationFor("user@example.com", headers({ From: "x@phish.example", Subject: "see a.1.2.3.4 at 10:30\nnow" }), true).message).toBe("see a.[link removed] at 10:30 now");
    const push = (subject: string) => notificationFor("user@example.com", headers({ From: "x@phish.example", Subject: subject }), true).message;
    for (const link of ["evil.com", "evil.com:443/login", "evil.com?x=1", "evil.com#a", "xn--80ak6aa92e.com", "evil\u3002com/login", "\uff57\uff57\uff57.evil.com", "mailto:a@evil.com", "tel:+15551234567", "sms:+15551234567", "1.2.3.4", "1.2.3.4:8080", "evil.xn--p1ai", "1-http://2130706433/pay", "2+https://0x7f000001/x", "-http://[2001:db8::1]/x"]) {
      expect(push(`visit ${link} now`)).toBe("visit [link removed] now");
    }
  });

  it("keeps the email addresses in a signed sender's subject, so an alert names the account it is about", () => {
    const signed = "mx.google.com; dkim=pass header.i=@accounts.provider.example";
    const push = (subject: string, auth?: string) =>
      notificationFor("user@example.com", headers({ From: "no-reply@accounts.provider.example", Subject: subject, ...(auth ? { "Authentication-Results": auth } : {}) }), true).message;
    expect(push("Security alert for someone@example.org", signed)).toBe("Security alert for someone@example.org");
    expect(push("Alert for a.b+c@mail.example.co.uk, please check", signed)).toBe("Alert for a.b+c@mail.example.co.uk, please check");
    expect(push("Security alert for first.last@example.org", signed)).toBe("Security alert for first.last@example.org");
    // An address is kept or removed whole, never leaving a bare domain behind.
    expect(push("Go to login.example@evil.example now", signed)).toBe("Go to login.example@evil.example now");
    expect(push("Go to a@www.evil.example now", signed)).toBe("Go to a@[link removed] now");
    expect(push("Go to a@WWW.evil.example or WWW.evil.example@x.example now", signed)).not.toContain("evil.example");
    expect(push("Go to a@1.2.3.4 now", signed)).toBe("Go to a@[link removed] now");
    expect(push(`Go to x:${"a".repeat(64)}@evil.example now`, signed)).not.toContain("evil.example");
    expect(push(`Go to ${"a".repeat(65)}@evil.example now`, signed)).not.toContain("evil.example");
    // The length cut never leaves part of a kept address behind as a bare host.
    for (let pad = 990; pad <= 1024; pad++) {
      const message = notificationFor("user@example.com", headers({ From: "no-reply@accounts.provider.example", To: "user@example.com", Subject: `${"x".repeat(pad)} login.evil.example@x.example tail`, "Authentication-Results": signed }), true).message;
      expect(message.length).toBeLessThanOrEqual(1024);
      expect(message.includes("evil.example") === message.includes("login.evil.example@x.example")).toBe(true);
    }
    for (const token of ["evil.com1", "1.2.3.4567"]) {
      for (const auth of [signed, undefined]) {
        for (let pad = 990; pad <= 1024; pad++) {
          const message = notificationFor("user@example.com", headers({ From: "no-reply@accounts.provider.example", To: "user@example.com", Subject: `${"x".repeat(pad)} ${token} tail`, ...(auth ? { "Authentication-Results": auth } : {}) }), true).message;
          expect(message).not.toMatch(/evil\.com(?!1)|1\.2\.3\.4(?!567)/);
        }
      }
    }
    expect(push("Go to a@evil.example./login now", signed)).not.toContain("evil.example");
    for (const tail of ["a@evil.example.\u0440\u0444/login", "a@evil.example.\u4e2d\u56fd", "a@evil.example\u00e9/login", "a@evil.example_/login", "a@evil.example\\login", "\u00e9a@evil.example"]) {
      expect(push(`Go to ${tail} now`, signed)).not.toContain("evil.example");
    }
    // Not from a signed sender: the address's domain is still a link.
    expect(push("Security alert for someone@example.org")).toBe("Security alert for someone@[link removed]");
    // Links stay removed, even from a signed sender, and even beside an address.
    expect(push("Visit evil.example or mailto:a@evil.example now", signed)).toBe("Visit [link removed] or [link removed] now");
    expect(push("Go to www.evil.example@x.example now", signed)).toBe("Go to [link removed] now");
    expect(push("See a@evil.example/login now", signed)).toBe("See a@[link removed] now");
    expect(push("See https://a@evil.example/x now", signed)).toBe("See [link removed] now");
  });

  it("cleans a long subject quickly, even one that grows when folded", () => {
    for (const subject of ["\u3316".repeat(5000), "\u30a2".repeat(5000), "\u30a2.".repeat(3000), "a".repeat(100_000)]) {
      const started = performance.now();
      const note = notificationFor("user@example.com", headers({ From: "x@phish.example", Subject: subject }), true);
      expect(performance.now() - started).toBeLessThan(250);
      expect([...note.message].length).toBeLessThanOrEqual(1024);
    }
  });

  it("falls back when the Message-ID isn't a plain msg-id or its link would be too long for Pushover", () => {
    expect(notificationFor("user@example.com", headers({ From: "a@b.example", Subject: "s", "Message-ID": "<(x)@b.example>" }), true).url).toBe("https://mail.google.com/mail/mu/mp/?authuser=user%40example.com#tl/search/in%3Atrash");
    expect(notificationFor("user@example.com", headers({ From: "a@b.example", Subject: "s", "Message-ID": `<${"+".repeat(200)}@b.example>` }), false).url).toBe("https://mail.google.com/mail/mu/mp/?authuser=user%40example.com#tl/search/in%3Ainbox");
  });

  it("names the recipient: a To address from a verified sender or one of yours, else Gmail's own Delivered-To", () => {
    const signed = "mx.google.com; dkim=pass header.i=@b.example";
    const note = (h: Record<string, string>, owners: string[] = []) => notificationFor("user@example.com", headers({ From: "a@b.example", Subject: "Security alert", ...h }), true, undefined, owners).message;
    expect(note({ To: "Other Me <Other.Me@example.org>, x@y.example", "Authentication-Results": signed })).toBe("Security alert\nTo: other.me@example.org");
    // Unverified mail names only one of your own addresses, never a sender-chosen one.
    expect(note({ To: "www.paypal.com@evil.example", "Delivered-To": "user@example.com" })).toBe("Security alert\nTo: user@example.com");
    expect(note({ To: "x@y.example, Me <ME@example.org>", "Delivered-To": "user@example.com" }, ["me@example.org"])).toBe("Security alert\nTo: me@example.org");
    expect(note({ To: "undisclosed-recipients:;", "Delivered-To": "user@example.com" })).toBe("Security alert\nTo: user@example.com");
    // Your own address wins over another recipient, even from a verified sender.
    expect(note({ To: "colleague@x.example, me@example.org", "Authentication-Results": signed }, ["me@example.org"])).toBe("Security alert\nTo: me@example.org");
    // An unverified sender can't add text through a plus tag on your address.
    expect(note({ To: "me+click.here.now@example.org", "Delivered-To": "user@example.com" }, ["me@example.org"])).toBe("Security alert\nTo: me@example.org");
    expect(note({ To: "me+news@example.org", "Authentication-Results": signed }, ["me@example.org"])).toBe("Security alert\nTo: me+news@example.org");
    expect(note({ To: "a!b@x.example", "Authentication-Results": signed })).toBe("Security alert");
    expect(note({ "Delivered-To": "<user@example.com>" })).toBe("Security alert");
  });

  it("keeps the recipient line and the subject within Pushover's 1,024 characters", () => {
    const signed = "mx.google.com; dkim=pass header.i=@b.example";
    const long = `a@${"a.".repeat(1500)}com`;
    const message = notificationFor("user@example.com", headers({ From: "a@b.example", To: long, "Delivered-To": "user@example.com", Subject: "s".repeat(2000), "Authentication-Results": signed }), true).message;
    expect([...message].length).toBeLessThanOrEqual(1024);
    expect(message.endsWith("\nTo: user@example.com")).toBe(true);
    expect(message.startsWith("sss")).toBe(true);
  });

  it("falls back to Trash or the inbox when the Message-ID can't be searched", () => {
    expect(notificationFor("user@example.com", headers({ From: "a@b.example", Subject: "s", "Message-ID": "<has space@x>" }), true).url).toBe("https://mail.google.com/mail/mu/mp/?authuser=user%40example.com#tl/search/in%3Atrash");
    expect(notificationFor("user@example.com", headers({ From: "a@b.example", Subject: "s" }), false).url).toBe("https://mail.google.com/mail/mu/mp/?authuser=user%40example.com#tl/search/in%3Ainbox");
  });
});
