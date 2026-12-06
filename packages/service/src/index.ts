import { createServer, log } from "./server.js";

/**
 * Configuration comes from environment variables set on the Cloud Run service:
 *   SIFTER_ACCOUNTS  comma-separated Workspace mailboxes Sifter manages
 *   PORT             set by Cloud Run (default 8080)
 *   K_REVISION       set by Cloud Run; reported as the version
 */
const accounts = (process.env.SIFTER_ACCOUNTS ?? "")
  .split(",")
  .map((a) => a.trim().toLowerCase())
  .filter(Boolean);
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
