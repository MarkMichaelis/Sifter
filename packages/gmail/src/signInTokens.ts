import type { TokenSource } from "./delegatedTokens.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_LIFETIME_S = 3600;
const REFRESH_EARLY_MS = 60_000;
/** The longest one token request may take. */
const TOKEN_TIMEOUT_MS = 10_000;

/** The mailbox's owner isn't signed in: they never were, they disconnected, or Google no longer accepts their sign-in. */
export class MailboxDisconnectedError extends Error {
  constructor() {
    super("The mailbox isn't connected to Sifter: its owner has to sign in with Google again.");
    this.name = "MailboxDisconnectedError";
  }
}

export interface SignInTokenSourceOptions {
  /** Sifter's OAuth client, which the person signed in to. */
  clientId: string;
  clientSecret: string;
  /** The mailbox's refresh token, decrypted, with the form it is stored in, or undefined when it isn't connected. */
  refreshTokenFor(account: string): Promise<{ token: string; stored: string } | undefined>;
  /** Google refused this refresh token, given in its stored form, for good (`invalid_grant`): the sign-in was revoked or has expired. */
  onRefused(account: string, stored: string): Promise<void>;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Access tokens for mailboxes whose owner signed in with Google (decision
 * 117). The refresh token is read for each new access token and never kept,
 * and no error holds a token.
 */
export class SignInTokenSource implements TokenSource {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly tokens = new Map<string, Promise<{ token: string; expiresAt: number }>>();

  constructor(private readonly options: SignInTokenSourceOptions) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async getToken(account: string): Promise<string> {
    const key = account.toLowerCase();
    const cached = this.tokens.get(key);
    if (cached) {
      const value = await cached.catch(() => undefined);
      if (value && value.expiresAt - REFRESH_EARLY_MS > this.now()) return value.token;
      // Another caller started a newer one while this one waited.
      if (this.tokens.get(key) !== cached) return this.getToken(account);
    }
    const pending = this.refresh(key);
    this.tokens.set(key, pending);
    pending.catch(() => {
      if (this.tokens.get(key) === pending) this.tokens.delete(key);
    });
    return (await pending).token;
  }

  invalidate(account: string): void {
    this.tokens.delete(account.toLowerCase());
  }

  private async refresh(account: string): Promise<{ token: string; expiresAt: number }> {
    const signIn = await this.options.refreshTokenFor(account);
    if (!signIn) throw new MailboxDisconnectedError();
    const response = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: signIn.token,
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: unknown };
    if (!response.ok) {
      // Only this error says that the sign-in itself is over; any other may pass, or is a fault in the set-up.
      if (body.error === "invalid_grant") {
        await this.options.onRefused(account, signIn.stored);
        throw new MailboxDisconnectedError();
      }
      // The error is a short fixed code; anything else in the answer isn't repeated.
      const code = typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : "unknown error";
      throw new Error(`Google gave no access token for a signed-in mailbox (${response.status}): ${code}.`);
    }
    if (!body.access_token) throw new Error("The token response had no access token.");
    return { token: body.access_token, expiresAt: this.now() + (body.expires_in ?? TOKEN_LIFETIME_S) * 1000 };
  }
}
