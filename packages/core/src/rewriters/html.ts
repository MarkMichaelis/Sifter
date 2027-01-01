/**
 * Reads an email's HTML into tokens that keep their place in the source, so a
 * rewriter can name an exact range to leave out (spec: Rewrite rules). It
 * reads comments, tags, attributes and raw-text elements as a browser does,
 * and refuses HTML it can't place for certain (an unclosed comment or tag,
 * say) instead of guessing. Every step moves forward, so its time grows with
 * the length of the HTML, which the sender writes.
 */
export interface HtmlToken {
  kind: "open" | "close" | "text" | "comment";
  /** Where the token is in the source: `[start, end)`. */
  start: number;
  end: number;
  /** Tags: the lower-case name. */
  name: string;
  /** Opening tags: each attribute as written, character references included; the first of two with one name counts. */
  attributes: ReadonlyMap<string, string>;
}

export interface HtmlDocument {
  source: string;
  tokens: readonly HtmlToken[];
}

/** A rewriter or the shared code couldn't be sure of an email's layout. `check` names what failed and never holds the email's text. */
export class LayoutError extends Error {
  constructor(readonly check: string) {
    super(`Layout check failed: ${check}.`);
    this.name = "LayoutError";
  }
}

const NONE: ReadonlyMap<string, string> = new Map();
/** Elements whose content is text up to their own closing tag. */
const RAW_TEXT = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes"]);
/** Elements that change how what follows is read, which this reader doesn't follow. */
const UNREADABLE = new Set(["plaintext", "svg", "math", "template", "frameset", "select", "noscript"]);
/** Elements that never have a closing tag. */
export const VOID_ELEMENTS: ReadonlySet<string> = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

// HTML's own spaces; "\s" would also match ones that a browser reads as part of a name.
const TAG_NAME = /[^\t\n\f\r \/>]+/y;
const BEFORE_ATTRIBUTE = /[\t\n\f\r \/]*/y;
const ATTRIBUTE_NAME = /=?[^\t\n\f\r \/>=]*/y;
const EQUALS = /[\t\n\f\r ]*=[\t\n\f\r ]*/y;
const BARE_VALUE = /[^\t\n\f\r >]+/y;

function match(pattern: RegExp, source: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(source)?.[0];
}

/** Reads the tag whose name starts at `at`; returns its name, its attributes and the index after its ">". */
function readTag(source: string, at: number): { name: string; attributes: Map<string, string>; end: number } {
  const name = match(TAG_NAME, source, at)!;
  at += name.length;
  const attributes = new Map<string, string>();
  for (;;) {
    at += match(BEFORE_ATTRIBUTE, source, at)!.length;
    if (at >= source.length) throw new LayoutError("html-unclosed-tag");
    if (source[at] === ">") return { name: name.toLowerCase(), attributes, end: at + 1 };
    const attribute = match(ATTRIBUTE_NAME, source, at)!;
    at += attribute.length;
    let value = "";
    const equals = match(EQUALS, source, at);
    if (equals !== undefined) {
      at += equals.length;
      const quote = source[at];
      if (quote === '"' || quote === "'") {
        const closing = source.indexOf(quote, at + 1);
        if (closing < 0) throw new LayoutError("html-unclosed-tag");
        value = source.slice(at + 1, closing);
        at = closing + 1;
      } else {
        value = match(BARE_VALUE, source, at) ?? "";
        at += value.length;
      }
    }
    const key = attribute.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, value);
  }
}

/** Where a comment that starts at `start` ends, as in a browser. */
function commentEnd(source: string, start: number): number {
  const opened = start + 4;
  if (source[opened] === ">") return opened + 1;
  if (source.startsWith("->", opened)) return opened + 2;
  const closing = /--!?>/g;
  closing.lastIndex = opened;
  const found = closing.exec(source);
  if (!found) throw new LayoutError("html-unclosed-comment");
  return found.index + found[0].length;
}

/** Reads HTML into tokens; throws a LayoutError for HTML it can't place for certain. */
export function parseHtml(source: string): HtmlDocument {
  const tokens: HtmlToken[] = [];
  const add = (kind: HtmlToken["kind"], start: number, end: number, name = "", attributes = NONE) => {
    if (end > start) tokens.push({ kind, start, end, name, attributes });
  };
  const markup = /<(?:!--|[!?]|\/?[a-z]|\/)/gi;
  let at = 0;
  for (;;) {
    markup.lastIndex = at;
    const next = markup.exec(source);
    if (!next) break;
    const start = next.index;
    add("text", at, start);
    if (next[0] === "<!--") {
      at = commentEnd(source, start);
      add("comment", start, at);
      continue;
    }
    if (!/[a-z]$/i.test(next[0])) {
      // A doctype, or a "<!", "<?" or "</" that starts no tag: a browser drops it up to the next ">".
      const closing = source.indexOf(">", start);
      if (closing < 0) throw new LayoutError("html-unclosed-tag");
      at = closing + 1;
      add("comment", start, at);
      continue;
    }
    const closes = next[0][1] === "/";
    const tag = readTag(source, start + (closes ? 2 : 1));
    at = tag.end;
    if (UNREADABLE.has(tag.name)) throw new LayoutError("html-unreadable-element");
    add(closes ? "close" : "open", start, at, tag.name, closes ? NONE : tag.attributes);
    if (!closes && RAW_TEXT.has(tag.name)) {
      const closing = new RegExp(`</${tag.name}(?=[\\t\\n\\f\\r />])`, "gi");
      closing.lastIndex = at;
      const end = closing.exec(source)?.index;
      if (end === undefined) throw new LayoutError("html-unclosed-element");
      // A comment in a script can hide the script's closing tag from a browser.
      if (tag.name === "script" && source.slice(at, end).includes("<!--")) throw new LayoutError("html-unreadable-element");
      add("text", at, end);
      at = end;
    }
  }
  add("text", at, source.length);
  return { source, tokens };
}

/**
 * The index of the token that closes the element opened at token `open`.
 * Every element inside it must be closed inside it, in order, so the run is a
 * whole element however it is read; anything else is a LayoutError.
 */
export function elementEnd(document: HtmlDocument, open: number): number {
  const expected: string[] = [];
  for (let i = open; i < document.tokens.length; i++) {
    const token = document.tokens[i]!;
    if (token.kind === "open") {
      if (!VOID_ELEMENTS.has(token.name)) expected.push(token.name);
    } else if (token.kind === "close") {
      if (expected.pop() !== token.name) break;
    }
    if (!expected.length) return i;
  }
  throw new LayoutError("html-unbalanced-block");
}

/** An attribute's value with its character references decoded, as far as an address needs: "&" written as a reference. */
export function addressOf(token: HtmlToken, attribute: string): string | undefined {
  return token.attributes.get(attribute)?.replace(/&(?:amp(?:;|(?![a-z0-9=]))|#0*38(?:;|(?!\d))|#x0*26(?:;|(?![0-9a-f])))/gi, "&").trim();
}
