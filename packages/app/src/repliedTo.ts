import { Criteria, headersFromList, matchesHeaders, type Enforcement } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import { messageIdOf } from "./notify.js";
import { getIfExists } from "./preview.js";

/** The headers matchesHeaders reads, besides a rule's own header. */
const MATCHED_HEADERS = ["From", "To", "Cc", "Delivered-To", "List-Id", "Subject", "Message-ID"];
/** How much later than its own date an email without a usable Message-ID may have arrived. */
const LATE_MS = 60_000;

/**
 * The conditions the replied-to email doesn't meet, when the rule doesn't
 * match it (#204); undefined when it does, or the email is gone. The list is
 * empty when no one condition can be named. Matched as the rule itself is: by
 * headers for one Sifter enforces, else by Gmail's own search, limited to that
 * email, so newer mail can't push it off the page. The limit is its Message-ID,
 * not its time: Gmail searches by arrival, which for mail through a group can
 * be seconds after internalDate (#213).
 */
export async function missedConditions(mail: MailProvider, messageId: string, criteria: Criteria, enforcement: Enforcement): Promise<Array<keyof Criteria> | undefined> {
  const message = await getIfExists(mail, messageId, [...MATCHED_HEADERS, ...(criteria.header ? [criteria.header.name] : [])]);
  if (!message) return undefined;
  const headers = headersFromList(message.headers);
  const rfcMessageId = messageIdOf(headers);
  const only = rfcMessageId ? { rfcMessageId } : { receivedSince: message.internalDate - 1000, receivedBefore: message.internalDate + LATE_MS };
  const matches = async (c: Criteria): Promise<boolean> => {
    if (enforcement === "sifter") return matchesHeaders(c, headers);
    const { ids } = await mail.search(c, { ...only, includeSpamTrash: true });
    return ids.includes(messageId);
  };
  if (await matches(criteria)) return undefined;
  const missed: Array<keyof Criteria> = [];
  for (const key of Object.keys(criteria) as Array<keyof Criteria>) {
    if (criteria[key] === undefined) continue;
    if (key === "doesNotHave") {
      if (await matches({ hasWords: criteria.doesNotHave })) missed.push(key);
      continue;
    }
    // A condition that can't stand alone (no attachment, say) can't be checked alone.
    const alone = Criteria.safeParse({ [key]: criteria[key] });
    if (alone.success && !(await matches(alone.data))) missed.push(key);
  }
  return missed;
}

/** Quoted phrases joined by OR and nothing else, which mean the same outside the subject. */
const ONLY_PHRASES = /^\s*"[^"]+"(?:\s+(?:OR\s+)?"[^"]+")*\s*$/;

/**
 * Subject words as words to find anywhere in the email: as one exact phrase,
 * since loose words would match far more in a whole email than in a subject.
 * Undefined for a search that can't be moved as it is.
 */
export function asBodyWords(subjectWords: string): string | undefined {
  if (ONLY_PHRASES.test(subjectWords)) return subjectWords;
  if (/["()]|\b(?:OR|AND|AROUND)\b/.test(subjectWords)) return undefined;
  return /^[\p{L}\p{N}]+$/u.test(subjectWords) ? subjectWords : `"${subjectWords}"`;
}
