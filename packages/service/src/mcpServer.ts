import { createHash } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import type { Change, ImportPlan } from "@sifter/app";
import { createSifterMcpServer, READ_SCOPE, WRITE_SCOPE, type Confirmation, type McpSession as ToolSession } from "@sifter/mcp";
import { escapeHtml, PAGE_HEADERS } from "./connectPages.js";
import { describeUndo, importItemLines, renderPreviewHtml } from "./emailAdapter.js";
import { GoogleSignIn } from "./googleSignIn.js";
import { isLoopback, McpClientError, mayRedirectTo, type McpClient, type McpClients } from "./mcpClients.js";
import { ACCESS_LIFETIME_MS, accessUntil, grantIdOf, hashOf, newGrant, refreshGrant, secret, type Grant, type Tokens } from "./mcpGrants.js";
import { CONSENT_HEADERS, McpPages, PREVIEW_HEADERS, type PageAnswer } from "./mcpPages.js";
import type { McpStore } from "./mcpStore.js";
import { log } from "./server.js";
import { cookieValue, MCP_SIGN_IN_COOKIE, same, SignInCookie } from "./signInCookie.js";
import type { SignInConfig } from "./signInConfig.js";

export const MCP_SESSION_COOKIE = "__Host-sifter-mcp";
/** How long a browser stays signed in to the pages. */
export const SESSION_LIFETIME_MS = 60 * 60_000;
export const CODE_LIFETIME_MS = 60_000;
const MAX_MCP_BYTES = 1024 * 1024;
const MAX_FORM_BYTES = 16 * 1024;
/** The longest address a sign-in returns to; it is kept in a cookie, and a browser drops one over 4 KB. */
const MAX_RETURN = 2_000;
const SCOPES = [READ_SCOPE, WRITE_SCOPE];

/** One person's Sifter, as the tools and the confirmation page use it. */
export type OwnerSession = Pick<ToolSession, "app" | "ai" | "ctx" | "exclusive" | "listRewrites">;

export interface McpServiceDependencies {
  store: McpStore;
  clients: Pick<McpClients, "get">;
  /** Whether Sifter manages the mailbox now, by delegation or its owner's sign-in. */
  manages(account: string): Promise<boolean>;
  /** When the mailbox's owner last signed in to connect it, as of the last `manages`. */
  connectedAt(account: string): number | undefined;
  /** Runs work on a mailbox that `manages` just answered for. */
  asOwner<T>(account: string, work: (session: OwnerSession) => Promise<T>): Promise<T>;
  version: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** An answer of any kind: a page, JSON, or a redirect. */
interface Answer {
  status: number;
  body: string;
  headers: Record<string, string>;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Answer => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const html = ({ status, html: body, headers }: PageAnswer): Answer => ({ status, body, headers: { ...PAGE_HEADERS, ...headers } });
const redirect = (location: string, headers: Record<string, string> = {}): Answer => ({ status: 303, body: "", headers: { ...PAGE_HEADERS, location, ...headers } });
/** An error of the token endpoint (RFC 6749, 5.2). */
const refuse = (error: string, description: string): Answer => json(400, { error, error_description: description });

/** A request that can't be read; the client is told only this. */
class BadRequest extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * The public MCP service, `sifter-mcp` (spec: MCP server and the application
 * API): the MCP endpoint, the OAuth authorization server that guards it, and
 * the page where the owner confirms what an app asks for.
 */
export function createMcpService(config: SignInConfig & { mcpBaseUrl: string }, deps: McpServiceDependencies): Server {
  const now = deps.now ?? Date.now;
  const base = config.mcpBaseUrl;
  const mcpUrl = `${base}/mcp`;
  const resourceMetadataUrl = `${base}/.well-known/oauth-protected-resource/mcp`;
  const google = new GoogleSignIn({ ...config, redirectUri: `${base}/google/callback`, fetch: deps.fetch, now });
  const signIn = new SignInCookie<{ returnTo: string }>(config.clientSecret, MCP_SIGN_IN_COOKIE);
  const pages = new McpPages(config.baseUrl);
  const { store } = deps;

  const mcp = createMcpHandler(({ authInfo }) => createSifterMcpServer(authInfo!.extra!.session as ToolSession, deps.version), {
    onerror: (error) => log("WARNING", "An MCP request failed.", { error: error.message }),
  });

  // --- Signing in to the pages ---

  /** Who is signed in to this browser, when Sifter still manages their mailbox. */
  async function signedIn(req: IncomingMessage): Promise<string | undefined> {
    const value = cookieValue(req.headers.cookie, MCP_SESSION_COOKIE);
    return value ? (await store.getSession(hashOf(value)))?.email : undefined;
  }

  /** Sends the browser to Google, to come back to `url`. */
  function toGoogle(url: URL, choose: boolean): Answer {
    const back = new URL(url);
    back.searchParams.delete("switch");
    const returnTo = back.pathname + back.search;
    if (returnTo.length > MAX_RETURN) return problem(400, "That didn't work", "The app's request is too long.");
    const { pending, header } = signIn.start({ returnTo }, now());
    return redirect(google.authorizeUrl({ ...pending, scopes: ["openid", "email"], extra: choose ? { prompt: "select_account" } : {} }), { "set-cookie": header });
  }

  async function googleCallback(url: URL, req: IncomingMessage): Promise<Answer> {
    const pending = signIn.read(req.headers.cookie, url.searchParams.get("state") ?? "", now());
    if (!pending) return problem(400, "That sign-in expired", "It took longer than 10 minutes, or it was started in another browser. Go back to the app and try again.");
    const cleared = signIn.clear();
    const code = url.searchParams.get("code");
    if (!code) return problem(400, "Nothing was changed", "You didn't sign in at Google. Go back to the app to try again.", { "set-cookie": cleared });
    let who: Awaited<ReturnType<GoogleSignIn["exchange"]>>;
    try {
      who = await google.exchange(code, pending.verifier, pending.nonce);
    } catch (error) {
      log("ERROR", "A sign-in to the MCP pages failed.", { error: error instanceof Error ? error.message : String(error) });
      return problem(502, "That didn't work", "Google's answer couldn't be used. Try again in a few minutes.", { "set-cookie": cleared });
    }
    const back = new URL(pending.purpose.returnTo, base);
    // Another company's account can carry an address whose mailbox has a new owner since; for one Google hosts, it can't.
    if (!who.hostedByGoogle || !(await deps.manages(who.email))) return html({ status: 403, html: pages.notManaged(who.email, switchUrl(back)), headers: { "set-cookie": cleared } });
    const session = secret();
    await store.putSession(hashOf(session), { email: who.email, expiresAt: now() + SESSION_LIFETIME_MS });
    const cookie = `${MCP_SESSION_COOKIE}=${session}; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}; Secure; HttpOnly; SameSite=Lax`;
    return redirect(back.pathname + back.search, { "set-cookie": cookie });
  }

  const switchUrl = (url: URL) => {
    const other = new URL(url);
    other.searchParams.set("switch", "1");
    return other.pathname + other.search;
  };
  const problem = (status: number, title: string, text: string, headers: Record<string, string> = {}): Answer => html({ status, html: pages.problem(title, text), headers });

  /** Runs a page for whoever is signed in, and has anyone else sign in first. */
  async function asPerson(url: URL, req: IncomingMessage, work: (account: string) => Promise<Answer>): Promise<Answer> {
    if (url.searchParams.has("switch")) return toGoogle(url, true);
    const account = await signedIn(req);
    if (!account) return toGoogle(url, false);
    if (!(await deps.manages(account))) return html({ status: 403, html: pages.notManaged(account, switchUrl(url)) });
    return work(account);
  }

  /** A form of these pages, sent by the page itself. */
  async function submitted(req: IncomingMessage): Promise<{ form: URLSearchParams; account: string } | Answer> {
    // Another site must not be able to answer for the person.
    if (req.headers.origin !== base) return problem(403, "That didn't work", "Open the page again and use its button.");
    const form = await readForm(req);
    const account = await signedIn(req);
    if (!account || !(await deps.manages(account))) return problem(403, "You're signed out", "Go back to the app and try again.");
    return { form, account };
  }

  // --- The authorization server ---

  interface Asked {
    client: McpClient;
    redirectUri: string;
    challenge: string;
    scopes: string[];
    state?: string;
  }

  /** Reads and checks an app's request for access. Until its address is known to be the app's own, a problem is only shown here. */
  async function readRequest(params: URLSearchParams): Promise<Asked | Answer> {
    let client: McpClient;
    try {
      client = await deps.clients.get(params.get("client_id") ?? "");
    } catch (error) {
      if (!(error instanceof McpClientError)) throw error;
      return problem(400, "This app can't be connected", error.message);
    }
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!mayRedirectTo(client, redirectUri)) return problem(400, "This app can't be connected", "The address it wants your answer sent to isn't one its own document names.");
    const state = params.get("state") ?? undefined;
    const back = (error: string, description: string) => toApp({ redirectUri, state }, { error, error_description: description });
    if (params.get("response_type") !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge)) return back("invalid_request", "PKCE with S256 is required.");
    if (params.get("resource") !== mcpUrl) return back("invalid_target", `The resource must be ${mcpUrl}.`);
    const wanted = (params.get("scope") ?? "").split(" ").filter(Boolean);
    if (wanted.some((scope) => !SCOPES.includes(scope))) return back("invalid_scope", `The scopes are ${SCOPES.join(" and ")}.`);
    // Write includes read.
    const scopes = wanted.includes(WRITE_SCOPE) ? SCOPES : [READ_SCOPE];
    return { client, redirectUri, challenge, scopes, ...(state === undefined ? {} : { state }) };
  }

  /** Sends the person back to the app, with the answer and who gave it (RFC 9207). */
  function toApp({ redirectUri, state }: { redirectUri: string; state?: string }, answer: Record<string, string>): Answer {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({ ...answer, ...(state === undefined ? {} : { state }), iss: base })) url.searchParams.set(name, value);
    return redirect(url.href);
  }

  function authorize(url: URL, req: IncomingMessage): Promise<Answer> {
    return asPerson(url, req, async (account) => {
      const asked = await readRequest(url.searchParams);
      if ("status" in asked) return asked;
      const fields = Object.fromEntries(["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "resource", "scope", "state"].flatMap((name) => {
        const value = url.searchParams.get(name);
        return value === null ? [] : [[name, value]];
      }));
      const body = pages.consent({ ...asked, loopback: isLoopback(asked.redirectUri), account, fields, switchUrl: switchUrl(url) });
      return html({ status: 200, html: body, headers: CONSENT_HEADERS });
    });
  }

  async function answerConsent(req: IncomingMessage): Promise<Answer> {
    const sent = await submitted(req);
    if ("status" in sent) return sent;
    const { form, account } = sent;
    const asked = await readRequest(form);
    if ("status" in asked) return asked;
    if (form.get("answer") !== "allow") return toApp(asked, { error: "access_denied", error_description: "The person didn't allow it." });
    const code = secret();
    await store.putCode(hashOf(code), { account, clientId: asked.client.id, redirectUri: asked.redirectUri, challenge: asked.challenge, scopes: asked.scopes, allowedAt: now(), expiresAt: now() + CODE_LIFETIME_MS });
    log("INFO", "An owner allowed an app to use Sifter.", { account, client: asked.client.id, scopes: asked.scopes.join(" ") });
    return toApp(asked, { code });
  }

  const tokenAnswer = ({ scopes }: Grant, { accessToken, refreshToken }: Tokens): Answer =>
    json(200, { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_LIFETIME_MS / 1000, refresh_token: refreshToken, scope: scopes.join(" ") });

  async function token(req: IncomingMessage): Promise<Answer> {
    const form = await readForm(req);
    const resource = form.get("resource");
    if (resource !== null && resource !== mcpUrl) return refuse("invalid_target", `The resource must be ${mcpUrl}.`);
    switch (form.get("grant_type")) {
      case "authorization_code": {
        const code = await store.takeCode(hashOf(form.get("code") ?? ""));
        const proven = code && same(createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url"), code.challenge);
        if (!code || !proven || code.clientId !== form.get("client_id") || code.redirectUri !== form.get("redirect_uri")) return refuse("invalid_grant", "The code isn't valid. Start again.");
        const { grant, tokens } = newGrant({ account: code.account, clientId: code.clientId, scopes: code.scopes, createdAt: code.allowedAt }, now());
        await store.changeGrant(grant.id, () => ({ grant, result: undefined }));
        return tokenAnswer(grant, tokens);
      }
      case "refresh_token": {
        const given = form.get("refresh_token") ?? "";
        const grant = await liveGrant(given);
        if (!grant || grant.clientId !== form.get("client_id")) return refuse("invalid_grant", "The access has ended. Ask the person to connect again.");
        const refreshed = await store.changeGrant(grant.id, (stored) => {
          const result = stored ? refreshGrant(stored, given, now()) : ("unknown" as const);
          return { grant: result === "reused" ? undefined : result === "unknown" ? stored : result.grant, result };
        });
        if (refreshed === "reused") log("WARNING", "A refresh token was used twice, so an app's access was ended.", { account: grant.account, client: grant.clientId });
        if (typeof refreshed === "string") return refuse("invalid_grant", "The access has ended. Ask the person to connect again.");
        return tokenAnswer(refreshed.grant, refreshed.tokens);
      }
      default:
        return refuse("unsupported_grant_type", "The grant types are authorization_code and refresh_token.");
    }
  }

  /** The grant a token names, unless its owner ended it or disconnected the mailbox since. Says nothing about the token itself. */
  async function liveGrant(token: string): Promise<Grant | undefined> {
    const id = grantIdOf(token);
    const grant = id ? await store.getGrant(id) : undefined;
    if (!grant) return undefined;
    const [managed, endedAt] = await Promise.all([deps.manages(grant.account), store.grantsEndedAt(grant.account)]);
    // Signing in again after a disconnect doesn't bring back what the disconnect ended.
    const since = Math.max(endedAt ?? 0, deps.connectedAt(grant.account) ?? 0);
    return managed && grant.createdAt > since ? grant : undefined;
  }

  /** Ends the grant a token belongs to (RFC 7009): the answer is the same for a token that isn't known. */
  async function revoke(req: IncomingMessage): Promise<Answer> {
    const given = (await readForm(req)).get("token") ?? "";
    const id = grantIdOf(given);
    if (id) {
      const ours = (grant: Grant) => [...grant.access, ...grant.refresh].some((t) => same(t.hash, hashOf(given)));
      await store.changeGrant(id, (grant) => ({ grant: grant && ours(grant) ? undefined : grant, result: undefined }));
    }
    return json(200, {});
  }

  // --- The confirmation page ---

  /** What the owner is asked about, as it is now: its page, or that there is nothing to do. */
  async function toConfirm(account: string, id: string): Promise<{ asked: Confirmation; title: string; preview: string } | "none" | "changed"> {
    const asked = await store.getConfirmation(account, id);
    if (!asked || asked.status === "confirmed") return "none";
    return deps.asOwner(account, async ({ app, ctx }) => {
      const what = await (asked.action === "apply" || asked.action === "undo" ? app.getChange(ctx, asked.targetId) : app.getImport(ctx, asked.targetId));
      const ready = asked.action === "apply" || asked.action === "apply_import" ? ["pending"] : ["applied", "applying"];
      if (!what || what.version !== asked.version || !ready.includes(what.status)) return "changed" as const;
      return { asked, ...describe(asked, what) };
    });
  }

  function confirmPage(url: URL, req: IncomingMessage, id: string): Promise<Answer> {
    return asPerson(url, req, async (account) => {
      const found = await toConfirm(account, id);
      if (found === "none") return html({ status: 404, html: pages.nothingToConfirm(account, switchUrl(url)) });
      if (found === "changed") return html({ status: 409, html: pages.changedSince() });
      return html({ status: 200, html: pages.confirm(found.title, found.preview, account, id), headers: PREVIEW_HEADERS });
    });
  }

  async function confirm(url: URL, req: IncomingMessage, id: string): Promise<Answer> {
    const sent = await submitted(req);
    if ("status" in sent) return sent;
    // The ID stands for one version and, for an import, the exact items, so what is confirmed is what the page showed.
    const found = await toConfirm(sent.account, id);
    if (found === "changed") return html({ status: 409, html: pages.changedSince() });
    if (found === "none" || !(await store.confirm(sent.account, id))) return html({ status: 404, html: pages.nothingToConfirm(sent.account, switchUrl(url)) });
    log("INFO", "An owner confirmed what an app asked for.", { account: sent.account, action: found.asked.action, target: found.asked.targetId });
    return html({ status: 200, html: pages.confirmed() });
  }

  async function endAccess(req: IncomingMessage): Promise<Answer> {
    const sent = await submitted(req);
    if ("status" in sent) return sent;
    await store.endGrants(sent.account);
    log("INFO", "An owner ended every app's access.", { account: sent.account });
    return html({ status: 200, html: pages.accessEnded(sent.account) });
  }

  // --- The MCP endpoint ---

  const unauthorized = (why?: string): Answer =>
    json(401, { error: why ? "invalid_token" : "unauthorized", ...(why ? { error_description: why } : {}) }, {
      // Both scopes at once: a write changes nothing until the owner confirms it, and a second sign-in for it would.
      "www-authenticate": `Bearer ${why ? `error="invalid_token", error_description="${why}", ` : ""}resource_metadata="${resourceMetadataUrl}", scope="${SCOPES.join(" ")}"`,
    });

  async function serveMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Apps call from their own servers or programs; a web page of another site has no business here.
    if (req.headers.origin !== undefined && req.headers.origin !== base) return send(res, json(403, { error: "forbidden_origin" }));
    const given = /^Bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!given) return send(res, unauthorized());
    const grant = await liveGrant(given);
    const until = grant && accessUntil(grant, given, now());
    if (!grant || until === undefined) return send(res, unauthorized("The token isn't valid any more."));
    const body = req.method === "POST" ? await readBody(req, MAX_MCP_BYTES) : undefined;
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    await deps.asOwner(grant.account, async (owner) => {
      const session: ToolSession = {
        ...owner,
        confirmations: store,
        confirmationUrl: ({ id }) => `${base}/confirm/${id}`,
        onError: (tool, error) => log("ERROR", "An MCP tool failed.", { account: grant.account, tool, error: error instanceof Error ? error.message : String(error) }),
        now,
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
      };
      const authInfo: AuthInfo = { token: given, clientId: grant.clientId, scopes: grant.scopes, expiresAt: Math.floor(until / 1000), resource: new URL(mcpUrl), resourceMetadataUrl, extra: { session } };
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (value !== undefined && name !== "authorization") headers.set(name, String(value));
      const answer = await mcp.fetch(new Request(mcpUrl, { method: req.method, headers, body, signal: gone.signal }), { authInfo });
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      try {
        for await (const chunk of answer.body ?? []) res.write(chunk);
      } finally {
        res.end();
      }
    });
  }

  // --- The routes ---

  async function answer(req: IncomingMessage): Promise<Answer> {
    const url = new URL(req.url ?? "/", base);
    const method = req.method === "HEAD" ? "GET" : req.method;
    const confirmation = /^\/confirm\/([\w-]{32})$/.exec(url.pathname)?.[1];
    if (confirmation && method === "GET") return confirmPage(url, req, confirmation);
    if (confirmation && method === "POST") return confirm(url, req, confirmation);
    switch (`${method} ${url.pathname}`) {
      case "GET /health":
        return json(200, { status: "ok", version: deps.version });
      case "GET /":
        return html({ status: 200, html: pages.home(mcpUrl) });
      case "GET /.well-known/oauth-protected-resource":
      case "GET /.well-known/oauth-protected-resource/mcp":
        return json(200, { resource: mcpUrl, authorization_servers: [base], scopes_supported: SCOPES, bearer_methods_supported: ["header"], resource_name: "Sifter" });
      case "GET /.well-known/oauth-authorization-server":
        return json(200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          revocation_endpoint: `${base}/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          revocation_endpoint_auth_methods_supported: ["none"],
          scopes_supported: SCOPES,
          client_id_metadata_document_supported: true,
          authorization_response_iss_parameter_supported: true,
        });
      case "GET /authorize":
        return authorize(url, req);
      case "POST /authorize":
        return answerConsent(req);
      case "GET /google/callback":
        return googleCallback(url, req);
      case "POST /token":
        return token(req);
      case "POST /revoke":
        return revoke(req);
      case "GET /access":
        return asPerson(url, req, async (account) => html({ status: 200, html: pages.access(account, switchUrl(url)) }));
      case "POST /access":
        return endAccess(req);
      default:
        return problem(404, "Page not found", "There is nothing at this address.");
    }
  }

  return createHttpServer((req, res) => {
    const path = (req.url ?? "/").split("?", 1)[0];
    const work = path === "/mcp" ? serveMcp(req, res) : answer(req).then((a) => send(res, a));
    work.catch((error: unknown) => {
      if (!(error instanceof BadRequest)) log("ERROR", "An MCP service request failed.", { path, error: error instanceof Error ? error.message : String(error) });
      if (res.headersSent) return void res.destroy();
      if (error instanceof BadRequest) send(res, json(error.status, { error: "invalid_request", error_description: error.message }, { connection: "close" }));
      else if (path === "/mcp" || path === "/token" || path === "/revoke") send(res, json(500, { error: "server_error" }));
      else send(res, problem(500, "That didn't work", "Something went wrong in Sifter. Try again in a few minutes."));
    });
  });
}

/** The heading and the body, as HTML, of the page that asks the owner. */
function describe(asked: Confirmation, what: Change | ImportPlan): { title: string; preview: string } {
  const paragraphs = (lines: readonly string[]) => lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("\n");
  if (asked.action === "apply") {
    const change = what as Change;
    const title = { rule: "Apply this rule?", change: "Change this rule?", delete: "Delete this rule?", remove_member: "Take this sender out of the group?" }[change.kind];
    return { title, preview: renderPreviewHtml(change, undefined, "page") };
  }
  if (asked.action === "undo") return { title: "Undo this change?", preview: paragraphs(describeUndo(what as Change)) };
  const plan = what as ImportPlan;
  if (asked.action === "apply_import") return { title: "Apply these changes to your filters?", preview: paragraphs(importItemLines(plan, asked.items ?? [])) };
  return { title: "Undo the import?", preview: paragraphs(["This brings back the rules and Gmail filters that the import plan removed, and removes the groups it made."]) };
}

function send(res: ServerResponse, { status, body, headers }: Answer): void {
  res.writeHead(status, headers).end(body);
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers["content-type"] ?? "")) throw new BadRequest(415, "Send a form (application/x-www-form-urlencoded).");
  return new URLSearchParams(await readBody(req, MAX_FORM_BYTES));
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new BadRequest(413, "The request is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
