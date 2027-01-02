import { describe, expect, it } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import { cleanUpAfterApply, cleanUpArchivedThread, cleanUpMissedThreads, COMMAND_LABEL, commandFilter, ensureCommandFilter } from "../src/cleanup.js";

describe("the command filter", () => {
  it("labels mail to every +sift and +sifter address, marks it read and skips the inbox", () => {
    expect(commandFilter({ addresses: ["user@example.com", "User.Two@Example.org"] })).toEqual({
      criteria: { to: ["user+sift@example.com", "user+sifter@example.com", "user.two+sift@example.org", "user.two+sifter@example.org"] },
      actions: { addLabels: [COMMAND_LABEL], skipInbox: true, markRead: true },
    });
  });

  it("refuses an address with no @ rather than building a filter for the wrong address", () => {
    for (const bad of ["not-an-address", "user@", "@example.com", "a@b@example.com"]) {
      expect(() => commandFilter({ addresses: [bad] })).toThrow(bad);
    }
  });

  it("is created once, however often setup runs", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const first = await ensureCommandFilter(mail, { addresses: ["user@example.com"] });
    const again = await ensureCommandFilter(mail, { addresses: ["user@example.com"] });
    expect(again).toBe(first);
    expect(mail.filters.size).toBe(1);
  });
});

describe("clean-up after a change is applied (decision 92)", () => {
  it("trashes the question and the command before it, both from another send-as address, and leaves mail that arrived through a group", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const add = (from: string, id: string, extra: Record<string, string> = {}) =>
      mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: from, To: "user+sift@example.com", "Message-ID": `<${id}@mail.example.com>`, ...extra } });
    const group = "household@example.com";
    const own = "user@example.com";
    const first = add(group, "first");
    const question = add(own, "question", { "X-Sifter-Command": first, "X-Sifter-Asked": first, "X-Sifter-Kind": "asked" });
    const answer = add(group, "answer", { "In-Reply-To": "<question@mail.example.com>" });
    const preview = add(own, "preview", { "X-Sifter-Command": answer, "X-Sifter-Change": answer, "X-Sifter-Kind": "previewed" });
    const delivered = add(group, "delivered", { "Delivered-To": own });
    const late = add(own, "late", { "X-Sifter-Command": delivered, "X-Sifter-Change": answer, "X-Sifter-Kind": "previewed" });
    await cleanUpAfterApply(mail, { addresses: [own] }, "t1", answer, answer);
    const trashed = new Map((await mail.getThread("t1", [])).map((m) => [m.id, m.labelIds.includes("TRASH")]));
    expect([first, question, answer, preview, late, delivered].map((id) => trashed.get(id))).toEqual([true, true, true, true, true, false]);
  });

  it("ignores a delivered message that claims to be Sifter's reply about the change, and the command it names (decision 94)", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const own = "user@example.com";
    const add = (extra: Record<string, string> = {}) => mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: own, To: "user+sift@example.com", ...extra } });
    const [change, other] = [add(), add()];
    const forged = add({ "X-Sifter-Command": other, "X-Sifter-Change": change, "X-Sifter-Kind": "previewed", "Delivered-To": own });
    await cleanUpAfterApply(mail, { addresses: [own] }, "t1", change, change);
    const trashed = new Map((await mail.getThread("t1", [])).map((m) => [m.id, m.labelIds.includes("TRASH")]));
    expect([change, other, forged].map((id) => trashed.get(id))).toEqual([true, false, false]);
  });
});

describe("clean-up when you archive a conversation (decision 80)", () => {
  const owner = { addresses: ["user@example.com"] };

  /** A newsletter, your command about it, Sifter's preview, your "yes" and Sifter's confirmation, all archived. */
  function conversation() {
    const mail = new FakeMailProvider("user@example.com");
    const newsletter = mail.addMessage({ threadId: "t1", labelIds: ["CATEGORY_UPDATES"], headers: { From: "news@shop.example", Subject: "Weekly" } });
    const command = mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com", Subject: "Re: Weekly" } });
    const preview = mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com", "X-Sifter-Command": command, "X-Sifter-Kind": "previewed" } });
    const yes = mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com", Subject: "Re: Weekly" } });
    const confirmation = mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com", "X-Sifter-Command": yes, "X-Sifter-Kind": "applied" } });
    return { mail, newsletter, command, preview, yes, confirmation };
  }
  const labels = async (mail: FakeMailProvider, id: string) => (await mail.getMessage(id)).labelIds;

  it("moves Sifter's replies and the commands they answer to Trash, and leaves the email they were about alone", async () => {
    const t = conversation();
    await cleanUpArchivedThread(t.mail, owner, "t1");
    for (const id of [t.command, t.preview, t.yes, t.confirmation]) expect(await labels(t.mail, id)).toContain("TRASH");
    expect(await labels(t.mail, t.newsletter)).toEqual(["CATEGORY_UPDATES"]);
  });

  it("trashes a command sent from another send-as address, but never a message that arrived through a group, even one a reply names (decision 92)", async () => {
    const t = conversation();
    const add = (extra: Record<string, string>) => {
      const id = t.mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "household@example.com", To: "user+sift@example.com", ...extra } });
      t.mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com", "X-Sifter-Command": id } });
      return id;
    };
    const composed = add({});
    const delivered = add({ "Delivered-To": "user@example.com" });
    await cleanUpArchivedThread(t.mail, owner, "t1");
    expect(await labels(t.mail, composed)).toContain("TRASH");
    expect(await labels(t.mail, delivered)).toEqual(["SENT"]);
  });

  it("doesn't count a delivered message with your own address in From as Sifter's reply (decision 94)", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const yours = mail.addMessage({ threadId: "t2", labelIds: ["SENT"], headers: { From: "user@example.com", To: "friend@elsewhere.example" } });
    const forged = mail.addMessage({ threadId: "t2", labelIds: ["SENT"], headers: { From: "user@example.com", "X-Sifter-Command": yours, "Delivered-To": "user@example.com" } });
    await cleanUpArchivedThread(mail, owner, "t2");
    expect(await labels(mail, yours)).toEqual(["SENT"]);
    expect(await labels(mail, forged)).toEqual(["SENT"]);
  });

  it("does nothing while any message of the conversation is still in the inbox", async () => {
    const t = conversation();
    await t.mail.showInInbox([t.confirmation]);
    await cleanUpArchivedThread(t.mail, owner, "t1");
    for (const id of [t.command, t.preview, t.yes, t.confirmation]) expect(await labels(t.mail, id)).not.toContain("TRASH");
  });

  it("counts a message in Trash as out of the inbox, even if it still carries the inbox label", async () => {
    const t = conversation();
    const other = t.mail.addMessage({ threadId: "t1", labelIds: ["INBOX", "TRASH"], headers: { From: "news@shop.example" } });
    await cleanUpArchivedThread(t.mail, owner, "t1");
    expect(await labels(t.mail, t.confirmation)).toContain("TRASH");
    expect(await labels(t.mail, other)).toEqual(["INBOX", "TRASH"]);
  });

  it("keeps a command Sifter hasn't answered yet, so it is still handled", async () => {
    const t = conversation();
    const pending = t.mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com", Subject: "Re: Weekly" } });
    await cleanUpArchivedThread(t.mail, owner, "t1");
    expect(await labels(t.mail, pending)).not.toContain("TRASH");
    expect(await labels(t.mail, t.confirmation)).toContain("TRASH");
  });

  it("touches nothing in a conversation without one of Sifter's own replies, since anyone can add Sifter's headers", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const yours = mail.addMessage({ threadId: "t2", labelIds: ["SENT"], headers: { From: "user@example.com", To: "friend@elsewhere.example" } });
    // Claims to be Sifter's reply, but you didn't send it.
    const forged = mail.addMessage({ threadId: "t2", labelIds: [], headers: { From: "user@example.com", "X-Sifter-Command": yours } });
    await cleanUpArchivedThread(mail, owner, "t2");
    expect(await labels(mail, yours)).toEqual(["SENT"]);
    expect(await labels(mail, forged)).toEqual([]);
  });

  it("leaves your other sent mail and anything a forged Sifter header names, even beside a real Sifter reply", async () => {
    const t = conversation();
    const note = t.mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: "user@example.com", To: "friend@elsewhere.example" } });
    const forged = t.mail.addMessage({ threadId: "t1", labelIds: [], headers: { From: "user@example.com", "X-Sifter-Command": note } });
    await cleanUpArchivedThread(t.mail, owner, "t1");
    expect(await labels(t.mail, note)).toEqual(["SENT"]);
    expect(await labels(t.mail, forged)).toEqual([]);
    expect(await labels(t.mail, t.confirmation)).toContain("TRASH");
  });

  it("is safe to repeat and asks Gmail to trash nothing already in Trash", async () => {
    const t = conversation();
    await cleanUpArchivedThread(t.mail, owner, "t1");
    const trashed: string[][] = [];
    const trash = t.mail.trash.bind(t.mail);
    t.mail.trash = async (ids) => (trashed.push([...ids]), trash(ids));
    await cleanUpArchivedThread(t.mail, owner, "t1");
    expect(trashed).toEqual([]);
  });

  it("does nothing for a conversation Gmail no longer has, and passes on any other failure", async () => {
    const mail = new FakeMailProvider("user@example.com");
    mail.getThread = async () => {
      throw new GmailApiError(404, "threads.get", "not found");
    };
    await expect(cleanUpArchivedThread(mail, owner, "gone")).resolves.toBe(false);
    mail.getThread = async () => {
      throw new GmailApiError(500, "threads.get", "backend error");
    };
    await expect(cleanUpArchivedThread(mail, owner, "t1")).rejects.toBeInstanceOf(GmailApiError);
  });
});

describe("the daily look for archived conversations whose clean-up was missed (#262)", () => {
  const owner = { addresses: ["user@example.com"] };
  const HOUR = 60 * 60 * 1000;
  const NOW = Date.UTC(2027, 0, 2);
  const TO = "user+sift@example.com";
  const labels = async (mail: FakeMailProvider, id: string) => (await mail.getMessage(id)).labelIds;
  const sweep = (mail: FakeMailProvider, options: { now?: () => number; deadline?: number } = {}) => cleanUpMissedThreads(mail, owner, { now: options.now ?? (() => NOW), deadline: options.deadline ?? NOW + HOUR });

  /** A command and Sifter's answer to it, received `age` ago. */
  function answered(mail: FakeMailProvider, threadId: string, age: number, where: string[] = []) {
    const at = { threadId, internalDate: NOW - age };
    const command = mail.addMessage({ ...at, labelIds: ["SENT"], headers: { From: "user@example.com", To: TO } });
    const reply = mail.addMessage({ ...at, labelIds: ["SENT", ...where], headers: { From: "user@example.com", To: TO, "X-Sifter-Command": command, "X-Sifter-Kind": "applied" } });
    return { command, reply };
  }

  it("moves Sifter's messages in an archived conversation to Trash, and leaves one still in the inbox alone", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const missed = answered(mail, "missed", 48 * HOUR);
    const open = answered(mail, "open", 48 * HOUR, ["INBOX"]);
    expect(await sweep(mail)).toBe(1);
    for (const id of [missed.command, missed.reply]) expect(await labels(mail, id)).toContain("TRASH");
    for (const id of [open.command, open.reply]) expect(await labels(mail, id)).not.toContain("TRASH");
    expect(await sweep(mail)).toBe(0);
  });

  it("leaves a conversation with a message of the last hour, which may still be on its way to the inbox", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const old = answered(mail, "busy", 48 * HOUR);
    const fresh = answered(mail, "busy", HOUR / 2);
    expect(await sweep(mail)).toBe(0);
    for (const id of [old.reply, fresh.reply]) expect(await labels(mail, id)).not.toContain("TRASH");
  });

  it("looks back 30 days only", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const old = answered(mail, "old", 31 * 24 * HOUR);
    expect(await sweep(mail)).toBe(0);
    expect(await labels(mail, old.reply)).not.toContain("TRASH");
  });

  it("goes on to the other conversations when one fails", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const other = answered(mail, "other", 72 * HOUR);
    answered(mail, "fails", 48 * HOUR);
    const getThread = mail.getThread.bind(mail);
    mail.getThread = async (id, headers) => {
      if (id === "fails") throw new GmailApiError(500, "threads.get", "backend error");
      return getThread(id, headers);
    };
    expect(await sweep(mail)).toBe(1);
    expect(await labels(mail, other.reply)).toContain("TRASH");
  });

  it("stops at its deadline", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const t = answered(mail, "t1", 48 * HOUR);
    expect(await sweep(mail, { deadline: NOW })).toBe(0);
    expect(await labels(mail, t.reply)).not.toContain("TRASH");
  });
});
