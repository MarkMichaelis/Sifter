import { createHash } from "node:crypto";

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const TIMEOUT_MS = 10_000;

/** Google answered a sign-in with something Sifter can't use. The message names no address and holds no token. */
export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

export interface SignedIn {
  /** The address Google verified, in lower case. */
  email: string;
  /** Whether Google runs the account's mail, as Gmail or for its Workspace domain. Only then is the address surely still that person's. */
  hostedByGoogle: boolean;
  accessToken: string;
  refreshToken?: string;
  scopes: string[];
}

export interface GoogleSignInOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Google's sign-in for a web server: the authorization code flow with PKCE and a nonce. */
export class GoogleSignIn {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: GoogleSignInOptions) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** The page at Google where the person signs in. `extra` holds the parameters that differ by purpose. */
  authorizeUrl(request: { scopes: readonly string[]; state: string; nonce: string; verifier: string; extra: Record<string, string> }): string {
    const params = new URLSearchParams({
      client_id: this.options.clientId,
      redirect_uri: this.options.redirectUri,
      response_type: "code",
      scope: request.scopes.join(" "),
      state: request.state,
      nonce: request.nonce,
      code_challenge: createHash("sha256").update(request.verifier).digest("base64url"),
      code_challenge_method: "S256",
      ...request.extra,
    });
    return `${AUTHORIZE_URL}?${params}`;
  }

  /** Trades the code for tokens, and reads who signed in from the ID token. */
  async exchange(code: string, verifier: string, nonce: string): Promise<SignedIn> {
    const response = await this.post(TOKEN_URL, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
      redirect_uri: this.options.redirectUri,
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; scope?: string; id_token?: string };
    if (!response.ok) throw new SignInError(`Google refused the sign-in's code (${response.status}).`);
    if (!body.access_token || !body.id_token) throw new SignInError("Google's answer to the sign-in's code was incomplete.");
    return {
      ...this.verified(body.id_token, nonce),
      accessToken: body.access_token,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
      scopes: (body.scope ?? "").split(" ").filter(Boolean),
    };
  }

  /**
   * The ID token came straight from Google over TLS in answer to our own
   * secret, so its signature needs no check (OpenID Connect Core, 3.1.3.7);
   * that it is for us, for this sign-in and current does.
   */
  private verified(idToken: string, nonce: string): Pick<SignedIn, "email" | "hostedByGoogle"> {
    let claims: { iss?: unknown; aud?: unknown; exp?: unknown; nonce?: unknown; email?: unknown; email_verified?: unknown; hd?: unknown };
    try {
      claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as typeof claims;
    } catch {
      throw new SignInError("Google's ID token can't be read.");
    }
    const ours = ISSUERS.has(String(claims.iss)) && claims.aud === this.options.clientId && claims.nonce === nonce;
    if (!ours || typeof claims.exp !== "number" || claims.exp * 1000 <= this.now()) throw new SignInError("Google's ID token isn't for this sign-in.");
    if (claims.email_verified !== true || typeof claims.email !== "string" || !claims.email.includes("@")) throw new SignInError("Google didn't verify the account's address.");
    const email = claims.email.toLowerCase();
    return { email, hostedByGoogle: typeof claims.hd === "string" || /@(gmail|googlemail)\.com$/.test(email) };
  }

  /** The address of the Gmail mailbox the token opens, in lower case: the one Gmail's notifications name. */
  async mailboxAddress(accessToken: string): Promise<string> {
    const response = await this.gmail("/profile", accessToken);
    const { emailAddress } = response.ok ? ((await response.json()) as { emailAddress?: string }) : {};
    if (!emailAddress) throw new SignInError(`Gmail didn't open the mailbox (${response.status}).`);
    return emailAddress.toLowerCase();
  }

  /** Starts Gmail's notifications for the inbox. Gmail sends one at once, which has the worker set up the rest. */
  async watchInbox(accessToken: string, topicName: string): Promise<void> {
    const response = await this.gmail("/watch", accessToken, { topicName, labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" });
    if (!response.ok) throw new SignInError(`Gmail didn't start its notifications (${response.status}).`);
  }

  async stopWatch(accessToken: string): Promise<void> {
    const response = await this.gmail("/stop", accessToken, {});
    if (!response.ok) throw new SignInError(`Gmail didn't stop its notifications (${response.status}).`);
  }

  /** Ends everything the person allowed Sifter. */
  async revoke(token: string): Promise<void> {
    const response = await this.post(REVOKE_URL, { token });
    if (!response.ok) throw new SignInError(`Google didn't end Sifter's access (${response.status}).`);
  }

  private post(url: string, form: Record<string, string>): Promise<Response> {
    return this.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  private gmail(path: string, accessToken: string, body?: unknown): Promise<Response> {
    return this.fetch(`${GMAIL}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }
}
