import { describe, expect, it } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import type { StatusRow, StatusWork } from "@sifter/app";
import type { Notifier, PushNote } from "../src/pushover.js";
import { CODE_MAX_AGE_MS, pushVerificationCode } from "../src/verificationCodes.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2026, 11, 11, 12);
const SIGNED = "mx.google.com; dkim=pass header.i=@acme.example";

function setup() {
  const mail = new FakeMailProvider(ACCOUNT);
  const notes: PushNote[] = [];
  const logs: string[] = [];
  const deps = {
    mail,
    owner: { addresses: [ACCOUNT] },
    notifier: { notify: async (note: PushNote) => (notes.push(note), true) },
    now: () => NOW,
    log: (_severity: string, message: string, fields: Record<string, unknown> = {}) => void logs.push(`${message} ${JSON.stringify(fields)}`),
  };
  const add = (extra: { headers?: Record<string, string>; text?: string; labelIds?: string[]; internalDate?: number } = {}) =>
    mail.addMessage({
      threadId: "t1",
      labelIds: extra.labelIds ?? ["INBOX", "UNREAD"],
      headers: { From: "Acme <no-reply@acme.example>", To: ACCOUNT, Subject: "Your Acme sign-in code", "Authentication-Results": SIGNED, ...extra.headers },
      text: extra.text ?? "Your sign-in code is 482913.",
      snippet: (extra.text ?? "Your sign-in code is 482913.").slice(0, 100),
      internalDate: extra.internalDate ?? NOW - 60_000,
    });
  return { mail, notes, logs, deps, add };
}

describe("pushing verification codes", () => {
  it("pushes the code and the signing domain only, for 15 minutes, and leaves the message as it was", async () => {
    const t = setup();
    const id = t.add({ headers: { Subject: "Secret subject words: your verification code" } });
    const before = await t.mail.getMessage(id);
    expect(await pushVerificationCode(t.deps, id)).toBe("pushed");
    expect(t.notes).toEqual([{ title: "Code from acme.example", message: "482913", ttl: 900 }]);
    expect(JSON.stringify(t.notes)).not.toMatch(/Secret|no-reply/);
    expect((await t.mail.getMessage(id)).labelIds).toEqual(before.labelIds);
  });

  it("doesn't push a code from a sender its domain didn't sign, or one stamped by another server than Gmail", async () => {
    const t = setup();
    for (const results of ["", "mx.google.com; dkim=fail header.d=acme.example", "mx.google.com; dkim=pass header.d=evil.example", "attacker.example; dkim=pass header.d=acme.example"]) {
      expect(await pushVerificationCode(t.deps, t.add({ headers: { "Authentication-Results": results } }))).toBe("skipped");
    }
    expect(t.notes).toEqual([]);
    expect(t.logs.join("\n")).not.toContain("482913");
  });

  it("doesn't push an old message, the owner's own mail or ordinary mail", async () => {
    const t = setup();
    expect(await pushVerificationCode(t.deps, t.add({ internalDate: NOW - CODE_MAX_AGE_MS - 1 }))).toBe("skipped");
    expect(await pushVerificationCode(t.deps, t.add({ headers: { From: ACCOUNT, "Authentication-Results": "mx.google.com; dkim=pass header.d=example.com" } }))).toBe("skipped");
    expect(await pushVerificationCode(t.deps, t.add({ labelIds: ["SENT"] }))).toBe("skipped");
    expect(await pushVerificationCode(t.deps, t.add({ labelIds: ["SPAM", "UNREAD"] }))).toBe("skipped");
    expect(await pushVerificationCode(t.deps, t.add({ labelIds: ["TRASH"] }))).toBe("skipped");
    expect(await pushVerificationCode(t.deps, t.add({ headers: { Subject: "Invoice 482913" }, text: "Invoice 482913 is attached." }))).toBe("skipped");
    expect(t.notes).toEqual([]);
  });

  it("logs and skips when Gmail fails, rather than holding up the account's mail", async () => {
    const t = setup();
    t.mail.getMessage = async () => {
      throw new Error("Gmail is down");
    };
    expect(await pushVerificationCode(t.deps, "m1")).toBe("skipped");
    expect(t.logs).toHaveLength(1);
  });

  it("logs what became of each code email, with its age and never its content", async () => {
    const t = setup();
    const outcome = async (extra: Parameters<typeof t.add>[0], notifier = t.deps.notifier) => {
      t.logs.length = 0;
      const result = await pushVerificationCode({ ...t.deps, notifier }, t.add(extra));
      expect(t.logs.join("\n")).not.toMatch(/482913|sign-in|no-reply|example/);
      return [result, ...t.logs.map((line) => line.replace(/"messageId":"[^"]+",?/, ""))];
    };
    const found = 'A verification code was found; pushing it. {"ageSeconds":60}';
    expect(await outcome({})).toEqual(["pushed", found, "Pushover took a verification code. {}"]);
    expect(await outcome({}, { notify: async () => false })).toEqual(["skipped", found, "Pushover didn't take a verification code. {}"]);
    expect(await outcome({ internalDate: NOW - CODE_MAX_AGE_MS - 1000 })).toEqual(["skipped", 'No code was pushed from a code email: it reached Sifter too late. {"ageSeconds":601}']);
    expect(await outcome({ text: "Your sign-in code is in the app." })).toEqual(["skipped", 'No code was pushed from a code email: no single code was found in it. {"ageSeconds":60}']);
    expect(await outcome({ headers: { "Authentication-Results": "" } })).toEqual(["skipped", 'No code was pushed from a code email: it isn\'t DKIM-signed by its From domain. {"ageSeconds":60}']);
  });

  it("logs nothing for mail that isn't a code email, is the owner's own, or is in Spam or Trash", async () => {
    const t = setup();
    await pushVerificationCode(t.deps, t.add({ headers: { Subject: "Invoice" }, text: "Invoice 482913 is attached.", internalDate: NOW - CODE_MAX_AGE_MS - 1 }));
    await pushVerificationCode(t.deps, t.add({ headers: { From: ACCOUNT } }));
    await pushVerificationCode(t.deps, t.add({ labelIds: ["SPAM"] }));
    await pushVerificationCode(t.deps, t.add({ labelIds: ["TRASH"] }));
    expect(t.logs).toEqual([]);
  });

  it("logs Gmail's status when a message can't be read, and nothing when it is gone", async () => {
    const t = setup();
    expect(await pushVerificationCode(t.deps, "no-such-message")).toBe("skipped");
    expect(t.logs).toEqual([]);
    t.mail.getMessage = async () => {
      throw new GmailApiError(403, "messages.get", "private detail");
    };
    expect(await pushVerificationCode(t.deps, "m1")).toBe("skipped");
    expect(t.logs).toEqual(['Couldn\'t check a message for a verification code; skipped. {"messageId":"m1","error":"GmailApiError","status":403}']);
  });

  it("records what became of each code email, without the code or the subject", async () => {
    const t = setup();
    const rows: StatusRow[] = [];
    const waiting: StatusWork[] = [];
    const run = async (extra: Parameters<typeof t.add>[0] = {}, notify: Notifier["notify"] = async () => true) => {
      rows.length = 0;
      await pushVerificationCode({ ...t.deps, status: (work) => void waiting.push(work), notifier: { notify } }, t.add(extra));
      for (const work of waiting.splice(0)) await work(async (row) => void rows.push(row));
      expect(JSON.stringify(rows)).not.toMatch(/482913|sign-in code/);
      return rows.map((r) => r.status);
    };
    expect(await run()).toEqual(["Pushover took the notification."]);
    expect(rows[0]).toMatchObject({ id: expect.stringMatching(/ code$/), from: "no-reply@acme.example", what: "Phone notification", rule: "Verification code", received: NOW - 60_000 });
    expect(await run({}, async (_note, failed) => (failed?.("user key is invalid"), false))).toEqual(['Failed: Pushover said "user key is invalid".']);
    expect(await run({}, async () => { throw new Error("boom"); })).toEqual(["Failed: Pushover didn't take the notification."]);
    expect(await run({ internalDate: NOW - CODE_MAX_AGE_MS - 1 })).toEqual(["Not sent: the email reached Sifter more than 10 minutes after it arrived."]);
    expect(await run({ headers: { "Authentication-Results": "" } })).toEqual(["Not sent: the email isn't signed by its sender's domain, so it could be forged."]);
    expect(await run({ text: "Your sign-in code is in the app." })).toEqual(["Not sent: Sifter found no single code in the email."]);
    // Ordinary mail gets no row.
    expect(await run({ headers: { Subject: "Hello" }, text: "Lunch?" })).toEqual([]);
  });
});
