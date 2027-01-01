import type { RewriteParts } from "@sifter/core";

/**
 * Reads an email's raw MIME for a rewrite, and builds the copy (spec: Rewrite
 * rules, steps 2 and 5). The raw bytes are kept as a string with one
 * character per byte, so every part Sifter doesn't change stays exactly as it
 * was sent.
 */

/** The raw email isn't one a rewrite can handle; `reason` never holds its content. */
export class MimeError extends Error {
  constructor(readonly reason: string) {
    super(`The email's MIME structure can't be rewritten: ${reason}.`);
    this.name = "MimeError";
  }
}

interface Header {
  name: string;
  value: string;
  start: number;
  /** After its line ending. */
  end: number;
}

interface Leaf {
  type: string;
  headers: Header[];
  parameters: Map<string, string>;
  /** The whole part, headers included, and its body. */
  start: number;
  bodyStart: number;
  end: number;
}

interface Structure {
  headers: Header[];
  html: Leaf;
  text?: Leaf;
  others: Leaf[];
}

const MAX_DEPTH = 8;

/** The one HTML part and, when there is one, the plain-text part, decoded; throws a MimeError for any other body. */
export function readMimeParts(raw: Uint8Array): RewriteParts {
  const source = Buffer.from(raw).toString("latin1");
  const { html, text } = readStructure(source);
  return { html: decodeLeaf(source, html), ...(text ? { text: decodeLeaf(source, text) } : {}) };
}

/**
 * The raw copy: the original with these parts in place of its own. Its
 * headers stay as they are, except those that vouch for the original's body,
 * which go, its Message-ID, and the mark that Sifter made it. Read again, it
 * must hold the new parts and every other part unchanged.
 */
export function buildMimeCopy(raw: Uint8Array, parts: RewriteParts, messageId: string): Buffer {
  if (!/^<[A-Za-z0-9.-]+@[A-Za-z0-9.-]+>$/.test(messageId)) throw new Error("A copy's Message-ID must be one plain ID.");
  const source = Buffer.from(raw).toString("latin1");
  const original = readStructure(source);
  if ((original.text === undefined) !== (parts.text === undefined)) throw new MimeError("parts-differ");
  const edits = [{ start: 0, end: 0, text: `Message-ID: ${messageId}\r\nX-Sifter-Kind: rewritten\r\n` }];
  for (const header of original.headers) {
    if (/^(?:dkim-signature|authentication-results|received-spf|message-id|x-sifter-.*|arc-.*)$/i.test(header.name)) edits.push({ start: header.start, end: header.end, text: "" });
  }
  edits.push(...editsFor(original.html, parts.html));
  if (original.text) edits.push(...editsFor(original.text, parts.text!));
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  const pieces: string[] = [];
  let from = 0;
  for (const edit of edits) {
    pieces.push(source.slice(from, edit.start), edit.text);
    from = edit.end;
  }
  const copy = pieces.join("") + source.slice(from);

  const made = readStructure(copy);
  const slices = (s: string, leaves: readonly Leaf[]) => leaves.map((l) => s.slice(l.start, l.end));
  const same =
    decodeLeaf(copy, made.html) === parts.html &&
    (made.text ? decodeLeaf(copy, made.text) : undefined) === parts.text &&
    JSON.stringify(slices(copy, made.others)) === JSON.stringify(slices(source, original.others));
  if (!same) throw new MimeError("copy-differs");
  return Buffer.from(copy, "latin1");
}

/** The edits that give a part new content: UTF-8 in base64, which can hold no boundary. */
function editsFor(leaf: Leaf, content: string): { start: number; end: number; text: string }[] {
  const removed = leaf.headers.filter((h) => /^content-(?:type|transfer-encoding|length|md5)$/i.test(h.name));
  const flow = ["format", "delsp"].flatMap((name) => (/^[a-z]+$/i.test(leaf.parameters.get(name) ?? "") ? [`; ${name}=${leaf.parameters.get(name)}`] : []));
  const encoded = Buffer.from(content, "utf8").toString("base64").replace(/.{76}(?=.)/g, "$&\r\n");
  return [
    ...removed.map((h) => ({ start: h.start, end: h.end, text: "" })),
    { start: leaf.bodyStart, end: leaf.end, text: "" },
    // Last of the headers, before the blank line that ends them.
    { start: leaf.headers.at(-1)?.end ?? leaf.start, end: leaf.headers.at(-1)?.end ?? leaf.start, text: `Content-Type: ${leaf.type}; charset="UTF-8"${flow.join("")}\r\nContent-Transfer-Encoding: base64\r\n` },
    { start: leaf.end, end: leaf.end, text: `${encoded}\r\n` },
  ];
}

function readStructure(source: string): Structure {
  const html: Leaf[] = [];
  const text: Leaf[] = [];
  const others: Leaf[] = [];

  function read(start: number, end: number, depth: number, parent: string): Header[] {
    if (depth > MAX_DEPTH) throw new MimeError("too-deep");
    const { headers, bodyStart } = readHeaders(source, start, end);
    const only = (name: string) => {
      const found = headers.filter((h) => h.name.toLowerCase() === name);
      if (found.length > 1) throw new MimeError("repeated-header");
      return found[0]?.value;
    };
    const { type, parameters } = readContentType(only("content-type") ?? "text/plain");
    if (type.startsWith("multipart/")) {
      // Any other kind (signed, encrypted, a report) means something that a rewrite would break.
      if (!/^multipart\/(?:mixed|alternative|related)$/.test(type) || (parent === "multipart/alternative" && type !== "multipart/related")) throw new MimeError("multipart-kind");
      for (const part of splitParts(source, bodyStart, end, parameters.get("boundary"))) read(part.start, part.end, depth + 1, type);
      return headers;
    }
    const leaf: Leaf = { type, headers, parameters, start, bodyStart, end };
    const disposition = only("content-disposition")?.trim() ?? "";
    only("content-transfer-encoding");
    const isFile = /^attachment\b/i.test(disposition) || /\bfilename\b/i.test(disposition) || parameters.has("name");
    if (!isFile && type === "text/html") html.push(leaf);
    else if (!isFile && type === "text/plain") text.push(leaf);
    else {
      // Another version of the body, such as AMP, would still show what the copy leaves out.
      if (parent === "multipart/alternative" || type === "text/x-amp-html" || type === "message/partial") throw new MimeError("other-body");
      others.push(leaf);
    }
    return headers;
  }

  const headers = read(0, source.length, 0, "");
  if (html.length !== 1) throw new MimeError(html.length ? "two-html-parts" : "no-html-part");
  if (text.length > 1) throw new MimeError("two-text-parts");
  return { headers, html: html[0]!, ...(text[0] ? { text: text[0] } : {}), others };
}

/** A part's header fields, each with its folded lines, and where its body starts. */
function readHeaders(source: string, start: number, end: number): { headers: Header[]; bodyStart: number } {
  const headers: Header[] = [];
  let at = start;
  while (at < end) {
    const newline = source.indexOf("\n", at);
    const lineEnd = newline < 0 || newline >= end ? end : newline + 1;
    const line = source.slice(at, lineEnd).replace(/\r?\n$/, "");
    if (!line) return { headers, bodyStart: lineEnd };
    // Some readers end the headers at a line of spaces, others fold it into the field above.
    if (!line.trim()) throw new MimeError("header-line");
    const last = headers.at(-1);
    if (/^[ \t]/.test(line) && last) {
      last.value += ` ${line.trim()}`;
      last.end = lineEnd;
    } else {
      const colon = line.indexOf(":");
      if (!/^[!-9;-~]+$/.test(line.slice(0, Math.max(colon, 0)).trimEnd())) throw new MimeError("header-line");
      headers.push({ name: line.slice(0, colon).trimEnd(), value: line.slice(colon + 1).trim(), start: at, end: lineEnd });
    }
    at = lineEnd;
  }
  throw new MimeError("no-body");
}

/** A Content-Type's type and parameters. One split over several parameters (RFC 2231) isn't read. */
function readContentType(value: string): { type: string; parameters: Map<string, string> } {
  const type = /^\s*([\w.+-]+\/[\w.+-]+)\s*(?=;|$)/.exec(value);
  if (!type) throw new MimeError("content-type");
  const parameters = new Map<string, string>();
  const parameter = /\s*;\s*(?:([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s";]+))\s*)?/y;
  let at = type[0].length;
  while (at < value.length) {
    parameter.lastIndex = at;
    const found = parameter.exec(value);
    if (!found || (found[1] && parameters.has(found[1].toLowerCase()))) throw new MimeError("content-type");
    if (found[1]) parameters.set(found[1].toLowerCase(), found[2]?.replace(/\\(.)/g, "$1") ?? found[3]!);
    at = parameter.lastIndex;
  }
  return { type: type[1]!.toLowerCase(), parameters };
}

/** The parts between a multipart's boundary lines; what comes before the first and after the last is nobody's to read. */
function splitParts(source: string, start: number, end: number, boundary: string | undefined): { start: number; end: number }[] {
  if (!boundary) throw new MimeError("boundary");
  const parts: { start: number; end: number }[] = [];
  let open: number | undefined;
  let at = start;
  while (at < end) {
    const newline = source.indexOf("\n", at);
    const lineEnd = newline < 0 || newline >= end ? end : newline + 1;
    if (source.startsWith(`--${boundary}`, at)) {
      const rest = source.slice(at + 2 + boundary.length, lineEnd).trimEnd();
      if (rest === "" || rest === "--") {
        if (open !== undefined) {
          // The line ending before a boundary belongs to the boundary.
          const before = source.slice(Math.max(open, at - 2), at);
          parts.push({ start: open, end: at - (before.endsWith("\r\n") ? 2 : before.endsWith("\n") ? 1 : 0) });
        }
        if (rest === "--") {
          if (!parts.length) throw new MimeError("boundary");
          return parts;
        }
        open = lineEnd;
      }
    }
    at = lineEnd;
  }
  throw new MimeError("boundary");
}

/** A part's content as text. Anything that can't be decoded exactly is refused. */
function decodeLeaf(source: string, leaf: Leaf): string {
  const body = source.slice(leaf.bodyStart, leaf.end);
  const encoding = (leaf.headers.find((h) => h.name.toLowerCase() === "content-transfer-encoding")?.value ?? "7bit").trim().toLowerCase();
  let bytes: Buffer;
  if (encoding === "base64") {
    const data = body.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+\/]*={0,2}$/.test(data) || data.length % 4) throw new MimeError("base64");
    bytes = Buffer.from(data, "base64");
  } else if (encoding === "quoted-printable") {
    const joined = body.replace(/(?<![ \t])[ \t]+(?=\r?\n|$)/g, "").replace(/=\r?\n/g, "").replace(/=$/, "");
    if (/=(?![0-9A-F]{2})/i.test(joined)) throw new MimeError("quoted-printable");
    bytes = Buffer.from(joined.replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1");
  } else if (/^(?:7bit|8bit|binary)$/.test(encoding)) bytes = Buffer.from(body, "latin1");
  else throw new MimeError("transfer-encoding");
  try {
    return new TextDecoder(leaf.parameters.get("charset") ?? "utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new MimeError("charset");
  }
}
