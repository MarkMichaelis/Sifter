import { DelegationRefusedError, MailboxDisconnectedError, type TokenSource } from "@sifter/gmail";
import type { AccountSettings } from "./config.js";
import type { Mailbox, MailboxStore } from "./mailboxStore.js";
import { mayConnect, type SignInConfig } from "./signInConfig.js";

/** How Sifter reaches a mailbox: with its owner's sign-in, not at all, or (no sign-in was ever made) by delegation. */
export type Access = "signed-in" | "disconnected" | "delegated";

/**
 * Which mailboxes their owners connected (decision 117): all of them as of
 * the last `refreshAll` (at the start and in each daily job), and one
 * account's as of its last `refresh` (before each of its notifications).
 */
export class Mailboxes {
  /** Each mailbox's record, by address; one without a record never signed in or disconnected. */
  private known: Map<string, Mailbox> | undefined;

  constructor(
    private readonly store: Pick<MailboxStore, "list" | "get" | "disconnect" | "setWatchUntil">,
    private readonly config: SignInConfig,
  ) {}

  async refreshAll(): Promise<void> {
    this.known = new Map((await this.store.list()).map((m) => [m.address, m]));
  }

  async refresh(account: string): Promise<void> {
    if (!this.known) return this.refreshAll();
    const key = account.toLowerCase();
    const mailbox = await this.store.get(key);
    if (mailbox) this.known.set(key, mailbox);
    else this.known.delete(key);
  }

  /** Deletes the sign-ins of people who are no longer invited, so that inviting them again asks for their consent again. */
  async forgetUninvited(): Promise<string[]> {
    const forgotten: string[] = [];
    for (const mailbox of this.known?.values() ?? []) {
      if (mailbox.status !== "connected" || mayConnect(this.config, mailbox.address)) continue;
      if (await this.store.disconnect(mailbox.address, mailbox.refreshToken)) forgotten.push(mailbox.address);
    }
    return forgotten;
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

  /** When the mailbox's owner last signed in to connect it; undefined for one reached by delegation. */
  connectedAt(account: string): number | undefined {
    return this.known?.get(account.toLowerCase())?.connectedAt;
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
