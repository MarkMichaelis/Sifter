import { allHeaders, domainOf, parseAddress, parseAddressList, type HeaderMap } from "./headers.js";
import { canonicalAddress } from "./senderIdentity.js";

/** An email's Date must be this close to when it was received, since Gmail dates the copy from it. */
const MAX_DATE_GAP_MS = 24 * 60 * 60 * 1000;

export type RewriteEligibility =
  /** `signingDomain` is the `d=` of the signature that passed. */
  | { eligible: true; signingDomain: string }
  /** Another sender's email, or one this rule must leave alone; `reason` names the check. */
  | { eligible: false; reason: "sender" | "sifter" | "signature" | "recipient" | "date" };

/**
 * Whether a rewrite rule may touch an email, from its headers (spec: Rewrite
 * rules, step 2): its From address and a passing DKIM signature are the
 * rewriter's sender's, that signature covers To, To names the account, and
 * its Date is within a day of when it was received.
 *
 * Gmail's stamp names a passing signature by its selector and the start of
 * its `b=` value, so the signature itself is found by those and read for the
 * headers it covers. A signature over part of the body (`l=`) doesn't count:
 * anyone could add to the rest.
 */
export function rewriteEligibility(headers: HeaderMap, options: { senderDomains: readonly string[]; addresses: readonly string[]; receivedAt: number }): RewriteEligibility {
  const no = (reason: Extract<RewriteEligibility, { eligible: false }>["reason"]) => ({ eligible: false, reason }) as const;
  const within = (domain: string) => options.senderDomains.some((d) => domain === d || domain.endsWith(`.${d}`));

  const from = allHeaders(headers, "From");
  const sender = from.length === 1 ? parseAddress(from[0]) : undefined;
  if (!sender || parseAddressList(from[0]).length !== 1 || !within(domainOf(sender.address))) return no("sender");
  if ([...headers.keys()].some((name) => name.startsWith("x-sifter-"))) return no("sifter");

  const signature = passingSignatures(headers).find((s) => within(s.domain));
  if (!signature) return no("signature");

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
    .split(";")
    .filter((part) => /^\s*dkim=pass\b/i.test(part))
    .flatMap((part) => {
      const selector = /\bheader\.s=([^\s;]+)/i.exec(part)?.[1]?.toLowerCase();
      const start = /\bheader\.b="?([A-Za-z0-9+\/=]{6,})"?/i.exec(part)?.[1];
      return selector && start ? [{ selector, start }] : [];
    });
  return allHeaders(headers, "DKIM-Signature").flatMap((value) => {
    const tags = tagsOf(value);
    const domain = tags.get("d")?.toLowerCase();
    const covers = new Set((tags.get("h") ?? "").split(":").map((h) => h.trim().toLowerCase()));
    const isPassed = passed.some((p) => p.selector === tags.get("s")?.toLowerCase() && tags.get("b")?.startsWith(p.start));
    return domain && isPassed && !tags.has("l") ? [{ domain, covers }] : [];
  });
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
