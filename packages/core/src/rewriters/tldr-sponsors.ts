import { elementEnd, LayoutError, type HtmlDocument } from "./html.js";
import type { Range, RewriteBlock, Rewriter } from "./rewrite.js";

const TEMPLATE = "tldr-issue";
/** The rows of the sponsor places: the "Together with" banner, the story of that sponsor, and a card between two sections. */
const BANNER_ROW = "together-with";
const STORY_ROW = "sponsy-copy";
const CARD_ROW = "brand-of-the-week";
const SPONSOR_ROWS: readonly (string | undefined)[] = [BANNER_ROW, STORY_ROW, CARD_ROW];
const SPONSOR_MARK = /\(sponsor\)$/i;
const CARD_LABEL = "brand-of-the-week-label";

/**
 * Leaves out TLDR's sponsored stories, which it marks with "(Sponsor)" at the
 * end of their titles, the "Together with" banner, and the card labelled
 * "Sponsor" (the owner's choice, decision 78). An advertisement with no mark
 * stays, such as one in which TLDR looks for staff.
 */
export const tldrSponsors: Rewriter = {
  name: "tldr-sponsors",
  title: "Remove TLDR's sponsored stories",
  sender: "TLDR",
  senderDomains: ["tldrnewsletter.com"],
  templates: ["the daily issues of TLDR's newsletters"],
  removes: 'Sifter removes each story that TLDR marks "(Sponsor)", its title and its description, the "Together with" banner at the top, and a card labelled "Sponsor".',
  whenNothingLeft: "An issue that would have no story left stays as it is.",
  trashesEmpty: false,
  remembers: false,
  note: (removed) => `Sifter removed ${removed} sponsored ${removed === 1 ? "part" : "parts"}.`,

  templateOf(document) {
    const count = (name: string, attribute: string, value: string) => document.tokens.filter((t) => t.kind === "open" && t.name === name && t.attributes.get(attribute) === value).length;
    return count("table", "class", "document") === 1 && count("span", "id", "date") === 1 ? TEMPLATE : undefined;
  },

  findBlocks(document, text) {
    const found = findInHtml(document);
    if (text !== undefined) matchText(found, text);
    return found.map((f) => f.block);
  },

  async choose(blocks) {
    // With no story left, the layout has changed; the issue stays whole.
    if (!blocks.some((b) => !b.sponsored)) return new Set();
    return new Set(blocks.flatMap((b, i) => (b.sponsored ? [i] : [])));
  },
};

interface Found {
  block: RewriteBlock;
  /** What it says, for finding it in the text part. */
  words: string;
}

/** The banner and every story, in order. */
function findInHtml(document: HtmlDocument): Found[] {
  const { tokens } = document;
  const found: Found[] = [];
  let outside = "";
  let from = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== "open") continue;
    const id = token.attributes.get("id");
    if (token.name === "tr" && SPONSOR_ROWS.includes(id)) throw new LayoutError("sponsor-row");
    if (token.name !== "table") continue;
    const row = onlyRow(document, i);
    const title = row === BANNER_ROW || row === CARD_ROW ? undefined : titleOf(document, i);
    if (row === undefined && title === undefined) continue;
    const close = elementEnd(document, i);
    const words = lettersOf(visibleText(document, i, close));
    const sponsored = row === BANNER_ROW || (row === CARD_ROW ? labelledSponsor(document, i, close) : title !== undefined && SPONSOR_MARK.test(title));
    // A sponsor's place that is empty, or that holds something else, is just part of the page.
    if (words && (sponsored || title !== undefined)) {
      found.push({ block: { html: { start: token.start, end: tokens[close]!.end }, sponsored }, words });
      outside += `${visibleText(document, from, i - 1)}\n`;
      from = close + 1;
    }
    i = close;
  }
  refuseMark(outside + visibleText(document, from, tokens.length - 1));
  return found;
}

/** A mark outside every story means the layout isn't the one this code knows. */
function refuseMark(outside: string): void {
  if (/\(\s*sponsor\s*\)/i.test(outside)) throw new LayoutError("sponsor-outside-story");
}

/** The ID of a table's row when it is one of the sponsor places; the table must hold nothing else. */
function onlyRow(document: HtmlDocument, table: number): string | undefined {
  const { source, tokens } = document;
  const skip = (at: number) => {
    while (tokens[at] && (tokens[at]!.kind === "comment" || (tokens[at]!.kind === "text" && !source.slice(tokens[at]!.start, tokens[at]!.end).trim()))) at++;
    return at;
  };
  let at = skip(table + 1);
  const body = tokens[at]?.kind === "open" && tokens[at]!.name === "tbody";
  if (body) at = skip(at + 1);
  const row = tokens[at];
  const id = row?.kind === "open" && row.name === "tr" ? row.attributes.get("id") : undefined;
  if (!SPONSOR_ROWS.includes(id)) return undefined;
  at = skip(elementEnd(document, at) + 1);
  if (body) at = skip(at + 1);
  if (at !== elementEnd(document, table)) throw new LayoutError("sponsor-row");
  return id;
}

/** Whether a card's label says only "Sponsor". */
function labelledSponsor(document: HtmlDocument, open: number, close: number): boolean {
  const labels: number[] = [];
  for (let i = open + 1; i < close; i++) {
    const token = document.tokens[i]!;
    if (token.kind === "open" && token.attributes.get("class") === CARD_LABEL) labels.push(i);
  }
  return labels.length === 1 && /^\s*sponsor\s*$/i.test(visibleText(document, labels[0]!, elementEnd(document, labels[0]!)));
}

/**
 * The title of the story a table holds; undefined for any other table. A
 * story is a table of one cell, with no table in it, whose only "text-block"
 * starts with a link around the whole title, up to the first line break.
 */
function titleOf(document: HtmlDocument, table: number): string | undefined {
  const { source, tokens } = document;
  let cells = 0;
  let blocks = 0;
  let links = 0;
  let link: number | undefined;
  let title: string | undefined;
  for (let i = table + 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    const opens = token.kind === "open";
    if (token.name === "table") return opens ? undefined : title;
    if (opens && (token.name === "td" || token.name === "th") && ++cells > 1) return undefined;
    if (opens && token.name === "div" && token.attributes.get("class") === "text-block" && ++blocks > 1) return undefined;
    if (title !== undefined) continue;
    if (token.name === "a") links += opens ? 1 : -1;
    if (opens && token.name === "a") {
      if (!blocks || link !== undefined) return undefined;
      link = i;
    }
    if (token.kind === "text" && links !== 1 && source.slice(token.start, token.end).trim()) return undefined;
    if (opens && token.name === "br") {
      title = link === undefined ? "" : visibleText(document, link, i, false).replace(/\s+/g, " ").trim();
      if (!title) return undefined;
    }
  }
  return undefined;
}

const HIDDEN = new Set(["style", "script", "title"]);

const REFERENCES = /&(?:#x0*([0-9a-f]{1,6});?|#0*(\d{1,7});?|([a-z])(?:acute|grave|circ|uml|tilde|cedil|ring|caron);|([a-z]+);)/gi;
/** References to letters and brackets; the rest of the list are signs, which a comparison leaves out. */
const NAMED: ReadonlyMap<string, string> = new Map([
  ["lpar", "("], ["rpar", ")"], ["szlig", "ß"], ["oslash", "ø"], ["Oslash", "Ø"],
  ...["amp", "lt", "gt", "quot", "apos", "nbsp", "ensp", "emsp", "thinsp", "lsquo", "rsquo", "ldquo", "rdquo", "laquo", "raquo", "ndash", "mdash", "hellip", "bull", "middot",
    "larr", "rarr", "trade", "reg", "copy", "shy", "zwj", "zwnj", "euro", "pound", "times", "deg"].map((name): [string, string] => [name, " "]),
]);

/** What a run of tokens says, a picture by its description, with character references decoded as far as a comparison needs. */
function visibleText(document: HtmlDocument, first: number, last: number, pictures = true): string {
  let text = "";
  for (let i = first; i <= last; i++) {
    const token = document.tokens[i]!;
    const before = document.tokens[i - 1];
    if (token.kind === "text" && !(before?.kind === "open" && HIDDEN.has(before.name))) text += document.source.slice(token.start, token.end);
    else if (token.kind === "open" && token.name === "br") text += " ";
    else if (token.kind === "open" && token.name === "img" && pictures) text += ` ${token.attributes.get("alt") ?? ""} `;
  }
  return text.replace(REFERENCES, (written, hex?: string, decimal?: string, accented?: string, name?: string) => {
    if (accented) return accented;
    if (name) return NAMED.get(name) ?? written;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : written;
  });
}

/**
 * Only the letters and digits, as capitals: the text part writes titles and
 * links in capitals, breaks lines anywhere, and adds the number of each link.
 */
function lettersOf(text: string): string {
  return text
    .replace(/\[\s*\d+\s*\]|\((?:c|r|tm)\)/gi, " ")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[^\p{L}\p{Nd}]/gu, "");
}

/** Longer stories (in letters) and longer text parts (in paragraphs) than these aren't searched; it bounds the time a search takes. */
const MAX_STORY = 5_000;
const MAX_PARAGRAPHS = 2_000;

/** Gives the banner and each story its paragraphs in the text part, which must say exactly the same, in the same order. */
function matchText(found: readonly Found[], text: string): void {
  // Every paragraph that says something: its lines, and where its letters are among the letters of the whole text.
  const paragraphs: (Range & { from: number; to: number })[] = [];
  const letters: string[] = [];
  let count = 0;
  let at = 0;
  let open: { start: number; text: string } | undefined;
  const finish = (end: number) => {
    const own = open ? lettersOf(open.text) : "";
    if (open && own) {
      paragraphs.push({ start: open.start, end, from: count, to: (count += own.length) });
      letters.push(own);
    }
    open = undefined;
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (!line.trim()) finish(at);
    else if (open) open.text += line;
    else open = { start: at, text: line };
    at += line.length;
  }
  finish(at);
  if (paragraphs.length > MAX_PARAGRAPHS) throw new LayoutError("text-length");
  const all = letters.join("");
  const ends = new Map(paragraphs.map((p, i) => [p.to, i]));

  let outside = "";
  let after = 0;
  let first = 0;
  for (const { block, words } of found) {
    if (words.length > MAX_STORY) throw new LayoutError("story-length");
    while (first < paragraphs.length && !(all.startsWith(words, paragraphs[first]!.from) && ends.has(paragraphs[first]!.from + words.length))) first++;
    if (first === paragraphs.length) throw new LayoutError("text-story");
    const last = ends.get(paragraphs[first]!.from + words.length)!;
    const start = paragraphs[first]!.start;
    // The blank lines after it go with it.
    const end = paragraphs[last]!.end + /^(?:[^\S\n]*\n)*/.exec(text.slice(paragraphs[last]!.end))![0].length;
    outside += text.slice(after, start);
    block.text = { start, end };
    after = end;
    first = last + 1;
  }
  refuseMark(outside + text.slice(after));
}
