import { addressOf, elementEnd, LayoutError, type HtmlDocument } from "./html.js";
import type { RewriteBlock, Range, Rewriter } from "./rewrite.js";

/** The comment each template starts with, and the template's name for the preview. */
const TEMPLATES: ReadonlyMap<string, string> = new Map([
  ["template_id: instant_saved_search_for_sale_email", "new-listing and price alerts for a saved search"],
  ["template_id: home_recs_batch_vr", "recommended homes"],
  ["template_id: weekend_shopper_vr", "the weekend's new listings and open houses"],
]);

/** Zillow's own click-tracking host; its links carry the real address in `target`. */
const TRACKING_HOST = "click.mail.zillow.com";
const SITE_HOST = "www.zillow.com";
/** A path step that holds a listing ID. */
const LISTING_STEP = /^(\d{1,15})_zpid$/;
/** A listing ID anywhere; used only to find one the links don't explain. */
const ANY_LISTING = /(?<!\d)(\d+)_zpid/gi;

/**
 * Shows each home once: removes every listing card whose home an earlier
 * Zillow email showed, whatever its price or status is now (the owner's
 * choice, decision 78). Cards are known by Zillow's listing ID, read from
 * their links in code; no link is ever opened.
 */
export const zillowListings: Rewriter = {
  name: "zillow-listings",
  title: "Show each Zillow home once",
  sender: "Zillow",
  senderDomains: ["mail.zillow.com"],
  templates: [...TEMPLATES.values()],
  removes: "Sifter removes each home that an earlier Zillow email already showed you in the last 365 days, whatever its price or status is now.",
  whenNothingLeft: "When an email holds no home that is new to you, the whole email goes to Trash.",
  trashesEmpty: true,
  remembers: true,
  note: (removed) => `Sifter removed ${removed} ${removed === 1 ? "home" : "homes"} you've already seen.`,

  templateOf(document) {
    const markers = document.tokens.flatMap((t) => (t.kind === "comment" ? (/^<!--\s*(template_id:\s*\S+)\s*-->$/.exec(document.source.slice(t.start, t.end))?.[1] ?? []) : []));
    const [marker] = markers;
    return markers.length === 1 && marker !== undefined && TEMPLATES.has(marker) ? marker : undefined;
  },

  findBlocks(document, text) {
    const cards = findCards(document);
    if (text !== undefined) matchText(cards, text);
    return cards;
  },

  async choose(blocks, state) {
    const seen = await state.seen([...new Set(blocks.flatMap((b) => b.item ?? []))]);
    return new Set(blocks.flatMap((b, i) => (b.item !== undefined && seen.has(b.item) ? [i] : [])));
  },
};

/** Every listing card in the HTML, each with the blank spacer after it. */
function findCards(document: HtmlDocument): RewriteBlock[] {
  const { source, tokens } = document;
  const cards: RewriteBlock[] = [];
  let outside = "";
  let from = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== "open" || token.name !== "table") continue;
    if (token.attributes.get("role") !== "group" || token.attributes.get("aria-label") !== "property") continue;
    const close = elementEnd(document, i);
    const end = tokens[close]!.end;
    const item = listingOf(document, i, close);
    cards.push({ html: { start: token.start, end: spacerEnd(document, close + 1) ?? end }, ...(item === undefined ? {} : { item }) });
    outside += source.slice(from, token.start);
    from = end;
    i = close;
  }
  // A listing outside every card means the layout isn't the one this code knows.
  if (ids(outside + source.slice(from)).size) throw new LayoutError("listing-outside-card");
  return cards;
}

/** Every listing ID in some source, also one written in character references or percent escapes, however often escaped. */
function ids(source: string): Set<string> {
  const ascii = (code: number, written: string) => (code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : written);
  const text = source
    .replace(/&#(?:x0*([0-9a-f]{1,6})|0*(\d{1,7}));?/gi, (written, hex?: string, decimal?: string) => ascii(hex ? parseInt(hex, 16) : Number(decimal), written))
    .replace(/&(?:lowbar|UnderBar);/g, "_")
    .replace(/&percnt;/g, "%")
    // A browser drops these from a link, so they can split an ID.
    .replace(/&#(?:x0*[9ad]|0*(?:9|10|13));?|&(?:Tab|NewLine);|%(?:25)*0[9ad]|[\t\n\r]/gi, "")
    .replace(/%(?:25)*([2-7][0-9a-f])/gi, (written, hex: string) => ascii(parseInt(hex, 16), written));
  return new Set([...text.matchAll(ANY_LISTING)].map((m) => m[1]!));
}

/** The one listing a card's links lead to; undefined for a card with none, such as a building's. */
function listingOf(document: HtmlDocument, open: number, close: number): string | undefined {
  const linked = new Set<string>();
  for (let i = open; i <= close; i++) {
    const token = document.tokens[i]!;
    if (token.kind !== "open" || token.name !== "a") continue;
    const id = listingIn(addressOf(token, "href") ?? "");
    if (id !== undefined) linked.add(id);
  }
  // Every ID the card mentions, in a photo's address or a hidden Outlook part too, must be the one its links lead to.
  const mentioned = ids(document.source.slice(document.tokens[open]!.start, document.tokens[close]!.end));
  if (!mentioned.size) return undefined;
  const [id] = linked;
  if (linked.size !== 1 || mentioned.size !== 1 || !mentioned.has(id!)) throw new LayoutError("card-listing-id");
  return id;
}

/**
 * The listing a link leads to: a link through Zillow's tracking host, whose
 * `target` is a page on Zillow's site with a listing ID as a step of its path
 * (`/homedetails/<id>_zpid/`, or the saved-search alert's own form).
 */
function listingIn(address: string): string | undefined {
  const link = urlOf(address);
  if (link?.hostname !== TRACKING_HOST) return undefined;
  const target = urlOf(link.searchParams.get("target") ?? "");
  if (target?.hostname !== SITE_HOST) return undefined;
  const steps = target.pathname.split("/").flatMap((step) => LISTING_STEP.exec(step)?.[1] ?? []);
  return steps.length === 1 ? steps[0] : undefined;
}

function urlOf(address: string): URL | undefined {
  try {
    const url = new URL(address);
    return url.protocol === "https:" && !url.port && !url.username ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Where the blank spacer after a card ends, when there is one: a `<div>` that holds only a space. */
function spacerEnd(document: HtmlDocument, after: number): number | undefined {
  const { source, tokens } = document;
  let i = after;
  if (tokens[i]?.kind === "text" && !source.slice(tokens[i]!.start, tokens[i]!.end).trim()) i++;
  const [open, text, close] = tokens.slice(i, i + 3);
  const blank = open?.kind === "open" && open.name === "div" && text?.kind === "text" && close?.kind === "close" && close.name === "div" && /^(?:\s|&nbsp;)*$/.test(source.slice(text.start, text.end));
  return blank ? close.end : undefined;
}

interface Line extends Range {
  text: string;
}

/** A rule between two cards, and a heavier one around the email's sections. */
const CARD_RULE = /^-{20,40}$/;
const SECTION_RULE = /^(?:-{20,}|={20,})$/;
const MASTHEAD_RULE = /^={20,}$/;
const LISTING_LABEL = "View this listing -";

/**
 * Finds each card in the text part and gives it to its card in the HTML.
 *
 * A card's lines run from the rule above it (or the card before it) to its
 * last link: "View this listing -", the link, and perhaps a second label and
 * link to the same home. The rule after a card goes with it. In the
 * recommended-homes email the first card follows the email's introduction,
 * one paragraph, with no rule between them.
 */
function matchText(cards: readonly RewriteBlock[], text: string): void {
  const lines: Line[] = [];
  let at = 0;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    lines.push({ start: at, end: at + line.length, text: line.trim() });
    at += line.length;
  }
  const found: { item: string; range: Range }[] = [];
  /** The first line not yet part of a card. */
  let free = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.text !== LISTING_LABEL) continue;
    const item = listingIn(lines[i + 1]?.text ?? "");
    if (item === undefined) throw new LayoutError("text-listing-link");
    let last = i + 1;
    // A second label and link to the same home.
    for (let next = skipBlank(lines, last + 1); lines[next]?.text.endsWith(" -") && listingIn(lines[next + 1]?.text ?? "") === item; next = skipBlank(lines, last + 1)) {
      if (lines[next]!.text === LISTING_LABEL) break;
      last = next + 1;
    }
    let first = i;
    while (first > free && !SECTION_RULE.test(lines[first - 1]!.text)) first--;
    const introduced = first > 0 && MASTHEAD_RULE.test(lines[first - 1]!.text);
    first = skipBlank(lines, first);
    if (introduced) {
      while (first < i && lines[first]!.text) first++;
      first = Math.min(skipBlank(lines, first), i);
    }
    // A card shows its size ("3 bd | 2 ba | 1,200 sqft") once, and holds no other link.
    const body = lines.slice(first, i);
    if (body.filter((l) => /^\S+ bd \| \S+ ba\b/.test(l.text)).length > 1 || body.some((l) => l.text.includes("://")) || !body.some((l) => l.text)) {
      throw new LayoutError("text-card");
    }
    const rule = skipBlank(lines, last + 1);
    if (lines[rule] && CARD_RULE.test(lines[rule]!.text)) last = rule;
    found.push({ item, range: { start: lines[first]!.start, end: lines[last]!.end } });
    i = last;
    free = last + 1;
  }
  const outside = found.reduceRight((rest, f) => rest.slice(0, f.range.start) + rest.slice(f.range.end), text);
  if (ids(outside).size) throw new LayoutError("text-listing-outside-card");
  const listed = cards.filter((c) => c.item !== undefined);
  if (listed.length !== found.length || listed.some((c, i) => c.item !== found[i]!.item)) throw new LayoutError("text-order");
  listed.forEach((c, i) => (c.text = found[i]!.range));
}

function skipBlank(lines: readonly Line[], from: number): number {
  while (from < lines.length && !lines[from]!.text) from++;
  return from;
}
