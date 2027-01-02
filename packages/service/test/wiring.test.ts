import { describe, expect, it, vi } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import type { AiClient, Interpretation } from "@sifter/ai";
import { InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, type StoredRule } from "@sifter/app";
import { parseConfig } from "../src/config.js";
import { COMMAND_LABEL } from "../src/cleanup.js";
import { SIFTER_IMPORT_HEADER } from "../src/commandIntake.js";
import { FIRST_IMPORT_ID, InMemoryImportOffers } from "../src/firstRun.js";
import { DEFAULT_HANDLER_TIMEOUT_MS, InMemoryProcessingStateStore } from "../src/notifications.js";
import type { PushNote } from "../src/pushover.js";
import { RetryLaterError } from "../src/server.js";
import { createHandlers, productionDependencies, runningSignal, STATUS_WAIT_MS } from "../src/wiring.js";

const ACCOUNT = "user@example.com";
const NOW = Date.UTC(2026, 11, 7);

const CONFIG_JSON = JSON.stringify({
  projectId: "my-sifter",
  ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
  accounts: [{ address: "User@Example.com", aliases: ["alias@example.com"] }],
});
const config = parseConfig(CONFIG_JSON);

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
  const script = { interpretation: createRule };
  const ai: AiClient = { interpret: async () => script.interpretation };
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
  return Object.assign(script, { mail, topics, changes, rules, enforced, providers, prepared, handlers, command });
}

describe("the wired service", () => {
  it("runs the daily job for each configured account: the command filter, and the watch on the configured topic", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    expect(t.topics).toEqual(["projects/my-sifter/topics/sifter-gmail"]);
    expect([...t.mail.filters.values()][0]?.actions).toMatchObject({ addLabels: [COMMAND_LABEL] });
  });

  describe("the daily look for missed clean-ups (#262)", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const archived = (t: ReturnType<typeof setup>) => {
      const at = { threadId: "old", labelIds: ["SENT"], internalDate: NOW - 10 * DAY };
      const command = t.mail.addMessage({ ...at, headers: { From: ACCOUNT, To: "user+sift@example.com" } });
      return t.mail.addMessage({ ...at, headers: { From: ACCOUNT, To: "user+sift@example.com", "X-Sifter-Command": command } });
    };

    it("moves Sifter's messages in an archived conversation to Trash", async () => {
      const t = setup();
      const reply = archived(t);
      await t.handlers.onDailyJob();
      expect((await t.mail.getMessage(reply)).labelIds).toContain("TRASH");
    });

    it("moves nothing while a command of the account can't be finished, since its reply may not be in the inbox yet", async () => {
      const t = setup();
      const reply = archived(t);
      t.mail.addMessage({ threadId: "t2", labelIds: ["SENT"], headers: { From: ACCOUNT, To: "user+sift@example.com" }, text: "Skip the inbox for Acme.", internalDate: NOW - DAY });
      t.mail.showInInbox = async () => {
        throw new GmailApiError(503, "messages.batchModify", "backend error");
      };
      await expect(t.handlers.onDailyJob()).rejects.toThrow();
      await expect(t.handlers.onDailyJob()).rejects.toThrow();
      expect(t.mail.sent).toHaveLength(1);
      expect((await t.mail.getMessage(reply)).labelIds).not.toContain("TRASH");
    });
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

  describe("a command from a group's address set up in Gmail (decision 92)", () => {
    const GROUP = "household@example.com";
    const send = (t: ReturnType<typeof setup>, extra: Record<string, string> = {}, text = "Skip the inbox for Acme billing.") =>
      t.mail.addMessage({
        threadId: "t1",
        labelIds: ["SENT"],
        headers: { From: `The Users <${GROUP}>`, To: "user+sifter@example.com", Subject: "Sifter", "Message-ID": "<cmd-9@mail.example.com>", ...extra },
        text,
        internalDate: NOW,
      });
    const notify = (t: ReturnType<typeof setup>) => t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId });

    it("is previewed, applied and cleaned up, with every reply sent to the Sifter address and none to the group", async () => {
      const t = setup();
      await t.handlers.onDailyJob();
      t.mail.sendAsAddresses.push(GROUP);
      const id = send(t);
      await notify(t);
      expect((await t.changes.get(ACCOUNT, id))?.status).toBe("pending");
      const preview = (await t.mail.getThread("t1", ["Message-ID"])).find((m) => m.id !== id)!;
      const yes = send(t, { "Message-ID": "<cmd-10@mail.example.com>", "In-Reply-To": preview.headers.find((h) => h.name === "Message-ID")!.value }, "yes");
      await notify(t);
      expect((await t.changes.get(ACCOUNT, id))?.status).toBe("applied");
      expect(t.mail.sent.length).toBe(2);
      for (const sent of t.mail.sent) expect(sent.to).toEqual(["user+sifter@example.com"]);
      const labels = new Map((await t.mail.getThread("t1", [])).map((m) => [m.id, m.labelIds]));
      for (const command of [id, yes]) expect(labels.get(command)).toContain("TRASH");
    });

    it("goes to Trash with Sifter's reply once you archive the conversation", async () => {
      const t = setup();
      await t.handlers.onDailyJob();
      t.mail.sendAsAddresses.push(GROUP);
      const id = send(t);
      await notify(t);
      t.mail.archiveThread("t1");
      await notify(t);
      for (const m of await t.mail.getThread("t1", [])) expect([m.id, m.labelIds]).toEqual([m.id, expect.arrayContaining(["TRASH"])]);
      expect(id).toBeTruthy();
    });

    it("gets one reply naming the address to use when Gmail doesn't list the sender, and changes nothing", async () => {
      const t = setup();
      await t.handlers.onDailyJob();
      const id = send(t);
      await notify(t);
      await t.handlers.onDailyJob();
      expect(await t.changes.get(ACCOUNT, id)).toBeUndefined();
      expect(t.mail.sent).toHaveLength(1);
      const [sent] = t.mail.sent;
      expect(sent!.to).toEqual(["user+sifter@example.com"]);
      expect(sent!.threadId).toBe("t1");
      expect(sent!.text).toContain(GROUP);
      expect(sent!.text).toContain(ACCOUNT);
    });

    it("is told to use the mailbox's own address when Gmail won't list the others", async () => {
      const t = setup();
      await t.handlers.onDailyJob();
      t.mail.listSendAsAddresses = async () => { throw new GmailApiError(403, "sendAs.list", "Insufficient Permission"); };
      send(t);
      await notify(t);
      expect(t.mail.sent.map((m) => m.text)).toEqual([expect.stringContaining(`send the command again from ${ACCOUNT}.`)]);
      expect(t.mail.sent[0]!.text).not.toContain("Send mail as");
    });

    it("isn't sent a second reply when the message is handled again", async () => {
      const t = setup();
      await t.handlers.onDailyJob();
      const id = send(t);
      const reply = t.mail.showInInbox.bind(t.mail);
      let failed = false;
      t.mail.showInInbox = async (ids) => {
        if (!failed) {
          failed = true;
          throw new GmailApiError(503, "messages.batchModify", "Unavailable");
        }
        return reply(ids);
      };
      await expect(notify(t)).rejects.toThrow();
      await notify(t);
      expect(t.mail.sent).toHaveLength(1);
      expect((await t.mail.getThread("t1", [])).find((m) => m.id !== id)!.labelIds).toContain("INBOX");
    });

    it("is neither obeyed nor answered when it arrived through the group", async () => {
      const t = setup();
      await t.handlers.onDailyJob();
      t.mail.sendAsAddresses.push(GROUP);
      const id = send(t, { "Delivered-To": ACCOUNT, "X-Original-From": "stranger@else.example" });
      await notify(t);
      expect(await t.changes.get(ACCOUNT, id)).toBeUndefined();
      expect(t.mail.sent).toEqual([]);
    });
  });

  it("moves the command and Sifter's reply to Trash once you archive the conversation (decision 80)", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    const newsletter = t.mail.addMessage({ threadId: "t1", labelIds: ["INBOX"], headers: { From: "news@shop.example", Subject: "Weekly" } });
    const id = t.command("Label mail from the Acme billing list Receipts and skip the inbox.");
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId });
    const thread = async () => t.mail.getThread("t1", []);
    const reply = (await thread()).find((m) => m.id !== id && m.id !== newsletter)!;
    expect(reply.labelIds).toContain("INBOX");

    t.mail.archiveThread("t1");
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId });

    const after = new Map((await thread()).map((m) => [m.id, m.labelIds]));
    expect(after.get(id)).toContain("TRASH");
    expect(after.get(reply.id)).toContain("TRASH");
    expect(after.get(newsletter)).not.toContain("TRASH");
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

describe("a rule waiting for a forwarding address", () => {
  it("is finished by the daily job once the address has confirmed", async () => {
    const t = setup();
    t.mail.mayAddForwarding = true;
    t.interpretation = { intent: "create", rule: { name: "Acme", criteria: { from: ["billing@acme.example"] }, actions: { forwardTo: "books@else.example" } } };
    await t.handlers.onDailyJob();
    const id = t.command("Forward mail from billing@acme.example to books@else.example.");
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId });
    const change = (await t.changes.get(ACCOUNT, id))!;
    await t.changes.replace({ ...change, waitingSince: NOW }, 1);
    await t.changes.setWaiting(ACCOUNT, id, true);
    t.mail.forwardingAddresses.push({ address: "books@else.example", accepted: true });
    await t.handlers.onDailyJob();
    expect((await t.changes.get(ACCOUNT, id))?.status).toBe("applied");
    expect(await t.changes.listWaiting(ACCOUNT)).toEqual([]);
  });

  it("asks for the sharing scope in a token of its own, so leaving it unauthorized breaks nothing else", async () => {
    const scopes: string[] = [];
    const deps = productionDependencies(config, {
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/email")) return new Response("runtime@my-sifter.iam.gserviceaccount.com");
        if (url.endsWith("/token") && url.startsWith("http://metadata")) return Response.json({ access_token: "runtime", expires_in: 3600 });
        if (url.endsWith(":signJwt")) {
          const { payload } = JSON.parse(String(init?.body)) as { payload: string };
          scopes.push((JSON.parse(payload) as { scope: string }).scope);
          return Response.json({ signedJwt: scopes.at(-1) });
        }
        if (url.startsWith("https://oauth2.googleapis.com/")) {
          return String(init?.body).includes("sharing") ? Response.json({ error: "unauthorized_client" }, { status: 401 }) : Response.json({ access_token: "mailbox", expires_in: 3600 });
        }
        return Response.json({});
      },
    });
    const mail = deps.mailFor(ACCOUNT);
    expect(await mail.canAddForwardingAddress()).toBe(false);
    expect(await mail.listForwardingAddresses()).toEqual([]);
    expect(scopes).toHaveLength(2);
    expect(scopes[0]).toBe("https://www.googleapis.com/auth/gmail.settings.sharing");
    expect(scopes[1]).not.toContain("sharing");
  });
});

describe("the signal of the work in hand", () => {
  it("reaches the calls made for a message and for the daily job, and nothing outside them", async () => {
    const t = setup();
    const seen: Array<AbortSignal | undefined> = [];
    const listRules = t.rules.listRules.bind(t.rules);
    t.rules.listRules = async (account) => (seen.push(runningSignal()), listRules(account));
    const watch = t.mail.watch.bind(t.mail);
    t.mail.watch = async (labels, topic) => (seen.push(runningSignal()), watch(labels, topic));
    await t.handlers.onDailyJob();
    const inJob = seen.length;
    expect(inJob).toBeGreaterThan(0);
    t.command("Label mail from the Acme billing list Receipts and skip the inbox.");
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId });
    expect(seen.length).toBeGreaterThan(inJob);
    for (const signal of seen) expect(signal).toBeInstanceOf(AbortSignal);
    expect(runningSignal()).toBeUndefined();
  });

  it("ends the waits of Sheets and Drive calls when the message runs out of time", async () => {
    const limited: string[] = [];
    const withSheet = parseConfig(JSON.stringify({ ...JSON.parse(CONFIG_JSON), accounts: [{ address: ACCOUNT, spreadsheetId: "RulesSheet0000000000000000" }, { address: "new@example.com" }] }));
    const production = productionDependencies(withSheet, {
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/email")) return new Response("runtime@my-sifter.iam.gserviceaccount.com");
        if (url.endsWith(":signJwt")) return Response.json({ signedJwt: "jwt" });
        if (url.includes("token")) return Response.json({ access_token: "token", expires_in: 3600 });
        if (url.includes("firestore")) return Response.json((JSON.parse(String(init?.body)) as { documents: string[] }).documents.map((missing) => ({ missing })));
        limited.push(new URL(url).hostname);
        return Response.json({ error: { message: "slow down" } }, { status: 429, headers: { "retry-after": "60" } });
      },
    });
    const t = setup();
    let ended: PromiseSettledResult<unknown>[] | undefined;
    const handlers = createHandlers(config, {
      mailFor: () => t.mail,
      ai: { interpret: async () => createRule },
      changes: t.changes,
      rules: t.rules,
      processing: new InMemoryProcessingStateStore(),
      now: () => NOW,
      prepareAccount: async () => {
        // Late enough that the calls' own tries would go on long after the message's time.
        await new Promise((resolve) => setTimeout(resolve, DEFAULT_HANDLER_TIMEOUT_MS - 10_000));
        ended = await Promise.allSettled([production.rules.listRules(ACCOUNT), production.backups!.save(ACCOUNT, "a", "text/plain", "b"), production.prepareAccount!("new@example.com")]);
      },
    });
    await handlers.onDailyJob();
    t.command("Label mail from the Acme billing list Receipts and skip the inbox.");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const handled = handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(DEFAULT_HANDLER_TIMEOUT_MS - 1);
      expect(limited.sort()).toEqual(["sheets.googleapis.com", "sheets.googleapis.com", "www.googleapis.com"]);
      expect(ended).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(await handled).toBeInstanceOf(Error);
      await vi.advanceTimersByTimeAsync(100);
      expect(ended?.map((r) => (r.status === "rejected" ? String((r.reason as Error).message) : r.status))).toEqual([1, 2, 3].map(() => expect.stringContaining("slow down")));
    } finally {
      vi.useRealTimers();
    }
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
    expect(mails["b@example.com"].sent.map((m) => m.text)).toEqual([expect.stringContaining("Sifter didn't use this command, because you sent it from a@example.com.")]);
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

  it("offer the first import from the daily job once, after the account's mail is caught up", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const plans = new InMemoryImportPlanStore();
    const deps = {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      backups: { save: async () => "file-1" },
      importPlans: plans,
      offers: new InMemoryImportOffers(),
      now: () => NOW,
    };
    const handlers = createHandlers(config, deps);
    await handlers.onDailyJob();
    expect(await plans.get(ACCOUNT, FIRST_IMPORT_ID)).toBeDefined();
    expect(mail.sent.map((m) => m.headers?.[SIFTER_IMPORT_HEADER])).toEqual([FIRST_IMPORT_ID]);
    await handlers.onDailyJob();
    expect(mail.sent).toHaveLength(1);
  });

  it("make a new import plan in the daily job after the owner asks for one by email", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    let time = NOW;
    const handlers = createHandlers(config, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      backups: { save: async () => "file-1" },
      importPlans: new InMemoryImportPlanStore(),
      offers: new InMemoryImportOffers(),
      now: () => time,
    });
    const sent: { id: string; threadId: string }[] = [];
    const send = mail.send.bind(mail);
    mail.send = async (message) => {
      const result = await send(message);
      sent.push(result);
      return result;
    };
    await handlers.onDailyJob();
    time += 8 * 24 * 60 * 60 * 1000;
    const plan = await mail.getMessage(sent[0]!.id, { headers: ["Message-ID"] });
    mail.addMessage({
      threadId: sent[0]!.threadId,
      labelIds: ["SENT"],
      headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "Re: Sifter", "Message-ID": "<new-plan@mail.example.com>", "In-Reply-To": plan.headers[0]!.value },
      text: "new plan",
      internalDate: time,
    });
    await handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
    await handlers.onDailyJob();
    const ids = mail.sent.map((m) => m.headers?.[SIFTER_IMPORT_HEADER]);
    // The first plan, Sifter's answer about it, and the new plan.
    expect(ids.slice(0, 2)).toEqual([FIRST_IMPORT_ID, FIRST_IMPORT_ID]);
    expect(ids).toHaveLength(3);
    expect(ids[2]).toMatch(/^plan-/);
  });

  it("plan the first import in the account's queue, so a command waits for it rather than racing its import", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let saving!: () => void;
    const started = new Promise<void>((resolve) => (saving = resolve));
    const changes = new InMemoryChangeStore();
    const handlers = createHandlers(config, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes,
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      backups: { save: async () => (saving(), await gate, "file-1") },
      importPlans: new InMemoryImportPlanStore(),
      offers: new InMemoryImportOffers(),
      now: () => NOW,
    });
    // The first notification starts the history cursor.
    await handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
    const job = handlers.onDailyJob();
    await started;
    const id = mail.addMessage({
      threadId: "t9",
      labelIds: ["SENT"],
      headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "Sifter", "Message-ID": "<cmd-9@mail.example.com>" },
      text: "Label mail from the Acme billing list Receipts and skip the inbox.",
      internalDate: NOW,
    });
    const notified = handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await changes.get(ACCOUNT, id)).toBeUndefined();
    release();
    await job;
    await notified;
    expect((await changes.get(ACCOUNT, id))?.status).toBe("pending");
  });

  it("leave the first import for a retry when the daily job has used its time", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    let time = NOW;
    const saved: string[] = [];
    const handlers = createHandlers(config, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      backups: { save: async (_a, name) => (saved.push(name), "file-1") },
      importPlans: new InMemoryImportPlanStore(),
      offers: new InMemoryImportOffers(),
      // Each look at the clock passes a minute, so the job's own work uses its budget.
      now: () => (time += 60_000),
    });
    await expect(handlers.onDailyJob()).rejects.toBeInstanceOf(RetryLaterError);
    expect(saved).toEqual([]);
    expect(mail.sent).toHaveLength(0);
  });

  it("take turns between accounts, so one that keeps running out of time can't hold back the others", async () => {
    const two = parseConfig(
      JSON.stringify({
        projectId: "my-sifter",
        ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
        accounts: [{ address: "big@example.com" }, { address: "small@example.com" }],
      }),
    );
    let time = NOW;
    const mails = new Map(["big@example.com", "small@example.com"].map((a) => [a, new FakeMailProvider(a)]));
    const big = mails.get("big@example.com")!;
    for (let i = 0; i < 1000; i++) big.addExistingFilter({ criteria: { from: `a${i}@one.example` }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    const search = big.search.bind(big);
    // Only the import's own searches cover Spam and Trash; each takes a second.
    big.search = async (criteria, options) => ((time += options?.includeSpamTrash ? 1000 : 0), search(criteria, options));
    const handlers = createHandlers(two, {
      mailFor: (account) => mails.get(account)!,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      backups: { save: async () => "file-1" },
      importPlans: new InMemoryImportPlanStore(),
      offers: new InMemoryImportOffers(),
      now: () => time,
    });
    const small = mails.get("small@example.com")!;
    await expect(handlers.onDailyJob()).rejects.toBeInstanceOf(RetryLaterError);
    expect(small.sent).toHaveLength(0);
    // The large account isn't finished, but it waits for its turn.
    time += 60_000;
    await expect(handlers.onDailyJob()).rejects.toBeInstanceOf(RetryLaterError);
    expect(small.sent).toHaveLength(1);
    expect(big.sent).toHaveLength(0);
    for (let run = 0; run < 3; run++) {
      time += 60_000;
      await handlers.onDailyJob().catch(() => undefined);
    }
    expect(big.sent).toHaveLength(1);
    await handlers.onDailyJob();
    expect([big.sent.length, small.sent.length]).toEqual([1, 1]);
  });

  it("report an offer's own failure over a retry-later from the job's other work", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    mail.watch = async () => {
      throw new RetryLaterError("busy");
    };
    const handlers = createHandlers(config, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      importPlans: new InMemoryImportPlanStore(),
      offers: new InMemoryImportOffers(),
      now: () => NOW,
    });
    const error = await handlers.onDailyJob().catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(RetryLaterError);
    expect((error as Error).message).toMatch(/backup/i);
  });

  it("still finish the daily job's other work when the first import can't be offered, then report it", async () => {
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
      importPlans: new InMemoryImportPlanStore(),
      offers: new InMemoryImportOffers(),
      now: () => NOW,
    });
    // No backup store, so planning the import fails.
    await expect(handlers.onDailyJob()).rejects.toThrow(/backup/i);
    expect(topics).toHaveLength(1);
  });

  it("refuse an account the settings file doesn't list", async () => {
    const t = setup();
    await expect(t.handlers.onGmailNotification({ emailAddress: "stranger@example.com", historyId: "5" })).rejects.toThrow();
  });
});

describe("Pushover notifications", () => {
  const keys = { userKey: "u".repeat(30), appToken: "a".repeat(30) };
  const withPushover = parseConfig(
    JSON.stringify({
      projectId: "my-sifter",
      ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
      accounts: [{ address: ACCOUNT, aliases: ["alias@example.com"], pushover: { ...keys, replies: true } }, { address: "other@example.com" }],
    }),
  );

  function wired(settings = withPushover, interpretation: Interpretation = createRule) {
    const mail = new FakeMailProvider(ACCOUNT);
    const notes: Array<{ keys: unknown; note: PushNote }> = [];
    const handlers = createHandlers(settings, {
      mailFor: () => mail,
      ai: { interpret: async () => interpretation },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      notifierFor: (k) => ({ notify: async (note) => (notes.push({ keys: k, note }), true) }),
      now: () => NOW,
    });
    const send = async () => {
      await handlers.onDailyJob();
      mail.addMessage({
        threadId: "t1",
        labelIds: ["SENT"],
        headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "Sifter", "Message-ID": "<cmd-1@mail.example.com>" },
        text: "Label mail from the Acme billing list Receipts and skip the inbox.",
        internalDate: NOW,
      });
      await handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
    };
    return { mail, notes, send, handlers };
  }

  it("push one notification per reply, with the account's own keys, Sifter's own words and the inbox link", async () => {
    const t = wired();
    await t.send();
    expect(t.mail.sent).toHaveLength(1);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.keys).toEqual(keys);
    expect(t.notes[0]!.note).toEqual({ title: `Sifter: ${ACCOUNT}`, message: 'Your preview is ready. Reply "yes" in Gmail to apply it.', url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(ACCOUNT)}#inbox`, urlTitle: "Open Gmail" });
  });

  it("still answer the command when the notifier throws", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const handlers = createHandlers(withPushover, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      notifierFor: () => ({ notify: async () => { throw new Error("broken notifier"); } }),
      now: () => NOW,
    });
    await handlers.onDailyJob();
    mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "Sifter", "Message-ID": "<cmd-1@mail.example.com>" }, text: "Label mail from the Acme billing list Receipts and skip the inbox.", internalDate: NOW });
    await expect(handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId })).resolves.toBeUndefined();
    expect(mail.sent).toHaveLength(1);
  });

  it("push no reply notes unless the settings turn them on", async () => {
    const codesOnly = parseConfig(
      JSON.stringify({ projectId: "my-sifter", ai: { provider: "gemini", model: "gemini-model", location: "us-central1" }, accounts: [{ address: ACCOUNT, pushover: keys }] }),
    );
    const t = wired(codesOnly);
    await t.send();
    expect(t.mail.sent).toHaveLength(1);
    expect(t.notes).toHaveLength(0);
  });

  it("push a verification code from new mail, signed by its sender, with only the code and the domain", async () => {
    const codesOnly = parseConfig(
      JSON.stringify({ projectId: "my-sifter", ai: { provider: "gemini", model: "gemini-model", location: "us-central1" }, accounts: [{ address: ACCOUNT, pushover: keys }] }),
    );
    const t = wired(codesOnly);
    await t.send();
    t.mail.addMessage({
      threadId: "t9",
      labelIds: ["INBOX", "UNREAD"],
      headers: { From: "Acme <no-reply@acme.example>", To: ACCOUNT, Subject: "Your Acme verification code", "Authentication-Results": "mx.google.com; dkim=pass header.i=@acme.example", "Message-ID": "<code-1@acme.example>" },
      text: "Your verification code is 482913. It expires in 10 minutes.",
      snippet: "Your verification code is 482913.",
      internalDate: NOW,
    });
    await t.handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: t.mail.historyId });
    expect(t.notes.map((n) => n.note)).toEqual([{ title: "Code from acme.example", message: "482913", ttl: 900 }]);
  });

  it("put what became of a code email in the account's Status tab, and never fail or wait long for it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const mail = new FakeMailProvider(ACCOUNT);
      const rules = new InMemoryRuleStore();
      const handlers = createHandlers(withPushover, {
        mailFor: () => mail,
        ai: { interpret: async () => createRule },
        changes: new InMemoryChangeStore(),
        rules,
        processing: new InMemoryProcessingStateStore(),
        notifierFor: () => ({ notify: async (_note, failed) => (failed?.("user key is invalid"), false) }),
        now: () => NOW,
      });
      await handlers.onDailyJob();
      const receive = () => {
        mail.addMessage({
          labelIds: ["INBOX", "UNREAD"],
          headers: { From: "no-reply@acme.example", To: ACCOUNT, Subject: "Your verification code", "Authentication-Results": "mx.google.com; dkim=pass header.i=@acme.example" },
          text: "Your verification code is 482913.",
          snippet: "Your verification code is 482913.",
          internalDate: NOW,
        });
        return handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
      };
      await receive();
      expect(rules.listStatus(ACCOUNT).map((r) => r.status)).toEqual(['Failed: Pushover said "user key is invalid".']);
      rules.putStatus = async () => {
        throw new Error("Sheets is down");
      };
      await expect(receive()).resolves.toBeUndefined();
      rules.putStatus = () => {
        throw new Error("thrown before there is a promise");
      };
      await expect(receive()).resolves.toBeUndefined();
      rules.putStatus = () => new Promise<void>(() => undefined);
      const slow = receive();
      await vi.advanceTimersByTimeAsync(STATUS_WAIT_MS);
      await expect(slow).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("put a rule's notification and forward in the account's Status tab", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const rules = new InMemoryRuleStore();
    const criteria = { from: ["billing@acme.example"] };
    await rules.putRule(ACCOUNT, { id: "r1", name: "Acme to books", criteria, actions: { forwardTo: "books@else.example", notify: true }, enforcement: "sifter", filterIds: ["f1"], adoptedFilterIds: [], changeId: "r1" });
    const handlers = createHandlers(withPushover, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules,
      processing: new InMemoryProcessingStateStore(),
      notifierFor: () => ({ notify: async () => true }),
      now: () => NOW,
    });
    await handlers.onDailyJob();
    mail.addMessage({ labelIds: ["INBOX", "UNREAD"], headers: { From: "billing@acme.example", To: ACCOUNT, Subject: "Invoice" }, internalDate: NOW });
    await handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
    expect(rules.listStatus(ACCOUNT).map((r) => r.what)).toEqual(["Forward to books@else.example", "Phone notification"]);
  });

  it("record statuses only after the notifications and the mailbox changes, a code's push included", async () => {
    const mail = new FakeMailProvider(ACCOUNT);
    const rules = new InMemoryRuleStore();
    const criteria = { from: ["no-reply@acme.example"] };
    await rules.putRule(ACCOUNT, { id: "r1", name: "Acme", criteria, actions: { forwardTo: "books@else.example", notify: true, skipInbox: true }, enforcement: "sifter", filterIds: ["f1"], adoptedFilterIds: [], changeId: "r1" });
    const steps: string[] = [];
    const put = rules.putStatus.bind(rules);
    rules.putStatus = async (account, row) => (steps.push(row.what), put(account, row));
    let takes = false;
    const act = mail.applyActions.bind(mail);
    mail.applyActions = async (ids, actions) => (steps.push("archive"), act(ids, actions));
    const handlers = createHandlers(withPushover, {
      mailFor: () => mail,
      ai: { interpret: async () => createRule },
      changes: new InMemoryChangeStore(),
      rules,
      processing: new InMemoryProcessingStateStore(),
      notifierFor: () => ({ notify: async () => (steps.push("push"), takes) }),
      now: () => NOW,
    });
    await handlers.onDailyJob();
    const receive = async () => {
      steps.length = 0;
      mail.addMessage({
        labelIds: ["INBOX", "UNREAD"],
        headers: { From: "no-reply@acme.example", To: ACCOUNT, Subject: "Your verification code", "Authentication-Results": "mx.google.com; dkim=pass header.i=@acme.example" },
        text: "Your verification code is 482913.",
        snippet: "Your verification code is 482913.",
        internalDate: NOW,
      });
      await handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
      return steps;
    };
    // The rule's push fails, so the code check pushes once more; both come before any row.
    expect(await receive()).toEqual(["push", "push", "Forward to books@else.example", "Phone notification", "Phone notification"]);
    takes = true;
    expect(await receive()).toEqual(["push", "archive", "Forward to books@else.example", "Phone notification"]);
    // Also when the message fails after its push and is left for a retry.
    mail.applyActions = async () => {
      steps.push("archive");
      throw new GmailApiError(503, "messages.batchModify", "down");
    };
    await expect(receive()).rejects.toThrow(/503/);
    expect(steps).toEqual(["push", "archive", "Forward to books@else.example", "Phone notification"]);
  });

  it("let a rule send a notification whenever the account has keys, even with codes and reply notes off", async () => {
    const keysOnly = parseConfig(
      JSON.stringify({ projectId: "my-sifter", ai: { provider: "gemini", model: "gemini-model", location: "us-central1" }, accounts: [{ address: ACCOUNT, pushover: { ...keys, codes: false } }] }),
    );
    const notifyRule: Interpretation = {
      intent: "create",
      rule: { name: "Security alerts", criteria: { from: ["no-reply@accounts.provider.example"], subjectWords: "Security alert" }, actions: { notify: true, trash: true } },
    };
    const t = wired(keysOnly, notifyRule);
    await t.send();
    const preview = t.mail.sent[0]!.text;
    expect(preview).toContain("send a Pushover notification, then move to Trash");
    expect(preview).toContain("it never carries links from the email itself");
    const withLink = wired(keysOnly, { ...notifyRule, rule: { ...notifyRule.rule, actions: { ...notifyRule.rule.actions, notifyLink: "Check activity" } } } as Interpretation);
    await withLink.send();
    expect(withLink.mail.sent[0]!.text).toContain(`send a Pushover notification with the email's "Check activity" link, then move to Trash`);
    const withDetails = wired(keysOnly, { ...notifyRule, rule: { ...notifyRule.rule, actions: { ...notifyRule.rule.actions, notifyDetails: ["amount", "date"] } } } as Interpretation);
    await withDetails.send();
    const detailed = withDetails.mail.sent[0]!.text;
    expect(detailed).toContain("send a Pushover notification with the email's amount and date, then move to Trash");
    expect(detailed).toContain("reads the amount and date from the email's text");
    expect(detailed).toContain("pass through Pushover's servers");
    expect(detailed).toContain("can wait until the next new email reaches your inbox");
    expect(withLink.mail.sent[0]!.text).toContain("only when Gmail confirms the sender signed the email");
    const without = wired(config, notifyRule);
    await without.send();
    expect(without.mail.sent[0]!.text).toContain("Pushover isn't set up");
  });

  it("send one push with the code alone when a rule that notifies matches a code email, even one it trashes (decision 85)", async () => {
    const settings = (codes: boolean) =>
      parseConfig(JSON.stringify({ projectId: "my-sifter", ai: { provider: "gemini", model: "gemini-model", location: "us-central1" }, accounts: [{ address: ACCOUNT, pushover: { ...keys, codes } }] }));
    const codeRule: Interpretation = { intent: "create", rule: { name: "Codes", criteria: { from: ["no-reply@acme.example"] }, actions: { notify: true, trash: true } } };
    const run = async (codes: boolean, dkim: string, actions: object = { notify: true, trash: true }) => {
      const mail = new FakeMailProvider(ACCOUNT);
      const rules = new InMemoryRuleStore();
      await rules.putRule(ACCOUNT, { id: "r1", ...codeRule.rule, actions, enforcement: "sifter", filterIds: [], adoptedFilterIds: [], changeId: "r1" } as StoredRule);
      const notes: PushNote[] = [];
      const handlers = createHandlers(settings(codes), {
        mailFor: () => mail, ai: { interpret: async () => codeRule }, changes: new InMemoryChangeStore(), rules, processing: new InMemoryProcessingStateStore(),
        notifierFor: () => ({ notify: async (note) => (notes.push(note), true) }), now: () => NOW,
      });
      await handlers.onDailyJob();
      mail.addMessage({
        labelIds: ["INBOX", "UNREAD"],
        headers: { From: "no-reply@acme.example", To: ACCOUNT, Subject: "Your Acme Account Verification Code", "Message-ID": "<code-1@acme.example>", "Authentication-Results": `mx.google.com; dkim=${dkim} header.d=acme.example` },
        text: "679817\n\nUse this code to verify your account.", snippet: "679817 Use this code to verify your account.", internalDate: NOW,
      });
      await handlers.onDailyJob();
      return notes;
    };
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((line) => (lines.push(String(line)), true));
    const [note, ...more] = await run(true, "pass").finally(() => stdout.mockRestore());
    // The rule's push leaves the same trace in the log as a code pushed on its own (#197).
    expect(lines.join("")).toMatch(/A verification code was found[\s\S]*Pushover took a verification code\./);
    expect(lines.join("")).not.toContain("679817");
    expect(more).toEqual([]);
    expect(note).toMatchObject({ title: "Code from acme.example", message: "679817", ttl: 900 });
    expect(note!.url).toContain("rfc822msgid");
    // The mail stays in the inbox here, where the code check would push it a second time.
    expect(await run(true, "pass", { notify: true })).toHaveLength(1);
    // An unsigned sender, or codes turned off: the subject, never the code.
    for (const notes of [await run(true, "fail"), await run(false, "pass")]) {
      expect(notes).toHaveLength(1);
      expect(JSON.stringify(notes)).not.toContain("679817");
    }
  });

  it("push nothing for an account without Pushover keys", async () => {
    const t = wired(config);
    await t.send();
    expect(t.mail.sent).toHaveLength(1);
    expect(t.notes).toHaveLength(0);
  });
});

describe("the production dependencies", () => {
  it("are built from the settings file without calling anything", () => {
    const deps = productionDependencies(config, { fetch: async () => { throw new Error("no network in this test"); } });
    expect(deps.mailFor(ACCOUNT).account).toBe(ACCOUNT);
    expect(typeof deps.ai.interpret).toBe("function");
    expect(typeof deps.notifierFor?.({ userKey: "u".repeat(30), appToken: "a".repeat(30) }).notify).toBe("function");
  });
});
