import { randomUUID } from "node:crypto";
import type { ClaimResult, ProcessingStateStore } from "./notifications.js";
import { isHistoryId } from "./server.js";

/**
 * How long Firestore keeps a handled message's record (its TTL policy
 * deletes it after `expireAt`): well past Gmail's week of history and the
 * daily catch-up's 8 days, so a message is never handled twice.
 */
export const PROCESSED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The collection holding a document per account; each has a `messages` subcollection. */
export const ACCOUNTS_COLLECTION = "sifterAccounts";
/** The collection group whose `expireAt` field the TTL policy watches. */
export const MESSAGES_COLLECTION = "messages";

const BASE = "https://firestore.googleapis.com/v1";
const REQUEST_TIMEOUT_MS = 30_000;
/** Attempts at one transaction when it loses a race (409 ABORTED) or Firestore is briefly unavailable. */
const MAX_ATTEMPTS = 5;
const RETRY_STATUSES = new Set([409, 429, 500, 503]);

export interface FirestoreProcessingStateStoreOptions {
  projectId: string;
  /** The database ID. Default "(default)". */
  databaseId?: string;
  /** An access token for the runtime service account (which holds roles/datastore.user). */
  getToken(): Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A Firestore REST call failed. */
export class FirestoreApiError extends Error {
  constructor(
    readonly status: number,
    readonly operation: string,
    detail: string,
  ) {
    super(`Firestore ${operation} failed (${status})${detail ? `: ${detail}` : ""}.`);
    this.name = "FirestoreApiError";
  }
}

type Fields = Record<string, { stringValue?: string; integerValue?: string; timestampValue?: string }>;
type Write = { update: { name: string; fields: Fields } } | { delete: string };
/** What a transaction decided: the writes to commit (none means roll back) and its result. */
type Outcome<T> = { writes: Write[]; result: T };

/**
 * The processing state (spec: Repeated and overlapping notifications) in
 * Firestore, shared by every instance and kept across restarts. Each account
 * has a document holding its history cursor, and each message a document in
 * the account's `messages` subcollection holding its claim or its done mark.
 * Every change is a read-then-write Firestore transaction over the REST API,
 * retried when it loses a race, so each method is atomic. Records carry an
 * `expireAt` time for Firestore's TTL policy (set up by
 * infra/Setup-GoogleCloud.ps1).
 */
export class FirestoreProcessingStateStore implements ProcessingStateStore {
  private readonly database: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: FirestoreProcessingStateStoreOptions) {
    this.database = `projects/${options.projectId}/databases/${options.databaseId ?? "(default)"}`;
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async getCursor(account: string): Promise<string | undefined> {
    const name = this.accountDoc(account);
    const [doc] = await this.batchGet([name]);
    return doc?.historyId?.stringValue;
  }

  async advanceCursor(account: string, historyId: string): Promise<void> {
    if (!isHistoryId(historyId)) throw new Error(`Not a Gmail history ID: ${JSON.stringify(historyId)}.`);
    const name = this.accountDoc(account);
    await this.transaction([name], ([doc]) => {
      const current = doc?.historyId?.stringValue;
      if (current !== undefined && isHistoryId(current) && BigInt(historyId) <= BigInt(current)) return { writes: [], result: undefined };
      return { writes: [{ update: { name, fields: { historyId: { stringValue: historyId } } } }], result: undefined };
    });
  }

  async claimMessage(account: string, messageId: string, now: number, leaseMs: number): Promise<ClaimResult> {
    const name = this.messageDoc(account, messageId);
    // One token for every attempt, so a retried commit that had in fact landed finds its own claim.
    const token = randomUUID();
    return this.transaction<ClaimResult>([name], ([doc]) => {
      const state = doc?.state?.stringValue;
      if (state === "done") return { writes: [], result: { status: "done" } };
      if (state === "claimed" && doc?.token?.stringValue === token) return { writes: [], result: { status: "claimed", token } };
      if (state === "claimed" && Number(doc?.leaseUntil?.integerValue ?? 0) > now) return { writes: [], result: { status: "busy" } };
      const leaseUntil = now + leaseMs;
      const fields: Fields = {
        state: { stringValue: "claimed" },
        token: { stringValue: token },
        leaseUntil: { integerValue: String(leaseUntil) },
        // An abandoned claim is forgotten too, long after its lease.
        expireAt: { timestampValue: new Date(leaseUntil + PROCESSED_RETENTION_MS).toISOString() },
      };
      return { writes: [{ update: { name, fields } }], result: { status: "claimed", token } };
    });
  }

  async completeMessage(account: string, messageId: string, token: string): Promise<void> {
    const name = this.messageDoc(account, messageId);
    await this.transaction([name], ([doc]) => {
      if (!holds(doc, token)) return { writes: [], result: undefined };
      const fields: Fields = {
        state: { stringValue: "done" },
        expireAt: { timestampValue: new Date(this.now() + PROCESSED_RETENTION_MS).toISOString() },
      };
      return { writes: [{ update: { name, fields } }], result: undefined };
    });
  }

  async releaseMessage(account: string, messageId: string, token: string): Promise<void> {
    const name = this.messageDoc(account, messageId);
    await this.transaction([name], ([doc]) => ({ writes: holds(doc, token) ? [{ delete: name }] : [], result: undefined }));
  }

  private accountDoc(account: string): string {
    return `${this.database}/documents/${ACCOUNTS_COLLECTION}/${documentId(account)}`;
  }

  private messageDoc(account: string, messageId: string): string {
    return `${this.accountDoc(account)}/${MESSAGES_COLLECTION}/${documentId(messageId)}`;
  }

  /**
   * Reads `names` in a transaction, lets `decide` choose the writes, and
   * commits them, or rolls back when there are none. A commit that loses a
   * race (409 ABORTED) runs the whole transaction again on fresh reads.
   */
  private async transaction<T>(names: string[], decide: (docs: (Fields | undefined)[]) => Outcome<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        const { transaction } = await this.call<{ transaction: string }>("beginTransaction", {});
        const docs = await this.batchGet(names, transaction);
        const { writes, result } = decide(docs);
        if (writes.length === 0) {
          // Release the read locks; a failed rollback only means they expire on their own.
          await this.call("rollback", { transaction }).catch(() => undefined);
          return result;
        }
        await this.call("commit", { writes, transaction });
        return result;
      } catch (error) {
        if (!(error instanceof FirestoreApiError) || !RETRY_STATUSES.has(error.status) || attempt >= MAX_ATTEMPTS) throw error;
        await this.sleep(Math.min(100 * 2 ** (attempt - 1), 2_000) * (0.5 + Math.random() / 2));
      }
    }
  }

  private async batchGet(names: string[], transaction?: string): Promise<(Fields | undefined)[]> {
    const responses = await this.call<{ found?: { name: string; fields?: Fields }; missing?: string }[]>("batchGet", {
      documents: names,
      ...(transaction === undefined ? {} : { transaction }),
    });
    // Responses may come in any order.
    const found = new Map<string, Fields>();
    for (const r of responses) if (r.found) found.set(r.found.name, r.found.fields ?? {});
    return names.map((n) => found.get(n));
  }

  private async call<T>(operation: string, body: unknown): Promise<T> {
    const token = await this.options.getToken();
    const response = await this.fetch(`${BASE}/${this.database}/documents:${operation}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      // Firestore's error names the status and a message; it holds no document content.
      const detail = await response.json().then(
        (b: { error?: { status?: string; message?: string } }) => [b.error?.status, b.error?.message?.slice(0, 200)].filter(Boolean).join(": "),
        () => "",
      );
      throw new FirestoreApiError(response.status, operation, detail);
    }
    return (await response.json()) as T;
  }
}

function holds(doc: Fields | undefined, token: string): boolean {
  return doc?.state?.stringValue === "claimed" && doc.token?.stringValue === token;
}

/** Firestore document IDs can't contain "/", be "." or "..", or look like "__name__". */
function documentId(value: string): string {
  if (!value || value.includes("/") || value === "." || value === ".." || /^__.*__$/.test(value) || Buffer.byteLength(value) > 1500) {
    throw new Error(`Not a usable Firestore document ID: ${JSON.stringify(value)}.`);
  }
  return value;
}
