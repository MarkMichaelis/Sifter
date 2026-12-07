import type { Change } from "./types.js";

/**
 * Pending and applied changes, per account. Firestore in production (#39);
 * every write is conditional so two instances can't both win.
 */
export interface ChangeStore {
  get(account: string, id: string): Promise<Change | undefined>;
  /** Stores the change unless one with its ID exists; returns whichever is stored. */
  createIfAbsent(change: Change): Promise<Change>;
  /** Replaces the change only if its stored version is still `expectedVersion`. */
  replace(change: Change, expectedVersion: number): Promise<void>;
}

/** A change was modified by someone else since it was read. */
export class ChangeConflictError extends Error {
  constructor(id: string) {
    super(`Change ${id} was modified concurrently.`);
    this.name = "ChangeConflictError";
  }
}

export class InMemoryChangeStore implements ChangeStore {
  private readonly changes = new Map<string, Change>();

  async get(account: string, id: string): Promise<Change | undefined> {
    const change = this.changes.get(key(account, id));
    return change && structuredClone(change);
  }

  async createIfAbsent(change: Change): Promise<Change> {
    const existing = this.changes.get(key(change.account, change.id));
    if (existing) return structuredClone(existing);
    this.changes.set(key(change.account, change.id), structuredClone(change));
    return structuredClone(change);
  }

  async replace(change: Change, expectedVersion: number): Promise<void> {
    const existing = this.changes.get(key(change.account, change.id));
    if (!existing || existing.version !== expectedVersion) throw new ChangeConflictError(change.id);
    this.changes.set(key(change.account, change.id), structuredClone(change));
  }
}

function key(account: string, id: string): string {
  return `${account.toLowerCase()}\u0000${id}`;
}
