import { DelegationRefusedError, MailboxDisconnectedError, type TokenSource } from "@sifter/gmail";
import type { AccountSettings } from "./config.js";
import type { Mailbox, MailboxStore } from "./mailboxStore.js";
import { mayConnect, type SignInConfig } from "./signInConfig.js";

/** How Sifter reaches a mailbox: with its owner's sign-in, not at all, or (no sign-in was ever made) by delegation. */
export type Access = "signed-in" | "disconnected" | "delegated";

/**
 * Which mailboxes their owners connected (decision 117), as of the last
 * `refresh`, which runs before each notification and daily job.
 */
export class Mailboxes {
  private known: ReadonlyMap<string, Mailbox> | undefined;

  constructor(
    private readonly store: Pick<MailboxStore, "list" | "setWatchUntil">,
    private readonly config: SignInConfig,
  ) {}

  async refresh(): Promise<void> {
    this.known = new Map((await this.store.list()).map((m) => [m.address, m]));
  }

  access(account: string): Access {
    // Never guessed: taking a disconnected mailbox for a delegated one would read mail its owner closed to Sifter.
    if (!this.known) throw new Error("The connected mailboxes haven't been read yet.");
    const mailbox = this.known.get(account.toLowerCase());
    if (!mailbox) return "delegated";
    return mailbox.status === "connected" && mayConnect(this.config, mailbox.address) ? "signed-in" : "disconnected";
  }

  /** The accounts Sifter manages: those of the settings file that weren't disconnected, and every signed-in one. */
  managed(configured: readonly AccountSettings[]): AccountSettings[] {
    const listed = new Set(configured.map((a) => a.address));
    const added = [...(this.known?.keys() ?? [])].filter((address) => !listed.has(address) && this.access(address) === "signed-in");
    return [...configured.filter((a) => this.access(a.address) !== "disconnected"), ...added.map((address) => ({ address, aliases: [] }))];
  }

  /** Whether a signed-in mailbox still waits for its first watch on the command label. */
  needsSetUp(account: string): boolean {
    return this.access(account) === "signed-in" && this.known?.get(account.toLowerCase())?.watchUntil === undefined;
  }

  async watched(account: string, until: number): Promise<void> {
    if (this.access(account) === "signed-in") await this.store.setWatchUntil(account, until);
  }
}

/** Gives each mailbox's token from the source its access calls for. A signed-in or disconnected mailbox never uses delegation. */
export class MailboxTokenSource implements TokenSource {
  constructor(
    private readonly mailboxes: Pick<Mailboxes, "access">,
    private readonly signedIn: TokenSource,
    private readonly delegated: TokenSource,
  ) {}

  async getToken(account: string): Promise<string> {
    const access = this.mailboxes.access(account);
    if (access === "disconnected") throw new MailboxDisconnectedError();
    return (access === "signed-in" ? this.signedIn : this.delegated).getToken(account);
  }

  invalidate(account: string): void {
    this.signedIn.invalidate(account);
    this.delegated.invalidate(account);
  }
}

/** For a permission Google gives only through delegation, which a sign-in can't carry (adding a forwarding address). */
export class DelegationOnlyTokenSource implements TokenSource {
  constructor(
    private readonly mailboxes: Pick<Mailboxes, "access">,
    private readonly delegated: TokenSource,
  ) {}

  async getToken(account: string): Promise<string> {
    if (this.mailboxes.access(account) !== "delegated") throw new DelegationRefusedError(403, "this mailbox isn't reached through delegation");
    return this.delegated.getToken(account);
  }

  invalidate(account: string): void {
    this.delegated.invalidate(account);
  }
}
