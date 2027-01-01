import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { z } from "zod";

/** An app, as its own metadata document describes it. Only its address is proven; the name is the app's own claim. */
export interface McpClient {
  id: string;
  name: string;
  redirectUris: string[];
}

/** The app's metadata can't be used. The message is for the person who tries to connect it. */
export class McpClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpClientError";
  }
}

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024;
const CACHE_MS = 10 * 60_000;
const MAX_CACHED = 100;

const Metadata = z.object({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string().max(500)).min(1).max(50),
  token_endpoint_auth_method: z.string().optional(),
});

/** Addresses a metadata document is never fetched from: this machine, private networks and Google Cloud's metadata server among them. */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv4");
/** Of IPv6, only global unicast is public, and not its parts that carry an IPv4 address or are for documentation. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv6");

export function isPublicAddress({ address, family }: LookupAddress): boolean {
  return family === 6 ? GLOBAL_V6.check(address, "ipv6") && !NOT_PUBLIC.check(address, "ipv6") : !NOT_PUBLIC.check(address, "ipv4");
}

/** Resolves a name for the connection itself, so what is checked is what is connected to. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    if (!addresses.length || !addresses.every(isPublicAddress)) return callback(new Error("the host isn't a public one"), "", 0);
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

/** Fetches a small JSON document from a public https address, following no redirect. */
export function fetchDocument(url: URL): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      req.destroy();
      reject(error);
    };
    const req = request(url, { lookup: publicLookup, signal: AbortSignal.timeout(TIMEOUT_MS), agent: false, headers: { accept: "application/json", "user-agent": "Sifter" } }, (res) => {
      if (res.statusCode !== 200) return fail(new Error(`the answer was ${res.statusCode}`));
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) fail(new Error("the document is too large"));
        else chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

/** A client ID that is the https address of a metadata document (Client ID Metadata Documents), or undefined. */
export function metadataUrl(clientId: string): URL | undefined {
  if (clientId.length > 300 || !URL.canParse(clientId)) return undefined;
  const url = new URL(clientId);
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.port && url.pathname !== "/";
  // The address as written is what is fetched and shown, so one the parser changed (dot segments, odd characters) is refused.
  return plain && url.href === clientId && url.hostname.includes(".") && !isIP(url.hostname) && !url.hostname.startsWith("[") ? url : undefined;
}

/** Knows apps by their Client ID Metadata Document, which it reads again after ten minutes. */
export class McpClients {
  private readonly cache = new Map<string, { client: McpClient; until: number }>();

  constructor(
    private readonly read: (url: URL) => Promise<string> = fetchDocument,
    private readonly now: () => number = Date.now,
  ) {}

  async get(clientId: string): Promise<McpClient> {
    const url = metadataUrl(clientId);
    if (!url) throw new McpClientError("This app's ID isn't the https address of a document about it, which Sifter needs.");
    const cached = this.cache.get(clientId);
    if (cached && cached.until > this.now()) return cached.client;
    let parsed: z.infer<typeof Metadata>;
    try {
      parsed = Metadata.parse(JSON.parse(await this.read(url)));
    } catch {
      throw new McpClientError("Sifter couldn't read this app's document about itself. Try again in a few minutes.");
    }
    if (parsed.client_id !== clientId) throw new McpClientError("This app's document is about another app.");
    // Sifter keeps no secret or key for an app, so one that needs to prove itself that way can't.
    if (parsed.token_endpoint_auth_method !== undefined && parsed.token_endpoint_auth_method !== "none") throw new McpClientError("This app signs in to Sifter in a way that Sifter doesn't offer.");
    const client = { id: clientId, name: displayName(parsed.client_name) ?? url.hostname, redirectUris: parsed.redirect_uris };
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(clientId, { client, until: this.now() + CACHE_MS });
    return client;
  }
}

/** The name on one line, without characters that hide or reorder text. */
function displayName(name: string | undefined): string | undefined {
  return name?.replace(/[\p{C}\p{Z}]+/gu, " ").trim().slice(0, 80) || undefined;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether an address leads to the person's own computer. */
export const isLoopback = (uri: string): boolean => new URL(uri).protocol === "http:" && LOOPBACK.has(new URL(uri).hostname);

/**
 * Whether the app may be sent back to `uri`: exactly one its document names,
 * except that an app on the person's own computer picks its port each time
 * (RFC 8252, 7.3).
 */
export function mayRedirectTo(client: McpClient, uri: string): boolean {
  if (uri.length > 500 || !URL.canParse(uri)) return false;
  const url = new URL(uri);
  if (url.hash || url.username || url.password) return false;
  if (isLoopback(uri)) return client.redirectUris.some((known) => URL.canParse(known) && isLoopback(known) && withoutPort(known) === withoutPort(uri));
  return url.protocol === "https:" && client.redirectUris.includes(uri);
}

function withoutPort(uri: string): string {
  const url = new URL(uri);
  url.port = "";
  return url.href;
}
