import { randomUUID } from "node:crypto";
import { ChangeConflictError, type Change, type ChangeStore, type ImportChecks, type ImportPlan, type ImportPlanStore } from "@sifter/app";
import type { ImportOffers } from "./firstRun.js";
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
/**
 * The subcollection of an account's document holding its import plans
 * (spec: Importing and consolidating existing filters), kept like changes.
 */
export const IMPORT_PLANS_COLLECTION = "importPlans";

const BASE = "https://firestore.googleapis.com/v1";
/** The longest one request may take; a request normally takes well under a second. */
const REQUEST_TIMEOUT_MS = 10_000;
/** The longest a rollback may take. It may run past the operation's budget, so a last failure leaves no locks behind. */
const ROLLBACK_TIMEOUT_MS = 2_000;
/**
 * The time one read or transaction may take with its retries. A message's
 * handling makes several, and has 4 minutes in all.
 */
const OPERATION_BUDGET_MS = 30_000;
/** Attempts at one read or transaction when it loses a race (409 ABORTED) or Firestore is briefly unavailable. */
const MAX_ATTEMPTS = 5;
/** 504 (DEADLINE_EXCEEDED) includes a wait for another transaction's lock that took too long. */
const RETRY_STATUSES = new Set([409, 429, 500, 503, 504]);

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

export type Fields = Record<string, { stringValue?: string; integerValue?: string; timestampValue?: string }>;
/** One element of a batchGet answer; an error can take a document's place after the 200 status was sent. */
type BatchGetItem = { found?: { name: string; fields?: Fields }; missing?: string; error?: StatusBody };
type StatusBody = { code?: number; status?: string; message?: string };
type Write = { update: { name: string; fields: Fields } } | { delete: string };
/** What a transaction decided: the writes to commit (none means roll back) and its result. */
type Outcome<T> = { writes: Write[]; result: T };

/**
 * The Firestore REST client the stores share: transactions, reads and the
 * document name of an account.
 */
export abstract class FirestoreDocuments {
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
    return this.retrying(async (deadline) => {
      let transaction: string | undefined;
      let committing = false;
      try {
        // A retry names the transaction it replaces, which Firestore uses to keep it fair under contention.
        const options = previous === undefined ? {} : { options: { readWrite: { retryTransaction: previous } } };
        ({ transaction } = await this.call<{ transaction: string }>("beginTransaction", options, deadline));
        const docs = await this.batchGet(names, deadline, transaction);
        const { writes, result } = decide(docs, afterUncertainCommit);
        if (writes.length === 0) {
          await this.rollback(transaction);
          return result;
        }
        committing = true;
        await this.call("commit", { writes, transaction }, deadline);
        return result;
      } catch (error) {
        if (committing && !(error instanceof FirestoreApiError && error.status === 409)) afterUncertainCommit = true;
        // Release the failed attempt's read locks, or they would hold up the retry until they idle out.
        if (transaction !== undefined) await this.rollback(transaction);
        previous = transaction ?? previous;
        throw error;
      }
    });
  }

  /** Reads documents outside a transaction. */
  protected read(names: string[]): Promise<(Fields | undefined)[]> {
    return this.retrying((deadline) => this.batchGet(names, deadline));
  }

  /** Every document directly in a top-level collection. */
  protected async listCollection(collectionId: string): Promise<{ id: string; fields: Fields }[]> {
    type Found = { document?: { name: string; fields?: Fields }; error?: StatusBody; done?: boolean };
    const answer = await this.retrying(async (deadline) => {
      const items = await this.call<Found[]>("runQuery", { structuredQuery: { from: [{ collectionId }] } }, deadline);
      const streamed = Array.isArray(items) ? items.find((i) => i.error)?.error : undefined;
      // An answer that stopped partway must not look like a shorter list.
      if (!Array.isArray(items) || streamed) throw new FirestoreApiError(streamed?.code ?? 503, "runQuery", errorDetail(streamed) || "not a list");
      return items;
    });
    return answer.flatMap(({ document }) => (document ? [{ id: document.name.slice(document.name.lastIndexOf("/") + 1), fields: document.fields ?? {} }] : []));
  }

  /** Runs `attempt` again after a passing failure, until its attempts or its time (`deadline`, epoch ms) run out. */
  private async retrying<T>(attempt: (deadline: number) => Promise<T>): Promise<T> {
    const deadline = this.now() + OPERATION_BUDGET_MS;
    for (let count = 1; ; count++) {
      try {
        return await attempt(deadline);
      } catch (error) {
        const passing = error instanceof FirestoreApiError && RETRY_STATUSES.has(error.status);
        const delay = Math.min(100 * 2 ** (count - 1), 2_000) * (0.5 + Math.random() / 2);
        if (!passing || count >= MAX_ATTEMPTS || this.now() + delay >= deadline) throw error;
        await this.sleep(delay);
      }
    }
  }

  /** Best effort: a failed rollback only means the locks expire on their own. */
  private async rollback(transaction: string): Promise<void> {
    await this.call("rollback", { transaction }, this.now() + ROLLBACK_TIMEOUT_MS).catch(() => undefined);
  }

  /**
   * Reads documents, in a transaction when given one. Every name must come
   * back as found or missing: an incomplete answer is an error (retried), never
   * taken to mean a document is absent, which could overwrite a done mark.
   */
  private async batchGet(names: string[], deadline: number, transaction?: string): Promise<(Fields | undefined)[]> {
    const responses = await this.call<BatchGetItem[]>(
      "batchGet",
      { documents: names, ...(transaction === undefined ? {} : { transaction }) },
      deadline,
    );
    // Responses may come in any order.
    const found = new Map<string, Fields>();
    const missing = new Set<string>();
    let streamed: StatusBody | undefined;
    for (const r of Array.isArray(responses) ? responses : []) {
      if (r.found) found.set(r.found.name, r.found.fields ?? {});
      else if (r.missing) missing.add(r.missing);
      else if (r.error) streamed ??= r.error;
    }
    if (names.some((n) => !found.has(n) && !missing.has(n))) {
      // A streamed error says why, and whether a retry can help; without an HTTP code it is retried.
      const status = streamed?.code !== undefined && streamed.code >= 400 ? streamed.code : 503;
      const why = errorDetail(streamed);
      throw new FirestoreApiError(status, "batchGet", `the answer didn't cover every document${why ? ` (${why})` : ""}`);
    }
    return names.map((n) => found.get(n));
  }

  /** Makes one request, which ends by `deadline` (epoch ms) at the latest. */
  private async call<T>(operation: string, body: unknown, deadline: number): Promise<T> {
    try {
      const token = await this.options.getToken();
      const timeout = Math.min(REQUEST_TIMEOUT_MS, Math.floor(deadline - this.now()));
      if (timeout <= 0) throw new Error("no time was left for the request");
      const response = await this.fetch(`${BASE}/${this.database}/documents:${operation}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) {
        // A streamed method (batchGet) reports its error as the first element of an array.
        type ErrorBody = { error?: StatusBody };
        const detail = await response.json().then(
          (b: ErrorBody | ErrorBody[]) => errorDetail((Array.isArray(b) ? b[0] : b)?.error),
          () => "",
        );
        throw new FirestoreApiError(response.status, operation, detail);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof FirestoreApiError) throw error;
      // No token, a network failure, a timeout or an answer cut short: the request may or may not have
      // reached Firestore. Retried like 503, which every method is safe for.
      throw new FirestoreApiError(503, operation, error instanceof Error ? error.message : String(error));
    }
  }
}

/** Firestore's error names the status and a message; it holds no document content. */
function errorDetail(error: StatusBody | undefined): string {
  return [error?.status, error?.message?.slice(0, 200)].filter(Boolean).join(": ");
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
    const [doc] = await this.read([name]);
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

/** A record kept as one JSON document: a change or an import plan. */
interface Versioned {
  id: string;
  account: string;
  version: number;
  status: string;
  expiresAt: number;
}

/**
 * Records kept one JSON document each under their account (only Sifter reads
 * them), with an `expireAt` time for the TTL policy while pending. `replace`
 * checks the version (and a guard) and writes in one transaction, so two
 * writers can't both win, and a retry after a commit whose answer was lost
 * finds its own write and counts it as done.
 */
/**
 * Firestore refuses a document over 1 MiB (1,048,576 bytes, its name and
 * field names included), and a refused commit is not retried, so a record is
 * measured before it is sent.
 */
export const MAX_RECORD_BYTES = 1_000_000;
/**
 * A new record must leave room for what is written to it later: applying an
 * import plan records every item it finished or skipped (with why), every
 * rule it removed and every filter it made, and undoing it records more.
 * A record that outgrew the limit midway would be stuck where it stopped.
 * Reasons never quote names, so this is bounded by the item and filter
 * counts: about 210 KB at Gmail's 1,000 filters (500 merges applied, then undone with every group kept).
 */
export const MAX_NEW_RECORD_BYTES = 750_000;

/** A record too large to store; it is refused before anything is written. */
export class RecordTooLargeError extends Error {
  constructor(readonly id: string, readonly bytes: number, readonly limit: number) {
    super(`The record ${id} is ${bytes} bytes as JSON, more than the ${limit} bytes Sifter can store.`);
    this.name = "RecordTooLargeError";
  }
}

abstract class FirestoreJsonStore<T extends Versioned> extends FirestoreDocuments {
  protected abstract readonly collection: string;

  async get(account: string, id: string): Promise<T | undefined> {
    const [doc] = await this.read([this.recordDoc(account, id)]);
    return readJson<T>(doc);
  }

  async createIfAbsent(record: T): Promise<T> {
    const name = this.recordDoc(record.account, record.id);
    const fields = jsonFields(record, MAX_NEW_RECORD_BYTES);
    return this.transaction([name], ([doc]) => {
      const stored = readJson<T>(doc);
      if (stored) return { writes: [], result: stored };
      return { writes: [{ update: { name, fields } }], result: structuredClone(record) };
    });
  }

  async replace(record: T, expectedVersion: number, guard?: (stored: T) => boolean): Promise<void> {
    const name = this.recordDoc(record.account, record.id);
    const fields = jsonFields(record, MAX_RECORD_BYTES);
    const json = fields.json!.stringValue;
    const ok = await this.transaction([name], ([doc], afterUncertainCommit) => {
      if (afterUncertainCommit && doc?.json?.stringValue === json) return { writes: [], result: true };
      const stored = readJson<T>(doc);
      if (!stored || stored.version !== expectedVersion || (guard && !guard(stored))) return { writes: [], result: false };
      return { writes: [{ update: { name, fields } }], result: true };
    });
    if (!ok) throw new ChangeConflictError(record.id);
  }

  protected recordDoc(account: string, id: string): string {
    return `${this.accountDoc(account)}/${this.collection}/${documentId(id)}`;
  }
}

/**
 * The changes awaiting or past confirmation (spec: Preview and confirm), in
 * Firestore so every instance sees the same change and it survives restarts
 * (decision 56).
 */
export class FirestoreChangeStore extends FirestoreJsonStore<Change> implements ChangeStore {
  protected readonly collection = CHANGES_COLLECTION;

  async listWaiting(account: string): Promise<string[]> {
    const [doc] = await this.read([this.waitingDoc(account)]);
    return waitingIds(doc);
  }

  async setWaiting(account: string, id: string, waiting: boolean): Promise<void> {
    const name = this.waitingDoc(account);
    await this.transaction([name], ([doc]) => {
      const ids = waitingIds(doc);
      if (ids.includes(id) === waiting) return { writes: [], result: undefined };
      const next = waiting ? [...ids, id] : ids.filter((other) => other !== id);
      return { writes: [{ update: { name, fields: { ids: { stringValue: JSON.stringify(next) } } } }], result: undefined };
    });
  }

  private waitingDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/waitingChanges`;
  }
}

/**
 * Import plans (spec: Importing and consolidating existing filters), kept as
 * changes are. The newest pending plan is found through a pointer document,
 * written in the same transaction as the plan, so no query or index is needed
 * (decision 62).
 */
export class FirestoreImportPlanStore extends FirestoreJsonStore<ImportPlan> implements ImportPlanStore {
  protected readonly collection = IMPORT_PLANS_COLLECTION;
  readonly maxPlanBytes = MAX_NEW_RECORD_BYTES;

  override async createIfAbsent(plan: ImportPlan): Promise<ImportPlan> {
    const name = this.recordDoc(plan.account, plan.id);
    const pointer = this.pointerDoc(plan.account);
    const fields = jsonFields(plan, MAX_NEW_RECORD_BYTES);
    return this.transaction([name, pointer], ([doc]) => {
      const stored = readJson<ImportPlan>(doc);
      if (stored) return { writes: [], result: stored };
      const writes: Write[] = [{ update: { name, fields } }];
      if (plan.status === "pending") writes.push({ update: { name: pointer, fields: { pendingId: { stringValue: plan.id } } } });
      return { writes, result: structuredClone(plan) };
    });
  }

  async getPending(account: string, now: number): Promise<ImportPlan | undefined> {
    const plan = await this.getNewest(account);
    return plan && plan.status === "pending" && plan.expiresAt > now ? plan : undefined;
  }

  async getNewest(account: string): Promise<ImportPlan | undefined> {
    const [pointer] = await this.read([this.pointerDoc(account)]);
    const id = pointer?.pendingId?.stringValue;
    return id === undefined ? undefined : this.get(account, id);
  }

  async getChecks(account: string): Promise<ImportChecks> {
    const [doc] = await this.read([this.checksDoc(account)]);
    return readJson<ImportChecks>(doc) ?? {};
  }

  /** About 60 bytes a filter, so Gmail's 1,000 filters are far from the document limit. */
  async saveChecks(account: string, checks: ImportChecks): Promise<void> {
    const name = this.checksDoc(account);
    const fields: Fields = { json: { stringValue: JSON.stringify(checks) } };
    await this.transaction([name], () => ({ writes: [{ update: { name, fields } }], result: undefined }));
  }

  private checksDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/importChecks`;
  }

  private pointerDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/importPlan`;
  }
}

/**
 * What Sifter keeps about each account in Firestore: the ID of the rules
 * Sheet it made in the account's Drive (decision 58), and whether its first
 * import was offered (decision 63).
 */
export class FirestoreAccountSettingsStore extends FirestoreDocuments implements ImportOffers {
  async getSpreadsheetId(account: string): Promise<string | undefined> {
    const [doc] = await this.read([this.rulesDoc(account)]);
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

  /** Whether Sifter's first import was offered in the account (decision 63), and when it was last tried. */
  async status(account: string): Promise<{ offered: boolean; attemptedAt?: number }> {
    const [doc] = await this.read([this.firstImportDoc(account)]);
    const attemptedAt = doc?.attemptedAt?.timestampValue;
    return { offered: doc?.offeredAt !== undefined, ...(attemptedAt === undefined ? {} : { attemptedAt: Date.parse(attemptedAt) }) };
  }

  async claim(account: string, now: number, leaseMs: number): Promise<ClaimResult> {
    const name = this.firstImportDoc(account);
    // One token for every attempt, so a retried commit that had in fact landed finds its own claim.
    const token = randomUUID();
    return this.transaction<ClaimResult>([name], ([doc]) => {
      if (doc?.offeredAt !== undefined) return { writes: [], result: { status: "done" } };
      if (doc?.claimToken?.stringValue === token) return { writes: [], result: { status: "claimed", token } };
      if (Number(doc?.claimedUntil?.integerValue ?? 0) > now) return { writes: [], result: { status: "busy" } };
      const fields: Fields = {
        ...doc,
        claimToken: { stringValue: token },
        claimedUntil: { integerValue: String(now + leaseMs) },
        attemptedAt: { timestampValue: new Date(now).toISOString() },
      };
      return { writes: [{ update: { name, fields } }], result: { status: "claimed", token } };
    });
  }

  async release(account: string, token: string): Promise<void> {
    const name = this.firstImportDoc(account);
    await this.transaction([name], ([doc]) => {
      if (doc?.claimToken?.stringValue !== token) return { writes: [], result: undefined };
      const { claimToken: _token, claimedUntil: _until, ...rest } = doc;
      return { writes: [{ update: { name, fields: rest } }], result: undefined };
    });
  }

  async markOffered(account: string): Promise<void> {
    await this.updateFirstImport(account, { offeredAt: { timestampValue: new Date().toISOString() } });
  }

  /** The backup files the first import made, kept so a planning run cut short makes no second backup. */
  async backupOf(account: string): Promise<string[] | undefined> {
    const [doc] = await this.read([this.firstImportDoc(account)]);
    const json = doc?.backupFileIds?.stringValue;
    return json === undefined ? undefined : (JSON.parse(json) as string[]);
  }

  async recordBackup(account: string, fileIds: readonly string[]): Promise<void> {
    await this.updateFirstImport(account, { backupFileIds: { stringValue: JSON.stringify(fileIds) } });
  }

  async requestPlan(account: string, planId: string): Promise<void> {
    const name = this.firstImportDoc(account);
    await this.transaction([name], ([doc]) => {
      if (doc?.offeredAt === undefined || doc.planId?.stringValue === planId) return { writes: [], result: undefined };
      const { offeredAt: _offered, backupFileIds: _backup, ...rest } = doc;
      return { writes: [{ update: { name, fields: { ...rest, planId: { stringValue: planId } } } }], result: undefined };
    });
  }

  async requestedPlan(account: string): Promise<string | undefined> {
    const [doc] = await this.read([this.firstImportDoc(account)]);
    return doc?.planId?.stringValue;
  }

  /** Sets fields of the first-import document, keeping the others. */
  private async updateFirstImport(account: string, fields: Fields): Promise<void> {
    const name = this.firstImportDoc(account);
    await this.transaction([name], ([doc]) => ({ writes: [{ update: { name, fields: { ...doc, ...fields } } }], result: undefined }));
  }

  private rulesDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/rules`;
  }

  private firstImportDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/firstImport`;
  }
}

function jsonFields(record: Versioned, limit: number): Fields {
  const json = JSON.stringify(record);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > limit) throw new RecordTooLargeError(record.id, bytes, limit);
  const fields: Fields = { json: { stringValue: json } };
  // A pending record no one answers is forgotten well after it expires; a
  // settled one stays, because "undo" reads it.
  if (record.status === "pending") {
    fields.expireAt = { timestampValue: new Date(record.expiresAt + PROCESSED_RETENTION_MS).toISOString() };
  }
  return fields;
}

function waitingIds(doc: Fields | undefined): string[] {
  return JSON.parse(doc?.ids?.stringValue ?? "[]") as string[];
}

export function readJson<T>(doc: Fields | undefined): T | undefined {
  if (doc === undefined) return undefined;
  const json = doc.json?.stringValue;
  // A document that is there but unreadable is never taken as absent, which could overwrite it.
  if (json === undefined) throw new Error("A stored record has no json field.");
  return JSON.parse(json) as T;
}

function holds(doc: Fields | undefined, token: string): boolean {
  return doc?.state?.stringValue === "claimed" && doc.token?.stringValue === token;
}

/** Firestore document IDs can't contain "/", be "." or "..", or look like "__name__". */
export function documentId(value: string): string {
  if (!value || value.includes("/") || value === "." || value === ".." || /^__.*__$/.test(value) || Buffer.byteLength(value) > 1500) {
    throw new Error(`Not a usable Firestore document ID: ${JSON.stringify(value)}.`);
  }
  return value;
}
