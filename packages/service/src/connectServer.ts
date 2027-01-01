import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { MAILBOX_SCOPES, TOPIC_ID } from "./config.js";
import * as pages from "./connectPages.js";
import { GoogleSignIn, type SignedIn } from "./googleSignIn.js";
import type { MailboxStore } from "./mailboxStore.js";
import { log } from "./server.js";
import { SignInCookie, type PendingSignIn, type Purpose } from "./signInCookie.js";
import { mayConnect, type SignInConfig } from "./signInConfig.js";
import type { TokenKey } from "./tokenKey.js";

const IDENTITY_SCOPES = ["openid", "email"] as const;

export interface ConnectDependencies {
  mailboxes: Pick<MailboxStore, "connect" | "disconnect">;
  key: Pick<TokenKey, "encrypt">;
  version: string;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Answer {
  status: number;
  html: string;
  headers?: Record<string, string>;
}

/**
 * The public sign-in service, `sifter-connect` (decision 117). It serves only
 * these pages. It can encrypt a sign-in but not decrypt one, and it reaches
 * neither the rules' data nor the worker.
 */
export function createConnectServer(config: SignInConfig, deps: ConnectDependencies): Server {
  const now = deps.now ?? Date.now;
  const google = new GoogleSignIn({ ...config, redirectUri: `${config.baseUrl}/oauth/callback`, fetch: deps.fetch, now });
  const cookie = new SignInCookie(config.clientSecret);

  function start(purpose: Purpose): Answer {
    const { pending, header } = cookie.start(purpose, now());
    const location =
      purpose === "connect"
        ? // "consent" makes Google give a refresh token each time.
          google.authorizeUrl({ ...pending, scopes: [...IDENTITY_SCOPES, ...MAILBOX_SCOPES], extra: { access_type: "offline", prompt: "consent select_account" } })
        : // With the scopes granted before, the token can also stop the mailbox's notifications and end all of Sifter's access.
          google.authorizeUrl({ ...pending, scopes: IDENTITY_SCOPES, extra: { include_granted_scopes: "true", prompt: "select_account" } });
    return { status: 303, html: "", headers: { location, "set-cookie": header } };
  }

  async function finish(pending: PendingSignIn, code: string): Promise<Answer> {
    const signedIn = await google.exchange(code, pending.verifier, pending.nonce);
    return pending.purpose === "connect" ? connect(signedIn) : disconnect(signedIn);
  }

  async function connect(signedIn: SignedIn): Promise<Answer> {
    if (!mayConnect(config, signedIn.email)) {
      await attempt("end the access of an account that isn't invited", google.revoke(signedIn.accessToken));
      return { status: 403, html: pages.PROBLEMS.notAllowed };
    }
    if (!signedIn.refreshToken || MAILBOX_SCOPES.some((scope) => !signedIn.scopes.includes(scope))) return { status: 400, html: pages.PROBLEMS.incomplete };
    // The invitation is for the address, so the mailbox the token opens must be that one.
    if ((await google.mailboxAddress(signedIn.accessToken)) !== signedIn.email) return { status: 403, html: pages.PROBLEMS.notAllowed };
    await deps.mailboxes.connect(signedIn.email, await deps.key.encrypt(signedIn.email, signedIn.refreshToken), signedIn.scopes);
    log("INFO", "A mailbox was connected.", { account: signedIn.email });
    const watching = await attempt("start a new mailbox's notifications", google.watchInbox(signedIn.accessToken, `projects/${config.projectId}/topics/${TOPIC_ID}`));
    return { status: 200, html: pages.connected(signedIn.email, watching) };
  }

  async function disconnect({ email, accessToken }: SignedIn): Promise<Answer> {
    // First of all, so that Sifter stops whatever Google answers to the rest.
    const had = await deps.mailboxes.disconnect(email);
    if (had) {
      log("INFO", "A mailbox was disconnected by its owner.", { account: email });
      await attempt("stop a mailbox's notifications", google.stopWatch(accessToken));
    }
    return { status: 200, html: pages.disconnected(email, had, await attempt("end Sifter's access to a mailbox", google.revoke(accessToken))) };
  }

  async function callback(url: URL, req: IncomingMessage): Promise<Answer> {
    const pending = cookie.read(req.headers.cookie, url.searchParams.get("state") ?? "", now());
    if (!pending) return { status: 400, html: pages.PROBLEMS.expired };
    // One try for each sign-in, however it ends.
    const headers = { "set-cookie": cookie.clear() };
    const code = url.searchParams.get("code");
    if (!code) return { status: 400, html: pages.PROBLEMS.declined, headers };
    try {
      return { ...(await finish(pending, code)), headers };
    } catch (error) {
      log("ERROR", "A sign-in failed.", { purpose: pending.purpose, error: error instanceof Error ? error.message : String(error) });
      return { status: 502, html: pages.PROBLEMS.failed, headers };
    }
  }

  async function answer(req: IncomingMessage): Promise<Answer> {
    const url = new URL(req.url ?? "/", config.baseUrl);
    const method = req.method === "HEAD" ? "GET" : req.method;
    switch (`${method} ${url.pathname}`) {
      case "GET /":
        return { status: 200, html: pages.home };
      case "GET /privacy":
        return { status: 200, html: pages.privacy };
      case "GET /connect":
        return { status: 200, html: pages.connect };
      case "GET /disconnect":
        return { status: 200, html: pages.disconnect };
      case "GET /oauth/callback":
        return callback(url, req);
      case "POST /connect":
      case "POST /disconnect":
        // Another site must not be able to start either one in a visitor's browser.
        if (req.headers.origin !== config.baseUrl) return { status: 403, html: pages.PROBLEMS.wrongOrigin };
        return start(url.pathname === "/connect" ? "connect" : "disconnect");
      default:
        return { status: 404, html: pages.PROBLEMS.notFound };
    }
  }

  return createHttpServer((req, res) => {
    // No page takes a request body, so none is read.
    req.resume();
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", version: deps.version }));
      return;
    }
    answer(req).then(
      (a) => send(res, a),
      (error: unknown) => {
        log("ERROR", "A sign-in page failed.", { error: error instanceof Error ? error.message : String(error) });
        send(res, { status: 500, html: pages.PROBLEMS.failed });
      },
    );
  });
}

function send(res: ServerResponse, { status, html, headers }: Answer): void {
  res.writeHead(status, { ...pages.PAGE_HEADERS, ...headers }).end(html);
}

/** Does something the answer doesn't depend on; says whether it worked. */
async function attempt(what: string, work: Promise<void>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    log("WARNING", `Couldn't ${what}.`, { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
