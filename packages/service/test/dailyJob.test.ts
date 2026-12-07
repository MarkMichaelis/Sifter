import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { runDailyJob } from "../src/dailyJob.js";
import { COMMAND_LABEL } from "../src/cleanup.js";
import { InMemoryProcessingStateStore, NotificationProcessor } from "../src/notifications.js";

const ACCOUNT = "user@example.com";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 7);

function setup() {
  const mail = new FakeMailProvider(ACCOUNT);
  const store = new InMemoryProcessingStateStore();
  const handled: string[] = [];
  const watched: string[][] = [];
  const watch = mail.watch.bind(mail);
  mail.watch = async (labels, topic) => (watched.push([...labels]), watch(labels, topic));
  const processor = new NotificationProcessor({ listAddedMessages: (_a, start) => mail.listAddedMessages(start) }, store, async (_a, id) => void handled.push(id), { now: () => NOW });
  const accounts = [{ account: ACCOUNT, owner: { addresses: [ACCOUNT] }, mail }];
  const run = () => runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => NOW });
  return { mail, store, handled, watched, run };
}

describe("the daily job", () => {
  it("makes sure of the command filter, renews the watch on the inbox and command label, and starts the cursor", async () => {
    const t = setup();
    await t.run();
    expect([...t.mail.filters.values()]).toEqual([{ criteria: { to: ["user+sift@example.com", "user+sifter@example.com"] }, actions: { addLabels: [COMMAND_LABEL], skipInbox: true, markRead: true } }]);
    expect(t.watched).toEqual([["INBOX", COMMAND_LABEL]]);
    expect(await t.store.getCursor(ACCOUNT)).toBe(t.mail.historyId);
    await t.run();
    expect(t.mail.filters.size).toBe(1);
  });

  it("catches up on commands of the last 8 days that no notification handled, oldest first, and only once", async () => {
    const t = setup();
    const old = t.mail.addMessage({ headers: { To: "user+sift@example.com" }, internalDate: NOW - 10 * DAY });
    const first = t.mail.addMessage({ headers: { To: "user+sift@example.com" }, internalDate: NOW - 3 * DAY });
    const second = t.mail.addMessage({ headers: { To: "user+sifter@example.com" }, internalDate: NOW - 1 * DAY });
    t.mail.addMessage({ headers: { To: "someone@example.com" }, internalDate: NOW - DAY });
    await t.run();
    expect(t.handled).toEqual([first, second]);
    expect(t.handled).not.toContain(old);
    await t.run();
    expect(t.handled).toEqual([first, second]);
  });

  it("goes on to the other accounts when one fails, then reports the failure", async () => {
    const t = setup();
    const other = new FakeMailProvider("other@example.com");
    other.watch = async () => {
      throw new Error("Gmail unavailable");
    };
    const processor = new NotificationProcessor({ listAddedMessages: (_a, start) => t.mail.listAddedMessages(start) }, t.store, async () => undefined, { now: () => NOW });
    const accounts = [
      { account: "other@example.com", owner: { addresses: ["other@example.com"] }, mail: other },
      { account: ACCOUNT, owner: { addresses: [ACCOUNT] }, mail: t.mail },
    ];
    await expect(runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => NOW })).rejects.toThrow(/other@example.com/);
    expect(t.watched).toHaveLength(1);
  });
});
