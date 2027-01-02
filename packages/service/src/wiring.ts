import { AsyncLocalStorage } from "node:async_hooks";
import { createVertexAiClient, type AiClient } from "@sifter/ai";
import { createApp, createRewrites, type Rewrites, type RewriteStore, type BackupStore, type CallerContext, type ChangeStore, type ImportPlanStore, type RuleCodes, type RuleStore, type StatusLog, type StatusWork } from "@sifter/app";
import { DelegatedTokenSource, GmailProvider, RuntimeTokenSource, SignInTokenSource, type MailProvider, type TokenSource } from "@sifter/gmail";
import { createRuleSpreadsheet, DriveBackupStore, SheetsRuleStore } from "@sifter/sheets";
import { cleanUpArchivedThread } from "./cleanup.js";
import { createCommandHandler } from "./commandIntake.js";
import { MAILBOX_SCOPES, ownerFor, type AccountSettings, type SifterConfig } from "./config.js";
import { DAILY_JOB_BUDGET_MS, renewWatch, finishMissedCleanUps, runDailyJob } from "./dailyJob.js";
import { finishWaiting, refuseUnlistedSender, respondToCommand } from "./emailAdapter.js";
import { FirestoreAccountSettingsStore, FirestoreChangeStore, FirestoreImportPlanStore, FirestoreProcessingStateStore } from "./firestoreStore.js";
import { offerFirstImport, type ImportOffers } from "./firstRun.js";
import { FirestoreRewriteStore } from "./firestoreRewriteStore.js";
import { DelegationOnlyTokenSource, Mailboxes, MailboxTokenSource } from "./mailboxes.js";
import type { McpServiceDependencies } from "./mcpServer.js";
import { FirestoreMcpStore } from "./mcpStore.js";
import { FirestoreMailboxStore } from "./mailboxStore.js";
import { createMessageHandler, passing } from "./messageHandler.js";
import { sendRewriteNotices } from "./rewriteCommands.js";
import { NotificationProcessor, type ProcessingStateStore } from "./notifications.js";
import { pushVerificationCode, verificationCodeNote } from "./verificationCodes.js";
import { createPushoverNotifier, pushForReply, type Notifier, type ReplyKind } from "./pushover.js";
import { log, RetryLaterError, type ServiceHandlers } from "./server.js";
import type { SignInConfig } from "./signInConfig.js";
import { TokenKey } from "./tokenKey.js";

/** The signal of the message or daily job being worked on, kept for the calls made for it, which don't take one. */
const running = new AsyncLocalStorage<AbortSignal>();

/** That signal, for a dependency that waits before it tries again, as the rule Sheet does. */
export const runningSignal = (): AbortSignal | undefined => running.getStore();

/** The title of the rules Sheet Sifter makes in each account's Drive. */
export const RULE_SHEET_TITLE = "Sifter rules";
/** How long recording a message's statuses may hold up the account's next message. */
export const STATUS_WAIT_MS = 15_000;
/** How long reading a sender's earlier emails for a rewrite rule may hold up a notification's answer; the rest is read later. */
export const BACKFILL_WAIT_MS = 15_000;
/** How long one MCP request may work, within Cloud Run's 300 seconds. */
export const MCP_BUDGET_MS = 240_000;
/** How long one call to the AI may take, so a hung call can't outlast the message's time budget. */
export const AI_TIMEOUT_MS = 60_000;

/**
 * The scope for adding a forwarding address (decision 82), asked for in a
 * token of its own: Google refuses a whole token request when one scope in it
 * isn't authorized, and an admin may leave this one out.
 */
export const SHARING_SCOPE = "https://www.googleapis.com/auth/gmail.settings.sharing";

/** What the service is built from; tests pass fakes. */
export interface WiringDependencies {
  /** The mailbox of a configured account. */
  mailFor(account: string): MailProvider;
  ai: AiClient;
  changes: ChangeStore;
  rules: RuleStore;
  backups?: BackupStore;
  importPlans?: ImportPlanStore;
  /** Whether each account's first import was offered; without it (or import plans), none is offered. */
  offers?: ImportOffers;
  /** What rewrite rules keep (spec: Rewrite rules); they also need the settings' rewrite key. */
  rewrites?: RewriteStore;
  processing: ProcessingStateStore;
  /** The Pushover notifier for an account's keys (spec: Notifications); without it, no notifications. */
  notifierFor?(keys: { userKey: string; appToken: string }): Notifier;
  /** The mailboxes connected by signing in with Google (decision 117); without it, the settings file's accounts are the only ones. */
  mailboxes?: Mailboxes;
  /** Makes an account ready before its mail is handled (its rules Sheet exists). */
  prepareAccount?(account: string): Promise<void>;
  now?: () => number;
}

/**
 * The service's handlers (spec: How new mail reaches it): a notification runs
 * each new message through the command handler and then Sifter's own rules,
 * once, and the daily job renews every account's watch and catches up.
 */
export function createHandlers(config: SifterConfig, deps: WiringDependencies): ServiceHandlers & { manages(account: string): Promise<boolean>; asOwner: McpServiceDependencies["asOwner"] } {
  const now = deps.now ?? Date.now;
  const mail = new Map<string, MailProvider>();
  const apps = new Map<string, ReturnType<typeof createApp>>();

  /** The accounts Sifter manages now; signing in and disconnecting change it between notifications. */
  let accounts: AccountSettings[] = config.accounts;
  /** Reads anew which mailboxes are connected: one account's, or all. */
  async function refreshAccounts(account?: string): Promise<void> {
    if (!deps.mailboxes) return;
    await (account === undefined ? deps.mailboxes.refreshAll() : deps.mailboxes.refresh(account));
    accounts = deps.mailboxes.managed(config.accounts);
  }
  const onWatched = async (account: string, until: number) => deps.mailboxes?.watched(account, until);

  function owner(account: string) {
    const found = ownerFor({ accounts }, account);
    // The server only passes on managed accounts, so the mailbox was disconnected while its mail was handled.
    if (!found) throw new Error("Not an account Sifter manages.");
    return found;
  }
  function mailFor(account: string): MailProvider {
    const key = account.toLowerCase();
    owner(key);
    let provider = mail.get(key);
    if (!provider) mail.set(key, (provider = deps.mailFor(key)));
    return provider;
  }
  function appFor(account: string) {
    const key = account.toLowerCase();
    let app = apps.get(key);
    if (!app) {
      const notifier = notifierOf(key, "rules");
      const rewrites = rewritesFor(key);
      apps.set(key, (app = createApp({ mail: mailFor(key), changes: deps.changes, rules: deps.rules, ...(deps.backups ? { backups: deps.backups } : {}), ...(deps.importPlans ? { importPlans: deps.importPlans } : {}), ...(notifier ? { notifier } : {}), ...(notifierOf(key, "codes") ? { codes: codesFor(key) } : {}), status: statusFor(key), ...(rewrites ? { copyEvidence: rewrites.copyEvidence } : {}), now })));
    }
    return app;
  }
  const rewriters = new Map<string, Rewrites>();
  /** The account's rewrite rules; undefined while the settings have no rewrite key, so none can be turned on. */
  function rewritesFor(account: string): Rewrites | undefined {
    const key = account.toLowerCase();
    if (!deps.rewrites || !config.rewriteKey) return undefined;
    let rewrites = rewriters.get(key);
    if (!rewrites) rewriters.set(key, (rewrites = createRewrites({ mail: mailFor(key), rules: deps.rules, store: deps.rewrites, key: config.rewriteKey, passing, status: statusFor(key), now })));
    return rewrites;
  }
  function withRewrites(account: string): { rewrites: Rewrites } | Record<string, never> {
    const rewrites = rewritesFor(account);
    return rewrites ? { rewrites } : {};
  }
  /** Sends the emails owed about rewrite rules, in the account's queue. Each is owed until it is sent. */
  async function tellAboutRewrites(account: string): Promise<void> {
    const rewrites = rewritesFor(account);
    if (!rewrites) return;
    const key = account.toLowerCase();
    // A paused rule is news the owner asked Pushover for by setting its keys, as a rule that notifies is.
    const notifier = notifierOf(key, "rules");
    const notify = async (kind: ReplyKind) => void (await notifier?.notify(pushForReply(key, kind)).catch(() => false));
    await processor.exclusive(account, () => sendRewriteNotices({ mail: mailFor(account), rewrites, notify }, ctxFor(account)));
  }
  /** Status rows still to record for the message each account is handling (decision 87). */
  const statusWork = new Map<string, StatusWork[]>();
  function statusFor(key: string): StatusLog {
    return (work) => void statusWork.set(key, [...(statusWork.get(key) ?? []), work]);
  }
  /** Records them, once the message is handled. A slow write isn't waited for, though it may still finish. Never throws. */
  async function recordStatuses(key: string): Promise<void> {
    const waiting = statusWork.get(key);
    if (!waiting) return;
    statusWork.delete(key);
    const record = async () => {
      for (const work of waiting) {
        try {
          await work((row) => deps.rules.putStatus(key, row));
        } catch (error) {
          log("WARNING", "Couldn't record an email's status.", { account: key, error: error instanceof Error ? error.name : "error" });
        }
      }
    };
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([record(), new Promise<void>((resolve) => (timer = setTimeout(resolve, STATUS_WAIT_MS)))]);
    clearTimeout(timer);
  }
  /** Messages whose code a rule's notification already carried, until the code check that follows the rules. */
  const codesSent = new Set<string>();
  function codesFor(key: string): RuleCodes {
    return {
      find: (messageId) => verificationCodeNote({ mail: mailFor(key), owner: owner(key), now }, messageId),
      sent: (messageId) => {
        codesSent.add(`${key} ${messageId}`);
        log("INFO", "Pushover took a verification code.", { messageId });
      },
    };
  }
  const notifiers = new Map<string, Notifier>();
  /**
   * The account's Pushover notifier, when it has keys and the use is turned on: codes by default, replies only
   * when asked, and rules always (a rule that notifies is the owner's own explicit ask, decision 68).
   */
  function notifierOf(account: string, use: "codes" | "replies" | "rules"): Notifier | undefined {
    const key = account.toLowerCase();
    const settings = accounts.find((a) => a.address === key)?.pushover;
    if (!settings || (use !== "rules" && !settings[use]) || !deps.notifierFor) return undefined;
    let notifier = notifiers.get(key);
    if (!notifier) notifiers.set(key, (notifier = deps.notifierFor({ userKey: settings.userKey, appToken: settings.appToken })));
    return notifier;
  }
  /** Tells the owner by Pushover that Sifter emailed, for an account that has Pushover keys. */
  function notifyFor(account: string): { notify: (kind: ReplyKind) => Promise<void> } | Record<string, never> {
    const key = account.toLowerCase();
    const n = notifierOf(key, "replies");
    if (!n) return {};
    // A notification is a courtesy: whatever a notifier does, it can't fail the email reply or the first-import offer.
    return {
      notify: (kind) =>
        n.notify(pushForReply(key, kind)).then(() => undefined, (error: unknown) => log("WARNING", "A notification failed; dropped.", { account: key, error: error instanceof Error ? error.name : "error" })),
    };
  }
  function ctxFor(account: string): CallerContext {
    return { account: account.toLowerCase(), ownerAddresses: owner(account).addresses, channel: "email" };
  }

  const offers = deps.importPlans && deps.offers;
  const handleCommand = createCommandHandler({
    providerFor: mailFor,
    ownerFor: owner,
    async onCommand(account, command) {
      await respondToCommand({ mail: mailFor(account), ai: deps.ai, app: appFor(account), owner: owner(account), ...withRewrites(account), ...(offers ? { requestImportPlan: (id: string) => offers.requestPlan(account, id) } : {}), ...notifyFor(account) }, ctxFor(account), command);
    },
    async onUnlistedSender(account, refused) {
      await refuseUnlistedSender({ mail: mailFor(account), ai: deps.ai, app: appFor(account), owner: owner(account), ...notifyFor(account) }, refused);
    },
  });
  const handleMessage = createMessageHandler(
    handleCommand,
    (account, messageId) => appFor(account).enforceRules(ctxFor(account), messageId),
    async (account, messageId) => {
      if (codesSent.delete(`${account.toLowerCase()} ${messageId}`)) return;
      const notifier = notifierOf(account, "codes");
      if (notifier) await pushVerificationCode({ mail: mailFor(account), owner: owner(account), notifier, now, status: statusFor(account.toLowerCase()) }, messageId);
    },
    async (account, messageId, signal) => {
      const result = await rewritesFor(account)?.run(ctxFor(account), messageId, signal);
      // The check that failed is named, never the email's text.
      if (result && result.outcome !== "none") log(result.outcome === "failed" ? "WARNING" : "INFO", "A rewrite rule looked at an email.", { account, messageId, ...result });
    },
  );
  // Every message, from a notification or the daily catch-up, waits for its account to be ready:
  // a failure is thrown, so the message is released and retried rather than handled without its rules Sheet.
  const handle: typeof handleMessage = async (account, messageId, signal) => {
    await running.run(signal, async () => {
      await deps.prepareAccount?.(account);
      // A copy a rewrite rule made holds mail that was handled already.
      if (await rewritesFor(account)?.isCopy(ctxFor(account), messageId)) return;
      try {
        await handleMessage(account, messageId, signal);
      } finally {
        await recordStatuses(account.toLowerCase());
      }
    });
  };
  const processor = new NotificationProcessor(
    { listAddedMessages: (account, startHistoryId) => mailFor(account).listAddedMessages(startHistoryId) },
    deps.processing,
    handle,
    {
      now,
      onArchived: async (account, threadId) => {
        await cleanUpArchivedThread(mailFor(account), owner(account), threadId);
      },
    },
  );

  const jobAccount = (account: string) => ({ account, owner: owner(account), mail: mailFor(account) });
  const handlers: ServiceHandlers = {
    async onGmailNotification(notification) {
      owner(notification.emailAddress);
      // A mailbox that was just connected is set up now rather than by the next daily job.
      if (deps.mailboxes?.needsSetUp(notification.emailAddress)) await renewWatch(jobAccount(notification.emailAddress), { topicName: config.topicName, onWatched });
      await processor.process(notification);
      const rewrites = rewritesFor(notification.emailAddress);
      if (!rewrites) return;
      // Neither is part of the mail's handling: what doesn't finish waits for the next notification or the daily job.
      try {
        await tellAboutRewrites(notification.emailAddress);
        await rewrites.backfill(ctxFor(notification.emailAddress), now() + BACKFILL_WAIT_MS);
      } catch (error) {
        log("WARNING", "Couldn't finish the work on rewrite rules; it waits for the next run.", { account: notification.emailAddress, error: error instanceof Error ? error.message : String(error) });
      }
    },
    async onDailyJob() {
      // An account that can't be made ready still has its watch renewed; its mail fails in the second pass, so the job is retried.
      await refreshAccounts();
      for (const account of (await deps.mailboxes?.forgetUninvited()) ?? []) log("WARNING", "Deleted the sign-in of a mailbox whose owner is no longer invited.", { account });
      const jobs = accounts.map((a) => jobAccount(a.address));
      const deadline = now() + DAILY_JOB_BUDGET_MS;
      let failure: unknown;
      // A real failure is reported over a retry-later, so it is logged and retried as an error.
      const fail = (error: unknown) => {
        if (failure === undefined || (failure instanceof RetryLaterError && !(error instanceof RetryLaterError))) failure = error;
      };
      const caughtUp = new Set<string>();
      try {
        await runDailyJob(jobs, { processor, topicName: config.topicName, now, onWatched, onCaughtUp: (account) => void caughtUp.add(account) });
      } catch (error) {
        fail(error);
      }
      // Then rules that wait for a forwarding address to confirm, in the account's queue as a "yes" would be.
      for (const { account } of jobs) {
        try {
          if (!(await deps.changes.listWaiting(account)).length) continue;
          if (now() >= deadline) throw new RetryLaterError("The daily job used its time budget; waiting rules are checked on a retry.");
          await deps.prepareAccount?.(account);
          await processor.exclusive(account, () =>
            finishWaiting({ mail: mailFor(account), ai: deps.ai, app: appFor(account), owner: owner(account), ...notifyFor(account) }, ctxFor(account)),
          );
        } catch (error) {
          log(error instanceof RetryLaterError ? "WARNING" : "ERROR", "Couldn't check the rules waiting for a forwarding address.", { account, error: error instanceof Error ? error.message : String(error) });
          fail(error);
        }
      }
      // Then what rewrite rules still owe: emails about a pause or a new version, and reading earlier mail.
      for (const { account } of jobs) {
        try {
          const rewrites = rewritesFor(account);
          if (!rewrites) continue;
          if (now() >= deadline) throw new RetryLaterError("The daily job used its time budget; rewrite rules are looked at on a retry.");
          await deps.prepareAccount?.(account);
          await tellAboutRewrites(account);
          if (!(await rewrites.backfill(ctxFor(account), deadline))) throw new RetryLaterError("The daily job used its time budget; the rest of the earlier emails is read on a retry.");
        } catch (error) {
          log(error instanceof RetryLaterError ? "WARNING" : "ERROR", "Couldn't finish the work on rewrite rules.", { account, error: error instanceof Error ? error.message : String(error) });
          fail(error);
        }
      }
      // The first import comes after the watches and the catch-up, within the job's time. It runs in the account's
      // queue, as a command does, since importing must not race a command that is making a filter.
      if (offers) {
        const failOffer = (account: string, error: unknown) => {
          log(error instanceof RetryLaterError ? "WARNING" : "ERROR", "Couldn't offer the first import.", { account, error: error instanceof Error ? error.message : String(error) });
          fail(error);
        };
        const waiting: { account: string; attemptedAt: number }[] = [];
        for (const { account } of jobs) {
          try {
            const { offered, attemptedAt = 0 } = await offers.status(account);
            if (!offered) waiting.push({ account, attemptedAt });
          } catch (error) {
            failOffer(account, error);
          }
        }
        // The account tried longest ago goes first, so one that needs several runs can't use the time of every run.
        waiting.sort((a, b) => a.attemptedAt - b.attemptedAt);
        for (const { account } of waiting) {
          try {
            if (now() >= deadline) throw new RetryLaterError("The daily job used its time budget; the first import waits for a retry.");
            await deps.prepareAccount?.(account);
            const result = await processor.exclusive(account, () =>
              offerFirstImport({ mail: mailFor(account), app: appFor(account), offers, now, deadline, ...notifyFor(account) }, ctxFor(account)),
            );
            if (result !== "already") log("INFO", "Handled the first import's offer.", { account, result });
          } catch (error) {
            failOffer(account, error);
          }
        }
      }
      // Last, with the time that is left: work that fails the job when it runs out of time goes first.
      await finishMissedCleanUps(jobs.filter(({ account }) => caughtUp.has(account)), { processor, now, deadline });
      if (failure !== undefined) throw failure;
    },
  };
  const manages = async (account: string) => {
    await refreshAccounts(account);
    return ownerFor({ accounts }, account) !== undefined;
  };
  /** One MCP request's work on a mailbox. It doesn't wait for the account's other work; only its `exclusive` parts do. */
  const asOwner: McpServiceDependencies["asOwner"] = async (account, work) => {
    const key = account.toLowerCase();
    const rewrites = rewritesFor(key);
    const ctx: CallerContext = { ...ctxFor(key), channel: "mcp" };
    return running.run(AbortSignal.timeout(MCP_BUDGET_MS), async () => {
      await deps.prepareAccount?.(key);
      return work({ app: appFor(key), ai: deps.ai, ctx, exclusive: (part) => processor.exclusive(key, part), ...(rewrites ? { listRewrites: () => rewrites.list(ctx) } : {}) });
    });
  };
  return { ...handlers, manages, asOwner, onDailyJob: () => running.run(AbortSignal.timeout(DAILY_JOB_BUDGET_MS), () => handlers.onDailyJob()) };
}

/**
 * Each account's rules Sheet (decision 58): the one the settings file names,
 * else the one Sifter made earlier (its ID kept in Firestore), else a new one
 * Sifter makes now in the account's Drive. `prepare` must finish before the
 * account's rules are read; it is shared by concurrent callers, and a
 * failure is not remembered, so the next message tries again.
 */
export function createRuleSheets(
  config: SifterConfig,
  settings: Pick<FirestoreAccountSettingsStore, "getSpreadsheetId" | "setSpreadsheetIdIfAbsent">,
  create: (account: string) => Promise<string>,
) {
  const ids = new Map(config.accounts.flatMap((a) => (a.spreadsheetId ? [[a.address, a.spreadsheetId] as const] : [])));
  const pending = new Map<string, Promise<void>>();
  async function resolve(account: string): Promise<void> {
    let id = await settings.getSpreadsheetId(account);
    if (id === undefined) {
      const made = await create(account);
      if (typeof made !== "string" || !made) throw new Error("Sheets made a spreadsheet but didn't give its ID.");
      id = await settings.setSpreadsheetIdIfAbsent(account, made);
      if (id !== made) log("WARNING", "Another instance made the account's rules Sheet first; an unused, empty one was left in its Drive.", { account, unusedSpreadsheetId: made });
    }
    ids.set(account, id);
  }
  return {
    spreadsheetFor: (account: string) => ids.get(account.toLowerCase()),
    prepare(account: string): Promise<void> {
      const key = account.toLowerCase();
      if (ids.has(key)) return Promise.resolve();
      let running = pending.get(key);
      if (!running) {
        running = resolve(key).finally(() => pending.delete(key));
        pending.set(key, running);
      }
      return running;
    },
  };
}

/**
 * The real dependencies: Gmail, Sheets and Drive through the owner's sign-in
 * or domain-wide delegation (decision 117), Firestore and Vertex AI as the runtime service account.
 * Building them calls nothing.
 */
export function productionDependencies(config: SifterConfig, options: { fetch?: typeof fetch; signIn?: SignInConfig } = {}): WiringDependencies {
  const fetchFn = options.fetch ?? fetch;
  const runtime = new RuntimeTokenSource({ fetch: fetchFn });
  const { tokens, sharingTokens, mailboxes } = mailboxAccess(options.signIn, runtime, fetchFn);
  const firestore = mainDatabase(config, runtime, fetchFn);
  const settings = new FirestoreAccountSettingsStore(firestore);
  const sheets = createRuleSheets(config, settings, (account) =>
    createRuleSpreadsheet({ tokens, fetch: fetchFn, signal: runningSignal, account, title: RULE_SHEET_TITLE }),
  );
  return {
    mailFor: (account) => new GmailProvider({ account, tokens, sharingTokens, fetch: fetchFn }),
    ai: createVertexAiClient({
      provider: config.ai.provider,
      model: config.ai.model,
      project: config.projectId,
      location: config.ai.location,
      context: config.context ?? {},
      timeoutMs: AI_TIMEOUT_MS,
    }),
    changes: new FirestoreChangeStore(firestore),
    importPlans: new FirestoreImportPlanStore(firestore),
    offers: settings,
    rewrites: new FirestoreRewriteStore(firestore),
    rules: new SheetsRuleStore({ tokens, fetch: fetchFn, signal: runningSignal, spreadsheetFor: sheets.spreadsheetFor }),
    backups: new DriveBackupStore({ tokens, fetch: fetchFn, signal: runningSignal }),
    processing: new FirestoreProcessingStateStore(firestore),
    ...(mailboxes ? { mailboxes } : {}),
    prepareAccount: sheets.prepare,
    notifierFor: (keys) => createPushoverNotifier({ ...keys, fetch: fetchFn }),
  };
}

const mainDatabase = (config: SifterConfig, runtime: RuntimeTokenSource, fetchFn: typeof fetch) => ({
  projectId: config.projectId,
  ...(config.firestoreDatabase === undefined ? {} : { databaseId: config.firestoreDatabase }),
  getToken: () => runtime.getToken(),
  fetch: fetchFn,
});

/** What the MCP service remembers, beside the changes it applies. */
export function mcpStoreFor(config: SifterConfig, fetchFn: typeof fetch = fetch): FirestoreMcpStore {
  return new FirestoreMcpStore(mainDatabase(config, new RuntimeTokenSource({ fetch: fetchFn }), fetchFn));
}

/** Where mailboxes' tokens come from: delegation alone, or the owner's sign-in for each mailbox that has one. */
function mailboxAccess(signIn: SignInConfig | undefined, runtime: RuntimeTokenSource, fetchFn: typeof fetch): { tokens: TokenSource; sharingTokens: TokenSource; mailboxes?: Mailboxes } {
  const delegated = new DelegatedTokenSource({ scopes: MAILBOX_SCOPES, fetch: fetchFn });
  const delegatedSharing = new DelegatedTokenSource({ scopes: [SHARING_SCOPE], fetch: fetchFn });
  if (!signIn) return { tokens: delegated, sharingTokens: delegatedSharing };
  const asRuntime = { projectId: signIn.projectId, getToken: () => runtime.getToken(), fetch: fetchFn };
  const store = new FirestoreMailboxStore(asRuntime);
  const key = new TokenKey(asRuntime);
  const mailboxes = new Mailboxes(store, signIn);
  const signedIn = new SignInTokenSource({
    clientId: signIn.clientId,
    clientSecret: signIn.clientSecret,
    fetch: fetchFn,
    refreshTokenFor: async (account) => {
      const stored = (await store.get(account))?.refreshToken;
      return stored === undefined ? undefined : { token: await key.decrypt(account, stored), stored };
    },
    onRefused: async (account, stored) => {
      if (await store.disconnect(account, stored)) log("ERROR", "Google no longer accepts a mailbox's sign-in, so Sifter stopped managing it. Its owner can sign in again.", { account });
    },
  });
  return { tokens: new MailboxTokenSource(mailboxes, signedIn, delegated), sharingTokens: new DelegationOnlyTokenSource(mailboxes, delegatedSharing), mailboxes };
}
