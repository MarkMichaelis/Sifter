import {
  firstHeader,
  headersFromList,
  identifySender,
  parseAddress,
  parseListId,
  toGmailSearchQuery,
  type Criteria,
} from "@sifter/core";
import type { MailMessage, MailProvider } from "@sifter/gmail";
import type { CallerContext, Preview, PreviewRow } from "./types.js";

export const PREVIEW_ROWS = 20;
const SAMPLES = 3;

const PREVIEW_HEADERS = [
  "From",
  "To",
  "Cc",
  "Subject",
  "List-Id",
  "Delivered-To",
  "Sender",
  "Reply-To",
  "X-Original-From",
  "X-Original-Sender",
  "Authentication-Results",
];

/** Columns for criteria beyond those every row shows. */
const EXTRA_COLUMNS: Array<[keyof Criteria, string]> = [
  ["to", "to"],
  ["cc", "cc"],
  ["deliveredTo", "deliveredTo"],
  ["category", "category"],
  ["header", "header"],
];

export async function buildPreview(mail: MailProvider, ctx: CallerContext, criteria: Criteria): Promise<Preview> {
  const { ids, estimatedTotal } = await mail.search(criteria, { max: PREVIEW_ROWS });
  const headerNames = criteria.header ? [...PREVIEW_HEADERS, criteria.header.name] : PREVIEW_HEADERS;
  const messages = await Promise.all(ids.map((id) => mail.getMessage(id, { headers: headerNames })));
  const columns = EXTRA_COLUMNS.filter(([key]) => criteria[key] !== undefined).map(([, name]) => name);
  const rows = messages.map((m) => row(m, ctx, criteria, columns));
  return {
    total: Math.max(estimatedTotal, ids.length),
    samples: rows.slice(0, SAMPLES).map((r) => r.subject),
    rows,
    columns,
    query: toGmailSearchQuery(criteria),
  };
}

function row(message: MailMessage, ctx: CallerContext, criteria: Criteria, columns: string[]): PreviewRow {
  const headers = headersFromList(message.headers);
  const identity = identifySender(headers, { addresses: ctx.ownerAddresses });
  const from = parseAddress(firstHeader(headers, "From"))?.address ?? "";
  const sender = identity.address ?? from;
  const subject = firstHeader(headers, "Subject") ?? "";
  const result: PreviewRow = {
    date: new Date(message.internalDate).toISOString(),
    sender,
    to: firstHeader(headers, "To") ?? "",
    subject,
    location: message.labelIds.includes("INBOX") ? "inbox" : "archived",
    unread: message.labelIds.includes("UNREAD"),
    values: {},
  };
  if (from && from.toLowerCase() !== sender.toLowerCase()) result.from = from;
  const listId = parseListId(firstHeader(headers, "List-Id"));
  if (listId) result.listId = listId;
  const words = [criteria.hasWords, criteria.subjectWords].filter((w): w is string => !!w);
  if (words.length) {
    const snippet = snippetAround(`${subject} ${message.snippet}`, words);
    if (snippet) result.snippet = snippet;
  }
  for (const column of columns) {
    if (column === "category") {
      result.values[column] = message.labelIds.find((l) => l.startsWith("CATEGORY_"))?.slice(9).toLowerCase() ?? "";
    } else if (column === "header" && criteria.header) {
      result.values[column] = firstHeader(headers, criteria.header.name) ?? "";
    } else {
      const name = { to: "To", cc: "Cc", deliveredTo: "Delivered-To" }[column] ?? column;
      result.values[column] = firstHeader(headers, name) ?? "";
    }
  }
  return result;
}

/** A few words on each side of the first matched term, with the term wrapped in **. */
export function snippetAround(text: string, terms: string[], wordsEachSide = 6): string | undefined {
  const lower = text.toLowerCase();
  for (const term of terms.flatMap((t) => t.replace(/["()]/g, " ").split(/\s+|\bOR\b/).filter((w) => w.length > 1 && w !== "OR"))) {
    const at = lower.indexOf(term.toLowerCase());
    if (at < 0) continue;
    const before = text.slice(0, at).split(/\s+/).filter(Boolean).slice(-wordsEachSide).join(" ");
    const after = text.slice(at + term.length).split(/\s+/).filter(Boolean).slice(0, wordsEachSide).join(" ");
    const match = text.slice(at, at + term.length);
    return `${before ? `…${before} ` : ""}**${match}**${after ? ` ${after}…` : ""}`;
  }
  return undefined;
}
