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
  options: { max: number; inboxOnly?: boolean; headers?: string[] },
): Promise<{ messages: MailMessage[]; scanned: number }> {
  const { header, ...rest } = criteria;
  const { ids } = await mail.search(rest as Criteria, { max: options.max, ...(options.inboxOnly ? { inboxOnly: true } : {}) });
  const names = [...(options.headers ?? PREVIEW_HEADERS), "From", "To", "Cc", "Delivered-To", "List-Id", ...(header ? [header.name] : [])];
  const read = await Promise.all(ids.map((id) => getIfExists(mail, id, [...new Set(names)])));
  const messages = read.filter((m): m is MailMessage => m !== undefined && matchesHeaders(criteria, headersFromList(m.headers)));
  return { messages, scanned: ids.length };
}

export async function buildPreview(mail: MailProvider, ctx: CallerContext, criteria: Criteria, enforcement: Enforcement = "gmail"): Promise<Preview> {
  const headerNames = criteria.header ? [...PREVIEW_HEADERS, criteria.header.name] : PREVIEW_HEADERS;
  let messages: MailMessage[];
  let total: number;
  let checkedNewest: number | undefined;
  if (enforcement === "sifter") {
    // Gmail can't count these, so the total is what Sifter found among the newest it checked.
    const found = await sifterMatches(mail, criteria, { max: SIFTER_PREVIEW_SCAN, headers: headerNames });
    messages = found.messages.slice(0, PREVIEW_ROWS);
    // The body is read only to show where the rule's words are in it (#158).
    if (criteria.hasWords) messages = (await Promise.all(messages.map(async (m) => (await getIfExists(mail, m.id, headerNames, true)) ?? m)));
    total = found.messages.length;
    if (found.scanned >= SIFTER_PREVIEW_SCAN) checkedNewest = found.scanned;
  } else {
    const { ids, estimatedTotal } = await mail.search(criteria, { max: PREVIEW_ROWS });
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
    location: message.labelIds.includes("INBOX") ? "inbox" : "archived",
    unread: message.labelIds.includes("UNREAD"),
    values: {},
  };
  if (from && from.toLowerCase() !== sender.toLowerCase()) result.from = from;
  const listId = parseListId(firstHeader(headers, "List-Id"));
  if (listId) result.listId = listId;
  const words = [criteria.hasWords, criteria.subjectWords].filter((w): w is string => !!w);
  if (words.length) {
    const found = findMatches(subject, message.text || message.snippet, matchTerms(words));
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

/** The words of a search to look for: quotes, brackets and OR dropped, and negated or one-letter words left out. */
export function matchTerms(words: string[]): string[] {
  return words.flatMap((w) => w.replace(/["(){}]/g, " ").split(/\s+/)).filter((w) => w.length > 1 && w !== "OR" && !w.startsWith("-"));
}

/**
 * Every place a term starts a word, case-insensitively, the rest of that word included, so "holiday" also finds
 * "holidays" (Gmail matches whole words; this shows the forms a reader would expect). The text is the sender's, so
 * it is only ever searched as text: terms are escaped and the matching runs in linear time.
 */
function hitsIn(text: string, terms: string[]): Array<{ start: number; end: number }> {
  if (!terms.length || !text) return [];
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${escaped.join("|")})[\\p{L}\\p{N}]*`, "giu");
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

/** Where the terms are found in a message's subject and body: the count, the subject's matches and up to three excerpts. */
export function findMatches(subject: string, body: string, terms: string[]): FoundMatches {
  const text = body.slice(0, MAX_MATCH_BODY).replace(/\s+/g, " ").trim();
  const subjectHits = hitsIn(subject, terms);
  const bodyHits = hitsIn(text, terms);
  const excerpts: MatchSegment[][] = [];
  let covered = -1;
  for (const hit of bodyHits) {
    if (excerpts.length >= MAX_EXCERPTS) break;
    if (hit.start < covered) continue;
    // About EXCERPT_SIDE characters each side, widened to whole words.
    let start = Math.max(0, hit.start - EXCERPT_SIDE);
    if (start > 0) start = text.indexOf(" ", start) + 1 || hit.start;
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
