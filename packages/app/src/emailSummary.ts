import { firstHeader, headersFromList, identifySender, mentionsThisSender, namesThisSender, suggestMatch, toGmailSearchQuery } from "@sifter/core";
import type { MessageHeader } from "@sifter/gmail";

/** An email a command is about, as the AI is told of it. Untrusted: someone else wrote it. */
export interface EmailSummary {
  from?: string;
  sender?: string;
  replyTo?: string;
  to?: string;
  subject?: string;
  listId?: string;
  suggestedMatch?: string;
}

/** With one of these words, a rule's subject words are the owner's own choice, not the AI's guess (#204). */
const NAMES_SUBJECT = /\b(?:subject|title|heading|headline)s?\b/i;

/** Whether the owner's words say where in an email to look. */
export const namesSubject = (words: string): boolean => NAMES_SUBJECT.test(words);

/** Summarises an email's headers; `senderWords` are the owner's own words, which may say "this sender". */
export function summariseEmail(list: readonly MessageHeader[], ownerAddresses: readonly string[], senderWords: readonly string[]): EmailSummary {
  const headers = headersFromList([...list]);
  const summary: EmailSummary = {};
  for (const [key, name] of [["from", "From"], ["sender", "Sender"], ["replyTo", "Reply-To"], ["to", "To"], ["subject", "Subject"]] as const) {
    const value = firstHeader(headers, name);
    if (value) summary[key] = value;
  }
  // The newsletter's own List-ID only: a group's own List-ID matches everything sent through it.
  const identity = identifySender(headers, { addresses: ownerAddresses });
  if (identity.listId) summary.listId = identity.listId;
  try {
    // Speaking of this sender and of more, the words alone decide: a suggestion would pull the AI to one of them (#208).
    const unclear = !identity.appearsFromOwner && mentionsThisSender(senderWords) && !namesThisSender(senderWords, identity);
    if (!unclear) summary.suggestedMatch = toGmailSearchQuery(suggestMatch(identity, { thisSender: namesThisSender(senderWords, identity) }).criteria);
  } catch {
    // No identifiable sender, or no safe match for it: the AI chooses from the headers alone.
  }
  return summary;
}
