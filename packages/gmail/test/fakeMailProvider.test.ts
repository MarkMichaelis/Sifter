import { describe, expect, it } from "vitest";
import { FakeMailProvider, HistoryExpiredError } from "../src/index.js";

const ACCOUNT = "user@example.com";

describe("FakeMailProvider", () => {
  it("reports added messages from history, oldest first", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const start = mail.historyId;
    const m1 = mail.addMessage({ headers: { From: "news@example.com", Subject: "One" } });
    const m2 = mail.addMessage({ headers: { From: "news@example.com", Subject: "Two" } });

    expect(await mail.listAddedMessages(start)).toEqual({ messageIds: [m1, m2], archivedThreadIds: [], historyId: mail.historyId });
    expect((await mail.listAddedMessages(mail.historyId)).messageIds).toEqual([]);
  });

  it("reports the threads you archived since a history ID, as Gmail's history of inbox removals does", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const m1 = mail.addMessage({ threadId: "t1", headers: { From: "news@example.com" } });
    const start = mail.historyId;
    mail.archiveThread("t1");
    mail.archiveThread("t1"); // nothing left in the inbox: no second removal
    expect(await mail.getMessage(m1)).toMatchObject({ labelIds: ["UNREAD"] });
    expect(await mail.listAddedMessages(start)).toEqual({ messageIds: [], archivedThreadIds: ["t1"], historyId: mail.historyId });
    expect((await mail.listAddedMessages(mail.historyId)).archivedThreadIds).toEqual([]);
  });

  it("can pretend its history has expired", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    mail.expireHistoryBefore(String(BigInt(mail.historyId) + 1n));
    await expect(mail.listAddedMessages("1")).rejects.toBeInstanceOf(HistoryExpiredError);
  });

  it("searches on the criteria it understands, newest first, and refuses the rest", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const a = mail.addMessage({ headers: { From: "News <news@example.com>", "List-Id": "<news.example.com>", Subject: "Weekly" } });
    mail.addMessage({ headers: { From: "other@example.org", Subject: "Invoice 4471" } });
    const c = mail.addMessage({ headers: { From: "news@example.com", Subject: "Your invoice" } });

    expect((await mail.search({ listId: ["news.example.com"] })).ids).toEqual([a]);
    expect((await mail.search({ from: ["news@example.com"] })).ids).toEqual([c, a]);
    expect((await mail.search({ from: ["news@example.com"], subjectWords: "invoice" })).ids).toEqual([c]);
    await expect(mail.search({ category: "promotions" })).rejects.toThrow(/can't evaluate/);
    await expect(mail.search({ subjectWords: "invoice OR receipt" })).rejects.toThrow(/can't evaluate/);
  });

  it("returns the same ID for an identical filter, as the Gmail provider does", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const first = await mail.createFilter({ listId: ["news.example.com"] }, { skipInbox: true });
    expect(first.existed).toBe(false);
    expect(await mail.createFilter({ listId: ["news.example.com"] }, { skipInbox: true })).toEqual({ id: first.id, existed: true });
    expect(mail.filters.size).toBe(1);
  });

  it("checks outgoing mail the same way the Gmail provider does", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    await expect(mail.send({ to: [ACCOUNT], subject: "Hi", text: "x", headers: { Bcc: "x@example.org" } })).rejects.toThrow(/header/);
    await expect(mail.createFilter({ listId: ["a.example.com"] }, { addLabels: ["A", "B"] })).rejects.toThrow(/one label/i);
  });

  it("searches only the inbox when asked", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const inInbox = mail.addMessage({ headers: { From: "a@b.example" }, labelIds: ["INBOX"] });
    mail.addMessage({ headers: { From: "a@b.example" }, labelIds: [] });
    expect((await mail.search({ from: ["a@b.example"] }, { inboxOnly: true })).ids).toEqual([inInbox]);
  });

  it("searches only outside the inbox when asked", async () => {
    const mail = new FakeMailProvider("user@example.com");
    mail.addMessage({ headers: { From: "a@b.example" }, labelIds: ["INBOX"] });
    const archived = mail.addMessage({ headers: { From: "a@b.example" }, labelIds: [] });
    expect((await mail.search({ from: ["a@b.example"] }, { outsideInbox: true })).ids).toEqual([archived]);
  });

  it("searches mail received since a time, and Spam and Trash when asked", async () => {
    const mail = new FakeMailProvider("user@example.com");
    mail.addMessage({ headers: { From: "a@b.example" }, internalDate: Date.UTC(2024, 0, 1) });
    const recent = mail.addMessage({ headers: { From: "a@b.example" }, internalDate: Date.UTC(2026, 0, 1) });
    const trashed = mail.addMessage({ headers: { From: "a@b.example" }, labelIds: ["TRASH"], internalDate: Date.UTC(2026, 0, 2) });
    expect((await mail.search({ from: ["a@b.example"] }, { receivedSince: Date.UTC(2025, 0, 1) })).ids).toEqual([recent]);
    expect((await mail.search({ from: ["a@b.example"] }, { receivedSince: Date.UTC(2025, 0, 1), includeSpamTrash: true })).ids).toEqual([trashed, recent]);
  });

  it("searches mail received before a time, and one quoted phrase", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const first = mail.addMessage({ headers: { From: "a@b.example" }, text: "one two three", internalDate: 1000 });
    mail.addMessage({ headers: { From: "a@b.example" }, text: "two one", internalDate: 2000 });
    expect((await mail.search({ from: ["a@b.example"] }, { receivedBefore: 2000 })).ids).toEqual([first]);
    expect((await mail.search({ hasWords: '"one two"' })).ids).toEqual([first]);
  });

  it("searches Trash too, without Spam or Sifter's own trashed mail, when asked", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const headers = { From: "a@b.example" };
    const sifters = mail.labelId("_sift/commands");
    const live = mail.addMessage({ headers, labelIds: [sifters], internalDate: 1 });
    const trashed = mail.addMessage({ headers, labelIds: ["TRASH"], internalDate: 2 });
    mail.addMessage({ headers, labelIds: ["TRASH", sifters], internalDate: 3 });
    mail.addMessage({ headers, labelIds: ["SPAM"], internalDate: 4 });
    expect((await mail.search({ from: ["a@b.example"] }, { includeTrash: true })).ids).toEqual([trashed, live]);
  });

  it("puts messages in the inbox as unread", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const id = mail.addMessage({ headers: { From: "a@b.example" }, labelIds: ["SENT"] });
    await mail.showInInbox([id]);
    expect((await mail.getMessage(id)).labelIds).toEqual(["SENT", "INBOX", "UNREAD"]);
  });

  it("moves a message out of the inbox when actions trash it", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const id = mail.addMessage({ labelIds: ["INBOX"] });
    await mail.applyActions([id], { trash: true });
    expect((await mail.getMessage(id)).labelIds).toEqual(["TRASH"]);
  });

  it("applies actions, trashes and keeps filters and sent mail for assertions", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const id = mail.addMessage({ headers: { Subject: "Hi" }, labelIds: ["INBOX", "UNREAD"] });

    await mail.applyActions([id], { addLabels: ["Receipts"], skipInbox: true, markRead: true });
    expect((await mail.getMessage(id)).labelIds).toEqual([mail.labelId("Receipts")]);
    expect(mail.labelId("Receipts")).toMatch(/^Label_/);

    await mail.trash([id]);
    expect((await mail.getMessage(id)).labelIds).toContain("TRASH");

    const { id: filterId } = await mail.createFilter({ listId: ["news.example.com"] }, { skipInbox: true });
    expect(mail.filters.get(filterId)).toEqual({ criteria: { listId: ["news.example.com"] }, actions: { skipInbox: true } });
    await mail.deleteFilter(filterId);
    await mail.deleteFilter(filterId);
    expect(mail.filters.size).toBe(0);

    const sent = await mail.send({ to: [ACCOUNT], subject: "Re: Hi", text: "ok", threadId: "t-x", headers: { "X-Sifter-Command": id } });
    expect(mail.sent).toHaveLength(1);
    const thread = await mail.getThread("t-x", ["X-Sifter-Command"]);
    expect(thread.map((m) => m.id)).toEqual([sent.id]);
    expect(thread[0]?.headers).toEqual([{ name: "X-Sifter-Command", value: id }]);
  });
});
