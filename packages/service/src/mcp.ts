import { loadConfig } from "./config.js";
import { McpClients } from "./mcpClients.js";
import { createMcpService } from "./mcpServer.js";
import { log } from "./server.js";
import { loadSignInConfig } from "./signInConfig.js";
import { createHandlers, mcpStoreFor, productionDependencies } from "./wiring.js";

/** The entry point of the public MCP service, `sifter-mcp`. index.ts is the private worker's. */
const stop = (error: unknown): never => {
  log("ERROR", "The MCP service can't start.", { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
};
const config = (await loadConfig().catch(stop)) ?? stop("There is no settings file.");
const signIn = (await loadSignInConfig().catch(stop)) ?? stop("There are no sign-in settings.");
const mcpBaseUrl = signIn.mcpBaseUrl ?? stop("The sign-in settings have no mcpBaseUrl.");
const port = Number(process.env.PORT ?? 8080);
const version = process.env.K_REVISION ?? "local";

const dependencies = productionDependencies(config, { signIn });
const { manages, asOwner } = createHandlers(config, dependencies);
const server = createMcpService(
  { ...signIn, mcpBaseUrl },
  { store: mcpStoreFor(config), clients: new McpClients(), manages, connectedAt: (account) => dependencies.mailboxes?.connectedAt(account), asOwner, version },
);
server.listen(port, () => log("INFO", "Sifter's MCP service started.", { port, version }));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
