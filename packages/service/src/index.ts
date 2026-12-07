import { loadConfig } from "./config.js";
import { createServer, log } from "./server.js";

/**
 * The accounts and the AI come from the settings file (config.ts, decision 57).
 * Cloud Run sets the rest:
 *   PORT             default 8080
 *   K_REVISION       reported as the version
 */
const config = await loadConfig().catch((error: unknown) => {
  log("ERROR", "Sifter couldn't read its settings file.", { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
if (!config) log("WARNING", "No settings file: Sifter manages no accounts.", {});
const accounts = config?.accounts.map((a) => a.address) ?? [];
const port = Number(process.env.PORT ?? 8080);
const version = process.env.K_REVISION ?? "local";

const server = createServer(
  { accounts, version },
  {
    async onGmailNotification(notification) {
      // Phase 1 work in progress: fetch history since the last processed ID and handle commands.
      log("INFO", "Gmail notification received.", { ...notification });
    },
    async onDailyJob() {
      // Phase 1 work in progress: renew each account's Gmail watch and run the catch-up pass.
      log("INFO", "Daily job ran.", { accounts: accounts.length });
    },
  },
);

server.listen(port, () => log("INFO", "Sifter service started.", { port, version, accounts: accounts.length }));

process.on("SIGTERM", () => server.close(() => process.exit(0)));
