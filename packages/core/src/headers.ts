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

/** Decodes RFC 2047 encoded words such as `=?utf-8?Q?Journal=20of=20Business?=`. */
export function decodeEncodedWords(value: string): string {
  return value
    .replace(/(=\?[^?]+\?[QqBb]\?[^?]*\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_match, charset: string, encoding: string, text: string) => {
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
        return new TextDecoder(charset.toLowerCase()).decode(bytes);
      } catch {
        return text;
      }
    });
}

const ANGLE_ADDRESS = /^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/;
const BARE_ADDRESS = /([A-Za-z0-9._%+&=-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/;

/** Parses a single address header value such as `"Name" <a@b.com>`. */
export function parseAddress(value: string | undefined): MailAddress | undefined {
  if (!value) return undefined;
  const decoded = decodeEncodedWords(value).trim();
  const angle = ANGLE_ADDRESS.exec(decoded);
  if (angle) {
    const name = unquote(angle[1] ?? "");
    const address = (angle[2] ?? "").toLowerCase();
    return name ? { address, name } : { address };
  }
  const bare = BARE_ADDRESS.exec(decoded);
  return bare?.[1] ? { address: bare[1].toLowerCase() } : undefined;
}

/** Returns the domain of an address, lower-cased. */
export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/** Extracts the identifier inside `<...>` from a List-ID header value. */
export function parseListId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const inner = /<([^<>]+)>/.exec(value)?.[1] ?? value;
  const id = inner.trim().toLowerCase();
  return id.length > 0 ? id : undefined;
}

function unquote(name: string): string {
  return name.trim().replace(/^"(.*)"$/, "$1").trim();
}
