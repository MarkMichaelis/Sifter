import { allHeaders, domainOf, firstHeader, parseAddress, type HeaderMap } from "./headers.js";

/**
 * Finding one-time verification codes in new mail, by fixed rules and never
 * the AI (spec: Notifications (Pushover), decision 67). It reads only; what
 * it finds is pushed to the owner, and nothing in the mailbox changes.
 */

/** Words that say a message carries a sign-in or verification code. */
const KEYWORD =
  /\b(?:(?:verification|security|one[- ]?time|single[- ]use|sign[- ]?in|log[- ]?in|login|confirmation|authentication|authorization|access|temporary|2fa|two[- ]factor|otp)\s+(?:code|pin|passcode)|one[- ]?time\s+password|passcode|otp|your code is|code to (?:log|sign)[- ]?in)\b/gi;

/**
 * A code: 4 to 8 digits (one space or hyphen allowed between two groups of 3
 * or 4), or 6 to 8 capital letters and digits with at least one of each. Not
 * part of a longer word or number, a price or a decimal.
 */
const CODE = /(?<![\w$€£%.,/-])(\d{3,4}[ -]\d{3,4}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})(?![\w%$€£/-]|[.,]\d)/g;

/** How far after a keyword in the body a code may be; the sentence ends it sooner. */
const WINDOW = 120;
/** How far before a keyword ("482913 is your verification code") a code may be, in the same sentence. */
const BEFORE = 40;
/** The end of a sentence: a full stop, ! or ? before a space or the end. A newline doesn't end one ("Code:\n 482913"). */
const SENTENCE_END = /[.!?](?=\s|$)/;

/** Whether a subject or snippet reads like a code email, so the body is worth reading. */
export function looksLikeCodeEmail(text: string): boolean {
  // A fresh search each time: a global regex's test() moves lastIndex, which matchAll would then start from.
  return text.search(KEYWORD) >= 0;
}

/**
 * The code in a code email: in a subject that has a keyword, or, for each
 * keyword in the body, the first code after it in the same sentence (within
 * 120 characters), else the last one shortly before it in the same sentence.
 * Other numbers further on (a phone number, an address) don't count.
 * Undefined when there is none, or when these disagree, rather than guess.
 */
export function findVerificationCode(subject: string, text: string): string | undefined {
  const found = new Set<string>();
  if (looksLikeCodeEmail(subject)) codesIn(subject).forEach((c) => found.add(c));
  for (const match of text.matchAll(KEYWORD)) {
    const start = match.index + match[0].length;
    let after = text.slice(start, start + WINDOW);
    const end = after.search(SENTENCE_END);
    if (end >= 0) after = after.slice(0, end);
    let before = text.slice(Math.max(0, match.index - BEFORE), match.index);
    const ends = [...before.matchAll(/[.!?](?=\s)/g)];
    if (ends.length) before = before.slice(ends.at(-1)!.index + 1);
    const code = codesIn(after)[0] ?? codesIn(before).at(-1);
    if (code) found.add(code);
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
  // Only Gmail's own stamp counts: mail it didn't receive (imported, fetched by POP) can carry anyone's.
  if (!/^\s*mx\.google\.com\s*;/i.test(results)) return undefined;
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
