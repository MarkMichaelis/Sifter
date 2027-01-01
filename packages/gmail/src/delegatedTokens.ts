/** Supplies OAuth access tokens for a mailbox. */
export interface TokenSource {
  getToken(account: string): Promise<string>;
  /** Forgets a mailbox's cached token, after the service rejected it. */
  invalidate(account: string): void;
}

const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default";
/** The metadata server is on the same machine, so a longer wait means it won\'t answer. */
const METADATA_TIMEOUT_MS = 5_000;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_LIFETIME_S = 3600;
const REFRESH_EARLY_MS = 60_000;

export interface DelegatedTokenSourceOptions {
  /** OAuth scopes the Workspace admin authorized for the runtime account's client ID. */
  scopes: readonly string[];
  /** The runtime service account; read from the metadata server when omitted. */
  serviceAccountEmail?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/**
 * Google refused to act for the mailbox with these scopes: the Workspace
 * admin hasn't authorized them (all of them, since one missing scope refuses
 * the whole request). Lasting, unlike a failure to reach Google.
 */
export class DelegationRefusedError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`Domain-wide delegation for a mailbox was refused (${status}): ${detail}`);
    this.name = "DelegationRefusedError";
  }
}

/**
 * Domain-wide delegation without a key file. The runtime service account
 * (whose own token comes from the Cloud Run metadata server) asks IAM
 * Credentials to sign a JWT naming the mailbox as subject, then exchanges
 * that JWT at Google's token endpoint for a token that acts as the mailbox.
 * Needs the account to hold Service Account Token Creator on itself, and the
 * Workspace admin to authorize its client ID for the scopes.
 */
export class DelegatedTokenSource implements TokenSource {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private serviceAccount: Promise<string> | undefined;
  private readonly runtime: RuntimeTokenSource;
  private readonly tokens = new Map<string, Promise<CachedToken>>();

  constructor(private readonly options: DelegatedTokenSourceOptions) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    if (options.serviceAccountEmail) this.serviceAccount = Promise.resolve(options.serviceAccountEmail);
    this.runtime = new RuntimeTokenSource({ fetch: this.fetch, now: this.now });
  }

  async getToken(account: string): Promise<string> {
    const key = account.toLowerCase();
    const cached = this.tokens.get(key);
    if (cached) {
      const value = await cached.catch(() => undefined);
      if (value && this.fresh(value)) return value.token;
      if (this.tokens.get(key) !== cached) return this.getToken(account);
    }
    const pending = this.delegate(key);
    this.tokens.set(key, pending);
    pending.catch(() => {
      if (this.tokens.get(key) === pending) this.tokens.delete(key);
    });
    return (await pending).token;
  }

  invalidate(account: string): void {
    this.tokens.delete(account.toLowerCase());
  }

  private fresh(token: CachedToken): boolean {
    return token.expiresAt - REFRESH_EARLY_MS > this.now();
  }

  private async delegate(account: string): Promise<CachedToken> {
    const serviceAccount = await this.getServiceAccount();
    const runtimeToken = await this.runtime.getToken();
    const iat = Math.floor(this.now() / 1000);
    const payload = JSON.stringify({
      iss: serviceAccount,
      sub: account,
      scope: this.options.scopes.join(" "),
      aud: TOKEN_URL,
      iat,
      exp: iat + TOKEN_LIFETIME_S,
    });
    const signUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccount}:signJwt`;
    const signed = await this.fetch(signUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${runtimeToken}`, "content-type": "application/json" },
      body: JSON.stringify({ payload }),
    });
    if (!signed.ok) {
      // IAM's message names the set-up fault (Token Creator missing, API disabled); it holds no secret.
      const detail = await signed.json().then((b: { error?: { message?: string } }) => b.error?.message ?? "", () => "");
      throw new Error(`Signing the delegation JWT failed (${signed.status})${detail ? `: ${detail.slice(0, 200)}` : ""}.`);
    }
    const { signedJwt } = (await signed.json()) as { signedJwt?: string };
    if (!signedJwt) throw new Error("Signing the delegation JWT returned no JWT.");

    const exchanged = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: signedJwt,
      }).toString(),
    });
    if (!exchanged.ok) {
      // The body names the OAuth error (for example unauthorized_client when the
      // admin hasn't authorized the scopes); it never contains the assertion.
      const detail = (await exchanged.text().catch(() => "")).slice(0, 200);
      if (/unauthorized_client|access_denied/.test(detail)) throw new DelegationRefusedError(exchanged.status, detail);
      throw new Error(`Domain-wide delegation for a mailbox failed (${exchanged.status}): ${detail}`);
    }
    return this.toCached((await exchanged.json()) as TokenResponse);
  }

  private getServiceAccount(): Promise<string> {
    this.serviceAccount ??= this.fetch(`${METADATA}/email`, { headers: { "metadata-flavor": "Google" } }).then(
      async (res) => {
        if (!res.ok) throw new Error(`Reading the runtime service account failed (${res.status}).`);
        return (await res.text()).trim();
      },
    );
    this.serviceAccount.catch(() => (this.serviceAccount = undefined));
    return this.serviceAccount;
  }

  private toCached(response: TokenResponse): CachedToken {
    if (!response.access_token) throw new Error("The token response had no access token.");
    return { token: response.access_token, expiresAt: this.now() + (response.expires_in ?? TOKEN_LIFETIME_S) * 1000 };
  }
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
}

/**
 * The runtime service account's own access token, from the Cloud Run
 * metadata server (default cloud-platform scope), for Google APIs Sifter
 * calls as itself, such as Firestore. Cached until shortly before it expires.
 */
export class RuntimeTokenSource {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private cached: Promise<CachedToken> | undefined;

  constructor(options: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async getToken(): Promise<string> {
    const cached = await this.cached?.catch(() => undefined);
    if (cached && cached.expiresAt - REFRESH_EARLY_MS > this.now()) return cached.token;
    const pending = this.fetch(`${METADATA}/token`, {
      headers: { "metadata-flavor": "Google" },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    }).then(async (res) => {
      if (!res.ok) throw new Error(`Reading the runtime service account's token failed (${res.status}).`);
      const body = (await res.json()) as TokenResponse;
      if (!body.access_token) throw new Error("The token response had no access token.");
      return { token: body.access_token, expiresAt: this.now() + (body.expires_in ?? TOKEN_LIFETIME_S) * 1000 };
    });
    this.cached = pending;
    return (await pending).token;
  }
}
