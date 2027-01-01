import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * Sifter's Cloud Run entry points.
 *
 * Cloud Run is deployed with authentication required, so only callers given
 * the Cloud Run Invoker role (the Pub/Sub push subscription and the Cloud
 * Scheduler job, both using Sifter's own service account) can reach these
 * endpoints. No endpoint trusts the request body for anything beyond which
 * configured account to look at.
 */

export interface ServiceConfig {
  /** Workspace mailboxes Sifter manages, lower-cased. */
  accounts: readonly string[];
  /** Whether Sifter manages a mailbox now, when that can change while it runs. Default: whether `accounts` lists it. */
  manages?(account: string): Promise<boolean>;
  /** Build identifier reported by /health. */
  version: string;
}

export interface GmailNotification {
  emailAddress: string;
  historyId: string;
}

export interface ServiceHandlers {
  /** Called for each Gmail push notification for a configured account. */
  onGmailNotification(notification: GmailNotification): Promise<void>;
  /** Called by the daily scheduler job: renew Gmail watches and catch up. */
  onDailyJob(): Promise<void>;
}

/**
 * Thrown by a handler when the work can't finish yet but nothing is wrong,
 * for example because another delivery of the same work is still running.
 * The request answers 503 so Pub/Sub retries it after its backoff.
 */
export class RetryLaterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryLaterError";
  }
}

type Severity = "INFO" | "WARNING" | "ERROR";

/** Writes one structured log line that Cloud Logging understands. */
export function log(severity: Severity, message: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ severity, message, ...fields })}\n`);
}

const MAX_BODY_BYTES = 64 * 1024;

export function createServer(config: ServiceConfig, handlers: ServiceHandlers): Server {
  const accounts = new Set(config.accounts.map((a) => a.toLowerCase()));

  return createHttpServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      // Not /healthz: Cloud Run reserves some paths ending in "z" on run.app URLs.
      if (req.method === "GET" && path === "/health") {
        return send(res, 200, { status: "ok", version: config.version, accounts: accounts.size });
      }
      if (req.method === "POST" && path === "/pubsub/gmail") {
        const body = await readBody(req);
        const notification = body === undefined ? undefined : parsePushNotification(body);
        if (!notification) {
          // Acknowledge malformed messages so Pub/Sub doesn't redeliver them forever.
          log("WARNING", "Ignored a malformed or oversized Pub/Sub push message.");
          return send(res, 204);
        }
        const account = notification.emailAddress.toLowerCase();
        if (!(config.manages ? await config.manages(account) : accounts.has(account))) {
          log("WARNING", "Ignored a notification for an account that Sifter doesn't manage.", {
            emailAddress: notification.emailAddress,
          });
          return send(res, 204);
        }
        await handlers.onGmailNotification({ ...notification, emailAddress: account });
        return send(res, 204);
      }
      if (req.method === "POST" && path === "/jobs/daily") {
        await handlers.onDailyJob();
        return send(res, 204);
      }
      return send(res, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof RetryLaterError) {
        log("WARNING", "Request will be retried later.", { reason: error.message });
        return send(res, 503, { error: "Retry later" });
      }
      log("ERROR", "Request failed.", { error: error instanceof Error ? error.message : String(error) });
      // A 5xx makes Pub/Sub (and Cloud Scheduler, as configured by the setup script) retry.
      return send(res, 500, { error: "Internal error" });
    }
  });
}

/**
 * Decodes a Pub/Sub push body whose message data is Gmail's
 * `{"emailAddress": "...", "historyId": ...}` notification.
 */
export function parsePushNotification(body: string): GmailNotification | undefined {
  try {
    const envelope = JSON.parse(body) as { message?: { data?: unknown } };
    const data = envelope.message?.data;
    if (typeof data !== "string") return undefined;
    const payload = JSON.parse(Buffer.from(data, "base64").toString("utf8")) as {
      emailAddress?: unknown;
      historyId?: unknown;
    };
    if (typeof payload.emailAddress !== "string" || !payload.emailAddress.includes("@")) return undefined;
    if (typeof payload.historyId !== "string" && typeof payload.historyId !== "number") return undefined;
    const historyId = String(payload.historyId);
    if (!isHistoryId(historyId)) return undefined;
    return { emailAddress: payload.emailAddress, historyId };
  } catch {
    return undefined;
  }
}

/** Gmail history IDs are unsigned decimal integers; anything else is malformed. */
export function isHistoryId(value: string): boolean {
  return /^\d{1,30}$/.test(value);
}

/** Reads the request body, or returns undefined when it is larger than the limit. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? undefined : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
