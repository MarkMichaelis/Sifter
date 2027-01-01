import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AiClient } from "@sifter/ai";
import { InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore } from "@sifter/app";
import { FakeMailProvider } from "@sifter/gmail";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { McpClients } from "../src/mcpClients.js";
import { ACCESS_LIFETIME_MS, REFRESH_GRACE_MS } from "../src/mcpGrants.js";
import { CODE_LIFETIME_MS, createMcpService, SESSION_LIFETIME_MS } from "../src/mcpServer.js";
import { FirestoreMcpStore } from "../src/mcpStore.js";
import { Mailboxes } from "../src/mailboxes.js";
import type { Mailbox } from "../src/mailboxStore.js";
import { InMemoryProcessingStateStore } from "../src/notifications.js";
import { parseSignInConfig } from "../src/signInConfig.js";
import { createHandlers } from "../src/wiring.js";
import { FakeFirestore } from "./fakeFirestore.js";

const BASE = "https://mcp.example.com";
const PERSON = "ann@first.example";
const OTHER = "bob@first.example";
const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const APP = "https://app.example/client.json";
const CALLBACK = "https://app.example/callback";
const VERIFIER = "a-verifier-that-is-long-enough-to-be-one-0123456789";
const signIn = { ...parseSignInConfig(JSON.stringify({ projectId: "my-sifter", clientId: CLIENT_ID, clientSecret: "the-client-secret-value", baseUrl: "https://sifter.example.com", mcpBaseUrl: BASE, allow: { addresses: [PERSON] } })), mcpBaseUrl: BASE };
const settings = parseConfig(JSON.stringify({ projectId: "my-sifter", ai: { provider: "gemini", model: "gemini-model", location: "us-central1" }, accounts: [{ address: PERSON, aliases: [] }, { address: OTHER, aliases: [] }] }));

let server: Server;
let local: string;
let now: number;
let firestore: FakeFirestore;
let mail: Map<string, FakeMailProvider>;
let connected: Map<string, Mailbox>;
let google: { email: string; claims: Record<string, unknown> };
let app: { redirect_uris: string[]; client_name: string };
let logged: string[];
let nonce: string;

beforeEach(async () => {
  now = Date.UTC(2027, 0, 1);
  firestore = new FakeFirestore();
  mail = new Map([PERSON, OTHER].map((a) => [a, new FakeMailProvider(a)]));
  connected = new Map();
  google = { email: PERSON, claims: { hd: "first.example" } };
  app = { redirect_uris: [CALLBACK, "http://localhost/callback"], client_name: "Example <App>" };
  logged = [];
  vi.spyOn(process.stdout, "write").mockImplementation((line) => (logged.push(String(line)), true));
  const mailboxes = new Mailboxes({ list: async () => [...connected.values()], get: async (a) => connected.get(a), disconnect: async () => true, setWatchUntil: async () => {} }, signIn);
  const ai: AiClient = { interpret: async () => ({ intent: "create", rule: { name: "News <b>", criteria: { from: ["news@acme.example"] }, actions: { skipInbox: true } } }) };
  const { manages, asOwner } = createHandlers(settings, {
    mailFor: (account) => mail.get(account)!,
    ai,
    changes: new InMemoryChangeStore(),
    rules: new InMemoryRuleStore(),
    importPlans: new InMemoryImportPlanStore(),
    backups: { save: async () => "file" },
    processing: new InMemoryProcessingStateStore(),
    mailboxes,
    now: () => now,
  });
  server = createMcpService(signIn, {
    store: new FirestoreMcpStore({ projectId: "p", getToken: async () => "test-token", fetch: firestore.fetch, now: () => now }),
    clients: new McpClients(async () => JSON.stringify({ client_id: APP, ...app, token_endpoint_auth_method: "none" }), () => now),
    manages,
    asOwner,
    connectedAt: (account) => mailboxes.connectedAt(account),
    version: "test",
    now: () => now,
    sleep: async () => {},
    fetch: async () => {
      const claims = { iss: "https://accounts.google.com", aud: CLIENT_ID, exp: now / 1000 + 3600, nonce, email: google.email, email_verified: true, ...google.claims };
      return Response.json({ access_token: "google-access", scope: "openid email", id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s` });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** A browser: it keeps cookies, signs in at Google when sent there, and follows this service's own redirects. */
class Browser {
  private readonly cookies = new Map<string, string>();

  async open(path: string, init: RequestInit = {}): Promise<{ status: number; html: string; headers: Headers; sentTo?: URL }> {
    const res = await fetch(`${local}${path}`, { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string>), cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } });
    for (const set of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(set)!;
      if (value) this.cookies.set(name!, value);
      else this.cookies.delete(name!);
    }
    const location = res.headers.get("location");
    const html = await res.text();
    if (!location) return { status: res.status, html, headers: res.headers };
    const url = new URL(location, BASE);
    if (url.hostname === "accounts.google.com") {
      nonce = url.searchParams.get("nonce")!;
      return this.open(`/google/callback?state=${url.searchParams.get("state")}&code=google-code`);
    }
    if (url.origin === BASE) return this.open(url.pathname + url.search);
    return { status: res.status, html, headers: res.headers, sentTo: url };
  }

  /** Presses a button of a page: its form's hidden fields, and the button's own. */
  press(page: string, button: Record<string, string> = {}, origin = BASE) {
    const action = /<form method="post" action="([^"]+)"/.exec(page)![1]!;
    const fields = Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))]));
    return this.open(action, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...fields, ...button }).toString() });
  }
}

const authorizePath = (change: Record<string, string> = {}) =>
  `/authorize?${new URLSearchParams({ client_id: APP, redirect_uri: CALLBACK, response_type: "code", code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"), code_challenge_method: "S256", resource: `${BASE}/mcp`, scope: "sifter.write", state: "app-state", ...change })}`;
const post = async (path: string, form: Record<string, string>) => {
  const res = await fetch(`${local}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
};
const trade = (code: string, change: Record<string, string> = {}) => post("/token", { grant_type: "authorization_code", code, client_id: APP, redirect_uri: CALLBACK, code_verifier: VERIFIER, resource: `${BASE}/mcp`, ...change });
const refresh = (token: string) => post("/token", { grant_type: "refresh_token", refresh_token: token, client_id: APP });

/** Goes through the consent page and trades the code. */
async function connect(browser = new Browser(), change: Record<string, string> = {}) {
  const page = await browser.open(authorizePath(change));
  const allowed = await browser.press(page.html, { answer: "allow" });
  const { body } = await trade(allowed.sentTo!.searchParams.get("code")!);
  return { browser, access: body.access_token!, refresh: body.refresh_token!, scope: body.scope };
}
/** What the MCP endpoint answers a token. */
async function probe(token?: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${local}/mcp`, { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  await res.text();
  return { status: res.status, challenge: res.headers.get("www-authenticate") };
}
async function mcpClient(token: string, onPage?: (url: string) => Promise<void>) {
  const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { url: {} } }, versionNegotiation: { mode: "auto" } });
  client.setRequestHandler("elicitation/create", async (request) => {
    await onPage?.((request.params as { url: string }).url);
    return { action: "accept" };
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${local}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

describe("connecting an app", () => {
  it("tells an app without a token where to get one", async () => {
    const { status, challenge } = await probe();
    expect(status).toBe(401);
    const pointer = /resource_metadata="([^"]+)"/.exec(challenge!)![1]!;
    const resource = await (await fetch(pointer.replace(BASE, local))).json();
    expect(resource).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    const issuer = await (await fetch(`${local}/.well-known/oauth-authorization-server`)).json();
    expect(issuer).toMatchObject({ issuer: BASE, client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"] });
  });

  it("signs the owner in, asks them, and gives the app tokens that work", async () => {
    const browser = new Browser();
    const page = await browser.open(authorizePath());
    expect(page.html).toContain("Example &#60;App&#62;");
    expect(page.html).toContain("app.example");
    expect(page.html).toContain(PERSON);
    const { sentTo } = await browser.press(page.html, { answer: "allow" });
    expect(Object.fromEntries(sentTo!.searchParams)).toEqual({ code: expect.any(String), state: "app-state", iss: BASE });
    const { body } = await trade(sentTo!.searchParams.get("code")!);
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "sifter.read sifter.write" });
    expect((await probe(body.access_token)).status).toBe(200);
  });

  it("keeps no token, code or session readable in the database or the log", async () => {
    const { access, refresh } = await connect();
    const seen = JSON.stringify([...firestore.docs]) + logged.join("\n");
    for (const token of [access, refresh]) expect(seen).not.toContain(token.split(".")[1]);
  });

  it("gives nothing when the owner says no", async () => {
    const browser = new Browser();
    const { sentTo } = await browser.press((await browser.open(authorizePath())).html, { answer: "deny" });
    expect(sentTo!.searchParams.get("error")).toBe("access_denied");
    expect(sentTo!.searchParams.has("code")).toBe(false);
  });

  it("doesn't take another site's word for the owner's yes", async () => {
    const browser = new Browser();
    const page = await browser.open(authorizePath());
    for (const origin of ["https://evil.example", "null"]) expect((await browser.press(page.html, { answer: "allow" }, origin)).status).toBe(403);
  });

  it.each([
    ["an address the app didn't name", { redirect_uri: "https://evil.example/callback" }],
    ["an address that only starts like the app's", { redirect_uri: `${CALLBACK}/more` }],
    ["an app without a metadata document", { client_id: "some-app" }],
  ])("sends nobody to %s", async (_name, change) => {
    const answer = await new Browser().open(authorizePath(change));
    expect(answer.status).toBe(400);
    expect(answer.sentTo).toBeUndefined();
  });

  it.each([
    ["no PKCE", { code_challenge_method: "plain" }, "invalid_request"],
    ["another resource", { resource: "https://other.example/mcp" }, "invalid_target"],
    ["an unknown scope", { scope: "sifter.admin" }, "invalid_scope"],
  ])("sends the app an error for %s", async (_name, change, error) => {
    const { sentTo } = await new Browser().open(authorizePath(change));
    expect(sentTo!.origin + sentTo!.pathname).toBe(CALLBACK);
    expect(sentTo!.searchParams.get("error")).toBe(error);
  });

  it("lets an app on the owner's computer pick its port, and warns about it", async () => {
    const browser = new Browser();
    const page = await browser.open(authorizePath({ redirect_uri: "http://localhost:49152/callback" }));
    expect(page.html).toContain("just started this from an app on this computer");
    expect((await browser.press(page.html, { answer: "allow" })).sentTo!.host).toBe("localhost:49152");
  });

  it("refuses an account Sifter doesn't manage, and one whose address Google doesn't host", async () => {
    google.email = "eve@other.example";
    expect((await new Browser().open(authorizePath())).status).toBe(403);
    google = { email: PERSON, claims: {} };
    expect((await new Browser().open(authorizePath())).status).toBe(403);
  });

  it("takes a code once, in time, from the app that asked, with its proof", async () => {
    const browser = new Browser();
    const code = async () => (await browser.press((await browser.open(authorizePath())).html, { answer: "allow" })).sentTo!.searchParams.get("code")!;
    for (const change of [{ code_verifier: "wrong" }, { client_id: "https://evil.example/client.json" }, { redirect_uri: "http://localhost/callback" }]) {
      expect((await trade(await code(), change)).body.error).toBe("invalid_grant");
    }
    const used = await code();
    expect((await trade(used)).status).toBe(200);
    expect((await trade(used)).body.error).toBe("invalid_grant");
    const raced = await code();
    expect((await Promise.all([trade(raced), trade(raced)])).map((r) => r.status).sort()).toEqual([200, 400]);
    const late = await code();
    now += CODE_LIFETIME_MS;
    expect((await trade(late)).body.error).toBe("invalid_grant");
  });

  it("lets the owner switch to another account, and no site frame the page", async () => {
    const browser = new Browser();
    const page = await browser.open(authorizePath());
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const link = /href="([^"]*switch=1[^"]*)"/.exec(page.html)![1]!.replace(/&(?:amp|#38);/g, "&");
    google.email = OTHER;
    expect((await browser.open(link)).html).toContain(OTHER);
  });

  it("has the browser sign in again after an hour", async () => {
    const browser = new Browser();
    await browser.open(authorizePath());
    now += SESSION_LIFETIME_MS;
    google.email = OTHER;
    expect((await browser.open(authorizePath())).html).toContain(OTHER);
  });
});

describe("an app's access", () => {
  it("lasts an hour, and is renewed with a new refresh token each time", async () => {
    const first = await connect();
    now += ACCESS_LIFETIME_MS;
    expect((await probe(first.access)).status).toBe(401);
    const second = (await refresh(first.refresh)).body;
    expect((await probe(second.access_token)).status).toBe(200);
    expect(second.refresh_token).not.toBe(first.refresh);
  });

  it("survives a refresh whose answer was lost, but ends when an old refresh token comes back later", async () => {
    const first = await connect();
    await refresh(first.refresh);
    const again = (await refresh(first.refresh)).body;
    expect((await probe(again.access_token)).status).toBe(200);
    now += REFRESH_GRACE_MS;
    expect((await refresh(first.refresh)).body.error).toBe("invalid_grant");
    expect((await probe(again.access_token)).status).toBe(401);
    expect((await refresh(again.refresh_token!)).body.error).toBe("invalid_grant");
  });

  it("can't be renewed by another app", async () => {
    const { refresh: token } = await connect();
    expect((await post("/token", { grant_type: "refresh_token", refresh_token: token, client_id: "https://evil.example/c.json" })).body.error).toBe("invalid_grant");
  });

  it("isn't given by a refresh token, a made-up secret or none", async () => {
    const { access, refresh: token } = await connect();
    for (const wrong of [token, `${access.split(".")[0]}.${"A".repeat(43)}`, "x"]) expect((await probe(wrong)).challenge).toContain("invalid_token");
  });

  it("ends at once when the app gives it up", async () => {
    const { access, refresh: token } = await connect();
    expect((await post("/revoke", { token })).status).toBe(200);
    expect((await probe(access)).status).toBe(401);
  });

  it("ends at once when the owner ends all of it", async () => {
    const { browser, access } = await connect();
    now += 1;
    await browser.press((await browser.open("/access")).html);
    expect((await probe(access)).status).toBe(401);
    now += 1;
    expect((await probe((await connect(browser)).access)).status).toBe(200);
  });

  it("isn't given by a code from before the owner ended all of it", async () => {
    const browser = new Browser();
    const { sentTo } = await browser.press((await browser.open(authorizePath())).html, { answer: "allow" });
    now += 1;
    await browser.press((await browser.open("/access")).html);
    now += 1;
    const { body } = await trade(sentTo!.searchParams.get("code")!);
    expect((await probe(body.access_token)).status).toBe(401);
    expect((await refresh(body.refresh_token!)).body.error).toBe("invalid_grant");
  });

  it("goes on with one of two refreshes at once, and ends when the other is used after that", async () => {
    const first = await connect();
    const one = (await refresh(first.refresh)).body;
    const two = (await refresh(first.refresh)).body;
    const next = (await refresh(two.refresh_token!)).body;
    expect((await probe(next.access_token)).status).toBe(200);
    expect((await refresh(one.refresh_token!)).body.error).toBe("invalid_grant");
    expect((await probe(next.access_token)).status).toBe(401);
  });

  it("ends with the mailbox's disconnection, and connecting it again doesn't bring it back", async () => {
    const { access } = await connect();
    connected.set(PERSON, { address: PERSON, status: "disconnected" });
    expect((await probe(access)).status).toBe(401);
    connected.set(PERSON, { address: PERSON, status: "connected", refreshToken: "c", connectedAt: now + 1 });
    expect((await probe(access)).status).toBe(401);
  });

  it("isn't for web pages of other sites", async () => {
    const { access } = await connect();
    expect((await probe(access, { origin: "https://evil.example" })).status).toBe(403);
  });

  it("with reading only refuses a write, and says which scope it takes", async () => {
    const { access, scope } = await connect(new Browser(), { scope: "sifter.read" });
    expect(scope).toBe("sifter.read");
    const call = await fetch(`${local}/mcp`, { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "apply_change", arguments: { changeId: "x" } } }) });
    expect(call.status).toBe(403);
    expect(call.headers.get("www-authenticate")).toMatch(/insufficient_scope.*sifter\.write/);
  });
});

describe("confirming a change", () => {
  const preview = async (client: Client) => ((await client.callTool({ name: "preview_command", arguments: { text: "archive these" } })).structuredContent as { change: { changeId: string } }).change.changeId;
  const path = (url: string) => url.slice(BASE.length);

  it("shows the owner the change, applies it once they confirm, and undoes it the same way", async () => {
    const { browser, access } = await connect();
    const shown: string[] = [];
    const client = await mcpClient(access, async (url) => {
      const page = await browser.open(path(url));
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      shown.push(page.html);
      expect((await browser.press(page.html)).html).toContain("Go back to the app");
    });
    const changeId = await preview(client);
    const applied = await client.callTool({ name: "apply_change", arguments: { changeId } });
    expect(applied.isError).toBeFalsy();
    expect(mail.get(PERSON)!.filters.size).toBe(1);
    expect(shown[0]).toContain("from:(news@acme.example)");
    expect(shown[0]).toContain("News &lt;b&gt;");
    expect(shown[0]).not.toMatch(/reply/i);

    await client.callTool({ name: "undo_change", arguments: { changeId } });
    expect(shown[1]).toContain("Undo this change?");
    expect(mail.get(PERSON)!.filters.size).toBe(0);
  });

  it("changes nothing for another site, another person or a page that was answered", async () => {
    const { browser, access } = await connect();
    let url = "";
    const client = await mcpClient(access, async (u) => void (url = path(u)));
    await client.callTool({ name: "apply_change", arguments: { changeId: await preview(client) } });
    const page = await browser.open(url);
    expect((await browser.press(page.html, {}, "https://evil.example")).status).toBe(403);
    google.email = OTHER;
    const other = new Browser();
    expect((await other.open(url)).html).toContain("Nothing to confirm");
    expect((await other.press(page.html)).status).toBe(404);
    expect(mail.get(PERSON)!.filters.size).toBe(0);
    expect((await browser.press(page.html)).status).toBe(200);
    expect((await browser.press(page.html)).status).toBe(404);
  });

  it("refuses when the change was revised after the page was opened", async () => {
    const { browser, access } = await connect();
    let url = "";
    const client = await mcpClient(access, async (u) => void (url = path(u)));
    const changeId = await preview(client);
    await client.callTool({ name: "apply_change", arguments: { changeId } });
    const page = await browser.open(url);
    await client.callTool({ name: "revise_change", arguments: { changeId, rule: { name: "News", criteria: { from: ["news@acme.example"] }, actions: { trash: true } } } });
    expect((await browser.press(page.html)).html).toContain("has changed");
    expect((await client.callTool({ name: "apply_change", arguments: { changeId } })).isError).toBe(true);
    expect(mail.get(PERSON)!.filters.size).toBe(0);
  });

  it("shows each item of an import that it is about", async () => {
    const box = mail.get(PERSON)!;
    for (const from of ["a@one.example", "a@one.example", "b@two.example", "b@two.example"]) {
      box.addExistingFilter({ criteria: { from }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
      box.addMessage({ headers: { From: from }, internalDate: now - 1000 });
    }
    const { browser, access } = await connect();
    let html = "";
    const client = await mcpClient(access, async (u) => void (html = (await browser.open(path(u))).html));
    const { plan } = (await client.callTool({ name: "preview_import", arguments: {} })).structuredContent as { plan: { planId: string; items: { number: number; canBeApplied: boolean }[] } };
    const numbers = plan.items.filter((i) => i.canBeApplied).map((i) => i.number);
    await client.callTool({ name: "apply_import", arguments: { planId: plan.planId, itemNumbers: numbers.slice(0, 1) } });
    expect(html).toContain(`<p>${numbers[0]}. `);
    expect(html).not.toContain(`<p>${numbers[1]}. `);
  });
});
