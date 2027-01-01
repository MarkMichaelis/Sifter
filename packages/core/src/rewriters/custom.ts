import { addressOf, LayoutError, VOID_ELEMENTS, type HtmlDocument, type HtmlToken } from "./html.js";
import { closesParent, MAX_REWRITE_BLOCKS, unsafePlaces, type Range, type RewriteBlock, type Rewriter } from "./rewrite.js";

/**
 * A person's own rewriter, as data (spec: Custom rewriters for each user;
 * decision 79). Every value is literal text or a pattern with `*` and `{id}`;
 * `RewriteDefinition` in core checks it before any of it reaches this file.
 */
export interface CustomDefinition {
  /** The signing domain of the sample, set by code. */
  domain: string;
  /** The sample's List-ID, when many senders share the domain. */
  listId?: string | undefined;
  /** Text that each email of this kind shows. */
  markers: string[];
  blocks:
    | {
        kind: "links";
        /** What a part's link looks like, from its host on: "www.example.com/homes/{id}/*". */
        pattern: string;
        /** The sender's click-tracking host, and the query parameter of its links that holds the real address. */
        through?: { host: string; parameter: string } | undefined;
      }
    | {
        kind: "headings";
        /** Headings that aren't `h1` to `h3`, by their whole text. */
        texts?: string[] | undefined;
      };
  operation:
    | { kind: "marked"; /** What the title of a removed part ends with. */ marker: string }
    | { kind: "once"; /** How long an item counts as seen. */ days: number };
}

/** A block of a personal rewriter, with what a preview shows of it. */
export interface CustomBlock extends RewriteBlock {
  title: string;
  /** Everything it says. */
  says: string;
  /** Never removed: its end isn't certain, or it holds an unsubscribe link or styles for the rest of the page. */
  keep: boolean;
}

/** A link's address longer than this matches no pattern. */
const MAX_ADDRESS = 2_000;
const MIN_ID = 4;
const MAX_ID = 40;
/** Longer text parts (in lines) and longer parts (in letters) than these aren't searched; it bounds the time a search takes. */
const MAX_LINES = 5_000;
const MAX_LETTERS = 5_000;
/** A title shorter than this, in letters, says nothing when the text part has it too. */
const MIN_TITLE = 8;
/** A text part that shows none of the parts holds at most this many letters. */
const MAX_OTHER_TEXT = 500;
/** A heading given by its text is at most this long. */
const MAX_HEADING = 200;

/** The one reviewed rewriter that runs every personal definition. `name` tells the account's own rules apart. */
export function customRewriter(name: string, definition: CustomDefinition, options: { trashesEmpty?: boolean } = {}): Rewriter {
  const { operation } = definition;
  const once = operation.kind === "once";
  const trashesEmpty = once && options.trashesEmpty === true;
  return {
    name,
    title: once ? `Show each item from ${definition.domain} once` : `Remove marked parts from ${definition.domain}`,
    sender: definition.domain,
    senderDomains: [definition.domain],
    templates: [`those that say ${definition.markers.map((m) => `"${m}"`).join(" and ")}`],
    removes: removesOf(definition),
    whenNothingLeft: trashesEmpty
      ? "When you have seen every part of an email, and it has at least two, the whole email goes to Trash."
      : once
        ? "An email with only one part, or with only parts you have seen, stays as it is, so you see those again."
        : "An email that would lose more than half its parts stays as it is.",
    trashesEmpty,
    remembers: once,
    note: (removed) => (once ? `Sifter removed ${removed} ${removed === 1 ? "part" : "parts"} you've already seen.` : `Sifter removed ${removed} marked ${removed === 1 ? "part" : "parts"}.`),

    templateOf(document) {
      const says = spaced(readPage(document).text);
      return definition.markers.every((m) => says.includes(spaced(m))) ? "custom" : undefined;
    },

    findBlocks(document, text, kept) {
      const page = readPage(document);
      const blocks = definition.blocks.kind === "links" ? linkBlocks(page, identityOf(definition.blocks), kept) : headingBlocks(page, definition.blocks.texts ?? [], kept);
      // The engine leaves an email with so many blocks alone.
      if (text !== undefined && blocks.length <= MAX_REWRITE_BLOCKS) matchText(blocks, text, definition.blocks.kind === "links" ? identityOf(definition.blocks) : undefined, kept !== undefined);
      if (operation.kind === "marked") for (const b of blocks) b.sponsored = !b.keep && endsWith(b.title, operation.marker);
      return blocks;
    },

    async choose(found, state) {
      const blocks = found as readonly CustomBlock[];
      const none = new Set<number>();
      if (!once) {
        const marked = new Set(blocks.flatMap((b, i) => (b.sponsored ? [i] : [])));
        return marked.size * 2 > blocks.length ? none : marked;
      }
      if (blocks.length < 2) return none;
      const seen = await state.seen(blocks.map((b) => b.item!));
      const gone = new Set(blocks.flatMap((b, i) => (!b.keep && seen.has(b.item!) ? [i] : [])));
      return gone.size === blocks.length && !trashesEmpty ? none : gone;
    },
  };
}

/** The preview's words for what goes; every value in them was in the sample. */
function removesOf({ blocks, operation }: CustomDefinition): string {
  const part = blocks.kind === "links" ? `A part is what stands around one link to ${blocks.pattern}${blocks.through ? ` (through ${blocks.through.host})` : ""}.` : `A part is a heading and what follows it, up to the next heading${blocks.texts?.length ? ` (also ${blocks.texts.map((t) => `"${t}"`).join(", ")})` : ""}.`;
  return operation.kind === "once"
    ? `Sifter removes each part that an earlier email of this kind showed you in the last ${operation.days} days. ${part}`
    : `Sifter removes each part whose title ends with "${operation.marker}". ${part}`;
}

const spaced = (text: string) => text.replace(/\s+/g, " ").trim();
const endsWith = (title: string, marker: string) => title.toLowerCase().endsWith(spaced(marker).toLowerCase());

// --- Reading the page ---

interface Element {
  name: string;
  /** Its opening and closing tokens. */
  open: number;
  close: number;
  parent: Element | undefined;
  children: Element[];
  /** Whether it and all in it are closed in order, and a browser would keep its place without it. */
  removable: boolean;
}

interface Page {
  document: HtmlDocument;
  root: Element;
  /** All that the page says, pictures by their description. */
  text: string;
  /** Where each token's text starts in `text`; one more at the end. */
  offsets: number[];
  /** How many tokens before each one show something; one more at the end. */
  shown: number[];
  /** How many rows each table has. */
  rows: ReadonlyMap<Element, number>;
}

const HIDDEN = new Set(["style", "script", "title"]);
/** Elements that don't part one word from the next. */
const INLINE = new Set(["a", "abbr", "b", "big", "em", "font", "i", "mark", "s", "small", "span", "strong", "strike", "sub", "sup", "u"]);
const WRAPPERS = new Set(["", "html", "head", "body"]);

function readPage(document: HtmlDocument): Page {
  const { source, tokens } = document;
  const root: Element = { name: "", open: -1, close: tokens.length, parent: undefined, children: [], removable: false };
  const offsets: number[] = [];
  const said: string[] = [];
  const shown: number[] = [];
  const rows = new Map<Element, number>();
  let length = 0;
  let showing = 0;
  const say = (words: string) => {
    if (words.trim()) showing++;
    said.push(words);
    length += words.length;
  };
  const unsafe = unsafePlaces(document);
  /** The open elements, and how many of each name. */
  const open = [root];
  const counts = new Map<string, number>();
  /** Elements up to this depth aren't whole: something in them isn't closed in order. */
  let broken = 0;
  const count = (name: string, by: number) => counts.set(name, (counts.get(name) ?? 0) + by);

  tokens.forEach((token, i) => {
    offsets.push(length);
    shown.push(showing);
    const parent = open.at(-1)!;
    if (token.kind === "text") {
      if (!HIDDEN.has(parent.name)) say(decoded(source.slice(token.start, token.end)));
    } else if (token.kind === "open") {
      if (!INLINE.has(token.name)) say(" ");
      if (token.name === "img") {
        if (!isSpacer(token)) showing++;
        say(`${pictureText(token)} `);
      }
      if (VOID_ELEMENTS.has(token.name)) return;
      const element: Element = { name: token.name, open: i, close: i, parent, children: [], removable: !unsafe.has(token.start) };
      parent.children.push(element);
      const table = token.name === "tr" && tableOf(element);
      if (table) rows.set(table, (rows.get(table) ?? 0) + 1);
      open.push(element);
      count(token.name, 1);
    } else if (token.kind === "close") {
      if (!INLINE.has(token.name)) say(" ");
      // It closes nothing, so what holds it isn't closed in order.
      if (!counts.get(token.name)) return void (broken = open.length);
      for (;;) {
        const element = open.pop()!;
        count(element.name, -1);
        element.close = i;
        if (open.length < broken) {
          element.removable = false;
          broken = open.length;
        }
        if (element.name === token.name) break;
        // Closed by the end of another: neither it nor what holds it is a whole.
        element.removable = false;
        broken = open.length;
      }
    }
  });
  offsets.push(length);
  shown.push(showing);
  for (const element of open) element.removable = false;
  return { document, root, text: said.join(""), offsets, shown, rows };
}

const textBetween = (page: Page, first: number, last: number) => page.text.slice(page.offsets[first], page.offsets[last + 1]);
/** Whether a run of tokens shows something: text, or a picture that isn't a spacer. */
const shows = (page: Page, first: number, last: number) => page.shown[last + 1]! > page.shown[first]!;
const isSpacer = (picture: HtmlToken) => ["width", "height"].some((size) => Number.parseInt(picture.attributes.get(size) ?? "99", 10) <= 10);
const pictureText = (token: HtmlToken) => decoded(token.attributes.get("alt") ?? "");

const MANY = Symbol("many");
type Held<T> = ReadonlyMap<Element, T | typeof MANY>;

/**
 * The parts of the page that each hold one thing: for each, the outermost
 * element that holds no other, can be removed, and `fits`, in order.
 */
function partsOf<T>(page: Page, holds: Held<T>, fits: (element: Element) => boolean): { element: Element; thing: T }[] {
  const found: { element: Element; thing: T }[] = [];
  // A stack, since the sender chooses how deep elements are nested.
  const stack = [page.root];
  while (stack.length) {
    const element = stack.pop()!;
    const thing = holds.get(element);
    if (thing === undefined) continue;
    if (thing !== MANY && element.removable && !WRAPPERS.has(element.name) && fits(element)) found.push({ element, thing });
    else for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]!);
  }
  return found;
}

/**
 * In a copy, a part may stand alone where others stood beside it, so its
 * outermost element could be a wider one than in the original. There, a part
 * is an element that starts as one of those `kept` does. Gives the end of
 * that source, or undefined; `whole` when the element must be all of it.
 */
function keptEnd(page: Page, kept: readonly string[], element: Element, whole: boolean): number | undefined {
  const { source, tokens } = page.document;
  const start = tokens[element.open]!.start;
  const length = tokens[element.close]!.end - start;
  const room = (tokens[element.parent!.close]?.start ?? source.length) - start;
  // By length first: a sender can make a great many elements start alike.
  const found = kept.find((k) => (whole ? k.length === length : k.length >= length && k.length <= room) && source.startsWith(k, start));
  return found === undefined ? undefined : start + found.length;
}

/** A cell may go only from a table of one row: in others, what stands above and below it would no longer be its own. */
function canGo(page: Page, element: Element): boolean {
  if (!/^t[dh]$/.test(element.name)) return true;
  const table = tableOf(element.parent!);
  return table !== undefined && page.rows.get(table) === 1;
}

/** The table that a row is in, if it is where a row belongs. */
function tableOf(row: Element): Element | undefined {
  const around = row.parent;
  return [around, around?.parent].find((e) => e?.name === "table");
}

/** For each element, the one thing it holds of those given for some of them, or MANY. */
function held<T>(root: Element, own: ReadonlyMap<Element, T>): Held<T> {
  const result = new Map<Element, T | typeof MANY>();
  const add = (element: Element, thing: T | typeof MANY) => result.set(element, !result.has(element) || result.get(element) === thing ? thing : MANY);
  // Each element comes after what it holds, so it passes on all of it.
  for (const element of [root, ...elementsIn(root)].reverse()) {
    if (own.has(element)) add(element, own.get(element)!);
    if (result.has(element) && element.parent) add(element.parent, result.get(element)!);
  }
  return result;
}

function* elementsIn(root: Element): Generator<Element> {
  const stack = [root];
  while (stack.length) {
    const element = stack.pop()!;
    if (element !== root) yield element;
    for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]!);
  }
}

const UNSUBSCRIBE = /unsubscribe/i;
/** Elements whose effect reaches past the part they are in. */
const PAGE_WIDE = new Set(["style", "link", "base", "meta"]);

/** Whether a run of tokens offers to unsubscribe, or holds something the rest of the page needs. */
function isNeeded(page: Page, first: number, last: number): boolean {
  if (UNSUBSCRIBE.test(textBetween(page, first, last))) return true;
  return page.document.tokens.slice(first, last + 1).some((t) => t.kind === "open" && (PAGE_WIDE.has(t.name) || (t.name === "a" && UNSUBSCRIBE.test(t.attributes.get("href") ?? ""))));
}

function blockOf(page: Page, first: number, last: number, title: string, certain = true): CustomBlock {
  const { tokens } = page.document;
  return {
    html: { start: tokens[first]!.start, end: tokens[last]!.end },
    title: spaced(title),
    says: spaced(textBetween(page, first, last)),
    keep: !certain || isNeeded(page, first, last),
  };
}

// --- Parts around a link ---

/** What a link stands for: its ID, or its whole address; undefined for a link that doesn't match. */
type Identity = (address: string) => string | undefined;

function identityOf({ pattern, through }: Extract<CustomDefinition["blocks"], { kind: "links" }>): Identity {
  const pieces = piecesOf(pattern);
  return (address) => {
    if (address.length > MAX_ADDRESS) return undefined;
    let url = urlOf(address);
    if (through && url?.host === through.host) url = urlOf(url.searchParams.get(through.parameter) ?? "");
    return url && idIn(`${url.host}${url.pathname}${url.search}`, pieces);
  };
}

function urlOf(address: string): URL | undefined {
  try {
    const url = new URL(address);
    return /^https?:$/.test(url.protocol) && !url.port && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

/** A pattern's literals, with "*" and "{id}" between them. */
const piecesOf = (pattern: string) => pattern.split(/(\*|\{id\})/).filter(Boolean);

/**
 * The ID an address gives, or the address itself for a pattern with no
 * `{id}`. Each piece of the pattern maps the places reached so far to those
 * after it, from the start up to the ID and from the end back to it, so
 * nothing is tried twice, whatever the pattern.
 */
function idIn(address: string, pieces: readonly string[]): string | undefined {
  const slot = pieces.indexOf("{id}");
  let starts = [0];
  for (const piece of slot < 0 ? pieces : pieces.slice(0, slot)) {
    starts = piece === "*" ? range(starts[0]!, address.length) : starts.flatMap((at) => (address.startsWith(piece, at) ? [at + piece.length] : []));
    if (!starts.length) return undefined;
  }
  if (slot < 0) return starts.at(-1) === address.length ? address : undefined;
  let ends = [address.length];
  for (const piece of pieces.slice(slot + 1).reverse()) {
    ends = piece === "*" ? range(0, ends.at(-1)!) : ends.flatMap((at) => (at >= piece.length && address.startsWith(piece, at - piece.length) ? [at - piece.length] : []));
    if (!ends.length) return undefined;
  }
  const after = new Set(ends);
  const ids = new Set<string>();
  for (const at of starts) {
    if (/[\w-]/.test(address[at - 1] ?? "")) continue;
    const id = /^[\w-]+/.exec(address.slice(at, at + MAX_ID + 1))?.[0];
    if (id && id.length >= MIN_ID && id.length <= MAX_ID && after.has(at + id.length)) ids.add(id);
  }
  if (ids.size > 1) throw new LayoutError("link-two-ids");
  return [...ids][0];
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, n) => from + n);

function linkBlocks(page: Page, identity: Identity, kept: readonly string[] | undefined): CustomBlock[] {
  const { tokens } = page.document;
  const links = new Map<Element, string>();
  for (const element of elementsIn(page.root)) {
    if (element.name !== "a") continue;
    const id = identity(addressOf(tokens[element.open]!, "href") ?? "");
    if (id !== undefined) links.set(element, id);
  }
  const holds = held(page.root, links);
  const blocks = partsOf(page, holds, (e) => (kept ? keptEnd(page, kept, e, true) !== undefined : canGo(page, e))).map(({ element, thing: item }) => {
    // What holds only this item but can't go whole must say no more than the part, or some of the item would stay.
    let around = element;
    while (!kept && around.parent && !WRAPPERS.has(around.parent.name) && holds.get(around.parent) === item) around = around.parent;
    if (shows(page, around.open, element.open - 1) || shows(page, element.close + 1, around.close)) throw new LayoutError("part-not-whole");
    const titles = [...elementsIn(element), element].filter((e) => links.has(e)).map((e) => textBetween(page, e.open, e.close));
    return { element, block: { ...blockOf(page, element.open, element.close, titles.find((t) => t.trim()) ?? ""), item } };
  });
  let inBlock = 0;
  for (const link of links.keys()) {
    while (blocks[inBlock] && blocks[inBlock]!.element.close < link.open) inBlock++;
    if (!blocks[inBlock] || blocks[inBlock]!.element.open > link.open) throw new LayoutError("link-outside-part");
  }
  if (new Set(blocks.map((b) => b.block.item)).size !== blocks.length) throw new LayoutError("item-twice");
  // The engine leaves an email with too many alone.
  if (!kept && blocks.length <= MAX_REWRITE_BLOCKS) {
    const parts = blocks.map((b) => b.element);
    refuseLoose(page, parts);
    refuseGrids(page, parts, holds);
  }
  return blocks.map((b) => b.block);
}

/** Refuses a layout in which something of an item seems to stand outside its part, where it would stay and seem to be another item's. */
function refuseLoose(page: Page, parts: readonly Element[]): void {
  // What stands between two parts can be a section's heading; between most of them it is the items' own.
  const loose = parts.slice(1).filter((part, i) => shows(page, parts[i]!.close + 1, part.open - 1)).length;
  if (loose && loose * 2 > parts.length - 1) throw new LayoutError("text-between-parts");
}

/** Refuses parts in a layout that says more about them than the elements they are in. */
function refuseGrids<T>(page: Page, parts: readonly Element[], holds: Held<T>): void {
  const grids = new Set<Element>();
  for (const part of parts) {
    for (let e = part.parent; e; e = e.parent) {
      // A list item or cell with no end tag: where it ends isn't where its element does.
      if (e.children.some((c) => closesParent(c.name, e!.name))) throw new LayoutError("part-not-whole");
      if (e.name === "tr" && e.children.filter((c) => holds.has(c)).length > 1) grids.add(e);
    }
  }
  if (!grids.size) return;
  // Right above or below items side by side, a row of several cells with none is about those items.
  const others = [...elementsIn(page.root)].filter((e) => e.name === "tr" && !holds.has(e) && e.children.filter((c) => shows(page, c.open, c.close)).length > 1);
  for (const grid of grids) {
    if (others.some((o) => (o.open > grid.close ? !shows(page, grid.close + 1, o.open - 1) : !shows(page, o.close + 1, grid.open - 1)))) throw new LayoutError("part-in-grid");
  }
}

// --- Parts under a heading ---

function headingBlocks(page: Page, texts: readonly string[], kept: readonly string[] | undefined): CustomBlock[] {
  const wanted = new Set(texts.map(spaced));
  const headings = new Map<Element, Element>();
  let after = -1;
  for (const element of elementsIn(page.root)) {
    if (element.open < after || WRAPPERS.has(element.name)) continue;
    const length = page.offsets[element.close + 1]! - page.offsets[element.open]!;
    const isHeading = /^h[1-3]$/.test(element.name) ? textBetween(page, element.open, element.close).trim() : length <= 2 * MAX_HEADING && wanted.has(spaced(textBetween(page, element.open, element.close)));
    if (!isHeading) continue;
    headings.set(element, element);
    after = element.close;
  }
  const { tokens } = page.document;
  const holds = held(page.root, headings);
  const starts = partsOf(page, holds, (e) => (kept ? keptEnd(page, kept, e, false) !== undefined : canGo(page, e)));
  if (starts.length !== headings.size) throw new LayoutError("heading-place");
  const title = (heading: Element) => textBetween(page, heading.open, heading.close);
  // The engine leaves an email with so many alone, so where each ends doesn't matter.
  if (starts.length > MAX_REWRITE_BLOCKS) return starts.map((s) => blockOf(page, s.element.open, s.element.close, title(s.thing)));
  if (!kept) refuseGrids(page, starts.map((s) => s.element), holds);

  const runs = starts.map(({ element, thing: heading }, i) => {
    const next = starts[i + 1]?.element;
    const siblings = element.parent!.children;
    if (kept) {
      const end = keptEnd(page, kept, element, false);
      const last = siblings.find((s) => tokens[s.close]?.end === end);
      if (!last) throw new LayoutError("copy-part");
      return { element, heading, last, certain: true };
    }
    // It runs up to what the next heading stands in; the last one has none to end at.
    const until = next ? siblings.findIndex((s) => s.close >= next.open) : -1;
    const last = next ? siblings.at(until < 0 ? -1 : until - 1)! : element;
    const gap = next ? textBetween(page, last.close + 1, next.open - 1).trim() : "";
    return { element, heading, last, certain: next !== undefined && !gap };
  });
  const [before, end] = runs.slice(-2);
  // Cards built alike: the last one ends where its element does, as the one before it.
  if (before && end && before.certain && before.last === before.element && pathOf(before.element) === pathOf(end.element)) {
    end.certain = spaced(textBetween(page, end.element.open, end.element.close)) !== spaced(title(end.heading));
  }
  return runs.map((r) => blockOf(page, r.element.open, r.last.close, title(r.heading), r.certain));
}

function pathOf(element: Element): string {
  const names: string[] = [];
  for (let e: Element | undefined = element; e; e = e.parent) names.push(e.name);
  return names.join(" ");
}

// --- The text part ---

interface Line extends Range {
  /** Its letters and digits, and where they are among those of the whole part. */
  from: number;
  to: number;
  blank: boolean;
  addresses: string[];
  unsubscribes: boolean;
}

const ADDRESS = /https?:\/\/[^\s<>()[\]"]+/gi;

/** Only the letters and digits, as capitals, without addresses, link numbers and the mark of a picture. */
function lettersOf(text: string): string {
  return text
    .replace(ADDRESS, " ")
    .replace(/\[\s*(?:\d+|image:?)\s*\]|\[image:/gi, " ")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[^\p{L}\p{Nd}]/gu, "");
}

/** Gives each block its lines in the text part, which must say the same as the block, in the same order and as often. */
function matchText(blocks: readonly CustomBlock[], text: string, identity: Identity | undefined, isCopy: boolean): void {
  const lines: Line[] = [];
  const letters: string[] = [];
  let at = 0;
  let count = 0;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const own = lettersOf(line);
    lines.push({ start: at, end: at + line.length, from: count, to: count + own.length, blank: !line.trim(), addresses: line.match(ADDRESS) ?? [], unsubscribes: UNSUBSCRIBE.test(line) });
    letters.push(own);
    at += line.length;
    count += own.length;
  }
  // A copy has the note's lines too.
  if (lines.length > MAX_LINES + (isCopy ? 3 : 0)) throw new LayoutError("text-length");
  const all = letters.join("");
  const saying = lines.flatMap((l, i) => (l.to > l.from ? [i] : []));
  const ends = new Map(saying.map((i) => [lines[i]!.to, i]));
  /** Every run of whole lines that says exactly this. */
  const runsOf = (words: string) =>
    saying.flatMap((i) => {
      const last = all.startsWith(words, lines[i]!.from) ? ends.get(lines[i]!.from + words.length) : undefined;
      return last === undefined ? [] : [{ first: i, last }];
    });

  const wanted = blocks.map((b) => lettersOf(b.says));
  if (wanted.some((w) => w.length > MAX_LETTERS)) throw new LayoutError("part-length");
  // A text part such as "See this email in your browser" shows none of the parts, so it stays as it is.
  const mentions =
    all.length > MAX_OTHER_TEXT + (isCopy ? 100 : 0) ||
    lines.some((l, i) => l.addresses.some((a) => identity?.(a) !== undefined) || (letters[i]!.length >= MIN_TITLE && wanted.some((w) => w.includes(letters[i]!)))) ||
    blocks.some((b) => lettersOf(b.title).length >= MIN_TITLE && all.includes(lettersOf(b.title)));
  if (!mentions && !wanted.some((w) => w && runsOf(w).length)) return;
  const runs = new Map<string, { first: number; last: number }[]>();
  let free = 0;
  blocks.forEach((block, i) => {
    const words = wanted[i]!;
    if (!words) throw new LayoutError("part-without-text");
    if (!runs.has(words)) {
      const found = runsOf(words);
      if (found.length !== wanted.filter((w) => w === words).length) throw new LayoutError("text-part");
      runs.set(words, found);
    }
    let { first, last } = runs.get(words)!.shift()!;
    if (first < free) throw new LayoutError("text-order");
    const isOwn = (line: Line) => !line.unsubscribes && line.to === line.from && line.addresses.length > 0 && line.addresses.every((a) => block.item !== undefined && identity?.(a) === block.item);
    // Lines that hold only an address: its own, above or below it, or any that follows at once.
    for (let n = first - 1; n >= free && (lines[n]!.blank || isOwn(lines[n]!)); n--) if (!lines[n]!.blank) first = n;
    for (let n = last + 1; n < lines.length; n++) {
      const line = lines[n]!;
      if (line.blank) continue;
      if (!isOwn(line) && !(n === last + 1 && line.to === line.from && line.addresses.length && !line.unsubscribes)) break;
      last = n;
    }
    // The blank lines after it go with it.
    while (lines[last + 1]?.blank) last++;
    block.text = { start: lines[first]!.start, end: lines[last]!.end };
    if (lines.slice(first, last + 1).some((l) => l.unsubscribes)) block.keep = true;
    free = last + 1;
  });
  if (!identity) return;
  for (const line of lines) {
    for (const address of line.addresses) {
      const id = identity(address);
      if (id === undefined) continue;
      if (blocks.find((b) => line.start >= b.text!.start && line.end <= b.text!.end)?.item !== id) throw new LayoutError("text-link-outside-part");
    }
  }
}

// --- Character references ---

const MARKS: Readonly<Record<string, string>> = { acute: "\u0301", grave: "\u0300", circ: "\u0302", uml: "\u0308", tilde: "\u0303", cedil: "\u0327", ring: "\u030a", caron: "\u030c" };
const NAMED: ReadonlyMap<string, string> = new Map([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "], ["ensp", " "], ["emsp", " "], ["thinsp", " "], ["lsquo", "\u2018"], ["rsquo", "\u2019"],
  ["ldquo", "\u201c"], ["rdquo", "\u201d"], ["laquo", "\u00ab"], ["raquo", "\u00bb"], ["ndash", "\u2013"], ["mdash", "\u2014"], ["hellip", "\u2026"], ["bull", "\u2022"],
  ["middot", "\u00b7"], ["larr", "\u2190"], ["rarr", "\u2192"], ["trade", " "], ["reg", "\u00ae"], ["copy", "\u00a9"], ["shy", ""], ["zwj", ""], ["zwnj", ""],
  ["euro", "\u20ac"], ["pound", "\u00a3"], ["cent", "\u00a2"], ["times", "\u00d7"], ["deg", "\u00b0"], ["lpar", "("], ["rpar", ")"], ["lsqb", "["], ["rsqb", "]"], ["excl", "!"],
  ["szlig", "\u00df"], ["oslash", "\u00f8"], ["Oslash", "\u00d8"], ["aelig", "\u00e6"], ["AElig", "\u00c6"],
]);

/** Text with its character references decoded; one this list doesn't know stays as written. */
function decoded(text: string): string {
  return text
    .replace(/&(?:#x0*([0-9a-f]{1,6});?|#0*(\d{1,7});?|([a-z])(acute|grave|circ|uml|tilde|cedil|ring|caron);|([a-z]+);)/gi, (written, hex?: string, decimal?: string, letter?: string, mark?: string, name?: string) => {
      if (letter && mark) return `${letter}${MARKS[mark] ?? ""}`.normalize("NFC");
      if (name) return NAMED.get(name) ?? written;
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : written;
    });
}

// --- What the AI reads of a sample ---

const OUTLINED = new Set(["h1", "h2", "h3", "h4", "table", "tr", "td", "div", "p", "li", "section", "article"]);
/** A link's address is cut to this in the outline. */
const MAX_OUTLINE_ADDRESS = 400;

/** A sample's headings, text and links, one a line, up to `max` characters: what a definition is drafted from. */
export function outlineOf(document: HtmlDocument, max: number): string {
  const { source, tokens } = document;
  const lines: string[] = [];
  let line = "";
  let length = 0;
  let hidden = false;
  const finish = () => {
    const own = line.replace(/[\s\u034f\u200b-\u200d\ufeff]+/g, " ").trim();
    line = "";
    if (!own) return;
    lines.push(own);
    length += own.length + 1;
  };
  for (const token of tokens) {
    if (length > max) break;
    if (token.kind === "text") {
      if (!hidden) line += decoded(source.slice(token.start, token.end));
    } else if (token.kind === "open") {
      hidden = HIDDEN.has(token.name);
      if (OUTLINED.has(token.name) || token.name === "br") finish();
      if (/^h[1-4]$/.test(token.name)) line += `<${token.name}> `;
      if (token.name === "a") line += ` [link ${(addressOf(token, "href") ?? "").slice(0, MAX_OUTLINE_ADDRESS)}] `;
      if (token.name === "img" && pictureText(token).trim()) line += ` [picture: ${pictureText(token)}] `;
    } else if (token.kind === "close") {
      hidden = false;
      if (OUTLINED.has(token.name)) finish();
      else if (token.name === "a") line += " [end of link] ";
    }
  }
  finish();
  return lines.join("\n").slice(0, max);
}
