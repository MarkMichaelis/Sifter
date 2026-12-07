import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import type { AiClient, Interpretation } from "@sifter/ai";
import { InMemoryChangeStore, InMemoryRuleStore } from "@sifter/app";
import { parseConfig } from "../src/config.js";
import { COMMAND_LABEL } from "../src/cleanup.js";
import { InMemoryProcessingStateStore } from "../src/notifications.js";
import { createHandlers, productionDependencies } from "../src/wiring.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2026, 11, 7);

const config = parseConfig(
  JSON.stringify({
    projectId: "my-sifter",
    ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
    accounts: [{ address: "User@Example.com", aliases: ["alias@example.com"] }],
  }),
);

const createRule: Interpretation = {
  intent: "create",
  rule: { name: "Acme billing", criteria: { listId: ["billing.acme.example"] }, actions: { addLabels: ["Receipts"], skipInbox: true } },
};

function setup() {
  const mail = new FakeMailProvider(ACCOUNT);
  const topics: string[] = [];
  const watch = mail.watch.bind(mail);
  mail.watch = async (labels, topic) => (topics.push(topic), watch(labels, topic));
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const enforced: string[] = [];
  const listRules = rules.listRules.bind(rules);
  // enforceRules lists the account's rules for every message it checks.
  rules.listRules = async (account) => (enforced.push(account), listRules(account));
  const ai: AiClient = { interpret: async () => createRule };
  const processing = new InMemoryProcessingStateStore();
  const providers: string[] = [];
  const prepared: string[] = [];
  const handlers = createHandlers(config, {
    prepareAccount: async (account) => void prepared.push(account),
    mailFor: (account) => (providers.push(account), mail),
    ai,
    changes,
    rules,
    processing,
    now: () => NOW,
  });
  function command(text: string) {
    return mail.addMessage({
      threadId: "t1",
      labelIds: ["SENT"],
      headers: { From: "alias@example.com", To: "user+sift@example.com", Subject: "Sifter", "Message-ID": "<cmd-1@mail.example.com>" },
      text,
      internalDate: NOW,
    });
  }
  return { mail, topics, changes, rules, enforced, providers, prepared, handlers, command };
}

describe("the wired service", () => {
  it("runs the daily job for each configured account: the command filter, and the watch on the configured topic", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    expect(t.topics).toEqual(["projects/my-sifter/topics/sifter-gmail"]);
    expect([...t.mail.filters.values()][0]?.actions).toMatchObject({ addLabels: [COMMAND_LABEL] });
  });

  it("answers a command from the owner's alias with a preview, then runs Sifter's own rules on it", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    const id = t.command("Label mail from the Acme billing list Receipts and skip the inbox.");
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId });
    const change = await t.changes.get(ACCOUNT, id);
    expect(change?.status).toBe("pending");
    expect(t.mail.sent.some((m) => m.threadId === "t1")).toBe(true);
    expect(t.enforced).toContain(ACCOUNT);
    // The account's rules Sheet is made ready before its mail is handled.
    expect(t.prepared).toContain(ACCOUNT);
    // The mailbox is reached for the configured account only.
    expect(new Set(t.providers)).toEqual(new Set([ACCOUNT]));
  });

  it("handles a message once, however many notifications name it", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    t.command("Label mail from the Acme billing list Receipts and skip the inbox.");
    const historyId = t.mail.historyId;
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId });
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId });
    expect(t.mail.sent).toHaveLength(1);
  });
});

describe("two accounts", () => {
  it("keep their mail, owners and changes apart, even when one account's alias is the other's address", async () => {
    const two = parseConfig(
      JSON.stringify({
        projectId: "my-sifter",
        ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
        accounts: [{ address: "a@example.com", aliases: ["b@example.com"] }, { address: "b@example.com" }],
      }),
    );
    const mails = { "a@example.com": new FakeMailProvider("a@example.com"), "b@example.com": new FakeMailProvider("b@example.com") };
    const changes = new InMemoryChangeStore();
    const handlers = createHandlers(two, {
      mailFor: (account) => mails[account as keyof typeof mails],
      ai: { interpret: async () => createRule },
      changes,
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      now: () => NOW,
    });
    await handlers.onDailyJob();
    // Sent from b's address in a's mailbox: b is a's alias, so it is a's command.
    const id = mails["a@example.com"].addMessage({
      threadId: "t1",
      labelIds: ["SENT"],
      headers: { From: "b@example.com", To: "a+sift@example.com", Subject: "Sifter", "Message-ID": "<cmd-2@mail.example.com>" },
      text: "Label mail from the Acme billing list Receipts and skip the inbox.",
      internalDate: NOW,
    });
    await handlers.onGmailNotification({ emailAddress: "a@example.com", historyId: mails["a@example.com"].historyId });
    expect((await changes.get("a@example.com", id))?.status).toBe("pending");
    expect(await changes.get("b@example.com", id)).toBeUndefined();
    expect(mails["b@example.com"].sent).toHaveLength(0);
    // a's address is not b's alias, so the same mail in b's mailbox would not be b's command.
    const other = mails["b@example.com"].addMessage({
      threadId: "t2",
      labelIds: ["SENT"],
      headers: { From: "a@example.com", To: "b+sift@example.com", Subject: "Sifter", "Message-ID": "<cmd-3@mail.example.com>" },
      text: "Label mail from the Acme billing list Receipts and skip the inbox.",
      internalDate: NOW,
    });
    await handlers.onGmailNotification({ emailAddress: "b@example.com", historyId: mails["b@example.com"].historyId });
    expect(await changes.get("b@example.com", other)).toBeUndefined();
    expect(mails["b@example.com"].sent).toHaveLength(0);
  });

  it("still renew the watch of an account that can't be made ready, then report it so the job is retried", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const topics: string[] = [];
    const watch = mail.watch.bind(mail);
    mail.watch = async (labels, topic) => (topics.push(topic), watch(labels, topic));
    const handlers = createHandlers(config, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      prepareAccount: async () => {
        throw new Error("Drive unavailable");
      },
      now: () => NOW,
    });
    mail.addMessage({
      threadId: "t1",
      labelIds: ["SENT"],
      headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "Sifter", "Message-ID": "<cmd-4@mail.example.com>" },
      text: "Label mail from the Acme billing list Receipts and skip the inbox.",
      internalDate: NOW - 60_000,
    });
    await expect(handlers.onDailyJob()).rejects.toThrow();
    expect(topics).toHaveLength(1);
    // Its mail waits: the catch-up doesn't answer a command without the account's rules Sheet.
    expect(mail.sent).toHaveLength(0);
    // A notification waits for the account to be ready: it fails, so Pub/Sub retries it.
    mail.addMessage({ headers: { From: "news@acme.example", To: ACCOUNT }, internalDate: NOW });
    await expect(handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId })).rejects.toThrow("Drive unavailable");
  });

  it("refuse an account the settings file doesn't list", async () => {
    const t = setup();
    await expect(t.handlers.onGmailNotification({ emailAddress: "stranger@example.com", historyId: "5" })).rejects.toThrow();
  });
});

describe("the production dependencies", () => {
  it("are built from the settings file without calling anything", () => {
    const deps = productionDependencies(config, { fetch: async () => { throw new Error("no network in this test"); } });
    expect(deps.mailFor(ACCOUNT).account).toBe(ACCOUNT);
    expect(typeof deps.ai.interpret).toBe("function");
  });
});
