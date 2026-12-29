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
const GAP = String.raw`(?: (?:is|was|of))?[ :*|]{1,6}`;

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DAY = "(?:3[01]|[12]\\d|0?[1-9])";
const YEAR = "20\\d\\d";
const MONTH_NUMBER = "(?:1[0-2]|0?[1-9])";

/** Money: digits with cents, or whole money with a currency; never a percentage or part of a longer number. */
const MONEY = "(?:\\d{1,3}(?:,\\d{3})+|\\d{1,9})";
const VALUES: Record<NotifyDetail, string> = {
  amount: String.raw`((?:(?:US|CA|AU)?[$€£]|(?:USD|EUR|GBP|CAD|AUD)) ?${MONEY}(?:\.\d\d)?|${MONEY}(?:\.\d\d)?(?: ?(?:USD|EUR|GBP|CAD|AUD)\b)|${MONEY}\.\d\d)(?![\d%]|[.,]\d)`,
  date: String.raw`(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?,? )?(${MONTH} ${DAY},? ${YEAR}|${DAY} ${MONTH},? ${YEAR}|${MONTH_NUMBER}/${DAY}/${YEAR}|${DAY}/${MONTH_NUMBER}/${YEAR}|${YEAR}-(?:1[0-2]|0[1-9])-(?:3[01]|[12]\d|0[1-9]))(?![\d/-])`,
};

/** The labels that name each value, the most exact first. */
const LABELS: Record<NotifyDetail, readonly string[]> = {
  amount: [
    "total amount(?: (?:charged|paid))?|total (?:charged|paid|payment)|amount (?:charged|paid)|(?:grand|order|payment) total",
    "(?:payment|transaction|withdrawal|deposit|transfer|refund) amount|amount due",
    "(?<!sub[- ])total|amount",
  ],
  date: ["(?:payment|paid|transaction) date|date (?:paid|of payment)|paid on", "(?:withdrawal|deposit|transfer|refund|order|invoice|processing|posting) date", "(?<!due )date"],
};

const PATTERNS = Object.fromEntries(
  Object.entries(LABELS).map(([detail, labels]) => [detail, labels.map((label) => new RegExp(String.raw`(?<![\p{L}\p{N}_])(?:${label})${GAP}${VALUES[detail as NotifyDetail]}`, "giu"))]),
) as Record<NotifyDetail, RegExp[]>;

/**
 * The amount or date in an email's text: the value after the most exact label
 * that has one. Undefined when there is none, or when that label has two
 * different values, rather than guess.
 */
export function findPaymentDetail(detail: NotifyDetail, text: string): string | undefined {
  // A value cut at the limit could read as a shorter one, so the last, perhaps partial, word is dropped.
  const start = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT).replace(/\S*$/, "") : text;
  const read = start.replace(/\s+/g, " ");
  for (const pattern of PATTERNS[detail]) {
    const found = new Set([...read.matchAll(pattern)].map((m) => m[1]!.replace(/([$€£]) /, "$1")));
    if (found.size) return found.size === 1 ? [...found][0] : undefined;
  }
  return undefined;
}
