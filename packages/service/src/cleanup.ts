import { firstHeader, headersFromList, type Actions, type Criteria } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import { COMMAND_TAGS, findRepliedTo, MAX_ANSWER_WALK, SIFTER_ASKED_HEADER, SIFTER_CHANGE_HEADER, SIFTER_COMMAND_HEADER, SIFTER_KIND_HEADER, sentByOwner, type OwnerConfig } from "./commandIntake.js";

/** The label the command filter puts on command mail; the push watch must cover it, since commands skip the inbox (#32). */
export const COMMAND_LABEL = "_sift/commands";
/** The label on a command that failed for good, left where it is with Sifter's reply giving the reason. */
export const ERROR_LABEL = "_sift/error";

/** The one ordinary filter for the command addresses (spec: How you use it): label, mark read, skip the inbox. */
export function commandFilter(owner: OwnerConfig): { criteria: Criteria; actions: Actions } {
  const to = owner.addresses.flatMap((address) => {
    const lower = address.trim().toLowerCase();
    const at = lower.lastIndexOf("@");
    if (at <= 0 || at === lower.length - 1 || lower.indexOf("@") !== at) throw new Error(`Not an email address: ${address}`);
    return COMMAND_TAGS.map((tag) => `${lower.slice(0, at)}+${tag}${lower.slice(at)}`);
  });
  return { criteria: { to }, actions: { addLabels: [COMMAND_LABEL], skipInbox: true, markRead: true } };
}

/** Creates the command filter on first run; an identical one already there is used as it is. */
export async function ensureCommandFilter(mail: MailProvider, owner: OwnerConfig): Promise<string> {
  const { criteria, actions } = commandFilter(owner);
  return (await mail.createFilter(criteria, actions)).id;
}

/**
 * Step 8 after a change is applied: moves the change's commands and Sifter's
 * replies about it to Trash, message by message, so the newsletter they were
 * about stays where it is. Confirmations are kept (a confirmation sent without
 * a preview is already in Trash). Only messages you sent are touched, since
 * anyone can add Sifter's headers. The commands and questions that led to
 * the change (an answer to Sifter's question, and the command it asked
 * about, and so on back) go too. A reply that came too late to be used, and
 * Sifter's answer saying so, stay. Safe to repeat.
 */
export async function cleanUpAfterApply(mail: MailProvider, owner: OwnerConfig, threadId: string, changeId: string, commandId: string): Promise<void> {
  const thread = await mail.getThread(threadId, ["From", "Message-ID", "In-Reply-To", "References", SIFTER_COMMAND_HEADER, SIFTER_CHANGE_HEADER, SIFTER_KIND_HEADER, SIFTER_ASKED_HEADER]);
  const header = (m: (typeof thread)[number], name: string) => firstHeader(headersFromList(m.headers), name)?.trim();
  // A "not used" answer (kind not-pending) came after the change was applied and tells you a later reply was dropped; it and that reply stay.
  const replies = thread.filter(
    (m) => sentByOwner(m, owner) && header(m, SIFTER_CHANGE_HEADER) === changeId && header(m, SIFTER_COMMAND_HEADER) && header(m, SIFTER_KIND_HEADER) !== "not-pending",
  );
  const commands = new Set([changeId, commandId, ...replies.map((m) => header(m, SIFTER_COMMAND_HEADER)!)]);
  // Back from the change's own command: the question it answered, the command that question was about, and so on.
  const questions: string[] = [];
  let current = thread.find((m) => m.id === changeId);
  for (let hop = 0; current && hop < MAX_ANSWER_WALK; hop++) {
    // Found as intake finds it; only one of Sifter's own replies (sent by you, with its headers) that names a command you sent in this thread.
    const question = findRepliedTo(current, thread);
    if (!question || !sentByOwner(question, owner) || !header(question, SIFTER_COMMAND_HEADER)) break;
    const askedId = header(question, SIFTER_ASKED_HEADER);
    const asked = askedId ? thread.find((m) => m.id === askedId && sentByOwner(m, owner) && !header(m, SIFTER_COMMAND_HEADER)) : undefined;
    if (!asked || commands.has(asked.id)) break;
    questions.push(question.id);
    commands.add(asked.id);
    current = asked;
  }
  const ids = [
    // The confirmation, and the record of an undo, stay.
    ...replies.filter((m) => !["applied", "undone"].includes(header(m, SIFTER_KIND_HEADER) ?? "")).map((m) => m.id),
    ...questions,
    ...thread.filter((m) => commands.has(m.id) && sentByOwner(m, owner) && !header(m, SIFTER_COMMAND_HEADER)).map((m) => m.id),
  ].filter((id) => !thread.find((m) => m.id === id)?.labelIds.includes("TRASH"));
  if (ids.length) await mail.trash(ids);
}
