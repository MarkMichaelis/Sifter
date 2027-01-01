import { loadConfig } from "./config.js";
import { checkPushoverKeys } from "./pushover.js";
import { createServer, log, type ServiceHandlers } from "./server.js";
import { loadSignInConfig } from "./signInConfig.js";
import { createHandlers, productionDependencies } from "./wiring.js";

/**
 * The accounts and the AI come from the settings file (config.ts, decision 57).
 * Cloud Run sets the rest:
 *   PORT             default 8080
 *   K_REVISION       reported as the version
 */
const unreadable = (error: unknown): never => {
  log("ERROR", "Sifter couldn't read its settings.", { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
};
const config = await loadConfig().catch(unreadable);
// Without them no one can sign in, and the settings file's accounts are the only ones (decision 117).
const signIn = await loadSignInConfig().catch(unreadable);
// Handlers are live now, so a missing file (a lost secret mount) means mail goes unhandled until it is back.
if (!config) log("ERROR", "No settings file: Sifter manages no accounts.", {});
const accounts = config?.accounts.map((a) => a.address) ?? [];
const port = Number(process.env.PORT ?? 8080);
const version = process.env.K_REVISION ?? "local";

const dependencies = config && productionDependencies(config, { signIn });
// Read once before taking mail: if the sign-in database can't be reached, this revision must not start, so the earlier one goes on.
await dependencies?.mailboxes?.refreshAll().catch(unreadable);
const handlers: ServiceHandlers & { manages?(account: string): Promise<boolean> } = config && dependencies
  ? createHandlers(config, dependencies)
  : {
      // No account is configured, so no notification reaches this and the daily job has nothing to do.
      async onGmailNotification() {},
      async onDailyJob() {},
    };
const server = createServer({ accounts, manages: handlers.manages, version }, handlers);

server.listen(port, () => log("INFO", "Sifter service started.", { port, version, accounts: accounts.length }));

// Not awaited: the check only logs, so it must not hold up mail.
for (const { address, pushover } of config?.accounts ?? []) if (pushover) void checkPushoverKeys(address, pushover);

process.on("SIGTERM", () => server.close(() => process.exit(0)));
