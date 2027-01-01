import { extractCommand } from "./commandText.js";
import { allHeaders, domainOf, firstHeader, parseAddress, type HeaderMap } from "./headers.js";
import { signatureCovers } from "./matchSelection.js";

/**
 * Finding one-time verification codes in new mail, by fixed rules and never
 * the AI (spec: Notifications (Pushover), decision 67). It reads only; what
 * it finds is pushed to the owner, and nothing in the mailbox changes.
 */

/** Words that say a message carries a sign-in or verification code. */
const KEYWORD =
  /\b(?:(?:verification|security|one[- ]?time|single[- ]use|sign[- ]?in|log[- ]?in|login|confirmation|authentication|authorization|access|temporary|2fa|two[- ]factor|otp)\s+(?:code|pin|passcode)|one[- ]?time\s+password|passcode|otp|your code is|(?:use|enter)\s+(?:this|the\s+following)\s+code\s+to\s+(?:verify|confirm|authenticate|log[- ]?in|sign[- ]?in)|code to (?:log|sign)[- ]?in)\b/gi;

/**
 * A code: 4 to 8 digits (one space or hyphen allowed between two groups of 3
 * or 4), or 6 to 8 capital letters and digits with at least one of each. Not
 * part of a longer word or number, a price or a decimal.
 */
const CODE = /(?<![\w$€£%.,/-])(?<!\d[ -])(\d{3,4}[ -]\d{3,4}|\d{4,8}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,8})(?![\w%$€£/-]|[.,]\d|\s?(?:usd|eur|gbp|cad|aud|dollars?|euros?|USD|EUR|GBP|CAD|AUD|Dollars?|Euros?)\b)/g;

/** Only the start of a long body is read, and at most this many keywords, so a huge email can't slow the account's mail. */
const MAX_TEXT = 20_000;
const MAX_KEYWORDS = 50;

/** A sentence about a sale ("Your code is SAVE20 for 20% off"): its code is a promo code, not a sign-in code. */
const PROMO = /%|\b(?:off|discount|promo(?:tion|tional)?|coupon|voucher|checkout|save|savings|sale|deal|offer)\b/i;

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
 * "Re:", "Fwd:" and their forms in other languages, also numbered ("Re[2]:")
 * or after tags such as "[External]". Shorter than the command intake's list:
 * "Ref:" and "I:" can start a code email's own subject, and a code must not be
 * lost to them.
 */
const REPLY_PREFIX = /^\s*(?:\[[^\]]*\]\s*)*(?:re|fwd?|aw|wg|sv|vs|vb|antw|doorst|tr|rv|res|enc|rif|odp|vl|pd)\s*(?:\[\d+\])?\s*[:：]/i;
/** The line mail programs put above a forwarded or quoted email; no code email has one of its own. */
const FORWARDED = /^-{2,}\s*(?:forwarded|original) message\s*-{2,}\s*$/im;

/** Whether the subject says the email is a reply or a forward, so a code in it is a copy of an earlier one (#217). */
export function isReplySubject(subject: string): boolean {
  return REPLY_PREFIX.test(subject);
}

/**
 * Whether an email quotes or forwards another, whatever its subject. The
 * reply headers alone don't say so: some senders use them to keep their own
 * code emails in one conversation.
 */
export function quotesAnother(headers: HeaderMap, text: string): boolean {
  // Blank lines and indents go, so a long run of them can't slow the quote search; line breaks stay where they are.
  const body = text.slice(0, MAX_TEXT).replace(/\n\s+/g, "\n");
  return FORWARDED.test(body) || (["In-Reply-To", "References"].some((name) => firstHeader(headers, name)?.trim()) && extractCommand(body).quoteFound);
}

/**
 * The code in a code email: in a subject that has a keyword, or, for each
 * keyword in the body, the first code after it in the same sentence (within
 * 120 characters), else the last one shortly before it in the same sentence.
 * After "use this code to verify" and the like, only a code shown apart counts
 * (see below).
 * Other numbers further on (a phone number, an address) don't count.
 * Undefined when there is none, or when these disagree, rather than guess.
 */
export function findVerificationCode(subject: string, text: string): string | undefined {
  const found = new Set<string>();
  if (looksLikeCodeEmail(subject) && !PROMO.test(subject)) codesIn(allCodes(subject), 0, subject.length).forEach((c) => found.add(c));
  const cut = text.length > MAX_TEXT;
  // Layout (blank lines, indents) between a code and its words doesn't count toward the distance. A line break stays one, so it can't join two numbers.
  text = text.slice(0, MAX_TEXT).replace(/\s{2,}/g, "\n");
  // Every code in the text is found once, in one pass; each keyword then picks from them by position.
  // A code near the cap may be cut short, or misread for want of what follows it (CODE looks up to 9 characters on), so it does not count.
  const codes = allCodes(text).filter((c) => !cut || c.end <= text.length - 10);
  let keywords = 0;
  for (const match of text.matchAll(KEYWORD)) {
    if (++keywords > MAX_KEYWORDS) break;
    const start = match.index + match[0].length;
    // The sentence after the keyword, and the part of it before the keyword.
    let afterEnd = start + text.slice(start, start + WINDOW).search(SENTENCE_END);
    if (afterEnd < start) afterEnd = Math.min(text.length, start + WINDOW);
    let beforeStart = Math.max(0, match.index - BEFORE);
    const ends = [...text.slice(beforeStart, match.index).matchAll(/[.!?](?=\s)/g)];
    if (ends.length) beforeStart += ends.at(-1)!.index + 1;
    if (PROMO.test(text.slice(beforeStart, afterEnd))) continue;
    // "Your code is" alone also starts promo codes, so after it only digits count.
    const digitsOnly = /^your code is$/i.test(match[0]);
    const pick = (codes: string[]) => (digitsOnly ? codes.filter((c) => /^\d+$/.test(c)) : codes);
    // "Use this code to verify your account" points at a code shown apart: alone on its line above, or last after a colon.
    // A number in running text there is something else ("account ending in 4821", "Customer ID 884422"). Every such
    // code counts, so two that differ give none rather than a guess.
    if (/^(?:use|enter)\b/i.test(match[0])) {
      for (const c of codes) {
        if (c.index < beforeStart || c.end > afterEnd) continue;
        const before = text.slice(Math.max(0, c.index - 3), c.index);
        const after = text.slice(c.end, c.end + 2);
        const shown = c.end <= match.index ? /(?:^|\n) ?$/.test(before) && /^ ?(?:\n|$)/.test(after) : c.index >= start && /:\s?$/.test(before) && /^(?:$|\s?\n|[.!?])/.test(after);
        if (shown) found.add(c.code);
      }
      continue;
    }
    const code = pick(codesIn(codes, start, afterEnd))[0] ?? pick(codesIn(codes, beforeStart, match.index)).at(-1);
    if (code) found.add(code);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

interface FoundCode {
  index: number;
  end: number;
  code: string;
}

/** Every code in the text, in order, read in the whole text so a keyword's window can't cut one short. */
function allCodes(text: string): FoundCode[] {
  return [...text.matchAll(CODE)]
    .map((m) => ({ index: m.index, end: m.index + m[0].length, code: m[1]!.replace(/[ -]/g, "") }))
    .filter((c) => c.code.length >= 4 && c.code.length <= 8 && !/^(?:19|20)\d\d$/.test(c.code));
}

/** The codes wholly between from and to. */
function codesIn(codes: readonly FoundCode[], from: number, to: number): string[] {
  return codes.filter((c) => c.index >= from && c.end <= to).map((c) => c.code);
}

/**
 * The domain that vouches for the sender: a DKIM signature that passed, as
 * the receiving server recorded it (only the topmost Authentication-Results
 * header; a sender can write the ones below), by the From address's own
 * domain, its parent or a subdomain of it. Where the wider of the two is a
 * public suffix, a parent or subdomain counts for nothing: a platform signs
 * for every name on it, and anyone can have one (#231). Undefined otherwise,
 * so a forged From is never trusted.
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
  return signers.find((d) => d && (d === fromDomain || signatureCovers(fromDomain, [d]) || signatureCovers(d, [fromDomain])));
}
