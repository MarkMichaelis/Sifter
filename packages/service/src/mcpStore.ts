import { CONFIRMATION_LIFETIME_MS, type Confirmation, type Confirmations } from "@sifter/mcp";
import { documentId, FirestoreDocuments, SETTINGS_COLLECTION, type Fields } from "./firestoreStore.js";
import type { Grant } from "./mcpGrants.js";

/**
 * Collections of the main database, which the public sign-in service can't
 * reach. A TTL policy deletes a record of each after its `expireAt`; the code
 * never relies on that.
 */
export const MCP_SESSIONS_COLLECTION = "mcpSessions";
export const MCP_CODES_COLLECTION = "mcpCodes";
export const MCP_GRANTS_COLLECTION = "mcpGrants";
/** A subcollection of each account's document. */
export const MCP_CONFIRMATIONS_COLLECTION = "mcpConfirmations";

/** A browser where someone signed in to this service's pages. */
export interface McpSession {
  email: string;
  expiresAt: number;
}

/** What an authorization code stands for. */
export interface McpCode {
  account: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  scopes: string[];
  /** When the person allowed it; what ends access after this ends the code's too. */
  allowedAt: number;
  expiresAt: number;
}

export interface AskedConfirmation extends Confirmation {
  status: "asked" | "confirmed";
  expiresAt: number;
}

/** What the MCP service remembers. Sessions and codes are named by the hash of the secret the browser or client holds. */
export interface McpStore extends Confirmations {
  putSession(hash: string, session: McpSession): Promise<void>;
  getSession(hash: string): Promise<McpSession | undefined>;
  putCode(hash: string, code: McpCode): Promise<void>;
  /** Gives the code once. */
  takeCode(hash: string): Promise<McpCode | undefined>;
  getGrant(id: string): Promise<Grant | undefined>;
  /** Replaces a grant with what `change` makes of it, or deletes it for `grant: undefined`, in one transaction. */
  changeGrant<T>(id: string, change: (grant: Grant | undefined) => { grant: Grant | undefined; result: T }): Promise<T>;
  /** Ends every grant of the account made until now. */
  endGrants(account: string): Promise<void>;
  /** When the account's owner last did that. */
  grantsEndedAt(account: string): Promise<number | undefined>;
  getConfirmation(account: string, id: string): Promise<AskedConfirmation | undefined>;
  /** Records that the owner pressed Confirm; false when it is no longer asked. */
  confirm(account: string, id: string): Promise<boolean>;
}

export class FirestoreMcpStore extends FirestoreDocuments implements McpStore {
  putSession(hash: string, session: McpSession): Promise<void> {
    return this.put(this.topLevel(MCP_SESSIONS_COLLECTION, hash), session);
  }

  getSession(hash: string): Promise<McpSession | undefined> {
    return this.get(this.topLevel(MCP_SESSIONS_COLLECTION, hash));
  }

  putCode(hash: string, code: McpCode): Promise<void> {
    return this.put(this.topLevel(MCP_CODES_COLLECTION, hash), code);
  }

  takeCode(hash: string): Promise<McpCode | undefined> {
    return this.change<McpCode, McpCode | undefined>(this.topLevel(MCP_CODES_COLLECTION, hash), (code) => ({ next: undefined, result: code }));
  }

  getGrant(id: string): Promise<Grant | undefined> {
    return this.get(this.topLevel(MCP_GRANTS_COLLECTION, id));
  }

  changeGrant<T>(id: string, change: (grant: Grant | undefined) => { grant: Grant | undefined; result: T }): Promise<T> {
    return this.change<Grant, T>(this.topLevel(MCP_GRANTS_COLLECTION, id), (found) => {
      const { grant, result } = change(found);
      return { next: grant, result };
    });
  }

  async endGrants(account: string): Promise<void> {
    const name = this.endedDoc(account);
    await this.transaction([name], () => ({ writes: [{ update: { name, fields: { endedAt: { timestampValue: new Date(this.now()).toISOString() } } } }], result: undefined }));
  }

  async grantsEndedAt(account: string): Promise<number | undefined> {
    const [doc] = await this.read([this.endedDoc(account)]);
    const ended = doc?.endedAt?.timestampValue;
    return ended === undefined ? undefined : Date.parse(ended);
  }

  async ask(confirmation: Confirmation): Promise<void> {
    await this.change<AskedConfirmation, void>(this.confirmationDoc(confirmation.account, confirmation.id), (found) => ({
      // One the owner gave already, which the client hasn't used yet, stays.
      next: found ?? { ...confirmation, status: "asked", expiresAt: this.now() + CONFIRMATION_LIFETIME_MS },
      result: undefined,
    }));
  }

  getConfirmation(account: string, id: string): Promise<AskedConfirmation | undefined> {
    return this.get(this.confirmationDoc(account, id));
  }

  confirm(account: string, id: string): Promise<boolean> {
    return this.change<AskedConfirmation, boolean>(this.confirmationDoc(account, id), (found) => (found ? { next: { ...found, status: "confirmed" }, result: true } : { next: undefined, result: false }));
  }

  use({ account, id }: Confirmation): Promise<boolean> {
    // A commit whose answer was lost makes the retry find it used: the owner then confirms again.
    return this.change<AskedConfirmation, boolean>(this.confirmationDoc(account, id), (found) => (found?.status === "confirmed" ? { next: undefined, result: true } : { next: found, result: false }));
  }

  private async put(name: string, record: { expiresAt: number }): Promise<void> {
    await this.change(name, () => ({ next: record, result: undefined }));
  }

  private async get<R extends { expiresAt: number }>(name: string): Promise<R | undefined> {
    const [doc] = await this.read([name]);
    return this.current<R>(doc);
  }

  /** Reads one record and writes (or deletes, for `next: undefined`) what `decide` makes of it, in one transaction. */
  private change<R extends { expiresAt: number }, T>(name: string, decide: (found: R | undefined) => { next: R | undefined; result: T }): Promise<T> {
    return this.transaction([name], ([doc]) => {
      const found = this.current<R>(doc);
      const { next, result } = decide(found);
      if (next === found) return { writes: [], result };
      if (!next) return { writes: doc ? [{ delete: name }] : [], result };
      const fields: Fields = { json: { stringValue: JSON.stringify(next) }, expireAt: { timestampValue: new Date(next.expiresAt).toISOString() } };
      return { writes: [{ update: { name, fields } }], result };
    });
  }

  /** A record past its time counts as gone, whether or not the TTL policy deleted it yet. */
  private current<R extends { expiresAt: number }>(doc: Fields | undefined): R | undefined {
    const json = doc?.json?.stringValue;
    const record = json === undefined ? undefined : (JSON.parse(json) as R);
    return record && record.expiresAt > this.now() ? record : undefined;
  }

  private topLevel(collection: string, id: string): string {
    return `${this.database}/documents/${collection}/${documentId(id)}`;
  }

  private confirmationDoc(account: string, id: string): string {
    return `${this.accountDoc(account)}/${MCP_CONFIRMATIONS_COLLECTION}/${documentId(id)}`;
  }

  private endedDoc(account: string): string {
    return `${this.accountDoc(account)}/${SETTINGS_COLLECTION}/mcpAccess`;
  }
}
