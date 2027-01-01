import { gmailHeaderTerm } from "./gmailQuery.js";
import { allHeaders, domainOf, firstHeader, parseAddressList, parseListId, type HeaderMap } from "./headers.js";
import type { Actions, Criteria, Enforcement } from "./rules.js";

/**
 * The criteria Sifter can check from a message's headers alone, so the only
 * ones a rule it enforces itself may use (spec: Sifter-enforced rules).
 */
export const SIFTER_CRITERIA: ReadonlySet<keyof Criteria> = new Set<keyof Criteria>(["from", "to", "cc", "deliveredTo", "listId", "header", "subjectWords"]);

/** A plain word: letters and digits, each with any combining marks (a mark is never first, so this stays linear). */
const PLAIN_WORDS = /^(?:[\p{L}\p{N}'’]\p{M}*)+(?:[ -](?:[\p{L}\p{N}'’]\p{M}*)+)*$/u;

/** The subject words, in one Unicode form and case, one per entry. */
function subjectWordList(words: string): string[] {
  return words.normalize("NFC").trim().toLowerCase().split(/[ -]+/);
}

/** Subject words Sifter can check from the Subject header: plain words only, no Gmail operators, quotes, OR or AND. */
export function plainSubjectWords(words: string): boolean {
  const trimmed = words.normalize("NFC").trim();
  return PLAIN_WORDS.test(trimmed) && !trimmed.split(/[ -]+/).some((w) => w === "OR" || w === "AND");
}

/**
 * Who enforces a rule. A Gmail filter can match a header (#33), but only a
 * value Gmail's search reads as plain text: any other is left to Sifter,
 * which compares the value itself.
 */
export function enforcementFor(criteria: Criteria, actions?: Actions): Enforcement {
  // A Gmail filter can't send a notification, and one that trashed the mail first would leave Sifter nothing to see.
  return actions?.notify || (criteria.header && !gmailHeaderTerm(criteria.header)) ? "sifter" : "gmail";
}

/**
 * Whether a message's headers satisfy every criterion, as Gmail would read
 * them: an address matches exactly, `@domain` matches that domain and only
 * it, `to` includes Cc, `deliveredTo` reads the topmost Delivered-To, and a header
 * matches when its whole value (angle brackets aside) is the value or, for an
 * address or domain, when one of its addresses matches. Criteria outside SIFTER_CRITERIA never match, so nothing is acted on that wasn't checked.
 */
export function matchesHeaders(criteria: Criteria, headers: HeaderMap): boolean {
  for (const [key, value] of Object.entries(criteria)) {
    if (value === undefined) continue;
    if (!SIFTER_CRITERIA.has(key as keyof Criteria)) return false;
  }
  const addresses = (...names: string[]) => names.flatMap((n) => allHeaders(headers, n).flatMap((v) => parseAddressList(v).map((a) => a.address.toLowerCase())));
  const anyOf = (wanted: readonly string[] | undefined, found: string[]) => !wanted || wanted.some((w) => found.some((f) => sameSender(w, f)));
  if (!anyOf(criteria.from, addresses("From"))) return false;
  if (!anyOf(criteria.to, addresses("To", "Cc"))) return false;
  if (!anyOf(criteria.cc, addresses("Cc"))) return false;
  // The topmost Delivered-To only, the one Gmail adds: a sender can write X-Original-To, or more Delivered-To below it.
  const delivered = parseAddressList(firstHeader(headers, "Delivered-To")).map((a) => a.address.toLowerCase());
  if (!anyOf(criteria.deliveredTo, delivered)) return false;
  if (criteria.listId) {
    const id = parseListId(firstHeader(headers, "List-Id"));
    if (!id || !criteria.listId.some((l) => l.toLowerCase() === id)) return false;
  }
  if (criteria.subjectWords !== undefined) {
    // Every word, as a whole word, in any case, as Gmail's subject: search reads plain words.
    if (!plainSubjectWords(criteria.subjectWords)) return false;
    // The Gmail API gives header values decoded (no RFC 2047 encoded-words); an undecoded one would simply not match.
    const subject = (firstHeader(headers, "Subject") ?? "").normalize("NFC").toLowerCase();
    const words = subjectWordList(criteria.subjectWords);
    // A combining mark continues a word, so "cafe" doesn't match "café" written with a separate accent.
    const isWord = (w: string) => new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}\\p{M}])`, "u").test(subject);
    if (!words.every(isWord)) return false;
  }
  if (criteria.header) {
    const { name, value } = criteria.header;
    const values = allHeaders(headers, name);
    const bare = (v: string) => v.trim().replace(/^<(.*)>$/, "$1").toLowerCase();
    const ok = values.some(
      (v) => bare(v) === bare(value) || (/[@.]/.test(value) && parseAddressList(v).some((a) => sameSender(bare(value), a.address.toLowerCase()))),
    );
    if (!ok) return false;
  }
  return true;
}

/** An address matches itself; `@domain` matches every address at exactly that domain. */
function sameSender(wanted: string, address: string): boolean {
  const w = wanted.toLowerCase();
  return w.startsWith("@") ? domainOf(address) === w.slice(1) : w === address;
}
