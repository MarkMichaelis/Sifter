import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** `__Host-` makes the browser refuse the cookie unless it is Secure, for this host only and for every path. */
export const SIGN_IN_COOKIE = "__Host-sifter-sign-in";
/** The MCP service's own, signed with another key, so neither service takes the other's. */
export const MCP_SIGN_IN_COOKIE = "__Host-sifter-mcp-sign-in";
/** How long a person has to finish signing in at Google. */
export const SIGN_IN_LIFETIME_MS = 10 * 60_000;

export type Purpose = "connect" | "disconnect";

/** What a sign-in that is under way must still match when Google sends the person back. */
export interface PendingSignIn<P = Purpose> {
  purpose: P;
  state: string;
  nonce: string;
  verifier: string;
  expiresAt: number;
}

/**
 * Keeps a sign-in in the browser that started it, so no instance has to
 * remember it and another browser can't finish it. The cookie is signed with
 * a key derived from the OAuth client's secret, so there is no other secret
 * to keep.
 */
export class SignInCookie<P = Purpose> {
  private readonly key: Buffer;

  constructor(
    clientSecret: string,
    private readonly name = SIGN_IN_COOKIE,
  ) {
    this.key = createHmac("sha256", clientSecret).update(`${name.slice("__Host-".length).replace("-", " ")} cookie v1`).digest();
  }

  start(purpose: P, now: number): { pending: PendingSignIn<P>; header: string } {
    const random = () => randomBytes(32).toString("base64url");
    const pending = { purpose, state: random(), nonce: random(), verifier: random(), expiresAt: now + SIGN_IN_LIFETIME_MS };
    const payload = Buffer.from(JSON.stringify(pending)).toString("base64url");
    return { pending, header: this.header(`${payload}.${this.sign(payload)}`, SIGN_IN_LIFETIME_MS / 1000) };
  }

  /** The sign-in this browser started, when the cookie is ours, current and made for this `state`. */
  read(cookies: string | undefined, state: string, now: number): PendingSignIn<P> | undefined {
    const value = cookieValue(cookies, this.name);
    const [payload, signature] = (value ?? "").split(".");
    if (!payload || !signature || !same(signature, this.sign(payload))) return undefined;
    const pending = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as PendingSignIn<P>;
    return pending.expiresAt > now && same(pending.state, state) ? pending : undefined;
  }

  clear(): string {
    return this.header("", 0);
  }

  private header(value: string, maxAge: number): string {
    // Lax, because the browser must send it when Google redirects back.
    return `${this.name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.key).update(payload).digest("base64url");
  }
}

/** One cookie's value from the request's header. */
export function cookieValue(cookies: string | undefined, name: string): string | undefined {
  return (cookies ?? "").split(/; */).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function same(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}
