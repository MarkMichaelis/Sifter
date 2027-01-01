/**
 * Minimal, dependency-free parsing of RFC 5322 message headers.
 *
 * Sifter only needs headers (never bodies) to identify senders and choose
 * filter criteria, so this module works on a raw header block or on a
 * name/value list such as the Gmail API returns.
 */

/** Header values keyed by lower-cased header name, in the order they appeared. */
export type HeaderMap = ReadonlyMap<string, readonly string[]>;

export interface MailAddress {
  /** Lower-cased address, for example `news@example.com`. */
  address: string;
  /** Decoded display name, if any. */
  name?: string;
}

/** Parses a raw header block (everything before the first blank line). */
export function parseHeaderBlock(raw: string): HeaderMap {
  const headerPart = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const unfolded = headerPart.replace(/\r?\n[ \t]+/g, " ");
  const entries: Array<[string, string]> = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    entries.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return headersFromList(entries.map(([name, value]) => ({ name, value })));
}

/** Builds a header map from a name/value list such as Gmail's `payload.headers`. */
export function headersFromList(list: ReadonlyArray<{ name: string; value: string }>): HeaderMap {
  const map = new Map<string, string[]>();
  for (const { name, value } of list) {
    const key = name.toLowerCase();
    const values = map.get(key) ?? [];
    values.push(value);
    map.set(key, values);
  }
  return map;
}

export function firstHeader(headers: HeaderMap, name: string): string | undefined {
  return headers.get(name.toLowerCase())?.[0];
}

export function allHeaders(headers: HeaderMap, name: string): readonly string[] {
  return headers.get(name.toLowerCase()) ?? [];
}

/** Charset labels in common use that the WHATWG list, which TextDecoder follows, doesn't have. */
const CHARSET_ALIASES: Readonly<Record<string, string>> = { cp932: "shift_jis", cp936: "gbk", cp949: "euc-kr", cp950: "big5" };

/** The standard name of a charset, such as "euc-kr" for "ks_c_5601-1987", or undefined when Sifter can't decode it. */
export function charsetName(label: string): string | undefined {
  const lower = label.trim().toLowerCase();
  const known = CHARSET_ALIASES[lower] ?? lower.replace(/^(?:cp|windows)-?(125\d)$/, "windows-$1").replace(/^latin-(\d)$/, "latin$1");
  try {
    return new TextDecoder(known).encoding;
  } catch {
    return undefined;
  }
}

/**
 * Whether a charset can be read reliably: Sifter can decode it, and it is not
 * UTF-16, whose byte order clients guess. Every other charset that can be
 * decoded here reads plain ASCII bytes as ASCII (ISO-2022-JP outside its
 * escape sequences, which the decoder follows). UTF-7, EBCDIC and ISO-2022-KR
 * can't be decoded here.
 */
export function asciiCharset(label: string): boolean {
  const name = charsetName(label);
  return name !== undefined && !name.startsWith("utf-16");
}

/** Decodes RFC 2047 encoded words such as `=?utf-8?Q?Journal=20of=20Business?=`. */
export function decodeEncodedWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[QqBb]\?[^?]*\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_match, charsetWithLanguage: string, encoding: string, text: string) => {
      // RFC 2231 allows a language tag after the charset: utf-8*en.
      const charset = charsetWithLanguage.split("*")[0] ?? "utf-8";
      try {
        const bytes =
          encoding.toUpperCase() === "B"
            ? Buffer.from(text, "base64")
            : Buffer.from(
                text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) =>
                  String.fromCharCode(parseInt(hex, 16)),
                ),
                "latin1",
              );
        return new TextDecoder(charsetName(charset) ?? charset).decode(bytes);
      } catch {
        return text;
      }
    });
}

const ADDRESS = /^[A-Za-z0-9._%+&=!#$'*\/?^`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/**
 * Parses every address in an address-list header value such as
 * `A <a@x.com>, "B, Jr." <b@y.com>, c@z.com`.
 *
 * The structure is parsed before anything is decoded, so an encoded display
 * name can never supply the address. Decoded names have control characters
 * removed.
 */
export function parseAddressList(value: string | undefined): MailAddress[] {
  if (!value) return [];
  return splitAddressList(value)
    .map(parseSingleAddress)
    .filter((a): a is MailAddress => a !== undefined);
}

/** Parses a single-address header value such as `"Name" <a@b.com>`; for a list, returns the first address. */
export function parseAddress(value: string | undefined): MailAddress | undefined {
  return parseAddressList(value)[0];
}

/** Returns the domain of an address, lower-cased. */
export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * Extracts the List-ID from a header value: the identifier inside `<...>`, or
 * the whole value when it has no brackets and is a single token.
 */
export function parseListId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const bracketed = /<([^<>]+)>/.exec(value)?.[1];
  const id = (bracketed ?? value).trim().toLowerCase();
  return id.length > 0 && !/\s/.test(id) ? id : undefined;
}

/** Splits an address list on commas that are outside quotes, angle brackets and comments. */
function splitAddressList(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let angle = 0;
  let comment = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? "";
    if (ch === "\\" && (inQuotes || comment > 0)) {
      current += ch + (value[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === '"' && angle === 0 && comment === 0) inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === "<") angle++;
      else if (ch === ">" && angle > 0) angle--;
      else if (ch === "(" && angle === 0) comment++;
      else if (ch === ")" && comment > 0) comment--;
      else if (ch === "," && angle === 0 && comment === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

function parseSingleAddress(raw: string): MailAddress | undefined {
  const withoutComments = stripComments(raw).trim();
  // The address is the last angle-address; everything before it is the display name.
  const angleMatches = [...withoutComments.matchAll(/<\s*([^<>\s]+)\s*>/g)];
  const last = angleMatches[angleMatches.length - 1];
  if (last) {
    const address = (last[1] ?? "").toLowerCase();
    if (!ADDRESS.test(address)) return undefined;
    const name = cleanName(withoutComments.slice(0, last.index));
    return name ? { address, name } : { address };
  }
  const bare = withoutComments.toLowerCase();
  return ADDRESS.test(bare) ? { address: bare } : undefined;
}

function stripComments(value: string): string {
  let result = "";
  let depth = 0;
  let inQuotes = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? "";
    // An escaped quote or parenthesis is text, so it opens and closes nothing.
    if (ch === "\\" && (inQuotes || depth > 0)) {
      if (depth === 0) result += ch + (value[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === '"' && depth === 0) inQuotes = !inQuotes;
    if (!inQuotes && ch === "(") depth++;
    if (depth === 0) result += ch;
    if (!inQuotes && ch === ")" && depth > 0) depth--;
  }
  return result;
}

function cleanName(phrase: string): string {
  const unquoted = phrase.trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/g, "$1");
  return decodeEncodedWords(unquoted)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
