import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { DAILY_JOB_BUDGET_MS, finishMissedCleanUps, MISSED_CLEAN_UP_MS, runDailyJob } from "../src/dailyJob.js";
import { RetryLaterError } from "../src/server.js";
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
  const run = (options: { limit?: number } = {}) => runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => NOW, catchUpLimit: options.limit });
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
    // Added last but received earliest: received order wins, not the order Sifter saw it.
    const earliest = t.mail.addMessage({ headers: { To: "user+sift@example.com" }, internalDate: NOW - 5 * DAY });
    t.mail.addMessage({ headers: { To: "someone@example.com" }, internalDate: NOW - DAY });
    await t.run();
    expect(t.handled).toEqual([earliest, first, second]);
    expect(t.handled).not.toContain(old);
    await t.run();
    expect(t.handled).toEqual([earliest, first, second]);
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

  it("gives each account's filter check and watch a time limit, side by side, and goes on to the others", async () => {
    const t = setup();
    const stalled = new FakeMailProvider("stalled@example.com");
    stalled.watch = () => new Promise(() => undefined);
    const started: string[] = [];
    const ensure = stalled.createFilter.bind(stalled);
    stalled.createFilter = async (c, a) => (started.push("stalled"), ensure(c, a));
    const processor = new NotificationProcessor({ listAddedMessages: (_a, start) => t.mail.listAddedMessages(start) }, t.store, async (_a, id) => void t.handled.push(id), { now: () => NOW });
    const waiting = t.mail.addMessage({ headers: { To: "user+sift@example.com" }, internalDate: NOW - DAY });
    const accounts = [
      { account: "stalled@example.com", owner: { addresses: ["stalled@example.com"] }, mail: stalled },
      { account: ACCOUNT, owner: { addresses: [ACCOUNT] }, mail: t.mail },
    ];
    const error = await runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => NOW, watchTimeoutMs: 20 }).catch((e: unknown) => e);
    expect(started).toEqual(["stalled"]);
    expect((error as Error).message).toBe("The daily job failed for stalled@example.com.");
    expect(error).not.toBeInstanceOf(RetryLaterError);
    expect(t.handled).toEqual([waiting]);
  });

  it("starts an account's watch without waiting for another's", async () => {
    const t = setup();
    const first = new FakeMailProvider("first@example.com");
    const watch = first.watch.bind(first);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    // The first account's watch is renewed only once the second's has begun.
    first.watch = async (labels, topic) => (await gate, watch(labels, topic));
    const second = t.mail.watch.bind(t.mail);
    t.mail.watch = async (labels, topic) => (open(), second(labels, topic));
    const processor = new NotificationProcessor({ listAddedMessages: (_a, start) => t.mail.listAddedMessages(start) }, t.store, async () => undefined, { now: () => NOW });
    const accounts = [
      { account: "first@example.com", owner: { addresses: ["first@example.com"] }, mail: first },
      { account: ACCOUNT, owner: { addresses: [ACCOUNT] }, mail: t.mail },
    ];
    await runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => NOW, watchTimeoutMs: 500 });
  });

  it("renews every account's watch before any catch-up, and shares one time budget across the job", async () => {
    let clock = NOW;
    const busy = new FakeMailProvider("busy@example.com");
    const quiet = new FakeMailProvider("quiet@example.com");
    const store = new InMemoryProcessingStateStore();
    const order: string[] = [];
    for (const [name, mail] of [["busy", busy], ["quiet", quiet]] as const) {
      const watch = mail.watch.bind(mail);
      mail.watch = async (labels, topic) => (order.push(`watch ${name}`), watch(labels, topic));
    }
    busy.addMessage({ headers: { To: "busy+sift@example.com" }, internalDate: NOW - DAY });
    busy.addMessage({ headers: { To: "busy+sift@example.com" }, internalDate: NOW - DAY / 2 });
    quiet.addMessage({ headers: { To: "quiet+sift@example.com" }, internalDate: NOW - DAY });
    const mails: Record<string, FakeMailProvider> = { "busy@example.com": busy, "quiet@example.com": quiet };
    const processor = new NotificationProcessor(
      { listAddedMessages: (account, start) => mails[account]!.listAddedMessages(start) },
      store,
      async (account, id) => {
        order.push(`handle ${account} ${id}`);
        // The first busy command uses the whole budget.
        if (account === "busy@example.com") clock += DAILY_JOB_BUDGET_MS;
      },
      { now: () => clock },
    );
    const accounts = [
      { account: "busy@example.com", owner: { addresses: ["busy@example.com"] }, mail: busy },
      { account: "quiet@example.com", owner: { addresses: ["quiet@example.com"] }, mail: quiet },
    ];
    const job = runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => clock });
    await expect(job).rejects.toBeInstanceOf(RetryLaterError);
    expect(order.slice(0, 2)).toEqual(["watch busy", "watch quiet"]);
    // The busy account's second command and the quiet account's catch-up wait for the retry.
    expect(order.filter((o) => o.startsWith("handle"))).toHaveLength(1);
  });

  it("reports a busy or out-of-time run as retry-later, not as a failure", async () => {
    const t = setup();
    const processor = new NotificationProcessor({ listAddedMessages: (_a, start) => t.mail.listAddedMessages(start) }, t.store, async () => undefined, { now: () => NOW });
    processor.process = async () => {
      throw new RetryLaterError("busy");
    };
    const accounts = [{ account: ACCOUNT, owner: { addresses: [ACCOUNT] }, mail: t.mail }];
    await expect(runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => NOW })).rejects.toBeInstanceOf(RetryLaterError);
  });

  it("skips an account's catch-up when its history processing fails, and goes on to the others", async () => {
    const t = setup();
    const other = new FakeMailProvider("other@example.com");
    other.addMessage({ headers: { To: "other+sift@example.com" }, internalDate: NOW - DAY });
    const mine = t.mail.addMessage({ headers: { To: "user+sift@example.com" }, internalDate: NOW - DAY });
    const handled: string[] = [];
    const processor = new NotificationProcessor({ listAddedMessages: (_a, start) => t.mail.listAddedMessages(start) }, t.store, async (account, id) => void handled.push(`${account} ${id}`), { now: () => NOW });
    const process = processor.process.bind(processor);
    processor.process = async (n) => {
      if (n.emailAddress === "other@example.com") throw new Error("history unavailable");
      return process(n);
    };
    const accounts = [
      { account: "other@example.com", owner: { addresses: ["other@example.com"] }, mail: other },
      { account: ACCOUNT, owner: { addresses: [ACCOUNT] }, mail: t.mail },
    ];
    await expect(runDailyJob(accounts, { processor, topicName: "projects/p/topics/gmail", now: () => NOW })).rejects.toThrow(/other@example.com/);
    expect(handled).toEqual([`${ACCOUNT} ${mine}`]);
  });

  it("fails the account, after catching up what it found, when the search reaches the limit", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.mail.addMessage({ headers: { To: "user+sift@example.com" }, internalDate: NOW - DAY + i });
    await expect(t.run({ limit: 2 })).rejects.toThrow(/user@example.com/);
    expect(t.handled).toHaveLength(2);
  });
});

describe("finishing missed clean-ups (#262)", () => {
  it("waits for the account's other work, stops after 45 seconds, and goes on to the next account after a failure", async () => {
    let clock = NOW;
    const answered = (mail: FakeMailProvider, threadId: string) => {
      const at = { threadId, labelIds: ["SENT"], internalDate: NOW - 2 * DAY };
      const command = mail.addMessage({ ...at, headers: { From: ACCOUNT, To: "user+sift@example.com" } });
      return mail.addMessage({ ...at, headers: { From: ACCOUNT, To: "user+sift@example.com", "X-Sifter-Command": command } });
    };
    const broken = new FakeMailProvider("broken@example.com");
    broken.search = async () => {
      throw new Error("Gmail is busy");
    };
    const mail = new FakeMailProvider(ACCOUNT);
    const second = answered(mail, "second");
    const first = answered(mail, "first");
    const order: string[] = [];
    const trash = mail.trash.bind(mail);
    mail.trash = async (ids) => (order.push("trash"), (clock += MISSED_CLEAN_UP_MS), trash(ids));
    const processor = new NotificationProcessor({ listAddedMessages: (_a, start) => mail.listAddedMessages(start) }, new InMemoryProcessingStateStore(), async () => undefined, { now: () => clock });
    const other = processor.exclusive(ACCOUNT, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("other work");
    });
    const accounts = [
      { account: "broken@example.com", owner: { addresses: ["broken@example.com"] }, mail: broken },
      { account: ACCOUNT, owner: { addresses: [ACCOUNT] }, mail },
    ];
    await finishMissedCleanUps(accounts, { processor, now: () => clock, deadline: NOW + DAILY_JOB_BUDGET_MS });
    await other;
    expect(order).toEqual(["other work", "trash"]);
    expect((await mail.getMessage(first)).labelIds).toContain("TRASH");
    expect((await mail.getMessage(second)).labelIds).not.toContain("TRASH");
  });
});
