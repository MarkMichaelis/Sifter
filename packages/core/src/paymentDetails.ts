import type { NotifyDetail } from "./rules.js";

/**
 * Finding a payment's amount and date in an email's text, by fixed rules and
 * never the AI (decision 93). Each value counts only right after a label that
 * names it, and only the value itself is returned, in one of the few forms
 * below, so nothing else the sender wrote can reach the notification.
 */

/** Only the start of a long body is read, so a huge email can't slow the account's mail. */
const MAX_TEXT = 20_000;

/** What may stand between a label and its value: "is", punctuation and layout. */
const GAP = String.raw`(?: (?:is|was|of))?[ \n:*|]{1,6}`;

/** A word that changes what the label on the next line names, when a line break splits them ("Your next\npayment date", "your next payment\ndate"). */
const SPLIT = String.raw`\b(?:min(?:imum)?|max(?:imum)?|next|prev(?:ious)?|last|past|future|est(?:imated)?|approx(?:imate)?|sched(?:uled)?|upcoming|statement|stmt|exp(?:iration|iry)?|due|sub|tax|shipping|discount|fees?|savings|remaining|outstanding|original|(?:min|max|est|approx|sched|stmt|exp|prev)\.|sub-)(?: [\p{L}\p{N}'\u2019-]+)?\n`;

/**
 * What may stand before a label: a new line, punctuation, a number, or a word that doesn't change what it names.
 * Any other word does ("tax total", "min. total", "next payment date", "due-date"), so the label isn't read.
 */
const BEFORE = String.raw`(?<=^|(?:[\n:;,|*(]| [-\u2013\u2014]) ?|\d\.? |(?<![\p{L}\p{N}-])(?:your|the|this|our|an?|and|for|with|you|is|was|were|been) )(?<!${SPLIT})`;

/** What may follow a value, so nothing a phone hides can cut one short. */
const END = String.raw`(?=$|[ \n.,;:!?)|*])`;

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DAY = "(?:3[01]|[12]\\d|0?[1-9])";
const YEAR = "20\\d\\d";
const MONTH_NUMBER = "(?:1[0-2]|0?[1-9])";

/** Money: digits with cents, or whole money with a currency; never a percentage or part of a longer number ("$1 234.50"). */
const MONEY = "(?:\\d{1,3}(?:,\\d{3})+|\\d{1,9})";
const VALUES: Record<NotifyDetail, string> = {
  amount: String.raw`((?:(?:US|CA|AU)?[$€£]|(?:USD|EUR|GBP|CAD|AUD)) ?${MONEY}(?:\.\d\d)?|${MONEY}(?:\.\d\d)?(?: ?(?:USD|EUR|GBP|CAD|AUD)\b)|${MONEY}\.\d\d)(?![\d%]|[.,]\d)(?!(?<!\.\d\d) \d{2,3}(?!\d))${END}`,
  date: String.raw`(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?,? )?(${MONTH} ${DAY},? ${YEAR}|${DAY} ${MONTH},? ${YEAR}|${MONTH_NUMBER}/${DAY}/${YEAR}|${DAY}/${MONTH_NUMBER}/${YEAR}|${YEAR}-(?:1[0-2]|0[1-9])-(?:3[01]|[12]\d|0[1-9]))(?![\d/-])${END}`,
};

/** The labels that name each value, the most exact first. */
const LABELS: Record<NotifyDetail, readonly string[]> = {
  amount: [
    "total amount(?: (?:charged|paid|due))?|total (?:charged|paid|payment|due)|amount (?:charged|paid)|(?:grand|order|payment) total",
    "total",
    "(?:payment|transaction|withdrawal|deposit|transfer|refund) amount|amount due",
    "amount",
  ],
  date: ["(?:payment|paid|transaction) date|date (?:paid|of payment)|paid on", "(?:withdrawal|deposit|transfer|refund|order|invoice|processing|posting) date", "date"],
};

const PATTERNS = Object.fromEntries(
  Object.entries(LABELS).map(([detail, labels]) => [detail, labels.map((label) => new RegExp(String.raw`${BEFORE}(?:${label})${GAP}${VALUES[detail as NotifyDetail]}`, "giu"))]),
) as Record<NotifyDetail, RegExp[]>;

/** Another value right after one, with only layout between: a row of values, whose labels stand elsewhere. */
const ANOTHER_VALUE = new RegExp(String.raw`^[ \n:*|\u2013\u2014-]+(?:${VALUES.amount}|${VALUES.date})`, "iu");
/** Longer than any value with the layout before it. */
const VALUE_WINDOW = 80;

/**
 * The amount or date in an email's text: the value after the most exact label
 * that has one. Undefined when there is none, or when that label has two
 * different values, or its value starts a row of values, rather than guess.
 */
export function findPaymentDetail(detail: NotifyDetail, text: string): string | undefined {
  // A value cut at the limit could read as a shorter one, so the last, perhaps partial, word is dropped.
  let end = text.length;
  if (end > MAX_TEXT) for (end = MAX_TEXT; end > 0 && !/\s/.test(text[end - 1]!); ) end--;
  // Compatibility forms folded and invisible characters dropped, so only plain letters and digits come back; line breaks kept, since they end a label's words.
  const read = text.slice(0, end).normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, (space) => (space.includes("\n") ? "\n" : " "));
  for (const pattern of PATTERNS[detail]) {
    const matches = [...read.matchAll(pattern)];
    if (matches.some((m) => ANOTHER_VALUE.test(read.slice(m.index + m[0].length, m.index + m[0].length + VALUE_WINDOW)))) return undefined;
    const found = [...new Set(matches.map((m) => m[1]!.replace(/([$€£]) /, "$1")))];
    if (found.length) return detail === "amount" ? sameAmount(found) : found.length === 1 ? found[0] : undefined;
  }
  return undefined;
}

/** The one amount these all write, with its currency when any has it; undefined when they differ. */
function sameAmount(found: readonly string[]): string | undefined {
  const currency = (value: string) => value.replace(/[\d., ]/g, "").toUpperCase();
  const numbers = new Set(found.map((value) => Number(value.replace(/[^\d.]/g, ""))));
  const currencies = new Set(found.map(currency).filter(Boolean));
  return numbers.size === 1 && currencies.size <= 1 ? (found.find(currency) ?? found[0]) : undefined;
}
