import { COMMAND_LABEL, firstHeader, headersFromList, type Actions, type Criteria } from "@sifter/core";
import { GmailApiError, type MailProvider } from "@sifter/gmail";
import { COMMAND_TAGS, composedHere, DELIVERY_HEADERS, findRepliedTo, MAX_ANSWER_WALK, readChoices, SIFTER_ASKED_HEADER, SIFTER_CHANGE_HEADER, SIFTER_CHOICES_HEADER, SIFTER_COMMAND_HEADER, SIFTER_KIND_HEADER, fromMailbox, type OwnerConfig } from "./commandIntake.js";
import { log } from "./server.js";

/** The label the command filter puts on command mail; the push watch must cover it, since commands skip the inbox (#32). */
export { COMMAND_LABEL };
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
  const thread = await mail.getThread(threadId, ["From", ...DELIVERY_HEADERS, "Message-ID", "In-Reply-To", "References", SIFTER_COMMAND_HEADER, SIFTER_CHANGE_HEADER, SIFTER_KIND_HEADER, SIFTER_ASKED_HEADER, SIFTER_CHOICES_HEADER]);
  const header = (m: (typeof thread)[number], name: string) => firstHeader(headersFromList(m.headers), name)?.trim();
  // A "not used" answer (kind too-late) came after the change was applied and tells you a later reply was dropped; it and that reply stay.
  // A question which of several rules to apply is about each of them (#216).
  const about = (m: (typeof thread)[number]) => header(m, SIFTER_CHANGE_HEADER) === changeId || !!readChoices(header(m, SIFTER_CHOICES_HEADER))?.some((c) => c.id === changeId);
  const replies = thread.filter(
    (m) => fromMailbox(m, owner) && about(m) && header(m, SIFTER_COMMAND_HEADER) && header(m, SIFTER_KIND_HEADER) !== "too-late",
  );
  const commands = new Set([changeId, commandId, ...replies.map((m) => header(m, SIFTER_COMMAND_HEADER)!)]);
  // Back from the change's own command: the question it answered, the command that question was about, and so on.
  const questions: string[] = [];
  let current = thread.find((m) => m.id === changeId);
  for (let hop = 0; current && hop < MAX_ANSWER_WALK; hop++) {
    // Found as intake finds it; only one of Sifter's own replies (sent by you, with its headers) that names a command you sent in this thread.
    const question = findRepliedTo(current, thread);
    if (!question || !fromMailbox(question, owner) || !header(question, SIFTER_COMMAND_HEADER)) break;
    const askedId = header(question, SIFTER_ASKED_HEADER);
    const asked = askedId ? thread.find((m) => m.id === askedId && composedHere(m) && !header(m, SIFTER_COMMAND_HEADER)) : undefined;
    if (!asked || commands.has(asked.id)) break;
    questions.push(question.id);
    commands.add(asked.id);
    current = asked;
  }
  const ids = [
    // The confirmation, and the record of an undo, stay.
    ...replies.filter((m) => !["applied", "undone"].includes(header(m, SIFTER_KIND_HEADER) ?? "")).map((m) => m.id),
    ...questions,
    ...thread.filter((m) => commands.has(m.id) && composedHere(m) && !header(m, SIFTER_COMMAND_HEADER)).map((m) => m.id),
  ].filter((id) => !thread.find((m) => m.id === id)?.labelIds.includes("TRASH"));
  if (ids.length) await mail.trash(ids);
}

/**
 * When you archive a conversation (decision 80): once no message of the
 * thread is left in the inbox (a message in Trash doesn't count), moves
 * Sifter's own replies in it to Trash, with every command they answer. The
 * email the commands were about, and anything else, stays where it is. Only
 * messages you sent count, since anyone can add Sifter's headers: a reply
 * is a message you sent with `X-Sifter-Command`, and a command is a message
 * you sent without it that such a reply names. A command not answered yet
 * stays, so intake still handles it. Safe to repeat. With `settledBefore`, a
 * conversation with a message received after that time is left alone. Returns
 * whether anything was moved.
 */
export async function cleanUpArchivedThread(mail: MailProvider, owner: OwnerConfig, threadId: string, settledBefore = Infinity): Promise<boolean> {
  let thread;
  try {
    thread = await mail.getThread(threadId, ["From", ...DELIVERY_HEADERS, SIFTER_COMMAND_HEADER]);
  } catch (error) {
    // The conversation was deleted for good: nothing left to clean up.
    if (error instanceof GmailApiError && error.status === 404) return false;
    throw error;
  }
  const live = thread.filter((m) => !m.labelIds.includes("TRASH"));
  if (live.some((m) => m.labelIds.includes("INBOX") || m.internalDate > settledBefore)) return false;
  const commandOf = (m: (typeof thread)[number]) => firstHeader(headersFromList(m.headers), SIFTER_COMMAND_HEADER)?.trim();
  const replies = thread.filter((m) => fromMailbox(m, owner) && commandOf(m));
  if (!replies.length) return false;
  const answered = new Set(replies.map(commandOf));
  const ids = live.filter((m) => (commandOf(m) ? fromMailbox(m, owner) : answered.has(m.id) && composedHere(m))).map((m) => m.id);
  if (!ids.length) return false;
  await mail.trash(ids);
  return true;
}

/** How far back the daily job looks for archived conversations whose clean-up was missed. */
const MISSED_DAYS = 30;
/** At most this many messages outside the inbox are looked at per run; one costs a message read, and each conversation a thread read. */
const MISSED_LIMIT = 200;
/** Sifter's own reply is out of the inbox for a moment after it is sent, so a conversation with mail this new waits for the next run. */
const SETTLE_MS = 60 * 60 * 1000;

/**
 * Cleans up archived conversations that `cleanUpArchivedThread` was never run
 * for, or failed for: a notification tries each only once (#262). Looks at
 * the command mail of the last 30 days that is neither in the inbox nor in
 * Trash, newest first. Best effort: a failure is logged, and the next daily
 * job tries again. Returns how many conversations had something to trash.
 */
export async function cleanUpMissedThreads(mail: MailProvider, owner: OwnerConfig, { now, deadline }: { now: () => number; deadline: number }): Promise<number> {
  const outOfTime = () => {
    if (now() < deadline) return false;
    log("WARNING", "The look for missed clean-ups ran out of time; the rest waits for the next daily job.", { account: mail.account });
    return true;
  };
  if (outOfTime()) return 0;
  const since = now() - MISSED_DAYS * 24 * 60 * 60 * 1000;
  const { ids } = await mail.search(commandFilter(owner).criteria, { max: MISSED_LIMIT, outsideInbox: true, receivedSince: since });
  if (ids.length >= MISSED_LIMIT) log("WARNING", "Many command messages are outside the inbox; only the newest were checked for a missed clean-up.", { account: mail.account, checked: ids.length });
  const seen = new Set<string>();
  let cleaned = 0;
  for (const id of ids) {
    if (outOfTime()) break;
    try {
      const { threadId } = await mail.getMessage(id, { headers: [] });
      if (seen.has(threadId)) continue;
      seen.add(threadId);
      if (await cleanUpArchivedThread(mail, owner, threadId, now() - SETTLE_MS)) cleaned++;
    } catch (error) {
      log("WARNING", "Couldn't clean up an archived conversation; the next daily job tries again.", { account: mail.account, messageId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return cleaned;
}
