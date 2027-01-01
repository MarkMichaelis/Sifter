import { allHeaders, domainOf, parseAddress, parseAddressList, parseListId, type HeaderMap } from "./headers.js";
import { canonicalAddress } from "./senderIdentity.js";

/** An email's Date must be this close to when it was received, since Gmail dates the copy from it. */
const MAX_DATE_GAP_MS = 24 * 60 * 60 * 1000;

export type RewriteEligibility =
  /** `signingDomain` is the `d=` of the signature that passed. */
  | { eligible: true; signingDomain: string }
  /** Another sender's email, or one this rule must leave alone; `reason` names the check. */
  | { eligible: false; reason: "sender" | "sifter" | "signature" | "recipient" | "date" };

export interface EligibilityOptions {
  senderDomains: readonly string[];
  addresses: readonly string[];
  receivedAt: number;
  /** The signing domain must also be the From domain or a parent of it (personal definitions). */
  aligned?: boolean;
  /** The email's one List-ID must be this, and signed: for a domain that many senders share. */
  listId?: string | undefined;
}

/**
 * Whether a rewrite rule may touch an email, from its headers (spec: Rewrite
 * rules, step 2): its From address and a passing DKIM signature are the
 * rewriter's sender's, that signature covers To, To names the account, and
 * its Date is within a day of when it was received.
 *
 * Gmail's stamp names a passing signature by its identity (`i=`), its
 * selector and the start of its `b=` value, so the signature itself is found
 * by those and read for the headers it covers. The identity must be in the
 * signature's own domain: the sender can add a second, forged signature that
 * copies the selector and the start of `b=` from one that passes. A signature over part of the body (`l=`) doesn't count:
 * anyone could add to the rest.
 */
export function rewriteEligibility(headers: HeaderMap, options: EligibilityOptions): RewriteEligibility {
  const no = (reason: Extract<RewriteEligibility, { eligible: false }>["reason"]) => ({ eligible: false, reason }) as const;
  const within = (domain: string) => options.senderDomains.some((d) => domain === d || domain.endsWith(`.${d}`));

  const from = allHeaders(headers, "From");
  const sender = from.length === 1 ? parseAddress(from[0]) : undefined;
  if (!sender || parseAddressList(from[0]).length !== 1 || !within(domainOf(sender.address))) return no("sender");
  if ([...headers.keys()].some((name) => name.startsWith("x-sifter-"))) return no("sifter");

  const fromDomain = domainOf(sender.address);
  const signature = passingSignatures(headers).find((s) => within(s.domain) && (!options.aligned || fromDomain === s.domain || fromDomain.endsWith(`.${s.domain}`)) && (options.listId === undefined || s.covers.has("list-id")));
  if (!signature) return no("signature");
  const lists = allHeaders(headers, "List-ID");
  if (options.listId !== undefined && (lists.length !== 1 || parseListId(lists[0]) !== options.listId)) return no("sender");

  const own = new Set(options.addresses.map(canonicalAddress));
  const to = allHeaders(headers, "To");
  if (to.length !== 1 || !signature.covers.has("to") || !parseAddressList(to[0]).some((a) => own.has(canonicalAddress(a.address)))) return no("recipient");

  const date = allHeaders(headers, "Date");
  const sent = date.length === 1 ? Date.parse(date[0]!) : NaN;
  if (!(Math.abs(sent - options.receivedAt) <= MAX_DATE_GAP_MS)) return no("date");
  return { eligible: true, signingDomain: signature.domain };
}

interface Signature {
  domain: string;
  /** The headers it signs, in lower case. */
  covers: ReadonlySet<string>;
}

/** The DKIM signatures Gmail verified, each read from its own header. */
function passingSignatures(headers: HeaderMap): Signature[] {
  // Only the topmost stamp is the receiving server's own, and only Gmail's counts.
  const stamp = allHeaders(headers, "Authentication-Results")[0] ?? "";
  if (!/^\s*mx\.google\.com\s*;/i.test(stamp)) return [];
  const passed = stamp
    // A quoted value with a space or ";" in it could pose as a result of its own.
    .replace(/"([^"]*)"/g, (_, value: string) => (/[\s;]/.test(value) ? "?" : value))
    .split(";")
    .filter((part) => /^\s*dkim=pass\b/i.test(part))
    .flatMap((part) => {
      const identity = /^[^@]*@([^@]+)$/.exec(stamped(part, "i") ?? "")?.[1]?.toLowerCase();
      const selector = stamped(part, "s")?.toLowerCase();
      const start = /^[A-Za-z0-9+\/=]{6,}$/.exec(stamped(part, "b") ?? "")?.[0];
      return identity && selector && start ? [{ identity, selector, start }] : [];
    });
  const signatures = allHeaders(headers, "DKIM-Signature").map(tagsOf);
  return passed.flatMap((p) => {
    // Two that fit one result: one of them may be a forgery with other tags, and the stamp doesn't say which one passed.
    const fitting = signatures.filter((tags) => tags.get("s")?.toLowerCase() === p.selector && tags.get("b")?.startsWith(p.start));
    const [tags] = fitting;
    const domain = tags?.get("d")?.toLowerCase();
    if (fitting.length !== 1 || !tags || !domain || tags.has("l")) return [];
    if (p.identity !== domain && !p.identity.endsWith(`.${domain}`)) return [];
    return [{ domain, covers: new Set((tags.get("h") ?? "").split(":").map((h) => h.trim().toLowerCase())) }];
  });
}

/** A `header.<tag>=` value of one result in a stamp; undefined unless it is there exactly once. */
function stamped(part: string, tag: "i" | "s" | "b"): string | undefined {
  const values = [...part.matchAll(new RegExp(`(?:^|\\s)header\\.${tag}=(\\S*)`, "gi"))];
  return values.length === 1 ? values[0]![1] : undefined;
}

/** A DKIM header's `name=value` tags, without the spaces folding adds. */
function tagsOf(value: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of value.split(";")) {
    const equals = part.indexOf("=");
    if (equals > 0) tags.set(part.slice(0, equals).trim().toLowerCase(), part.slice(equals + 1).replace(/\s+/g, ""));
  }
  return tags;
}
