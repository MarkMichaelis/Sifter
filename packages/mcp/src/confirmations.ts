import { createHash } from "node:crypto";

/** What the owner confirms on Sifter's own page before an MCP client's call changes anything. */
export type ConfirmedAction = "apply" | "undo" | "apply_import" | "undo_import";

/** One action on one version of a change (or import plan), and for an import, exactly the items shown. */
export interface Confirmation {
  /** Made from the rest, so the client's repeated call finds the same one. */
  id: string;
  account: string;
  action: ConfirmedAction;
  targetId: string;
  version: number;
  items?: number[];
}

export interface Confirmations {
  /** Has the confirmation page ask for this; asking again changes nothing. */
  ask(confirmation: Confirmation): Promise<void>;
  /** Uses up the owner's confirmation; false when they haven't given one. */
  use(confirmation: Confirmation): Promise<boolean>;
}

/** How long the owner has to confirm, and how long a confirmation then waits for the client's call. */
export const CONFIRMATION_LIFETIME_MS = 60 * 60 * 1000;

export function confirmationOf(account: string, action: ConfirmedAction, target: { id: string; version: number }, items?: readonly number[]): Confirmation {
  const exact = JSON.stringify([action, target.id, target.version, items ?? null]);
  return {
    id: createHash("sha256").update(exact).digest("base64url").slice(0, 32),
    account: account.toLowerCase(),
    action,
    targetId: target.id,
    version: target.version,
    ...(items ? { items: [...items] } : {}),
  };
}

/** Confirmations in memory, for tests. */
export class InMemoryConfirmations implements Confirmations {
  private readonly all = new Map<string, { confirmed: boolean }>();
  private readonly key = (c: Pick<Confirmation, "account" | "id">) => `${c.account} ${c.id}`;

  async ask(confirmation: Confirmation): Promise<void> {
    const key = this.key(confirmation);
    if (!this.all.has(key)) this.all.set(key, { confirmed: false });
  }

  /** The owner presses Confirm. */
  confirm(account: string, id: string): void {
    const asked = this.all.get(this.key({ account, id }));
    if (!asked) throw new Error("Nothing to confirm.");
    asked.confirmed = true;
  }

  async use(confirmation: Confirmation): Promise<boolean> {
    const key = this.key(confirmation);
    return this.all.get(key)?.confirmed === true && this.all.delete(key);
  }
}
