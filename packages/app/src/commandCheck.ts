import type { RuleInput } from "./types.js";

/** Quoted words that name an action or an answer rather than something to match. */
const NOT_CONTENT = new Set(["read", "unread", "archive", "star", "starred", "trash", "delete", "spam", "important", "not important", "inbox", "confirm", "apply", "yes"]);

/** The words of a text: lower case, with everything but letters and digits as spaces. */
function wordsOf(text: string): string[] {
  return text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

/**
 * The words the owner put in quotes that the rule uses nowhere, each once
 * (#205): the AI left out a condition, or a label. Its own name for the rule
 * doesn't count, unless the name is exactly the quoted words.
 */
export function unusedQuotes(rule: RuleInput, commandWords: readonly string[]): string[] {
  const used = [...stringsIn(rule.criteria), ...stringsIn(rule.actions), rule.group ?? ""].map((v) => new Set(wordsOf(v)));
  const name = wordsOf(rule.name).join(" ");
  const unused = new Map<string, string>();
  for (const [, quote = ""] of commandWords.flatMap((text) => [...text.matchAll(/["\u201c\u201d]([^"\u201c\u201d\n]{1,200})["\u201c\u201d]/g)])) {
    const words = wordsOf(quote);
    const key = words.join(" ");
    if (!words.length || NOT_CONTENT.has(key) || key === name || unused.has(key)) continue;
    if (!used.some((value) => words.every((w) => value.has(w)))) unused.set(key, quote.trim());
  }
  return [...unused.values()];
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringsIn);
}

/**
 * The recipients that only repeat one of the rule's senders, when the owner
 * doesn't write that address twice (#205): "move mail from a@b.example to
 * Trash" was read as mail from and to that address, which matches nothing.
 */
export function echoedRecipients(rule: RuleInput, commandWords: readonly string[]): string[] {
  const said = commandWords.join("\n").toLowerCase();
  const senders = new Set(rule.criteria.from?.map((f) => f.toLowerCase()));
  return (rule.criteria.to ?? []).filter((to) => senders.has(to.toLowerCase()) && said.split(to.toLowerCase()).length <= 2);
}
