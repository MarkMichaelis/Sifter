import { LayoutError, parseHtml, VOID_ELEMENTS, type HtmlDocument, type HtmlToken } from "./html.js";

/** A run of a part's decoded content: `[start, end)`, in UTF-16 units. */
export interface Range {
  start: number;
  end: number;
}

/** An email's decoded body: its one HTML part and, when it has one, its plain-text part. */
export interface RewriteParts {
  html: string;
  text?: string;
}

/** One block (a listing card, a story) as a rewriter found it. */
export interface RewriteBlock {
  /** Where it is in the HTML: one or more whole elements. */
  html: Range;
  /** Where it is in the text part: whole lines. When only some blocks have one, a block without it is never removed; when none has, the text part shows none of them and stays as it is. */
  text?: Range;
  /** The sender's own ID for what the block shows, for a rewriter that remembers what it has seen. */
  item?: string;
  /** Whether the sender marks the block as an advertisement, for a rewriter that removes those. */
  sponsored?: boolean;
}

/** What a rewriter may ask about its past; the caller keeps the state, per account. */
export interface RewriteState {
  /** Which of these items an earlier email showed. */
  seen(items: readonly string[]): Promise<ReadonlySet<string>>;
}

/**
 * A reviewed rewriter (spec: Rewrite rules; decision 78). It only says what
 * the blocks are and which go; `planRewrite` and `rewriteParts` check its
 * answer. It imports nothing but this folder's shared files, never another
 * rewriter, so its version hash covers all of its code.
 */
export interface Rewriter {
  name: string;
  /** What the owner's list of rules calls it. */
  title: string;
  /** The sender as the owner knows it, such as "Zillow". */
  sender: string;
  /** Domains whose DKIM signature the email must carry; a subdomain counts. */
  senderDomains: readonly string[];
  /** The templates it handles, for the preview. */
  templates: readonly string[];
  /** The preview's fixed words: what is removed, and what happens when nothing is left. */
  removes: string;
  whenNothingLeft: string;
  /** Whether an email with every block removed goes to Trash; otherwise it is left alone. */
  trashesEmpty: boolean;
  /** Whether it uses a seen list, filled from the last 30 days on approval. */
  remembers: boolean;
  /** The line added to a copy, in plain text. */
  note(removed: number): string;
  /** The template the email uses, by its fixed marker; undefined for any other email. */
  templateOf(document: HtmlDocument): string | undefined;
  /**
   * Finds every block, in order; throws a LayoutError when the layout isn't
   * the one it knows. For a copy, `kept` is the source of each block that was
   * kept, for a rewriter that tells where a block ends by the blocks beside it.
   */
  findBlocks(document: HtmlDocument, text: string | undefined, kept?: readonly string[]): RewriteBlock[];
  /** Which blocks to remove, by index. */
  choose(blocks: readonly RewriteBlock[], state: RewriteState): Promise<ReadonlySet<number>>;
}

/** An email with more blocks than this is left alone. */
export const MAX_REWRITE_BLOCKS = 100;

export type RewriteDecision =
  /** Not an email this rewriter handles. */
  | { outcome: "leave"; reason: "template" | "no-blocks" | "too-many-blocks" }
  /** A check failed, so the email is left alone; `check` names it. */
  | { outcome: "failed"; check: string }
  /** The checks passed: nothing to remove (`keep`), some of it (`replace`), or all of it (`trash`). */
  | { outcome: "keep" | "replace" | "trash"; template: string; blocks: RewriteBlock[]; removed: number[] };

/** Decides what becomes of an email, without changing anything. A `replace` has passed every check on its copy. */
export async function planRewrite(rewriter: Rewriter, parts: RewriteParts, state: RewriteState): Promise<RewriteDecision> {
  let blocks: RewriteBlock[];
  let template: string | undefined;
  try {
    const document = parseHtml(parts.html);
    template = rewriter.templateOf(document);
    if (template === undefined) return { outcome: "leave", reason: "template" };
    blocks = findChecked(rewriter, document, parts.text);
  } catch (error) {
    return failed(error);
  }
  if (!blocks.length) return { outcome: "leave", reason: "no-blocks" };
  if (blocks.length > MAX_REWRITE_BLOCKS) return { outcome: "leave", reason: "too-many-blocks" };
  const chosen = await rewriter.choose(blocks, state);
  const removed = blocks.flatMap((_, i) => (chosen.has(i) ? [i] : []));
  if (!removed.length) return { outcome: "keep", template, blocks, removed };
  if (removed.length === blocks.length) {
    if (!rewriter.trashesEmpty) return { outcome: "failed", check: "nothing-left" };
    return { outcome: "trash", template, blocks, removed };
  }
  try {
    rewriteParts(rewriter, parts, removed);
  } catch (error) {
    return failed(error);
  }
  return { outcome: "replace", template, blocks, removed };
}

function failed(error: unknown): RewriteDecision {
  if (error instanceof LayoutError) return { outcome: "failed", check: error.check };
  throw error;
}

/** The blocks a rewriter finds, each a run of whole elements and whole lines, in the same order in both parts, none overlapping. */
function findChecked(rewriter: Rewriter, document: HtmlDocument, text: string | undefined, kept?: readonly string[]): RewriteBlock[] {
  const blocks = rewriter.findBlocks(document, text, kept);
  const starts = new Map(document.tokens.map((t, i) => [t.start, i]));
  const places = unsafePlaces(document);
  let htmlEnd = 0;
  let textEnd = 0;
  for (const block of blocks) {
    if (block.html.start < htmlEnd || block.html.end <= block.html.start) throw new LayoutError("html-block-order");
    htmlEnd = block.html.end;
    if (!isWholeElements(document, starts, block.html)) throw new LayoutError("html-block-not-whole");
    if (topElements(document, starts, block.html).some((start) => places.has(start))) throw new LayoutError("html-block-place");
    if (!block.text) continue;
    if (text === undefined || block.text.start < textEnd || block.text.end <= block.text.start) throw new LayoutError("text-block-order");
    textEnd = block.text.end;
    const wholeLines = (block.text.start === 0 || text[block.text.start - 1] === "\n") && (block.text.end === text.length || text[block.text.end - 1] === "\n");
    if (!wholeLines) throw new LayoutError("text-block-not-whole");
  }
  return blocks;
}

/** Elements a table can't be directly inside: a browser closes them, or moves the table out. */
const NO_TABLE_INSIDE = new Set(["p", "table", "thead", "tbody", "tfoot", "tr", "colgroup", "caption", "head"]);
/**
 * What each of these belongs straight inside. There, a browser closes and
 * moves nothing for it, so a whole one may go. Anywhere else it may first
 * close an open element, such as a cell or a list item.
 */
const BELONGS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    li: ["ul", "ol", "menu"], dt: ["dl"], dd: ["dl"],
    tr: ["table", "thead", "tbody", "tfoot"], td: ["tr"], th: ["tr"],
    tbody: ["table"], thead: ["table"], tfoot: ["table"], caption: ["table"], colgroup: ["table"], col: ["colgroup", "table"],
    head: ["html", ""], body: ["html", "", "head"],
    option: [], optgroup: [], rb: [], rt: [], rtc: [], rp: [],
  }).map(([name, parents]) => [name, new Set(parents)]),
);
/** Elements that close an open one of the same name, wherever it is. */
const NEVER_NESTED = ["a", "nobr", "button"];
/** A form in a form isn't one, but its end is the end of the form around it. */
const isFormInForm = (name: string, counts: ReadonlyMap<string, number>) => name === "form" && !!counts.get(name);
const HEADING = /^h[1-6]$/;
/** What stands straight in these and doesn't belong there, a browser moves out of the table, and reads by rules of its own. */
const TABLE_PARTS = new Set(["table", "thead", "tbody", "tfoot", "tr", "colgroup"]);
/** Elements that end the search for an open paragraph. */
const SCOPES = new Set(["td", "th", "table", "caption"]);

/**
 * Where an element starts that can't be left out on its own: it, or something
 * in it, makes a browser close an element that was open around it, such as a
 * paragraph, a table, a list item or a link. Without the block, that element
 * would stay open around what follows, perhaps with a style that hides it.
 */
export function unsafePlaces(document: HtmlDocument): ReadonlySet<number> {
  const places = new Set<number>();
  const open: { name: string; start: number; inParagraph: boolean; misplaced: boolean }[] = [];
  const counts = new Map<string, number>();
  /** The open elements up to this depth hold something that closes what is open around it. */
  let closing = 0;
  /** Whether a link was closed by the end of another element: a browser opens it again around what follows, in most places up to the next link, and here it counts to the end. */
  let reopens = false;
  for (const token of document.tokens) {
    if (token.kind === "open") {
      const parent = open.at(-1);
      const around = parent?.name ?? "";
      const belongs = BELONGS.get(token.name);
      const closes = belongs ? !belongs.has(around) : (HEADING.test(token.name) && HEADING.test(around)) || (NEVER_NESTED.includes(token.name) && !!counts.get(token.name)) || isFormInForm(token.name, counts);
      if (closes) closing = open.length;
      // A browser ignores, moves or closes such a tag, so what it holds isn't where it seems to be: none of that may go.
      const misplaced = !!parent?.misplaced || (belongs ? !belongs.has(around) : TABLE_PARTS.has(around)) || isFormInForm(token.name, counts);
      if (misplaced || closes || reopens || parent?.inParagraph || (!belongs && NO_TABLE_INSIDE.has(around)) || NEVER_NESTED.some((name) => counts.get(name))) places.add(token.start);
      if (VOID_ELEMENTS.has(token.name)) continue;
      open.push({ name: token.name, start: token.start, inParagraph: token.name === "p" || (!SCOPES.has(token.name) && !!parent?.inParagraph), misplaced });
      counts.set(token.name, (counts.get(token.name) ?? 0) + 1);
    } else if (token.kind === "close" && counts.get(token.name)) {
      for (;;) {
        const closed = open.pop()!;
        counts.set(closed.name, counts.get(closed.name)! - 1);
        if (open.length < closing) {
          places.add(closed.start);
          closing = open.length;
        }
        if (closed.name === token.name) break;
        if (NEVER_NESTED.includes(closed.name)) reopens = true;
      }
    }
  }
  return places;
}

/** Whether a range holds only whole elements, with at most spaces between them. */
function isWholeElements(document: HtmlDocument, starts: ReadonlyMap<number, number>, range: Range): boolean {
  const first = starts.get(range.start);
  if (first === undefined) return false;
  const open: string[] = [];
  let elements = 0;
  for (let i = first; i < document.tokens.length; i++) {
    const token = document.tokens[i]!;
    if (token.start >= range.end) break;
    if (token.end > range.end) return false;
    if (token.kind === "open" && !VOID_ELEMENTS.has(token.name)) open.push(token.name);
    else if (token.kind === "close") {
      if (open.pop() !== token.name) return false;
      if (!open.length) elements++;
    } else if (!open.length && !/^\s*$/.test(document.source.slice(token.start, token.end))) return false;
  }
  return !open.length && elements > 0;
}

/** Where each element starts that stands straight in a range of whole elements. */
function topElements(document: HtmlDocument, starts: ReadonlyMap<number, number>, range: Range): number[] {
  const found: number[] = [];
  let depth = 0;
  for (let i = starts.get(range.start)!; i < document.tokens.length; i++) {
    const token = document.tokens[i]!;
    if (token.start >= range.end) break;
    if (token.kind === "open") {
      if (!depth) found.push(token.start);
      if (!VOID_ELEMENTS.has(token.name)) depth++;
    } else if (token.kind === "close") depth--;
  }
  return found;
}

/**
 * The body without the removed blocks, and with the rewriter's note. Both
 * parts lose the same blocks. Then the copy is read again: it must hold
 * exactly the blocks that were kept, unchanged and in order, and nothing else
 * may differ from the original. `verify` can refuse the blocks found, for a
 * caller that planned the removal earlier. Throws a LayoutError when any of it isn't so.
 */
export function rewriteParts(rewriter: Rewriter, parts: RewriteParts, removed: readonly number[], verify: (blocks: readonly RewriteBlock[]) => boolean = () => true): RewriteParts {
  const document = parseHtml(parts.html);
  const blocks = findChecked(rewriter, document, parts.text);
  if (!verify(blocks)) throw new LayoutError("planned-blocks");
  const gone = new Set(removed);
  if (!removed.length || removed.some((i) => !blocks[i]) || gone.size >= blocks.length) throw new LayoutError("removed-blocks");
  if (parts.text !== undefined && blocks.some((b) => b.text) && removed.some((i) => !blocks[i]!.text)) throw new LayoutError("text-block-missing");
  const note = rewriter.note(gone.size);
  if (!/^[\w ,.'-]+$/.test(note)) throw new LayoutError("note");

  const bodyEnd = document.tokens.filter((t) => t.kind === "close" && t.name === "body").at(-1)?.start;
  if (bodyEnd === undefined || blocks.some((b) => b.html.end > bodyEnd)) throw new LayoutError("html-body-end");
  const noteHtml = `<div style="color:#777777;font-family:Arial,sans-serif;font-size:12px;line-height:16px;padding:16px;text-align:center">${note}</div>`;
  const html = without(parts.html, blocks, gone, "html", { at: bodyEnd, text: noteHtml });

  let text: string | undefined;
  let noteText = "";
  if (parts.text !== undefined) {
    const newline = parts.text.includes("\r\n") ? "\r\n" : "\n";
    noteText = `${parts.text.endsWith("\n") ? "" : newline}${newline}${note}${newline}`;
    text = without(parts.text, blocks, gone, "text", { at: parts.text.length, text: noteText });
  }
  const copy: RewriteParts = { html, ...(text === undefined ? {} : { text }) };
  checkCopy(rewriter, parts, document, blocks, gone, copy, noteHtml, noteText);
  return copy;
}

/** A part without the removed blocks' ranges, and with one insertion. */
function without(source: string, blocks: readonly RewriteBlock[], gone: ReadonlySet<number>, part: "html" | "text", insertion: { at: number; text: string }): string {
  const kept: string[] = [];
  let from = 0;
  blocks.forEach((block, i) => {
    const range = block[part];
    if (!gone.has(i) || !range) return;
    kept.push(source.slice(from, range.start));
    from = range.end;
  });
  kept.push(source.slice(from, insertion.at), insertion.text, source.slice(insertion.at));
  return kept.join("");
}

/**
 * Whether two runs of tokens read the same: the same tags and comments with
 * the same text between them. Joining their source isn't enough, because a
 * loose "<" can start a tag with what follows once a block between is gone.
 */
function isSameContent(aSource: string, a: readonly HtmlToken[], bSource: string, b: readonly HtmlToken[]): boolean {
  const read = (source: string, tokens: readonly HtmlToken[]) => {
    const runs: { kind: HtmlToken["kind"]; source: string }[] = [];
    for (const token of tokens) {
      const slice = source.slice(token.start, token.end);
      const last = runs.at(-1);
      if (token.kind === "text" && last?.kind === "text") last.source += slice;
      else runs.push({ kind: token.kind, source: slice });
    }
    return runs;
  };
  const [x, y] = [read(aSource, a), read(bSource, b)];
  return x.length === y.length && x.every((run, i) => run.kind === y[i]!.kind && run.source === y[i]!.source);
}

/** Reads the copy afresh and compares it with the original, token by token and line by line. */
function checkCopy(
  rewriter: Rewriter,
  original: RewriteParts,
  document: HtmlDocument,
  blocks: readonly RewriteBlock[],
  gone: ReadonlySet<number>,
  copy: RewriteParts,
  noteHtml: string,
  noteText: string,
): void {
  const copied = parseHtml(copy.html);
  const removedRanges = blocks.flatMap((b, i) => (gone.has(i) ? [b.html] : []));
  // The original's tokens outside the removed blocks, and the copy's outside the note, must be the same content.
  let range = 0;
  const outside: HtmlToken[] = [];
  for (const token of document.tokens) {
    while (removedRanges[range] && token.start >= removedRanges[range]!.end) range++;
    const current = removedRanges[range];
    if (!current || token.start < current.start) outside.push(token);
  }
  const noteAt = copy.html.lastIndexOf(noteHtml);
  const actual = copied.tokens.filter((t) => t.start < noteAt || t.end > noteAt + noteHtml.length);
  if (noteAt < 0 || !isSameContent(original.html, outside, copy.html, actual)) throw new LayoutError("html-content-changed");
  if (rewriter.templateOf(copied) !== rewriter.templateOf(document)) throw new LayoutError("copy-template");

  if (original.text !== undefined) {
    const textRanges = blocks.flatMap((b, i) => (gone.has(i) && b.text ? [b.text] : []));
    let at = 0;
    const lines: string[] = [];
    for (const line of original.text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (!textRanges.some((r) => at >= r.start && at < r.end)) lines.push(line);
      at += line.length;
    }
    if (copy.text !== lines.join("") + noteText) throw new LayoutError("text-content-changed");
  }

  const kept = blocks.filter((_, i) => !gone.has(i));
  const again = findChecked(rewriter, copied, copy.text, kept.map((b) => original.html.slice(b.html.start, b.html.end)));
  const sourceOf = (of: RewriteParts, part: "html" | "text", block: RewriteBlock) => (of[part] ?? "").slice(block[part]?.start, block[part]?.end ?? 0);
  // The blank line before the note can count to the last block; the text as a whole was compared above.
  const isSame = (a: RewriteBlock, b: RewriteBlock) => a.item === b.item && sourceOf(original, "html", a) === sourceOf(copy, "html", b) && sourceOf(original, "text", a).trimEnd() === sourceOf(copy, "text", b).trimEnd();
  if (again.length !== kept.length || kept.some((b, i) => !isSame(b, again[i]!))) {
    throw new LayoutError("copy-blocks");
  }
}
