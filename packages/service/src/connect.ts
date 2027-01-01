import { RuntimeTokenSource } from "@sifter/gmail";
import { createConnectServer } from "./connectServer.js";
import { FirestoreMailboxStore } from "./mailboxStore.js";
import { log } from "./server.js";
import { loadSignInConfig } from "./signInConfig.js";
import { TokenKey } from "./tokenKey.js";

/** The entry point of the public sign-in service, `sifter-connect`. index.ts is the private worker's. */
const config = await loadSignInConfig().catch((error: unknown) => {
  log("ERROR", "The sign-in service couldn't read its settings.", { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
if (!config) {
  log("ERROR", "The sign-in service has no settings file.", {});
  process.exit(1);
}
const runtime = new RuntimeTokenSource();
const google = { projectId: config.projectId, getToken: () => runtime.getToken() };
const port = Number(process.env.PORT ?? 8080);
const version = process.env.K_REVISION ?? "local";
const server = createConnectServer(config, { mailboxes: new FirestoreMailboxStore(google), key: new TokenKey(google), version });
server.listen(port, () => log("INFO", "Sifter's sign-in service started.", { port, version }));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
