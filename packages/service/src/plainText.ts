import { cutText } from "@sifter/app";

/** Control, line-break and invisible characters, those that turn the text's direction included; not the few format characters that show. */
const UNSEEN = /(?:(?![\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u{110bd}\u{110cd}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}])+/gu;

/** The text on one line: a soft hyphen goes, and any other character that shows nothing becomes a space. */
export const flatten = (text: string) => text.replace(/\u00ad/g, "").replace(UNSEEN, " ").replace(/\s+/g, " ");

/** The text cut to `max` characters, the last one a "…" when anything was cut. */
export const shorten = (text: string, max: number) => (text.length > max ? `${cutText(text, max - 1)}…` : text);

/** One line of untrusted or AI-written text, cut to `max`. */
export function clean(text: string, max = 120): string {
  return shorten(flatten(text).trim(), max);
}
