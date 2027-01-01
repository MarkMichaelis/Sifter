import {
  firstHeader,
  headersFromList,
  identifySender,
  parseAddress,
  parseListId,
  matchesHeaders,
  toGmailSearchQuery,
  type Criteria,
  type Enforcement,
} from "@sifter/core";
import { GmailApiError, type MailMessage, type MailProvider } from "@sifter/gmail";
import type { CallerContext, Preview, PreviewRow } from "./types.js";

export const PREVIEW_ROWS = 20;
const SAMPLES = 3;

const PREVIEW_HEADERS = [
  "From",
  "To",
  "Cc",
  "Subject",
  "List-Id",
  "Delivered-To",
  "X-Original-To",
  "Return-Path",
  "Sender",
  "Reply-To",
  "X-Original-From",
  "X-Original-Sender",
  "Authentication-Results",
];

/** Columns for criteria beyond those every row shows. */
const EXTRA_COLUMNS: Array<[keyof Criteria, string]> = [
  ["cc", "cc"],
  ["deliveredTo", "deliveredTo"],
  ["category", "category"],
  ["header", "header"],
];

/** How many messages a Sifter-enforced rule's preview checks, newest first. */
export const SIFTER_PREVIEW_SCAN = 200;

/**
 * The messages a Sifter-enforced rule matches among the newest `max` that the
 * rest of its criteria find in Gmail: Gmail searches without the header, and
 * Sifter checks each message's headers itself.
 */
export async function sifterMatches(
  mail: MailProvider,
  criteria: Criteria,
  options: { max: number; inboxOnly?: boolean; includeTrash?: boolean; headers?: string[] },
): Promise<{ messages: MailMessage[]; scanned: number }> {
  const { header, ...rest } = criteria;
  const { ids } = await mail.search(rest as Criteria, { max: options.max, ...(options.inboxOnly ? { inboxOnly: true } : {}), ...(options.includeTrash ? { includeTrash: true } : {}) });
  const names = [...(options.headers ?? PREVIEW_HEADERS), "From", "To", "Cc", "Delivered-To", "List-Id", ...(header ? [header.name] : [])];
  const read = await Promise.all(ids.map((id) => getIfExists(mail, id, [...new Set(names)])));
  const messages = read.filter((m): m is MailMessage => m !== undefined && matchesHeaders(criteria, headersFromList(m.headers)));
  return { messages, scanned: ids.length };
}

/** The mail the criteria match now, deleted mail still in Trash included (#202), so the owner sees what they already deleted. */
export async function buildPreview(mail: MailProvider, ctx: CallerContext, criteria: Criteria, enforcement: Enforcement = "gmail"): Promise<Preview> {
  const headerNames = criteria.header ? [...PREVIEW_HEADERS, criteria.header.name] : PREVIEW_HEADERS;
  let messages: MailMessage[];
  let total: number;
  let checkedNewest: number | undefined;
  if (enforcement === "sifter") {
    // Gmail can't count these, so the total is what Sifter found among the newest it checked.
    const found = await sifterMatches(mail, criteria, { max: SIFTER_PREVIEW_SCAN, includeTrash: true, headers: headerNames });
    messages = found.messages.slice(0, PREVIEW_ROWS);
    total = found.messages.length;
    if (found.scanned >= SIFTER_PREVIEW_SCAN) checkedNewest = found.scanned;
  } else {
    const { ids, estimatedTotal } = await mail.search(criteria, { max: PREVIEW_ROWS, includeTrash: true });
    // A message deleted between the search and the read is just left out.
    // The body is read only to show where the rule's words are in it (#158).
    messages = (await Promise.all(ids.map((id) => getIfExists(mail, id, headerNames, !!criteria.hasWords)))).filter((m): m is MailMessage => m !== undefined);
    // Fewer than a page found means the search saw them all; Gmail's estimate is only for larger matches.
    total = ids.length < PREVIEW_ROWS ? ids.length : Math.max(estimatedTotal, ids.length);
  }
  const columns = EXTRA_COLUMNS.filter(([key]) => criteria[key] !== undefined).map(([, name]) => name);
  const rows = messages.map((m) => row(m, ctx, criteria, columns));
  return {
    total,
    ...(checkedNewest ? { checkedNewest } : {}),
    samples: rows.slice(0, SAMPLES).map((r) => r.subject),
    rows,
    columns,
    query: toGmailSearchQuery(criteria),
  };
}

/** The message, or undefined when it no longer exists. */
export async function getIfExists(mail: MailProvider, id: string, headers: string[], body = false): Promise<MailMessage | undefined> {
  try {
    return await mail.getMessage(id, body ? { headers, body: true } : { headers });
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return undefined;
    throw error;
  }
}

function row(message: MailMessage, ctx: CallerContext, criteria: Criteria, columns: string[]): PreviewRow {
  const headers = headersFromList(message.headers);
  const identity = identifySender(headers, { addresses: ctx.ownerAddresses });
  const from = parseAddress(firstHeader(headers, "From"))?.address ?? "";
  const sender = identity.address ?? from;
  const subject = firstHeader(headers, "Subject") ?? "";
  const result: PreviewRow = {
    date: new Date(message.internalDate).toISOString(),
    sender,
    to: firstHeader(headers, "To") ?? "",
    subject,
    location: message.labelIds.includes("TRASH") ? "trash" : message.labelIds.includes("INBOX") ? "inbox" : "archived",
    unread: message.labelIds.includes("UNREAD"),
    values: {},
  };
  if (from && from.toLowerCase() !== sender.toLowerCase()) result.from = from;
  const listId = parseListId(firstHeader(headers, "List-Id"));
  if (listId) result.listId = listId;
  const words = [criteria.hasWords, criteria.subjectWords].filter((w): w is string => !!w);
  if (words.length) {
    const bodyTerms = matchTerms(criteria.hasWords ? [criteria.hasWords] : []);
    const found = findMatches(subject, message.text || message.snippet, bodyTerms, matchTerms(words));
    if (found.count) {
      result.found = found;
      result.snippet = marked(found.excerpts[0] ?? found.subject);
    } else {
      const snippet = snippetAround(`${subject} ${message.snippet}`, words);
      if (snippet) result.snippet = snippet;
    }
  }
  for (const column of columns) {
    if (column === "category") {
      result.values[column] = message.labelIds.find((l) => l.startsWith("CATEGORY_"))?.slice(9).toLowerCase() ?? "";
    } else if (column === "header" && criteria.header) {
      result.values[column] = firstHeader(headers, criteria.header.name) ?? "";
    } else {
      const names = { cc: ["Cc"], deliveredTo: ["Delivered-To", "X-Original-To"] }[column] ?? [column];
      result.values[column] = names.map((n) => firstHeader(headers, n)).find((v) => v) ?? "";
    }
  }
  return result;
}

/** A few words on each side of the first matched term, with the term wrapped in **. */
export function snippetAround(text: string, terms: string[], wordsEachSide = 6): string | undefined {
  const lower = text.toLowerCase();
  for (const term of terms.flatMap((t) => t.replace(/["()]/g, " ").split(/\s+|\bOR\b/).filter((w) => w.length > 1 && w !== "OR"))) {
    const at = lower.indexOf(term.toLowerCase());
    if (at < 0) continue;
    const before = text.slice(0, at).split(/\s+/).filter(Boolean).slice(-wordsEachSide).join(" ");
    const after = text.slice(at + term.length).split(/\s+/).filter(Boolean).slice(0, wordsEachSide).join(" ");
    const match = text.slice(at, at + term.length);
    return `${before ? `…${before} ` : ""}**${match}**${after ? ` ${after}…` : ""}`;
  }
  return undefined;
}

/** At most `max` characters of a text, never half of a character that takes two (an emoji, say). */
export function cutText(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
}

/** An excerpt as plain text, its matches wrapped in **. */
const marked = (parts: MatchSegment[]) => parts.map((p) => (p.hit ? `**${p.text}**` : p.text)).join("");

/** One piece of text in an excerpt: a match of the rule's words, or the text around it. */
export interface MatchSegment {
  text: string;
  hit: boolean;
}

/** Where a rule's words are found in one message: how often, the subject with its matches, and up to three excerpts. */
export interface FoundMatches {
  count: number;
  subject: MatchSegment[];
  excerpts: MatchSegment[][];
}

/** The most excerpts a message shows, the characters kept on each side of a match, and the body read. */
const MAX_EXCERPTS = 3;
const EXCERPT_SIDE = 60;
export const MAX_MATCH_BODY = 20_000;
/** The longest term looked for, the most letters a match runs on after its term, and the subject length searched. */
const MAX_TERM = 60;
const MAX_WORD_TAIL = 30;
const MAX_MATCH_SUBJECT = 300;

/** Gmail search words that join or place terms rather than being searched for. */
const SEARCH_KEYWORDS = new Set(["OR", "AND", "AROUND"]);

/** One piece of a Gmail search: a quoted phrase, a bracket, a dash that negates the phrase or group after it, or a word. */
const SEARCH_TOKENS = /"[^"]*"?|[(){}]|-(?=["({])|[^\s"(){}]+/g;
/** A word that is an operator, such as subject:x, and not a link. */
const OPERATOR = /^-?[a-z_]+:(?!\/\/)/i;

/**
 * The words of a Gmail search to look for: whatever is negated (-word, -"a phrase", -(a group), -{a group}, with any
 * groups inside it) is left out, as are OR, AND, AROUND and the number after it, operators such as subject:x with their
 * value, and one-letter words; a leading + and punctuation at the edges are stripped. Inside a quoted phrase a dash or
 * a colon is just text.
 */
export function matchTerms(words: string[]): string[] {
  return words
    .flatMap(searchedWords)
    .filter((w) => !SEARCH_KEYWORDS.has(w))
    .map((w) => w.replace(/^\+/, "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((w) => w.length > 1 && w.length <= MAX_TERM);
}

function searchedWords(search: string): string[] {
  const kept: string[] = [];
  // How many brackets deep in a group that is left out, and whether the next phrase or group is.
  let skipped = 0;
  let skipNext = false;
  let previous = "";
  for (const match of search.matchAll(SEARCH_TOKENS)) {
    const token = match[0];
    const skip = skipNext || skipped > 0;
    skipNext = false;
    if (token === "(" || token === "{") {
      if (skip) skipped++;
    } else if (token === ")" || token === "}") {
      if (skipped) skipped--;
    } else if (token === "-") skipNext = /["({]/.test(search[match.index + 1] ?? "");
    else if (token.startsWith('"')) {
      if (!skip) kept.push(...token.split(/["(){}\s]+/));
    } else if (OPERATOR.test(token) || token.startsWith("-")) {
      // subject:(a b) and from:"a b": the value goes with its operator.
      skipNext = token.endsWith(":") && /["({]/.test(search[match.index + token.length] ?? "");
    } else if (!skip && !(previous === "AROUND" && /^\d+$/.test(token))) kept.push(token);
    previous = token;
  }
  return kept;
}

/**
 * Every place a term starts a word, case-insensitively, the rest of that word included, so "holiday" also finds
 * "holidays" (Gmail matches whole words; this shows the forms a reader would expect). The text is the sender's, so
 * it is only ever searched as text: terms are escaped and the matching runs in linear time.
 */
function hitsIn(text: string, terms: string[]): Array<{ start: number; end: number }> {
  if (!terms.length || !text) return [];
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${escaped.join("|")})[\\p{L}\\p{N}]{0,${MAX_WORD_TAIL}}`, "giu");
  return [...text.matchAll(pattern)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

/** The text from start to end split into matches and the text between them. */
function segments(text: string, start: number, end: number, hits: Array<{ start: number; end: number }>): MatchSegment[] {
  const out: MatchSegment[] = [];
  let at = start;
  for (const hit of hits) {
    if (hit.start < start || hit.end > end) continue;
    if (hit.start > at) out.push({ text: text.slice(at, hit.start), hit: false });
    out.push({ text: text.slice(hit.start, hit.end), hit: true });
    at = hit.end;
  }
  if (at < end) out.push({ text: text.slice(at, end), hit: false });
  return out;
}

/**
 * Where the terms are found in a message's subject and body: the count, the subject's matches and up to three
 * excerpts. Subject-only terms (a rule's subject words) are looked for in the subject alone. Every piece kept is
 * short, however long the sender's words are, so a preview always fits its stored record.
 */
export function findMatches(rawSubject: string, body: string, terms: string[], subjectTerms: string[] = terms): FoundMatches {
  const subject = cutText(rawSubject, MAX_MATCH_SUBJECT);
  const text = cutText(body, MAX_MATCH_BODY).replace(/\s+/g, " ").trim();
  const subjectHits = hitsIn(subject, subjectTerms);
  const bodyHits = hitsIn(text, terms);
  const excerpts: MatchSegment[][] = [];
  let covered = 0;
  for (const hit of bodyHits) {
    if (excerpts.length >= MAX_EXCERPTS) break;
    if (hit.start < covered) continue;
    // About EXCERPT_SIDE characters each side, cut to whole words, and never what the excerpt before it shows.
    let start = Math.max(covered, hit.start - EXCERPT_SIDE);
    if (start > 0) {
      // Start after a space before the match, or at the match itself when there is none (a long link, say).
      const space = text.indexOf(" ", start);
      start = space >= 0 && space < hit.start ? space + 1 : hit.start;
    }
    let end = Math.min(text.length, hit.end + EXCERPT_SIDE);
    if (end < text.length) end = Math.max(hit.end, text.lastIndexOf(" ", end));
    const parts = segments(text, start, end, bodyHits);
    if (start > 0) parts.unshift({ text: "…", hit: false });
    if (end < text.length) parts.push({ text: "…", hit: false });
    excerpts.push(parts);
    covered = end;
  }
  return { count: subjectHits.length + bodyHits.length, subject: segments(subject, 0, subject.length, subjectHits), excerpts };
}
