import { asciiCharset, charsetName, decodeEncodedWords } from "@sifter/core";

/**
 * The forms an address can hide in. The sender of an email writes every byte
 * of it, and mail clients decode, drop and join those bytes in different
 * ways, so an address is looked for in every reading a client might make.
 * These readings only ever refuse something, so reading too much is safe and
 * reading too little isn't. Each takes time in proportion to the text.
 */

/** An RFC 2047 encoded-word: charset, encoding, data. */
const ENCODED_WORD = /=\?([^?]*)\?([bq])\?([^?]*)\?=/gi;
/** Two or more encoded-words with nothing but space between them. */
const ENCODED_RUN = /(?:=\?[^?]*\?[bq]\?[^?]*\?=\s*){2,}/gi;

/** The charset of an encoded-word, without the language tag RFC 2231 allows after it. */
function wordCharset(label: string): string {
  return label.split("*")[0]!;
}

/** Whether a header value has an encoded-word in a charset that can't be read reliably, such as UTF-7, UTF-16 or ISO-2022-KR. */
export function hasUnreadableWord(value: string): boolean {
  return [...value.matchAll(ENCODED_WORD)].some((m) => !asciiCharset(wordCharset(m[1]!)));
}

/** The value, and with its %XX escapes decoded: whole UTF-8 runs, and ASCII escapes one by one. */
export function percentForms(value: string): string[] {
  return [value, percentDecoded(value), asciiDecoded(value)];
}

/**
 * Every reading of a header value: %XX escapes and RFC 2047 encoded-words
 * decoded, in either order, the words properly and byte for byte, and also
 * with adjacent words joined (a split base64 quantum).
 */
export function headerForms(value: string): string[] {
  const first = percentForms(value);
  const words = [...first, ...first.map(joinedEncodedWords)].flatMap((v) => [encodedWordsDecoded(v), looseEncodedWords(v)]);
  return [...new Set([...first, ...words.flatMap(percentForms)])];
}

/**
 * The value in compatibility form and lower case: as it is (an address can
 * hold a "%"), with the %XX escapes dropped, and also without its comments.
 */
export function foldedForms(value: string): string[] {
  const written = value.normalize("NFKC").toLowerCase();
  const folded = written.replace(/%[0-9a-f]{2}/g, "");
  return [written, folded, withoutComments(folded.replace(/\\[()\\]/g, ""))];
}

/** A value without its balanced (comments), nested ones included. */
function withoutComments(value: string): string {
  if (!value.includes("(")) return value;
  const kept: string[] = [];
  const open: number[] = [];
  for (const c of value) {
    if (c === ")" && open.length) {
      kept.length = open.pop()!;
      continue;
    }
    if (c === "(") open.push(kept.length);
    kept.push(c);
  }
  return kept.join("");
}

/**
 * Decodes only the ASCII %XX escapes, one by one, so an invalid byte beside
 * them (which a lenient client may drop or replace) can't keep `%2B` hidden.
 */
function asciiDecoded(value: string): string {
  return value.replace(/%([0-7][0-9a-f])/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Decodes %XX escapes, leaving any run that isn't valid UTF-8 as it is. */
function percentDecoded(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** RFC 2047 encoded-words decoded, or the value as it is if they can't be. */
function encodedWordsDecoded(value: string): string {
  try {
    return decodeEncodedWords(value);
  } catch {
    return value;
  }
}

/** Encoded-words decoded byte for byte (latin1), whatever charset they name, for charsets the real decoder doesn't know. */
function looseEncodedWords(value: string): string {
  return value.replace(ENCODED_WORD, (_m, _charset: string, encoding: string, data: string) => wordBytes(encoding, data).toString("latin1"));
}

/**
 * Each stretch of adjacent encoded-words in one charset joined into one word,
 * as some decoders read them. Their data is joined before it is decoded, so a
 * base64 group split over two words is read whole; a word in another charset
 * only ends the stretch.
 */
function joinedEncodedWords(value: string): string {
  return value.replace(ENCODED_RUN, (run) => {
    const stretches: { charset: string; data: { encoding: string; text: string }[] }[] = [];
    for (const [, label, encodingAsWritten, text] of run.matchAll(ENCODED_WORD)) {
      const charset = wordCharset(label!);
      const encoding = encodingAsWritten!.toLowerCase();
      let stretch = stretches.at(-1);
      if (!stretch || !sameCharset(stretch.charset, charset)) stretches.push((stretch = { charset, data: [] }));
      const last = stretch.data.at(-1);
      if (last?.encoding === encoding) last.text += text!;
      else stretch.data.push({ encoding, text: text! });
    }
    return stretches
      .map(({ charset, data }) => `=?${charset}?b?${Buffer.concat(data.map((d) => wordBytes(d.encoding, d.text))).toString("base64")}?=`)
      .join("");
  });
}

function sameCharset(a: string, b: string): boolean {
  return (charsetName(a) ?? a.toLowerCase()) === (charsetName(b) ?? b.toLowerCase());
}

/** The bytes of an encoded-word's data. Base64 goes on after padding, which joined words can have in the middle. */
function wordBytes(encoding: string, data: string): Buffer {
  if (encoding.toLowerCase() === "b") return Buffer.concat(data.split(/=+/).map((group) => Buffer.from(group, "base64")));
  return Buffer.from(
    data.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_e, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    "latin1",
  );
}
