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
  const handlers = createHandlers(config, {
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
  return { mail, topics, changes, rules, enforced, providers, handlers, command };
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

describe("the production dependencies", () => {
  it("are built from the settings file without calling anything", () => {
    const deps = productionDependencies(config, { fetch: async () => { throw new Error("no network in this test"); } });
    expect(deps.mailFor(ACCOUNT).account).toBe(ACCOUNT);
    expect(typeof deps.ai.interpret).toBe("function");
  });
});
