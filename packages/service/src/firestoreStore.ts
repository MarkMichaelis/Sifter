import { randomUUID } from "node:crypto";
import { ChangeConflictError, type Change, type ChangeStore } from "@sifter/app";
import type { ClaimResult, ProcessingStateStore } from "./notifications.js";
import { isHistoryId } from "./server.js";

/**
 * How long Firestore keeps a handled message's record (its TTL policy
 * deletes it after `expireAt`, usually within a day): well past Gmail's week of history and the
 * daily catch-up's 8 days, so a message is never handled twice.
 */
export const PROCESSED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The collection holding a document per account; each has a `messages` subcollection. */
export const ACCOUNTS_COLLECTION = "sifterAccounts";
/**
 * The collection group whose `expireAt` field the TTL policy watches. The
 * policy covers every collection of this name in the database, so no other
 * data may use it.
 */
export const MESSAGES_COLLECTION = "messages";
/**
 * The subcollection of an account's document holding its changes (spec:
 * Preview and confirm), one document per change. Its TTL policy deletes a
 * pending change's document after `expireAt`; an applied change has none, so
 * "undo" keeps working.
 */
export const CHANGES_COLLECTION = "changes";
/**
 * The subcollection of an account's document holding what Sifter keeps about
 * the account itself. It is apart from the account's document, which the
 * cursor's transactions rewrite whole.
 */
export const SETTINGS_COLLECTION = "settings";

const BASE = "https://firestore.googleapis.com/v1";
const REQUEST_TIMEOUT_MS = 30_000;
/** Attempts at one transaction when it loses a race (409 ABORTED) or Firestore is briefly unavailable. */
const MAX_ATTEMPTS = 5;
const RETRY_STATUSES = new Set([409, 429, 500, 503]);

export interface FirestoreStoreOptions {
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
 * The Firestore REST client the stores share: transactions, reads and the
 * document name of an account.
 */
abstract class FirestoreDocuments {
  protected readonly database: string;
  protected readonly fetch: typeof fetch;
  protected readonly now: () => number;
  protected readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: FirestoreStoreOptions) {
    this.database = `projects/${options.projectId}/databases/${options.databaseId ?? "(default)"}`;
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  protected accountDoc(account: string): string {
    // Gmail addresses are case-insensitive: one mailbox, one cursor.
    return `${this.database}/documents/${ACCOUNTS_COLLECTION}/${documentId(account.toLowerCase())}`;
  }

  /**
   * Reads `names` in a transaction, lets `decide` choose the writes, and
   * commits them, or rolls back when there are none. A commit that loses a
   * race (409 ABORTED) runs the whole transaction again on fresh reads.
   */
  protected async transaction<T>(
    names: string[],
    decide: (docs: (Fields | undefined)[], afterUncertainCommit: boolean) => Outcome<T>,
  ): Promise<T> {
    let previous: string | undefined;
    // Set once a commit failed in a way that may still have applied it (not a 409, which never does).
    let afterUncertainCommit = false;
    for (let attempt = 1; ; attempt++) {
      let transaction: string | undefined;
      let committing = false;
      try {
        // A retry names the transaction it replaces, which Firestore uses to keep it fair under contention.
        const options = previous === undefined ? {} : { options: { readWrite: { retryTransaction: previous } } };
        ({ transaction } = await this.call<{ transaction: string }>("beginTransaction", options));
        const docs = await this.batchGet(names, transaction);
        const { writes, result } = decide(docs, afterUncertainCommit);
        if (writes.length === 0) {
          await this.rollback(transaction);
          return result;
        }
        committing = true;
        await this.call("commit", { writes, transaction });
        return result;
      } catch (error) {
        if (committing && !(error instanceof FirestoreApiError && error.status === 409)) afterUncertainCommit = true;
        // Release the failed attempt's read locks, or they would hold up the retry until they idle out.
        if (transaction !== undefined) await this.rollback(transaction);
        if (!(error instanceof FirestoreApiError) || !RETRY_STATUSES.has(error.status) || attempt >= MAX_ATTEMPTS) throw error;
        previous = transaction ?? previous;
        await this.sleep(Math.min(100 * 2 ** (attempt - 1), 2_000) * (0.5 + Math.random() / 2));
      }
    }
  }

  /** Best effort: a failed rollback only means the locks expire on their own. */
  protected async rollback(transaction: string): Promise<void> {
    await this.call("rollback", { transaction }).catch(() => undefined);
  }

  /**
   * Reads documents, in a transaction when given one. Every name must come
   * back as found or missing: an incomplete answer is an error (retried), never
   * taken to mean a document is absent, which could overwrite a done mark.
   */
  protected async batchGet(names: string[], transaction?: string): Promise<(Fields | undefined)[]> {
    const responses = await this.call<{ found?: { name: string; fields?: Fields }; missing?: string }[]>("batchGet", {
      documents: names,
      ...(transaction === undefined ? {} : { transaction }),
    });
    // Responses may come in any order.
    const found = new Map<string, Fields>();
    const missing = new Set<string>();
    for (const r of Array.isArray(responses) ? responses : []) {
      if (r.found) found.set(r.found.name, r.found.fields ?? {});
      else if (r.missing) missing.add(r.missing);
    }
    if (names.some((n) => !found.has(n) && !missing.has(n))) {
      throw new FirestoreApiError(503, "batchGet", "the answer didn't cover every document");
    }
    return names.map((n) => found.get(n));
  }

  protected async call<T>(operation: string, body: unknown): Promise<T> {
    const token = await this.options.getToken();
    let response: Response;
    try {
      response = await this.fetch(`${BASE}/${this.database}/documents:${operation}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // A network failure or timeout may or may not have reached Firestore: retried like 503, which every method is safe for.
      throw new FirestoreApiError(503, operation, error instanceof Error ? error.message : String(error));
    }
    if (!response.ok) {
      // Firestore's error names the status and a message; it holds no document content.
      // A streamed method (batchGet) reports it as the first element of an array.
      type ErrorBody = { error?: { status?: string; message?: string } };
      const detail = await response.json().then(
        (b: ErrorBody | ErrorBody[]) => {
          const e = (Array.isArray(b) ? b[0] : b)?.error;
          return [e?.status, e?.message?.slice(0, 200)].filter(Boolean).join(": ");
        },
        () => "",
      );
      throw new FirestoreApiError(response.status, operation, detail);
    }
    return (await response.json()) as T;
  }
}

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
export class FirestoreProcessingStateStore extends FirestoreDocuments implements ProcessingStateStore {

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

  private messageDoc(account: string, messageId: string): string {
    return `${this.accountDoc(account)}/${MESSAGES_COLLECTION}/${documentId(messageId)}`;
  }

  async releaseMessage(account: string, messageId: string, token: string): Promise<void> {
    const name = this.messageDoc(account, messageId);
    await this.transaction([name], ([doc]) => ({ writes: holds(doc, token) ? [{ delete: name }] : [], result: undefined }));
  }
}

/**
 * The changes awaiting or past confirmation (spec: Preview and confirm), in
 * Firestore so every instance sees the same change and it survives restarts.
 * Each change is one document under its account, holding the change as JSON
 * (only Sifter reads it) and, while it is pending, an `expireAt` time for the
 * TTL policy. `replace` checks the version and guard and writes in one
 * transaction, so two writers can't both win.
 */
export class FirestoreChangeStore extends FirestoreDocuments implements ChangeStore {
  async get(account: string, id: string): Promise<Change | undefined> {
    const [doc] = await this.batchGet([this.changeDoc(account, id)]);
    return readChange(doc);
  }

  async createIfAbsent(change: Change): Promise<Change> {
    const name = this.changeDoc(change.account, change.id);
    return this.transaction([name], ([doc]) => {
      const stored = readChange(doc);
      if (stored) return { writes: [], result: stored };
      return { writes: [{ update: { name, fields: changeFields(change) } }], result: structuredClone(change) };
    });
  }

  async replace(change: Change, expectedVersion: number, guard?: (stored: Change) => boolean): Promise<void> {
    const name = this.changeDoc(change.account, change.id);
    const json = JSON.stringify(change);
    const ok = await this.transaction([name], ([doc], afterUncertainCommit) => {
      // A retry after a commit whose answer was lost finds its own write: that is success, not a conflict.
      if (afterUncertainCommit && doc?.json?.stringValue === json) return { writes: [], result: true };
      const stored = readChange(doc);
      if (!stored || stored.version !== expectedVersion || (guard && !guard(stored))) return { writes: [], result: false };
      return { writes: [{ update: { name, fields: changeFields(change) } }], result: true };
    });
    if (!ok) throw new ChangeConflictError(change.id);
  }

  private changeDoc(account: string, id: string): string {
    return `${this.accountDoc(account)}/${CHANGES_COLLECTION}/${documentId(id)}`;
  }
}

/**
 * What Sifter keeps about each account in Firestore: the ID of the rules
 * Sheet it made in the account's Drive (decision 58).
 */
export class FirestoreAccountSettingsStore extends FirestoreDocuments {
  async getSpreadsheetId(account: string): Promise<string | undefined> {
    const [doc] = await this.batchGet([this.rulesDoc(account)]);
    return doc?.spreadsheetId?.stringValue;
  }

  /** Stores the Sheet's ID unless one is stored already; returns whichever is stored. */
  async setSpreadsheetIdIfAbsent(account: string, spreadsheetId: string): Promise<string> {
    const name = this.rulesDoc(account);
    return this.transaction([name], ([doc]) => {
      const stored = doc?.spreadsheetId?.stringValue;
      if (stored !== undefined) return { writes: [], result: stored };
      return { writes: [{ update: { name, fields: { spreadsheetId: { stringValue: spreadsheetId } } } }], result: spreadsheetId };
    });
  }

  private rulesDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/rules`;
  }
}

function changeFields(change: Change): Fields {
  const fields: Fields = { json: { stringValue: JSON.stringify(change) } };
  // A pending change no one confirms is forgotten well after it expires; a
  // settled one stays, because "undo" reads it.
  if (change.status === "pending") {
    fields.expireAt = { timestampValue: new Date(change.expiresAt + PROCESSED_RETENTION_MS).toISOString() };
  }
  return fields;
}

function readChange(doc: Fields | undefined): Change | undefined {
  if (doc === undefined) return undefined;
  const json = doc.json?.stringValue;
  // A document that is there but unreadable is never taken as absent, which could overwrite it.
  if (json === undefined) throw new Error("A stored change has no json field.");
  return JSON.parse(json) as Change;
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
