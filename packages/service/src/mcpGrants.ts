import { createHash, randomBytes } from "node:crypto";
import { same } from "./signInCookie.js";

export const ACCESS_LIFETIME_MS = 60 * 60_000;
/** An app that isn't used for this long has to be allowed again. */
export const GRANT_LIFETIME_MS = 90 * 24 * 60 * 60_000;
/** A refresh token still works this long after its use, for a client whose answer was lost or that asked twice at once. */
export const REFRESH_GRACE_MS = 30_000;
/** Tokens of one grant that are remembered, so its record stays small. */
const KEPT = 20;

/** What one person allowed one app. Tokens are kept only as hashes. */
export interface Grant {
  id: string;
  account: string;
  clientId: string;
  scopes: string[];
  /** When the person allowed it, which is before the app fetched its first tokens. */
  createdAt: number;
  /** When the grant ends unless it is used. */
  expiresAt: number;
  access: { hash: string; until: number }[];
  /** `usedAt`: when it was traded for a newer one. `from`: the hash of the one it was traded for. */
  refresh: { hash: string; usedAt?: number; from?: string }[];
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

/** A random value no one can guess. */
export const secret = (): string => randomBytes(32).toString("base64url");
export const hashOf = (value: string): string => createHash("sha256").update(value).digest("base64url");

export function newGrant(given: Pick<Grant, "account" | "clientId" | "scopes" | "createdAt">, now: number): { grant: Grant; tokens: Tokens } {
  return withTokens({ ...given, id: randomBytes(16).toString("base64url"), expiresAt: 0, access: [], refresh: [] }, now);
}

/** The grant with a new pair of tokens beside the ones it has. Earlier access tokens stay good until their hour ends. */
function withTokens(grant: Grant, now: number, from?: string): { grant: Grant; tokens: Tokens } {
  const tokens = { accessToken: `${grant.id}.${secret()}`, refreshToken: `${grant.id}.${secret()}` };
  return {
    grant: {
      ...grant,
      expiresAt: now + GRANT_LIFETIME_MS,
      access: [...grant.access.filter((t) => t.until > now), { hash: hashOf(tokens.accessToken), until: now + ACCESS_LIFETIME_MS }].slice(-KEPT),
      refresh: [...grant.refresh, { hash: hashOf(tokens.refreshToken), ...(from ? { from } : {}) }].slice(-KEPT),
    },
    tokens,
  };
}

/** The ID of the grant a token belongs to; undefined for what can't be one of Sifter's tokens. */
export const grantIdOf = (token: string): string | undefined => /^([\w-]{22})\.[\w-]{43}$/.exec(token)?.[1];

/** When an access token ends, if it is one of the grant's and still good. */
export function accessUntil(grant: Grant, token: string, now: number): number | undefined {
  const found = grant.access.find((t) => same(t.hash, hashOf(token)));
  return found && found.until > now && grant.expiresAt > now ? found.until : undefined;
}

/**
 * Trades a refresh token for a new pair. One that was traded before, outside
 * the grace time, was copied by someone, and it can't be told which of the
 * two holds the newer tokens, so the whole grant ends ("reused"). Two trades
 * within the grace time give two pairs; the first of them to be renewed is the
 * one that counts, and the other is then such a copy.
 */
export function refreshGrant(grant: Grant, token: string, now: number): { grant: Grant; tokens: Tokens } | "unknown" | "reused" {
  const found = grant.refresh.find((t) => same(t.hash, hashOf(token)));
  if (!found || grant.expiresAt <= now) return "unknown";
  if (found.usedAt !== undefined && found.usedAt + REFRESH_GRACE_MS <= now) return "reused";
  const isTwin = (t: Grant["refresh"][number]) => t !== found && t.from !== undefined && t.from === found.from;
  const refresh = grant.refresh.map((t) => (t === found ? { ...t, usedAt: t.usedAt ?? now } : isTwin(t) ? { ...t, usedAt: 0 } : t));
  return withTokens({ ...grant, refresh }, now, found.hash);
}
