import { allHeaders, domainOf, firstHeader, parseAddress, type HeaderMap } from "./headers.js";

/**
 * Finding one-time verification codes in new mail, by fixed rules and never
 * the AI (spec: Notifications (Pushover), decision 67). It reads only; what
 * it finds is pushed to the owner, and nothing in the mailbox changes.
 */

/** Words that say a message carries a sign-in or verification code. */
const KEYWORD =
  /\b(?:(?:verification|security|one[- ]?time|sign[- ]?in|log[- ]?in|login|confirmation|authentication|access|2fa|two[- ]factor|otp)\s+(?:code|pin|passcode)|passcode|otp|code to (?:log|sign)[- ]?in)\b/gi;

/**
 * A code: 4 to 8 digits (one space or hyphen allowed between two groups of 3
 * or 4), or 6 to 8 capital letters and digits with at least one of each. Not
 * part of a longer word or number, a price or a decimal.
 */
const CODE = /(?<![\w$€£%.,/-])(\d{3,4}[ -]\d{3,4}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})(?![\w%$€£/-]|[.,]\d)/g;

/** How far after a keyword in the body a code may be. */
const WINDOW = 120;

/** Whether a subject or snippet reads like a code email, so the body is worth reading. */
export function looksLikeCodeEmail(text: string): boolean {
  // A fresh search each time: a global regex's test() moves lastIndex, which matchAll would then start from.
  return text.search(KEYWORD) >= 0;
}

/**
 * The code in a code email: in a subject that has a keyword, or within a
 * short way after a keyword in the body. Undefined when there is none, or
 * when two different codes are found, rather than guess.
 */
export function findVerificationCode(subject: string, text: string): string | undefined {
  const found = new Set<string>();
  if (looksLikeCodeEmail(subject)) codesIn(subject).forEach((c) => found.add(c));
  for (const match of text.matchAll(KEYWORD)) {
    codesIn(text.slice(match.index + match[0].length, match.index + match[0].length + WINDOW)).forEach((c) => found.add(c));
  }
  return found.size === 1 ? [...found][0] : undefined;
}

function codesIn(text: string): string[] {
  return [...text.matchAll(CODE)]
    .map((m) => m[1]!.replace(/[ -]/g, ""))
    .filter((code) => code.length >= 4 && code.length <= 8 && !/^(?:19|20)\d\d$/.test(code));
}

/**
 * The domain that vouches for the sender: a DKIM signature that passed, as
 * the receiving server recorded it (only the topmost Authentication-Results
 * header; a sender can write the ones below), by the From address's own
 * domain, its parent or a subdomain of it. Undefined otherwise, so a forged
 * From is never trusted.
 */
export function verifiedSenderDomain(headers: HeaderMap): string | undefined {
  const from = parseAddress(firstHeader(headers, "From"))?.address;
  if (!from) return undefined;
  const fromDomain = domainOf(from).toLowerCase();
  const results = allHeaders(headers, "Authentication-Results")[0] ?? "";
  const signers = results
    .split(";")
    .filter((part) => /^\s*dkim=pass\b/i.test(part))
    .flatMap((part) =>
      [...part.matchAll(/header\.([di])=([^\s;]+)/g)].map((m) => {
        const value = m[1] === "i" ? m[2]!.slice(m[2]!.lastIndexOf("@") + 1) : m[2]!;
        return /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(value) ? value.toLowerCase() : "";
      }),
    );
  return signers.find((d) => d && (d === fromDomain || fromDomain.endsWith(`.${d}`) || d.endsWith(`.${fromDomain}`)));
}
