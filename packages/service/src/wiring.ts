import { createVertexAiClient, type AiClient } from "@sifter/ai";
import { createApp, type BackupStore, type CallerContext, type ChangeStore, type RuleStore } from "@sifter/app";
import { DelegatedTokenSource, GmailProvider, RuntimeTokenSource, type MailProvider } from "@sifter/gmail";
import { DriveBackupStore, SheetsRuleStore } from "@sifter/sheets";
import { createCommandHandler } from "./commandIntake.js";
import { ownerFor, type SifterConfig } from "./config.js";
import { runDailyJob } from "./dailyJob.js";
import { respondToCommand } from "./emailAdapter.js";
import { FirestoreChangeStore, FirestoreProcessingStateStore } from "./firestoreStore.js";
import { createMessageHandler } from "./messageHandler.js";
import { NotificationProcessor, type ProcessingStateStore } from "./notifications.js";
import type { ServiceHandlers } from "./server.js";

/**
 * The scopes each Workspace admin authorizes for the runtime account (domain-
 * wide delegation; docs/hosting-setup.md, step 6): Gmail, its filters, and the
 * Drive files Sifter itself makes (the rules Sheet and filter backups).
 */
export const DELEGATED_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.settings.basic",
  "https://www.googleapis.com/auth/drive.file",
] as const;

/** What the service is built from; tests pass fakes. */
export interface WiringDependencies {
  /** The mailbox of a configured account. */
  mailFor(account: string): MailProvider;
  ai: AiClient;
  changes: ChangeStore;
  rules: RuleStore;
  backups?: BackupStore;
  processing: ProcessingStateStore;
  now?: () => number;
}

/**
 * The service's handlers (spec: How new mail reaches it): a notification runs
 * each new message through the command handler and then Sifter's own rules,
 * once, and the daily job renews every account's watch and catches up.
 */
export function createHandlers(config: SifterConfig, deps: WiringDependencies): ServiceHandlers {
  const now = deps.now ?? Date.now;
  const mail = new Map<string, MailProvider>();
  const apps = new Map<string, ReturnType<typeof createApp>>();

  function owner(account: string) {
    const found = ownerFor(config, account);
    // The server only passes on configured accounts, so this is a programming error.
    if (!found) throw new Error("Not a configured account.");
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
    if (!app) apps.set(key, (app = createApp({ mail: mailFor(key), changes: deps.changes, rules: deps.rules, ...(deps.backups ? { backups: deps.backups } : {}), now })));
    return app;
  }
  function ctxFor(account: string): CallerContext {
    return { account: account.toLowerCase(), ownerAddresses: owner(account).addresses, channel: "email" };
  }

  const handleCommand = createCommandHandler({
    providerFor: mailFor,
    ownerFor: owner,
    async onCommand(account, command) {
      await respondToCommand({ mail: mailFor(account), ai: deps.ai, app: appFor(account), owner: owner(account) }, ctxFor(account), command);
    },
  });
  const handle = createMessageHandler(handleCommand, (account, messageId) => appFor(account).enforceRules(ctxFor(account), messageId));
  const processor = new NotificationProcessor(
    { listAddedMessages: (account, startHistoryId) => mailFor(account).listAddedMessages(startHistoryId) },
    deps.processing,
    handle,
    { now },
  );

  return {
    async onGmailNotification(notification) {
      await processor.process(notification);
    },
    async onDailyJob() {
      const accounts = config.accounts.map((a) => ({ account: a.address, owner: owner(a.address), mail: mailFor(a.address) }));
      await runDailyJob(accounts, { processor, topicName: config.topicName, now });
    },
  };
}

/**
 * The real dependencies: Gmail, Sheets and Drive through domain-wide
 * delegation, Firestore and Vertex AI as the runtime service account.
 * Building them calls nothing.
 */
export function productionDependencies(config: SifterConfig, options: { fetch?: typeof fetch } = {}): WiringDependencies {
  const fetchFn = options.fetch ?? fetch;
  const tokens = new DelegatedTokenSource({ scopes: DELEGATED_SCOPES, fetch: fetchFn });
  const runtime = new RuntimeTokenSource({ fetch: fetchFn });
  const firestore = {
    projectId: config.projectId,
    ...(config.firestoreDatabase === undefined ? {} : { databaseId: config.firestoreDatabase }),
    getToken: () => runtime.getToken(),
    fetch: fetchFn,
  };
  const sheets = new Map(config.accounts.flatMap((a) => (a.spreadsheetId ? [[a.address, a.spreadsheetId] as const] : [])));
  return {
    mailFor: (account) => new GmailProvider({ account, tokens, fetch: fetchFn }),
    ai: createVertexAiClient({ provider: config.ai.provider, model: config.ai.model, project: config.projectId, location: config.ai.location, context: config.context ?? {} }),
    changes: new FirestoreChangeStore(firestore),
    rules: new SheetsRuleStore({ tokens, fetch: fetchFn, spreadsheetFor: (account) => sheets.get(account.toLowerCase()) }),
    backups: new DriveBackupStore({ tokens, fetch: fetchFn }),
    processing: new FirestoreProcessingStateStore(firestore),
  };
}
