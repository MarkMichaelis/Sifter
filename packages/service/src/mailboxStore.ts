import { documentId, FirestoreDocuments, type Fields, type FirestoreStoreOptions } from "./firestoreStore.js";

/**
 * The Firestore database that holds the connected mailboxes and nothing else.
 * Google Cloud limits an account's Firestore access by database, so the
 * public sign-in service can reach this one and not the rules' data.
 */
export const SIGN_IN_DATABASE = "sifter-sign-in";
export const MAILBOXES_COLLECTION = "mailboxes";

/** One mailbox's sign-in (decision 117). Its refresh token is only ever here as ciphertext. */
export interface Mailbox {
  address: string;
  status: "connected" | "disconnected";
  /** The refresh token, encrypted by TokenKey; gone once disconnected. */
  refreshToken?: string;
  /** When Gmail's watch ends (epoch ms); absent until the worker has started one. */
  watchUntil?: number;
  /** When its owner last signed in (epoch ms). */
  connectedAt?: number;
}

export interface MailboxStore {
  list(): Promise<Mailbox[]>;
  get(address: string): Promise<Mailbox | undefined>;
  /** Records a sign-in, in place of any earlier one. */
  connect(address: string, refreshToken: string, scopes: readonly string[]): Promise<void>;
  /**
   * Forgets the sign-in and marks the mailbox disconnected, also one that never signed in, so that delegation stops too.
   * Given a (stored) token, it does so only while that is still the sign-in, so a new one is never undone.
   * Says whether a sign-in was forgotten.
   */
  disconnect(address: string, onlyToken?: string): Promise<boolean>;
  /** Records when the mailbox's watch ends, if it is still connected. */
  setWatchUntil(address: string, until: number): Promise<void>;
}

export class FirestoreMailboxStore extends FirestoreDocuments implements MailboxStore {
  constructor(options: Omit<FirestoreStoreOptions, "databaseId">) {
    super({ ...options, databaseId: SIGN_IN_DATABASE });
  }

  async list(): Promise<Mailbox[]> {
    const docs = await this.listCollection(MAILBOXES_COLLECTION);
    return docs.map(({ id, fields }) => toMailbox(id, fields));
  }

  async get(address: string): Promise<Mailbox | undefined> {
    const [doc] = await this.read([this.name(address)]);
    return doc && toMailbox(address.toLowerCase(), doc);
  }

  async connect(address: string, refreshToken: string, scopes: readonly string[]): Promise<void> {
    const name = this.name(address);
    const fields: Fields = {
      status: { stringValue: "connected" },
      refreshToken: { stringValue: refreshToken },
      scopes: { stringValue: scopes.join(" ") },
      connectedAt: { timestampValue: new Date(this.now()).toISOString() },
    };
    await this.transaction([name], () => ({ writes: [{ update: { name, fields } }], result: undefined }));
  }

  async disconnect(address: string, onlyToken?: string): Promise<boolean> {
    const name = this.name(address);
    const fields: Fields = { status: { stringValue: "disconnected" }, disconnectedAt: { timestampValue: new Date(this.now()).toISOString() } };
    let forgets = false;
    return this.transaction([name], ([doc]) => {
      const status = doc?.status?.stringValue;
      if (status === "disconnected") return { writes: [], result: forgets };
      // Kept over a retry, since a commit whose answer was lost may have done the work.
      forgets = status === "connected";
      if (onlyToken !== undefined && doc?.refreshToken?.stringValue !== onlyToken) return { writes: [], result: false };
      return { writes: [{ update: { name, fields } }], result: forgets };
    });
  }

  async setWatchUntil(address: string, until: number): Promise<void> {
    const name = this.name(address);
    await this.transaction([name], ([doc]) => {
      if (doc?.status?.stringValue !== "connected") return { writes: [], result: undefined };
      return { writes: [{ update: { name, fields: { ...doc, watchUntil: { timestampValue: new Date(until).toISOString() } } } }], result: undefined };
    });
  }

  private name(address: string): string {
    return `${this.database}/documents/${MAILBOXES_COLLECTION}/${documentId(address.toLowerCase())}`;
  }
}

function toMailbox(address: string, doc: Fields): Mailbox {
  const refreshToken = doc.refreshToken?.stringValue;
  const watchUntil = doc.watchUntil?.timestampValue;
  const connectedAt = doc.connectedAt?.timestampValue;
  return {
    address,
    // Anything but a whole sign-in counts as none.
    status: doc.status?.stringValue === "connected" && refreshToken ? "connected" : "disconnected",
    ...(refreshToken ? { refreshToken } : {}),
    ...(watchUntil ? { watchUntil: Date.parse(watchUntil) } : {}),
    ...(connectedAt ? { connectedAt: Date.parse(connectedAt) } : {}),
  };
}
