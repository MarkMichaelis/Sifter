import {
  canonicalAddress,
  firstHeader,
  gmailSearchLink,
  headersFromList,
  identifySender,
  readPlanApproval,
  toGmailSearchQuery,
  withoutSignOff,
  type Actions,
  type Criteria,
  type Enforcement,
  type GroupMember,
} from "@sifter/core";
import { GmailApiError, type MailMessage, type MailProvider } from "@sifter/gmail";
import { AiOutputError, type AiClient, type RepliedToSummary } from "@sifter/ai";
import {
  ChangeConflictError,
  ChangeNotAppliedError,
  ChangeNotPendingError,
  FORWARDING_WAIT_MS,
  ForwardingWaitError,
  asInput,
  cutText,
  memberCriteria,
  namesSubject,
  OwnAddressError,
  ImportPlanOverError,
  UNMANAGED_LISTED,
  PlanError,
  previewedBy,
  summariseEmail,
  type App,
  type CallerContext,
  type Change,
  type ForwardingFilter,
  type ImportPlan,
  type ListedRewrite,
  type Rewrites,
  type MatchSegment,
  type PreviewRow,
  type StoredGroup,
  type StoredRule,
} from "@sifter/app";
import { cleanUpAfterApply, ERROR_LABEL } from "./cleanup.js";
import { isPermanent } from "./permanent.js";
import type { ReplyKind } from "./pushover.js";
import { answerRewrite, matchingRewrites, planRewriteOff, planRewriteRule, rewriteLine, undoRewrittenEmail, withCopyEvidence, type RewriteAnswer } from "./rewriteCommands.js";
import { log } from "./server.js";
import {
  DELIVERY_HEADERS,
  MAX_ANSWER_WALK,
  MAX_CHOICES,
  readCommand,
  SIFTER_ASKED_HEADER,
  SIFTER_CHANGE_HEADER,
  SIFTER_CHOICES_HEADER,
  SIFTER_COMMAND_HEADER,
  SIFTER_IMPORT_HEADER,
  SIFTER_KIND_HEADER,
  SIFTER_PREVIEW_HEADER,
  SIFTER_REWRITE_HEADER,
  fromMailbox,
  wordsForAddress,
  type AnswerTarget,
  type ChangeVersion,
  type Command,
  type OwnerConfig,
  type UnlistedSender,
} from "./commandIntake.js";

export interface EmailAdapterDeps {
  mail: MailProvider;
  ai: AiClient;
  app: App;
  owner: OwnerConfig;
  /** Rewrite rules (spec: Rewrite rules); without them, a command for one is refused. */
  rewrites?: Rewrites;
  /** Has the daily job make a new import plan with this ID; without it, no new plan can be asked for. */
  requestImportPlan?: (planId: string) => Promise<void>;
  /** Tells the owner by Pushover that Sifter replied, when the account has it (spec: Notifications). Never throws. */
  notify?: (kind: ReplyKind) => Promise<void>;
}

export type CommandOutcome =
  | { kind: "already-answered" }
  | { kind: "previewed" | "applied" | "undone" | "listed" | "rephrase" | "refused" | "asked" | "not-available" | "not-pending" | "waiting" | "too-late" | "failed" | "import-requested"; sentId: string };

/** A reply to Sifter's preview that just says yes. */
const YES = /^(yes|yep|yeah|ok|okay|sure|apply( it)?|confirm(ed)?|go ahead|do it)( please)?[.!]*$/i;

/** A reply to one of Sifter's messages about a change that just says undo. */
const UNDO = /^(please )?undo( it| that| this)?( please)?[.!]*$/i;

/** Undo is only by reply, so the change undone is the one the reply names, never one the AI picked. */
const UNDO_HOW = 'To undo a rule, reply "undo" to Sifter\'s confirmation of it. Nothing was changed.';

/**
 * The email command adapter: answers one command in its own thread, once.
 * A command answering Sifter's preview applies it ("yes") or revises it;
 * any other command is interpreted and previewed, or applied at once when it
 * says a standalone "confirm" in the owner's own words.
 */
export async function respondToCommand(deps: EmailAdapterDeps, ctx: CallerContext, received: Command): Promise<CommandOutcome> {
  const command = await withCopyEvidence(deps.rewrites, ctx, received);
  const answered = await alreadyAnswered(deps.mail, deps.owner, command);
  if (answered) {
    await finishAnswered(deps, command, answered);
    return { kind: "already-answered" };
  }

  const importId = command.repliedTo?.isSifterReply ? command.repliedTo.sifterImportId : undefined;
  if (importId) return answerImportPlan(deps, ctx, command, importId);

  const rewriteId = command.repliedTo?.isSifterReply ? command.repliedTo.sifterRewriteId : undefined;
  if (rewriteId) return answerWith(deps, command, () => answerRewrite(deps.rewrites, ctx, command, rewriteId, { yes: YES, undo: UNDO }));
  const undone = await undoRewrittenEmail(deps.rewrites, ctx, command, UNDO);
  if (undone) return replyWith(deps, command, undone);

  const choices = command.repliedTo?.isSifterReply ? command.repliedTo.sifterChoices : undefined;
  if (choices) return answerChoice(deps, ctx, command, choices);

  const changeId = command.repliedTo?.isSifterReply ? command.repliedTo.sifterChangeId : undefined;
  if (changeId) return answerPreview(deps, ctx, command, changeId);

  // An answer to Sifter's question, or a correction (a reply to your own earlier command, #216), is read with the
  // commands before it, about the email the first one was about.
  const isAnswer = !!command.repliedTo?.isSifterReply && command.repliedTo.sifterAskedId !== undefined;
  const isReplyToOther = !!command.repliedTo && !command.repliedTo.isSifterReply;
  const { earlier, cut } = isAnswer || isReplyToOther ? await earlierCommands(deps, command, { corrections: true }) : { earlier: [], cut: false };
  const isCorrection = isReplyToOther && earlier.length > 0;
  const about = earlier[0] ? await withCopyEvidence(deps.rewrites, ctx, earlier[0].command) : command;
  // Sifter's own reply is not an email the command is about.
  const aboutEmail = !cut && about.repliedTo && !about.repliedTo.isSifterReply ? about.repliedTo : undefined;
  // The email is gone, or the walk back to it stopped short: a rule for "this sender" would be a guess.
  const stoppedAt = about.repliedTo?.isSifterReply ? (about.repliedTo.sifterAskedId ?? about.repliedTo.sifterChangeId) : undefined;
  if (isCorrection && (cut || about.repliedToMissing || stoppedAt !== undefined)) return reply(deps, command, "refused", ORIGINAL_MISSING);
  // What plans the change: the answer or correction, with the first command's email as evidence and "new mail only" as the latest
  // command that speaks of it says ("do the inbox too" undoes it); it never skips the preview, since the request
  // is pieced together from several emails.
  const planned: Command = isAnswer || isCorrection
    ? (() => {
        const { repliedTo: _sifters, ...rest } = command;
        return {
          ...rest,
          ...(earlier.length ? (aboutEmail ? { repliedTo: aboutEmail } : {}) : command.repliedTo ? { repliedTo: command.repliedTo } : {}),
          options: { ...command.options, applyWithoutPreview: false, newMailOnly: newMailOnly(command, earlier) },
        };
      })()
    : command;

  // The whole request, which may say "this sender" (#208).
  const senderWords = [command.text, ...earlier.map((e) => e.command.text)];
  let interpretation;
  try {
    interpretation = await deps.ai.interpret({
      command: command.text,
      ...(aboutEmail ? { repliedTo: summarise(about, ctx, senderWords) } : {}),
      // The latest few only, so the prompt stays bounded; the first command still gives the email and options above.
      ...(earlier.length ? { earlier: shown(earlier) } : {}),
    });
  } catch (error) {
    if (error instanceof AiOutputError) return reply(deps, command, "rephrase", REPHRASE);
    throw error;
  }
  if (interpretation.intent === "unclear") {
    return reply(deps, command, "asked", clean(interpretation.question, 500));
  }
  if (interpretation.intent === "undo") return reply(deps, command, "not-available", UNDO_HOW);
  if (interpretation.intent === "list") return list(deps, ctx, planned, interpretation.group, interpretation.target);
  if (interpretation.intent === "change") {
    const found = await ruleNamed(deps, ctx, command, interpretation.target, "changed", "change");
    if ("outcome" in found) return found.outcome;
    return planRuleChange(deps, ctx, command, found.rule, { earlier, newMailOnly: planned.options.newMailOnly, ...(aboutEmail ? { aboutEmail, summary: summarise(about, ctx, senderWords) } : {}) });
  }
  if (interpretation.intent === "delete") return planDelete(deps, ctx, planned, interpretation.target);
  if (interpretation.intent === "rewrite") {
    const { rewriter } = interpretation;
    return answerWith(deps, command, () => planRewriteRule(deps.rewrites, ctx, command, rewriter));
  }
  if (interpretation.intent === "add_to_group") return planJoin(deps, ctx, planned, interpretation.group, interpretation.member, senderWords);
  if (interpretation.intent === "remove_from_group") return planLeave(deps, ctx, planned, interpretation.group, interpretation.member, senderWords);
  if (interpretation.intent !== "create" && interpretation.intent !== "revise") {
    return reply(deps, command, "not-available", notAvailable(interpretation.intent));
  }

  let change: Change;
  try {
    change = await deps.app.planRule(ctx, interpretation.rule, {
      changeId: command.messageId,
      ...(aboutEmail ? { messageId: aboutEmail.messageId } : {}),
      processInbox: !planned.options.newMailOnly,
      ownWords: await forwardingWords(deps.mail, interpretation.rule.actions, [command, ...earlier.map((e) => e.command)]),
      commandWords: senderWords,
      senderWords,
      subjectIsGuess: ![command.text, ...earlier.flatMap((e) => [e.command.text, e.question ?? ""])].some(namesSubject),
    });
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", refusal(error, ctx, planned));
    return failedToPlan(deps, command, error);
  }
  if (planned.options.applyWithoutPreview && change.rule.actions.forwardTo) {
    // Forwarded mail can't be called back, so a confirm never skips this preview (decision 81).
    return preview(deps, command, change, "A rule that forwards mail always waits for your yes, so nothing was applied yet.");
  }
  return confirmOrPreview(deps, ctx, planned.options.applyWithoutPreview, command, change);
}

/** Whether only new mail is meant: as the latest command that speaks of it says, so "do the inbox too" undoes an earlier "new mail only". */
function newMailOnly(command: Command, earlier: ReadonlyArray<{ command: Command }>): boolean {
  const said = [command, ...earlier.map((e) => e.command).reverse()].find((c) => c.options.newMailOnly || c.options.includeInbox);
  return said?.options.newMailOnly ?? false;
}

interface RuleChangeContext {
  /** The commands the latest one answers or corrects, oldest first. */
  earlier: ReadonlyArray<{ command: Command; question?: string }>;
  newMailOnly: boolean;
  /** The email the command is about, when it is about one other than Sifter's. */
  aboutEmail?: NonNullable<Command["repliedTo"]>;
  summary?: RepliedToSummary;
  /** The applied change whose confirmation the command answers; a question or refusal names it, so an answer finds the rule again. */
  confirmedId?: string;
}

/**
 * Plans a new version of a rule already applied (#222): the AI is shown the
 * rule as it is and gives the whole new one. Always previewed, old beside
 * new, whatever the command says about confirming.
 */
async function planRuleChange(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, rule: StoredRule, about: RuleChangeContext): Promise<CommandOutcome> {
  const { earlier, aboutEmail, summary, confirmedId } = about;
  let interpretation;
  try {
    interpretation = await deps.ai.interpret({ command: command.text, pendingRule: asInput(rule), ...(summary ? { repliedTo: summary } : {}), ...(earlier.length ? { earlier: shown(earlier) } : {}) });
  } catch (error) {
    if (error instanceof AiOutputError) return reply(deps, command, "rephrase", REPHRASE, confirmedId);
    throw error;
  }
  if (interpretation.intent === "unclear") return reply(deps, command, "asked", clean(interpretation.question, 500), confirmedId);
  if (interpretation.intent === "list") return list(deps, ctx, command, interpretation.group, interpretation.target);
  if (interpretation.intent !== "create" && interpretation.intent !== "revise") {
    const what = `Sifter read that as something other than a change of the rule "${clean(rule.name)}", so nothing was changed.`;
    return reply(deps, command, "not-available", `${what} To reverse the last change to it, reply just "undo" to its confirmation. To delete the rule or change a group, send that as a new email, not as a reply.`, confirmedId);
  }
  let change: Change;
  try {
    change = await deps.app.planRuleChange(ctx, rule.id, interpretation.rule, {
      changeId: command.messageId,
      ...(aboutEmail ? { messageId: aboutEmail.messageId } : {}),
      processInbox: !about.newMailOnly,
      ownWords: await forwardingWords(deps.mail, interpretation.rule.actions, [command, ...earlier.map((e) => e.command)]),
      senderWords: [command.text, ...earlier.map((e) => e.command.text)],
    });
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", clean(error.message, REFUSAL_CHARS), confirmedId);
    return failedToPlan(deps, command, error, confirmedId);
  }
  return preview(deps, command, change, command.options.applyWithoutPreview ? "A change to a rule always waits for your yes, so nothing was changed yet." : undefined);
}

/** The rule a change made or changed, by ID; undefined for a change that left none to speak of. */
const ruleIdOf = (change: Change): string | undefined => (change.kind === "rule" ? change.id : change.kind === "change" ? change.ruleId : undefined);

/** Sends an answer about a rewrite rule; a lasting failure is answered too, so it can't hold up later commands. */
async function answerWith(deps: EmailAdapterDeps, command: Command, answer: () => Promise<RewriteAnswer>): Promise<CommandOutcome> {
  let found: RewriteAnswer;
  try {
    found = await answer();
  } catch (error) {
    return failedToPlan(deps, command, error, undefined, "Sifter couldn't change this rewrite rule");
  }
  return replyWith(deps, command, found);
}

function replyWith(deps: EmailAdapterDeps, command: Command, { kind, text, rewriteId }: RewriteAnswer): Promise<CommandOutcome> {
  return reply(deps, command, kind, text, undefined, undefined, rewriteId ? { rewriteId } : {});
}

/** Applies a new rule at once on a standalone confirm, unless it isn't what the owner can have expected (#204, #205); otherwise previews it. */
function confirmOrPreview(deps: EmailAdapterDeps, ctx: CallerContext, confirmed: boolean, command: Command, change: Change): Promise<CommandOutcome> {
  if (!confirmed) return preview(deps, command, change);
  if (change.missesRepliedTo || change.movedFromSubject !== undefined) {
    return preview(deps, command, change, "The rule didn't match the email you replied to as Sifter first read it, so nothing was applied yet.");
  }
  if (change.reliesOnHeader) {
    return preview(deps, command, change, "Some headers are on nearly all mail, so a rule that matches little else waits for your yes. Nothing was applied yet.");
  }
  if (change.droppedTo || change.unusedWords) {
    return preview(deps, command, change, "Sifter may have misread your command, so nothing was applied yet.");
  }
  return applyAndConfirm(deps, ctx, command, change);
}

/**
 * Answers a revision that came after the change was taken by an apply. Sending the command again would make a second
 * rule, so it points to changing the applied one, or undo. While the apply is still running it may yet fail and leave the change pending, so it
 * isn't called applied: "yes" finishes it or shows the current preview.
 */
function tooLate(deps: EmailAdapterDeps, command: Command, change: Change, applied: string): Promise<CommandOutcome> {
  const text =
    change.status === "applying"
      ? 'That change was being applied when your reply was read, so your reply wasn\'t used. Reply "yes" to finish applying it and see the result, or reply just "undo" to reverse it. To change it afterwards, reply to the result with what to change.'
      : ruleIdOf(change) !== undefined
        ? `${applied} To change it now, reply with what to change, or reply just "undo" to reverse it.`
        : `${applied} Send a new command in a new email to change it, or reply just "undo" to reverse it.`;
  return reply(deps, command, "too-late", text, change.id);
}

async function answerPreview(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, changeId: string): Promise<CommandOutcome> {
  const change = await deps.app.getChange(ctx, changeId);
  if (UNDO.test(withoutSignOff(command.text))) return undoAndConfirm(deps, ctx, command, changeId, change);
  if (change?.status === "applied" && ruleIdOf(change) !== undefined && (!YES.test(withoutSignOff(command.text)) || command.repliedTo?.sifterAskedId !== undefined)) {
    // A reply to the confirmation changes the rule it is about, as that rule is now (#222). So does an answer to a question
    // about that, where "yes" answers the question and approves nothing.
    let rule: StoredRule | undefined;
    try {
      rule = await deps.app.getRule(ctx, ruleIdOf(change)!);
    } catch (error) {
      return failedToPlan(deps, command, error, change.id);
    }
    if (rule) {
      const { earlier } = command.repliedTo?.sifterAskedId !== undefined ? await earlierCommands(deps, command) : { earlier: [] };
      return planRuleChange(deps, ctx, command, rule, { earlier, newMailOnly: newMailOnly(command, earlier), confirmedId: change.id });
    }
  }
  if ((!change || change.status !== "pending") && !YES.test(withoutSignOff(command.text))) {
    // Nothing left to revise, but a list asked for in reply is still answered.
    const asked = await deps.ai.interpret({ command: command.text }).catch((error: unknown) => {
      if (error instanceof AiOutputError) return undefined;
      throw error;
    });
    if (asked?.intent === "list") return list(deps, ctx, command, asked.group, asked.target);
  }
  if (!change || change.status === "undoing" || change.status === "undone") return reply(deps, command, "not-pending", NO_LONGER_PENDING);
  if (YES.test(withoutSignOff(command.text))) {
    const shownVersion = command.repliedTo?.sifterPreviewVersion;
    if (shownVersion === change.version) {
      const newer = await newerForSameSender(deps, ctx, command, change);
      if (newer.length) return askWhich(deps, command, [change, ...newer], "You answered an older preview, and a newer one for the same sender is waiting too, so nothing was applied yet.");
    }
    return applyShown(deps, ctx, command, change, shownVersion);
  }
  if (change.kind === "delete" && change.status === "pending") {
    // A delete is only confirmed or left; anything to change goes in a new command.
    return reply(deps, command, "not-available", 'Reply "yes" to delete the rule, or send a new command for anything else. Nothing was changed.', change.id);
  }
  if (change.kind === "remove_member" && change.status === "pending") {
    // So is a removal.
    const what = `${clean(change.member!.value, 120)} out of "${clean(change.rule.group!, 80)}"`;
    return reply(deps, command, "not-available", `Reply "yes" to take ${what}, or send a new command for anything else. Nothing was changed.`, change.id);
  }
  if (change.status !== "pending") {
    // With the change ID, so "undo" in answer to it reaches the change.
    if (change.status === "applied" && ruleIdOf(change) !== undefined) {
      return reply(deps, command, "too-late", "That rule doesn't exist any more, so it can't be changed. To make it again, send a new command in a new email.", change.id);
    }
    return tooLate(deps, command, change, "That was already applied, so it can't be revised here.");
  }

  // An answer to Sifter's question about this change is read with the commands that led to it since the preview.
  const { earlier } = command.repliedTo?.sifterAskedId !== undefined ? await earlierCommands(deps, command) : { earlier: [] };
  let interpretation;
  try {
    interpretation = await deps.ai.interpret({ command: command.text, pendingRule: change.rule, ...(earlier.length ? { earlier: shown(earlier) } : {}) });
  } catch (error) {
    if (error instanceof AiOutputError) return reply(deps, command, "rephrase", REPHRASE, change.id);
    throw error;
  }
  if (interpretation.intent === "unclear") return reply(deps, command, "asked", clean(interpretation.question, 500), change.id);
  if (interpretation.intent === "undo") return reply(deps, command, "not-available", UNDO_HOW, change.id);
  if (interpretation.intent === "list") return list(deps, ctx, command, interpretation.group, interpretation.target, change.id);
  if (interpretation.intent === "delete" || interpretation.intent === "rewrite" || interpretation.intent === "add_to_group" || interpretation.intent === "remove_from_group") {
    return reply(deps, command, "not-available", "Send that as a new email, not as a reply to a preview. Nothing was changed.", change.id);
  }
  if (interpretation.intent !== "create" && interpretation.intent !== "revise") {
    return reply(deps, command, "not-available", notAvailable(interpretation.intent), change.id);
  }
  try {
    return preview(deps, command, await deps.app.revise(ctx, change.id, interpretation.rule, { ownWords: await forwardingWords(deps.mail, interpretation.rule.actions, [command, ...earlier.map((e) => e.command)]), senderWords: [command.text, ...earlier.map((e) => e.command.text)] }));
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", clean(error.message, REFUSAL_CHARS), change.id);
    if (error instanceof ChangeConflictError || error instanceof ChangeNotPendingError) {
      // An apply (or another revise) took the change meanwhile: answer from where it is now.
      const current = await deps.app.getChange(ctx, change.id);
      if (current?.status === "pending") return preview(deps, command, current, "The rule changed while your reply was read, so your reply wasn't used. Here is the current preview; reply again to change it.");
      if (current?.status === "applying" || current?.status === "applied") {
        return tooLate(deps, command, current, "That rule was applied while your reply was read, so your reply wasn't used.");
      }
      return reply(deps, command, "not-pending", "That preview is no longer pending. Send the command again for a new preview.");
    }
    return failedToPlan(deps, command, error, change.id);
  }
}

const NO_LONGER_PENDING = "That preview is no longer pending (it expired, or was stopped or undone). Send the command again for a new preview.";

/** Applies a change the owner approved, but only the version Sifter's email showed (undefined when it showed none). */
function applyShown(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, change: Change, shownVersion: number | undefined): Promise<CommandOutcome> {
  // Applying or applied already: finish or report it, never apply it twice.
  if (change.status !== "pending" || shownVersion === change.version) return applyAndConfirm(deps, ctx, command, change);
  const why =
    shownVersion === undefined
      ? "The message you answered wasn't a preview, so nothing was applied. Here is the preview to answer."
      : "The rule has changed since the preview you answered, so nothing was applied. Here is the current preview.";
  return preview(deps, command, change, why);
}

/** Still waits for the owner's yes: not one that had it and waits for a forwarding address (decision 82). */
function awaitsYes(change: Change | undefined): change is Change {
  return (change?.kind === "rule" || change?.kind === "change") && change.status === "pending" && change.waitingSince === undefined;
}

/**
 * The rules for the same sender that were previewed in this conversation after
 * the preview a "yes" answers, oldest first, and still wait for an answer
 * (#216): the owner may have meant one of those. Only Sifter's own replies count.
 */
async function newerForSameSender(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, change: Change): Promise<Change[]> {
  if (!awaitsYes(change)) return [];
  const thread = await deps.mail.getThread(command.threadId, ["From", ...DELIVERY_HEADERS, SIFTER_COMMAND_HEADER, SIFTER_CHANGE_HEADER, SIFTER_PREVIEW_HEADER]);
  const answered = thread.findIndex((m) => m.id === command.repliedTo?.messageId);
  const ids = new Set<string>();
  for (const m of thread.slice(answered + 1)) {
    const headers = headersFromList(m.headers);
    const id = firstHeader(headers, SIFTER_CHANGE_HEADER)?.trim();
    if (!id || id === change.id || !fromMailbox(m, deps.owner) || !firstHeader(headers, SIFTER_COMMAND_HEADER) || !firstHeader(headers, SIFTER_PREVIEW_HEADER)) continue;
    // Placed by its latest preview.
    ids.delete(id);
    ids.add(id);
  }
  const newer = (await Promise.all([...ids].map((id) => deps.app.getChange(ctx, id)))).filter(awaitsYes);
  return newer.filter((other) => sameSender(change, other)).slice(1 - MAX_CHOICES);
}

/** Whether two rules are for the same sender: they share an address, a domain or a List-ID, or they name it differently but were made from the same email. */
function sameSender(a: Change, b: Change): boolean {
  const senders = (c: Change) => (c.rule.criteria.from ?? []).map((f) => canonicalAddress(f).replace(/^@/, ""));
  const lists = (c: Change) => (c.rule.criteria.listId ?? []).map((l) => l.toLowerCase());
  const covers = (x: string, y: string) => x === y || (!x.includes("@") && (y.endsWith(`@${x}`) || y.endsWith(`.${x}`)));
  const [fromA, fromB, listsA, listsB] = [senders(a), senders(b), lists(a), lists(b)];
  if (fromA.some((x) => fromB.some((y) => covers(x, y) || covers(y, x))) || listsA.some((l) => listsB.includes(l))) return true;
  const comparable = (fromA.length > 0 && fromB.length > 0) || (listsA.length > 0 && listsB.length > 0);
  return !comparable && a.evidenceMessageId !== undefined && a.evidenceMessageId === b.evidenceMessageId;
}

/** Shows the waiting rules, numbered, and asks which one to apply. */
function askWhich(deps: EmailAdapterDeps, command: Command, changes: readonly Change[], why: string): Promise<CommandOutcome> {
  const line = (c: Change, i: number) => {
    const age = i === 0 ? "older" : i === changes.length - 1 ? "newest" : "newer";
    return `${i + 1}. (${age}) "${clean(c.rule.name)}": ${clean(toGmailSearchQuery(c.rule.criteria), 300)} → ${describeActions(c.rule.actions)}${c.rule.group ? ` (in the group "${clean(c.rule.group, 80)}")` : ""}${c.processInbox ? "" : " (new mail only)"}`;
  };
  const text = [
    why,
    "",
    "Which rule do you want?",
    "",
    ...changes.map(line),
    "",
    `Reply with its number only, such as "${changes.length}". Any other rule here stays waiting: to apply it too, reply "yes" to its preview afterwards. To apply none, don't reply. To change a rule, reply to its preview.`,
  ].join("\n");
  return reply(deps, command, "asked", text, undefined, undefined, { choices: changes.map(({ id, version }) => ({ id, version })) });
}

const CHOICE_FILLER = new Set(["yes", "ok", "okay", "apply", "rule", "number", "option", "the", "please"]);
const CHOICE_WORDS = new Map<string, number | "last">([
  ...["first", "older", "oldest", "one", "1st"].map((w) => [w, 1] as const),
  ...["second", "two", "2nd"].map((w) => [w, 2] as const),
  ...["third", "three", "3rd"].map((w) => [w, 3] as const),
  ...["fourth", "four", "4th"].map((w) => [w, 4] as const),
  ...["fifth", "five", "5th"].map((w) => [w, 5] as const),
  ...["newest", "latest", "last"].map((w) => [w, "last"] as const),
]);

/** The one rule an answer names, from 0; undefined when it says anything else, so nothing is applied on a guess. */
function readChoice(text: string, count: number): number | undefined {
  const words = withoutSignOff(text).toLowerCase().split(/[\s.!,#()"]+/).filter((w) => w && !CHOICE_FILLER.has(w));
  // "The second one": there, "one" isn't a number.
  if (words.length === 2 && words[1] === "one") words.pop();
  if (words.length !== 1) return undefined;
  const named = CHOICE_WORDS.get(words[0]!) ?? (/^\d$/.test(words[0]!) ? Number(words[0]) : undefined);
  const number = named === "last" ? count : named;
  return number !== undefined && number >= 1 && number <= count ? number - 1 : undefined;
}

/** Answers the reply to "Which rule do you want?" (#216), without the AI: it applies the rule named, at the version the question showed, or asks again. */
async function answerChoice(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, choices: readonly ChangeVersion[]): Promise<CommandOutcome> {
  const picked = readChoice(command.text, choices.length);
  if (picked !== undefined) {
    const { id, version } = choices[picked]!;
    const change = await deps.app.getChange(ctx, id);
    if (!change || change.status === "undoing" || change.status === "undone") return reply(deps, command, "not-pending", NO_LONGER_PENDING);
    if (change.rule.actions.forwardTo && awaitsYes(change)) {
      // Forwarding starts only on a "yes" to the rule's own preview, which says what it means (decisions 81 and 82).
      return preview(deps, command, change, 'A rule that forwards mail needs a "yes" to its own preview, so nothing was applied yet. Here it is.');
    }
    return applyShown(deps, ctx, command, change, version);
  }
  const waiting = (await Promise.all(choices.map((c) => deps.app.getChange(ctx, c.id)))).filter(awaitsYes);
  if (!waiting.length) return reply(deps, command, "not-pending", NO_LONGER_PENDING);
  if (waiting.length === 1) return preview(deps, command, waiting[0]!, "Only this rule is still waiting, and nothing was applied yet.");
  return askWhich(deps, command, waiting, "Your answer didn't name one of the rules by its number alone, so nothing was applied yet.");
}

function preview(deps: EmailAdapterDeps, command: Command, change: Change, note?: string): Promise<CommandOutcome> {
  const text = note ? `${note}\n\n${renderPreview(change)}` : renderPreview(change);
  return reply(deps, command, "previewed", text, change.id, change.version, { html: renderPreviewHtml(change, note) });
}

/** `finishing` finishes a change that waited for its forwarding address, without a new yes; while it still has to wait, that is thrown. */
async function applyAndConfirm(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, change: Change, options: { finishing?: boolean } = {}): Promise<CommandOutcome> {
  let applied: Change;
  try {
    applied = await deps.app.apply(ctx, change.id, change.version, options);
  } catch (error) {
    if (error instanceof ForwardingWaitError && !options.finishing) {
      // With the preview's version, so "yes" in answer to it checks again.
      return reply(deps, command, "waiting", renderWaiting(error, change), change.id, change.version);
    }
    // Errors meant for the person are answered, so a retry doesn't fail the same way forever.
    const lasting = error instanceof PlanError || isPermanent(error);
    const current = lasting ? await deps.app.getChange(ctx, change.id) : undefined;
    // No attempt holds it (its lease is cleared), yet it can't go back to pending (decision 26): the owner finishes or reverses it (decision 104).
    if (current?.status === "applying" && current.progress?.leaseUntil === 0) {
      if (error instanceof PlanError) {
        // What it was planned on has changed, so neither "yes" nor "undo" would get further.
        return failed(deps, command, error, (reason) => `Sifter couldn't finish this change: ${reason}\n\nPart of it may already be in place. Before you send the command again, send "list my rules" to see what is, and check your filters in Gmail's settings.`, change.id);
      }
      return failed(deps, command, error, (reason) => `Sifter couldn't finish this change: ${reason}\n\nPart of it may already be in place. Once the cause is fixed, reply "yes" to finish it, or "undo" to reverse it.`, change.id);
    }
    if (error instanceof PlanError) {
      // Another attempt holds the change: a retry finds out how that went.
      if (current?.status === "applying") throw error;
      return reply(deps, command, "refused", clean(error.message, REFUSAL_CHARS), change.id);
    }
    // Finishing answers no one: whoever changed it meanwhile was answered for that.
    if (options.finishing && movedOn(error)) throw error;
    if (error instanceof ChangeNotPendingError || error instanceof ChangeConflictError) {
      return reply(deps, command, "not-pending", "That change can't be applied any more (it expired or changed). Send the command again for a new preview.", change.id);
    }
    if (current?.status === "pending") {
      const left = current.progress?.createdFilterIds?.length ?? 0;
      const note = left ? `\n\n${left} Gmail filter${left === 1 ? "" : "s"} it made couldn't be removed and may still act on new mail. To stop that, delete ${left === 1 ? "it" : "them"} in Gmail's Settings, Filters and Blocked Addresses.` : "";
      return failed(deps, command, error, (reason) => `Sifter couldn't apply this change, so it isn't in place: ${reason}${note}`, change.id);
    }
    throw error;
  }
  const summary = renderApplied(applied, applied.kind === "delete" || addressLeft(applied) ? await forwardingLeft(deps, ctx, applied) : undefined);
  // Applied without a preview: the confirmation goes straight to Trash (spec step 6, decision 5).
  const outcome = await reply(deps, command, "applied", summary, change.id, undefined, { silent: isSilent(command) });
  // Step 8: the change's commands and Sifter's earlier replies go to Trash.
  await cleanUpAfterApply(deps.mail, deps.owner, command.threadId, change.id, command.messageId);
  return outcome;
}

/**
 * The daily check on the changes that wait for a forwarding address to confirm
 * (spec: Forwarding; decision 82): applies each whose address has, answering
 * the command that asked for it, and says so when the time ran out or the
 * address is gone from Gmail. One still waiting is left without a word.
 */
export async function finishWaiting(deps: EmailAdapterDeps, ctx: CallerContext): Promise<void> {
  const failures: unknown[] = [];
  for (const entry of await deps.app.listWaiting(ctx)) {
    try {
      await finishOne(deps, ctx, entry);
      await deps.app.doneWaiting(ctx, entry.id);
    } catch (error) {
      // Still waiting, or changed meanwhile: looked at again tomorrow. One failing doesn't hold up the others.
      if (!(error instanceof ForwardingWaitError || movedOn(error))) failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
}

/** The change was revised, stopped or taken by someone else since it was read. */
function movedOn(error: unknown): boolean {
  return error instanceof ChangeConflictError || error instanceof ChangeNotPendingError;
}

async function finishOne(deps: EmailAdapterDeps, ctx: CallerContext, { id, change, expired }: { id: string; change?: Change; expired: boolean }): Promise<void> {
  if (!change || change.status === "undoing" || change.status === "undone") return;
  // Revised since the yes: the new version waits for a yes of its own.
  if (change.status === "pending" && change.waitingSince === undefined) return;
  if (change.status === "applied" && (await wasConfirmed(deps, change))) return;
  // An email's change has its command's message ID.
  const read = await readCommand(deps.mail, deps.owner, id);
  if (read.kind !== "command") {
    log("WARNING", "A rule waiting for a forwarding address was dropped: its command is gone, or no longer from an address of the owner's.", { account: ctx.account, changeId: id, reason: read.reason });
    return;
  }
  // Said now rather than in answer to a "confirm", so never silent.
  const command: Command = { ...read.command, options: { ...read.command.options, applyWithoutPreview: false } };
  if (expired) {
    const days = FORWARDING_WAIT_MS / (24 * 60 * 60 * 1000);
    await reply(deps, command, "not-pending", `The ${days} days Sifter waits for ${change.rule.actions.forwardTo} to confirm are over, so ${change.kind === "change" ? `your rule "${clean(change.before!.name)}" was not changed` : `"${clean(change.rule.name)}" was not applied and nothing is forwarded`}. Send the command again to start over.`, id);
    return;
  }
  await applyAndConfirm(deps, ctx, command, change, { finishing: true });
}

/** Whether Sifter already sent the confirmation of this applied change. */
async function wasConfirmed(deps: EmailAdapterDeps, change: Change): Promise<boolean> {
  const command = await deps.mail.getMessage(change.id, { headers: [] }).catch((error: unknown) => {
    if (error instanceof GmailApiError && error.status === 404) return undefined;
    throw error;
  });
  if (!command) return true;
  const thread = await deps.mail.getThread(command.threadId, ["From", ...DELIVERY_HEADERS, SIFTER_CHANGE_HEADER, SIFTER_KIND_HEADER]);
  return thread.some((m) => {
    const headers = headersFromList(m.headers);
    return fromMailbox(m, deps.owner) && firstHeader(headers, SIFTER_CHANGE_HEADER)?.trim() === change.id && firstHeader(headers, SIFTER_KIND_HEADER)?.trim() === "applied";
  });
}

/** The reply to a yes while the forwarding address still has to confirm. */
function renderWaiting({ address, emailed }: ForwardingWaitError, change: Change): string {
  const days = FORWARDING_WAIT_MS / (24 * 60 * 60 * 1000);
  return [
    emailed
      ? `Sifter added ${address} to your Gmail forwarding addresses, and Gmail emailed it a link to confirm.`
      : `${address} hasn't confirmed yet. Gmail emailed it a link when it was added; to send the link again, go to Gmail's Settings, Forwarding and POP/IMAP.`,
    change.kind === "change" ? "Until it confirms, your rule stays as it was." : "Until it confirms, the rule is off and nothing is forwarded.",
    `Sifter checks once a day, for ${days} days from your first yes, ${change.kind === "change" ? "changes the rule" : "turns the rule on"} once it has confirmed, and emails you then. Reply "yes" to check now, or "undo" to stop waiting.`,
  ].join("\n");
}

async function undoAndConfirm(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, changeId: string, change: Change | undefined): Promise<CommandOutcome> {
  const never = "There's nothing to undo: that change was never applied. Nothing was changed.";
  if (change?.status === "pending" && change.waitingSince !== undefined) {
    await deps.app.stopWaiting(ctx, changeId);
    const to = change.rule.actions.forwardTo;
    return reply(deps, command, "undone", `Sifter stopped waiting for ${to}, so "${clean(change.rule.name)}" won't be applied. ${to} stays in your Gmail forwarding addresses, which forwards nothing by itself; remove it in Gmail's Settings, Forwarding and POP/IMAP.`, changeId);
  }
  if (!change || change.status === "pending") return reply(deps, command, "not-pending", never);
  if (change.status === "undone") return reply(deps, command, "undone", `"${clean(change.rule.name)}" was already undone. Nothing was changed.`, change.id);
  let undone: Change;
  try {
    undone = await deps.app.undo(ctx, changeId);
  } catch (error) {
    if (error instanceof ChangeNotAppliedError) return reply(deps, command, "not-pending", never);
    if (error instanceof PlanError) return reply(deps, command, "refused", clean(error.message, REFUSAL_CHARS), changeId);
    if (isPermanent(error)) {
      // Left undoing; another "undo" finishes it once the cause is fixed (spec: When something goes wrong).
      return failed(deps, command, error, (reason) => `Sifter couldn't finish undoing this rule: ${reason}\n\nOnce the cause is fixed, reply "undo" again to finish it.`, changeId);
    }
    throw error;
  }
  return reply(deps, command, "undone", renderUndone(undone, undone.kind === "rule" || addressLeft(undone) ? await forwardingLeft(deps, ctx, undone) : undefined), undone.id);
}

/**
 * Answers a command the owner sent from an address neither the settings nor
 * Gmail lists as theirs, once: it isn't obeyed, and silence would look like
 * a failure (decision 92).
 */
export async function refuseUnlistedSender(deps: EmailAdapterDeps, { from, listRead, answerTo }: UnlistedSender): Promise<CommandOutcome> {
  const answered = await alreadyAnswered(deps.mail, deps.owner, answerTo);
  if (answered) {
    await placeAnswer(deps.mail, answered);
    return { kind: "already-answered" };
  }
  return reply(
    deps,
    answerTo,
    "refused",
    [
      `Sifter didn't use this command, because you sent it from ${clean(from)}. Nothing was changed.`,
      listRead
        ? `Sifter takes commands from ${deps.mail.account} and from each address Gmail lists as confirmed under Settings, Accounts, "Send mail as". Send the command again from one of those.`
        : `Gmail didn't let Sifter read which other addresses are yours, so send the command again from ${deps.mail.account}.`,
    ].join("\n"),
  );
}

/** Puts a reply already sent in the inbox, if that step didn't happen. */
async function placeAnswer(mail: MailProvider, answer: MailMessage): Promise<void> {
  if (!answer.labelIds.includes("INBOX") && !answer.labelIds.includes("TRASH")) await mail.showInInbox([answer.id]);
}

/** Step 6: the command's thread already holds Sifter's reply to it. Only one you sent counts, since anyone can add the header. */
async function alreadyAnswered(mail: MailProvider, owner: OwnerConfig, command: AnswerTarget): Promise<MailMessage | undefined> {
  const thread = await mail.getThread(command.threadId, ["From", ...DELIVERY_HEADERS, SIFTER_COMMAND_HEADER, SIFTER_CHANGE_HEADER, SIFTER_KIND_HEADER]);
  return thread.find((m) => fromMailbox(m, owner) && firstHeader(headersFromList(m.headers), SIFTER_COMMAND_HEADER)?.trim() === command.messageId);
}

/**
 * Does what normally follows a reply already sent (step 6): the reply's own
 * label step if it didn't happen, and the clean-up after a confirmation.
 */
async function finishAnswered(deps: EmailAdapterDeps, command: Command, answer: MailMessage): Promise<void> {
  const headers = headersFromList(answer.headers);
  const kind = firstHeader(headers, SIFTER_KIND_HEADER)?.trim();
  const silent = kind === "applied" && isSilent(command);
  if (!silent) await placeAnswer(deps.mail, answer);
  else if (!answer.labelIds.includes("INBOX") && !answer.labelIds.includes("TRASH")) await deps.mail.trash([answer.id]);
  const changeId = firstHeader(headers, SIFTER_CHANGE_HEADER)?.trim();
  if (kind === "applied" && changeId) await cleanUpAfterApply(deps.mail, deps.owner, command.threadId, changeId, command.messageId);
}

/** Applied without a preview: the confirmation goes straight to Trash (decision 5). */
function isSilent(command: Command): boolean {
  return command.options.applyWithoutPreview && !command.repliedTo?.isSifterReply;
}

/** Answers a lasting failure while planning, as applying does; anything else is thrown for a retry. */
async function failedToPlan(deps: EmailAdapterDeps, command: Command, error: unknown, changeId?: string, what = "Sifter couldn't plan this change, so nothing was changed"): Promise<CommandOutcome> {
  if (!isPermanent(error)) throw error;
  return failed(deps, command, error, (reason) => `${what}: ${reason}`, changeId);
}

/** Answers a failure a retry can't get past: the command stays where it is, labelled, and the reply says why (spec: When something goes wrong). */
async function failed(deps: EmailAdapterDeps, command: Command, error: unknown, text: (reason: string) => string, changeId?: string, options: { importId?: string } = {}): Promise<CommandOutcome> {
  await deps.mail.applyActions([command.messageId], { addLabels: [ERROR_LABEL] });
  return reply(deps, command, "failed", text(clean(error instanceof Error ? error.message : String(error), 300)), changeId, undefined, options);
}

/**
 * Sends Sifter's reply in the command's thread; always the last thing done
 * for a command. It goes to the command address, never to the address the
 * command came from (which may be a group), because Gmail addresses a
 * reply to your own message to that message's To, so answering it reaches
 * Sifter. The command-address filter archives it as read, so it is put back
 * in the inbox unread, except a silent confirmation, which goes to Trash.
 */
async function reply(
  deps: EmailAdapterDeps,
  command: AnswerTarget,
  kind: Exclude<CommandOutcome["kind"], "already-answered">,
  text: string,
  changeId?: string,
  previewVersion?: number,
  options: { silent?: boolean; importId?: string; rewriteId?: string; html?: string; choices?: readonly ChangeVersion[] } = {},
): Promise<CommandOutcome> {
  const headers: Record<string, string> = { [SIFTER_COMMAND_HEADER]: command.messageId };
  if (options.importId) headers[SIFTER_IMPORT_HEADER] = options.importId;
  if (options.rewriteId) headers[SIFTER_REWRITE_HEADER] = options.rewriteId;
  if (options.choices) headers[SIFTER_CHOICES_HEADER] = options.choices.map((c) => `${c.id}:${c.version}`).join(" ");
  // A question, a request to rephrase or a refusal: answering it walks back to this command (and, about a pending change, revises it).
  if (kind === "asked" || kind === "rephrase" || kind === "refused") headers[SIFTER_ASKED_HEADER] = command.messageId;
  if (changeId) headers[SIFTER_CHANGE_HEADER] = changeId;
  if (previewVersion !== undefined) headers[SIFTER_PREVIEW_HEADER] = String(previewVersion);
  headers[SIFTER_KIND_HEADER] = kind;
  const base = clean(command.subject, 190) || "Sifter";
  const subject = /^re:/i.test(base) ? base : `Re: ${base}`;
  const sent = await deps.mail.send({
    to: [command.commandAddress],
    subject,
    text,
    ...(options.html !== undefined ? { html: options.html } : {}),
    threadId: command.threadId,
    ...(command.rfcMessageId ? { inReplyTo: command.rfcMessageId, references: [...command.references, command.rfcMessageId] } : {}),
    headers,
  });
  if (options.silent) await deps.mail.trash([sent.id]);
  else await deps.mail.showInInbox([sent.id]);
  // After the email is sent and placed in the inbox, so a notification never stands for an email that isn't there;
  // a silent reply goes straight to Trash, so it gets none.
  if (!options.silent) await deps.notify?.(kind);
  return { kind, sentId: sent.id };
}

/** How many earlier commands an answer's words are read with at most; the walk back for the first one's email and options goes further. */
const MAX_EARLIER_SHOWN = 5;

/** The latest few earlier commands, as the AI is given them, so the prompt stays bounded. */
function shown(earlier: ReadonlyArray<{ command: Command; question?: string }>): Array<{ command: string; question?: string }> {
  return earlier.slice(-MAX_EARLIER_SHOWN).map((e) => ({ command: e.command.text, ...(e.question ? { question: e.question } : {}) }));
}

/**
 * For an answer to Sifter's question: the commands before it, oldest
 * first, each with the question Sifter asked about it. With `corrections`,
 * also the commands that a reply to your own command corrects, and the
 * command behind a preview one of them answered (neither has a question).
 * Each is read again as a command (so it is still the owner's, sent from
 * this mailbox) and must be in the same thread; the walk stops at one that
 * isn't, or that is gone. With none, the command stands alone. `cut` says
 * that the walk reached its limit with another command still before it.
 */
async function earlierCommands(deps: EmailAdapterDeps, command: Command, options: { corrections?: boolean } = {}): Promise<{ earlier: Array<{ command: Command; question?: string }>; cut: boolean }> {
  const chain: Array<{ command: Command; question?: string }> = [];
  const seen = new Set([command.messageId]);
  let current = command;
  for (;;) {
    const to = current.repliedTo;
    const askedId = to?.isSifterReply ? to.sifterAskedId : undefined;
    const previousId = askedId ?? (options.corrections && to ? (to.isSifterReply ? to.sifterChangeId && to.sifterCommandId : to.messageId) : undefined);
    if (!to || !previousId || seen.has(previousId)) break;
    seen.add(previousId);
    const read = await readCommand(deps.mail, deps.owner, previousId);
    if (read.kind !== "command" || read.command.threadId !== command.threadId) break;
    if (chain.length === MAX_ANSWER_WALK) return { earlier: chain, cut: true };
    const question = askedId ? await questionText(deps.mail, to.messageId) : undefined;
    chain.unshift({ command: read.command, ...(question ? { question } : {}) });
    current = read.command;
  }
  return { earlier: chain, cut: false };
}

/** The text of Sifter's question (its whole body is the question); gone means none. */
async function questionText(mail: MailProvider, messageId: string): Promise<string | undefined> {
  try {
    const message = await mail.getMessage(messageId, { body: true });
    return message.text ? clean(message.text, 500) : undefined;
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return undefined;
    throw error;
  }
}

/** Control, line-break and invisible characters, those that turn the text's direction included; not the few format characters that show. */
const UNSEEN = /(?:(?![\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u{110bd}\u{110cd}])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}])+/gu;

/** The text on one line: a soft hyphen goes, and any other character that shows nothing becomes a space. */
const flatten = (text: string) => text.replace(/\u00ad/g, "").replace(UNSEEN, " ").replace(/\s+/g, " ");

/** The text cut to `max` characters, the last one a "…" when anything was cut. */
const shorten = (text: string, max: number) => (text.length > max ? `${cutText(text, max - 1)}…` : text);

/** One line of untrusted or AI-written text, cut to `max`. */
export function clean(text: string, max = 120): string {
  return shorten(flatten(text).trim(), max);
}

/** The replied-to message's headers, summarised for the AI as untrusted data. */
const summarise = (command: Command, ctx: CallerContext, senderWords: readonly string[]): RepliedToSummary => summariseEmail(command.repliedTo?.headers ?? [], ctx.ownerAddresses, senderWords);

/**
 * The words a forwarding address may come from: only what is certainly the owner's in each command (wordsForAddress).
 * Read only for a rule that forwards, since it reads the messages replied to.
 */
async function forwardingWords(mail: MailProvider, actions: Actions, commands: readonly Command[]): Promise<string[]> {
  const address = actions.forwardTo;
  if (!address) return [];
  return Promise.all(commands.map((c) => wordsForAddress(mail, c, address)));
}

/** Room for a refusal that names a forwarding address (at most 254 characters) and still says what to do. */
const REFUSAL_CHARS = 600;

const ORIGINAL_MISSING =
  "You replied to your own earlier command, and Sifter can't find the email that command was about, so it can't tell which email you mean. Nothing was changed. Reply to the original email instead, or send a new email that names the sender.";

const OWN_MESSAGE = "You replied to a message from your own address, so Sifter can't tell which email you mean. Reply to the original email instead. If you do mean your own mail, say what else the rule should look for, such as words in the subject. Nothing was changed.";

/** Why a rule can't be planned. In a reply to the owner's own message, the own-address refusal says what went wrong there instead (#216). */
function refusal(error: PlanError, ctx: CallerContext, command: Command): string {
  if (error instanceof OwnAddressError && command.repliedTo && !command.repliedTo.isSifterReply) {
    const { appearsFromOwner, address, listId } = identifySender(headersFromList(command.repliedTo.headers), { addresses: ctx.ownerAddresses });
    if (appearsFromOwner && !address && !listId) return OWN_MESSAGE;
  }
  return clean(error.message, REFUSAL_CHARS);
}

const REPHRASE = "Sorry, I couldn't turn that into a rule. Could you rephrase it? For example: \"Label these Receipts and skip the inbox.\"";

function notAvailable(intent: string): string {
  return `Sifter can't ${intent.replace(/_/g, " ")} by email yet. Nothing was changed.`;
}

/** How many of the listed messages are deleted, when any are (#202). */
function deletedLine(change: Change): string[] {
  const deleted = change.preview.rows.filter((r) => r.location === "trash").length;
  if (!deleted) return [];
  return [`${deleted} of the messages listed below ${deleted === 1 ? "is" : "are"} deleted (in Trash). Sifter leaves ${deleted === 1 ? "it" : "them"} there.`];
}

/** Up to three values, then how many more there are. */
function someOf(values: readonly string[]): string {
  const shown = values.slice(0, 3).map((v) => clean(v, 60));
  return values.length > 3 ? `${shown.join(", ")} and ${values.length - 3} more` : shown.join(" or ");
}

/** What is wrong with the replied-to email for one condition, in words. */
function missedCondition(criteria: Criteria, key: keyof Criteria): string {
  const { from, to, cc, deliveredTo, listId, subjectWords, hasWords, doesNotHave, header } = criteria;
  if (key === "from" && from) return `it isn't from ${someOf(from)}`;
  if (key === "to" && to) return `it isn't addressed to ${someOf(to)}`;
  if (key === "cc" && cc) return `it isn't copied to ${someOf(cc)}`;
  if (key === "deliveredTo" && deliveredTo) return `it wasn't delivered to ${someOf(deliveredTo)}`;
  if (key === "listId" && listId) return `it isn't from the mailing list ${someOf(listId)}`;
  if (key === "subjectWords" && subjectWords) return `its subject doesn't have ${quoted(subjectWords)}`;
  if (key === "hasWords" && hasWords) return `it doesn't have the words ${quoted(hasWords)}`;
  if (key === "doesNotHave" && doesNotHave) return `it has the words to leave out, ${quoted(doesNotHave)}`;
  if (key === "header" && header) return `its ${clean(header.name, 60)} header isn't ${clean(header.value, 80)}`;
  if (key === "category") return `it isn't in the category ${criteria.category}`;
  if (key === "largerThanBytes" || key === "smallerThanBytes") return "its size is outside the rule's limit";
  return "it doesn't have the attachment or linked file the rule asks for";
}

/** A rule's words in quotes, unless they have quotes of their own. */
const quoted = (words: string) => (words.includes('"') ? clean(words, 80) : `"${clean(words, 80)}"`);

/** What Sifter found when it checked the rule against the email the owner replied to (#204); nothing when it matches as first read. */
function repliedToLines(change: Change, where: PreviewOn): string[] {
  if (change.movedFromSubject !== undefined) {
    return [`The email ${where === "email" ? "you replied to" : "it is about"} doesn't have ${quoted(change.movedFromSubject)} in its subject, so this rule looks for those words in the whole email instead.`];
  }
  if (!change.missesRepliedTo) return [];
  const why = change.missesRepliedTo.map((key) => missedCondition(change.rule.criteria, key)).join("; ");
  return [`Warning: this rule doesn't match the email ${where === "email" ? "you replied to" : "it is about"}${why ? `: ${why}` : ""}.${where === "email" ? " To fix it, reply with what to change." : ""}`];
}

/** Where the rule may not be what the owner's command said (#205), and, when nothing else says why, that it matches no email. */
function commandLines(change: Change, where: PreviewOn): string[] {
  const { droppedTo, unusedWords } = change;
  const lines: string[] = [];
  if (unusedWords) {
    const them = unusedWords.length > 1 ? "them" : "it";
    lines.push(`Warning: your command has ${unusedWords.slice(0, 5).map((w) => `"${clean(w, 80)}"`).join(" and ")} in quotes, but this rule doesn't use ${them}.${where === "email" ? ` To add ${them}, reply with where ${them === "it" ? "it" : "they"} should be.` : ""}`);
  }
  if (droppedTo) lines.push(`Sifter left out a condition that the mail is addressed to ${someOf(droppedTo)}, the rule's own sender, since your command doesn't ask for it.`);
  if (!change.preview.total && !change.missesRepliedTo) {
    const newest = change.preview.checkedNewest ? ` among the newest ${change.preview.checkedNewest} it checked` : "";
    lines.push(`Warning: Sifter found no email that matches this rule${newest}. That's fine if you expect such mail later${where === "email" ? "; otherwise, reply with what to change" : ""}.`);
  }
  return lines;
}

/** Where a preview is shown: an email the owner can answer, or Sifter's confirmation page. */
export type PreviewOn = "email" | "page";

/** The preview's explanation, one paragraph per line, without the link or the table. */
function previewIntro(change: Change, where: PreviewOn = "email"): string[] {
  const { preview } = change;
  const count = `${preview.total} message${preview.total === 1 ? "" : "s"}`;
  const samples = preview.samples.length ? `, for example: ${preview.samples.map((s) => `'${clean(s, 80)}'`).join(", ")}` : "";
  const subject = change.before ? "After the change, it matches" : "This matches";
  return change.kind === "remove_member" ? [
    `This takes ${clean(change.member!.value, 200)} out of the group "${clean(change.rule.group!, 80)}" (${describeActions(change.rule.actions)}), and out of the rules that named it; a rule that named only it is deleted.`,
    `It matches ${count} now${samples}. Messages already sorted stay where they are.`,
    ...deletedLine(change),
    ...(where === "email" ? ["", 'Reply "yes" to take it out.'] : []),
  ] : change.kind === "delete" ? [
    `This deletes the rule "${clean(change.rule.name)}": \`${clean(preview.query, 1300)}\` → ${describeActions(change.rule.actions)}${change.rule.group ? ` (in the group "${clean(change.rule.group, 80)}")` : ""}.`,
    `It matches ${count} now${samples}. Messages it already sorted stay where they are.`,
    ...deletedLine(change),
    ...(where === "email" ? ["", 'Reply "yes" to delete it.'] : []),
  ] : [
    ...changeLines(change),
    ...repliedToLines(change, where),
    ...commandLines(change, where),
    preview.checkedNewest ? `${subject} at least ${count} among the newest ${preview.checkedNewest} Sifter checked${samples}.` : `${subject} ${count}${samples}.`,
    ...deletedLine(change),
    // For a change, the "After" line has given a plain Gmail filter already.
    ...(change.before && change.enforcement === "gmail" ? [] : [change.enforcement === "sifter" && change.rule.actions.forwardTo
      ? `Filter: \`${clean(preview.query, 1300)}\` → forward to ${change.rule.actions.forwardTo}. Sifter does the rest itself (${describeActions(withoutForward(change.rule.actions))}), on new inbox mail within about a minute, and only while Sifter is running. Gmail forwards every match, even mail another filter keeps out of your inbox.${change.rule.actions.notify ? ARCHIVED_MAIL : ""}`
      : change.enforcement === "sifter"
      ? `Sifter checks this rule itself, with no Gmail filter, since ${change.rule.actions.notify ? "Gmail filters can't send a notification" : "a Gmail filter may not find this header the way Sifter does"}: \`${clean(preview.query, 1300)}\` → ${describeActions(change.rule.actions)}. It acts on new inbox mail within about a minute, and only while Sifter is running.${change.rule.actions.notify ? ARCHIVED_MAIL : ""}`
      : `Filter: \`${clean(preview.query, 1300)}\` → ${describeActions(change.rule.actions)}.`]),
    ...(change.rule.actions.notify
      ? [
          change.rule.actions.notifyLink
            ? `The notification names the sender's domain and the subject. It carries the email's "${clean(change.rule.actions.notifyLink, 80)}" link only when Gmail confirms the sender signed the email and the link goes to the sender's own site; otherwise it links to the email in Gmail. For a verification-code email from a signed sender it shows the code instead, unless code notifications are off. If Pushover doesn't take it, the email stays where it is.`
            : "The notification names the sender's domain and the subject, and links to the email in Gmail; it never carries links from the email itself. For a verification-code email from a signed sender it shows the code instead, unless code notifications are off. If Pushover doesn't take it, the email stays where it is.",
          ...(change.rule.actions.notifyDetails
            ? [`Sifter reads the ${detailWords(change.rule.actions.notifyDetails)} from the email's text and adds only that to the notification, or "not found" when it isn't sure. Those details pass through Pushover's servers. When the notification says the sender is not verified, they could be forged.`]
            : []),
        ]
      : []),
    ...(change.rule.name !== change.before?.name ? [`Rule name (the AI's wording): ${clean(change.rule.name)}`] : []),
    ...(change.rule.group && change.rule.group.toLowerCase() !== change.before?.group?.toLowerCase() ? [`It joins the group "${clean(change.rule.group, 80)}".`] : []),
    ...(change.rule.actions.forwardTo
      ? [...forwardingStep(change), `From then on Gmail sends every new email that matches, attachments included, to ${change.rule.actions.forwardTo}, until you undo or delete this rule. Mail already forwarded can't be called back.`]
      : []),
    change.processInbox && change.rule.actions.forwardTo
      ? change.rule.actions.notify
        ? "Mail already in your inbox is not forwarded and sends no notification; the rule's other actions, if any, do apply to it."
        : "Mail already in your inbox is not forwarded; the rule's other actions, if any, do apply to it."
      : change.processInbox
      ? change.rule.actions.notify
        ? "It also applies to matching mail already in your inbox, without notifications for that mail."
        : "It also applies to matching mail already in your inbox."
      : "It applies to new mail only.",
    ...(where === "page"
      ? []
      : [
          "",
          change.before
            ? 'Reply "yes" to change the rule, or reply with what else to change. Until your yes, the rule stays as it is.'
            : "Reply \"yes\" to apply, or reply with what to change.",
        ]),
  ];
}

/** For a change of a rule (#222): the rule as it is now, ahead of what it will be, and what stays from it. */
function changeLines(change: Change): string[] {
  const { before, rule } = change;
  if (!before) return [];
  const leftGroup = before.group && before.group.toLowerCase() !== rule.group?.toLowerCase();
  return [
    `This changes your rule "${clean(before.name)}".`,
    `Now: \`${clean(toGmailSearchQuery(before.criteria), 1300)}\` → ${describeRuleActions(before)}.`,
    `After: \`${clean(toGmailSearchQuery(rule.criteria), 1300)}\` → ${describeActions(rule.actions)}${rule.group ? ` (in the group "${clean(rule.group, 80)}")` : ""}.`,
    ...(leftGroup ? [`It leaves the group "${clean(before.group!, 80)}".`] : []),
    ...(change.earlierFilterStays ? [ADOPTED_STAYS] : []),
    "Mail the rule already sorted stays where it is.",
  ];
}

/** Sifter deletes only filters it made, so an adopted one goes on doing what the earlier version did. */
const ADOPTED_STAYS = "A Gmail filter that existed before this rule, or that another rule also uses, does the same as the rule does now. Sifter leaves it, so it keeps acting; if you don't want it, delete it in Gmail's Settings, Filters and Blocked Addresses.";

/** What must still happen before Gmail forwards to the rule's address (decision 82). */
function forwardingStep(change: Change): string[] {
  const to = change.rule.actions.forwardTo;
  const off = change.before
    ? "Your rule stays as it is until it does; then Sifter changes it within a day."
    : "The rule stays off, and nothing is forwarded, until it does; then Sifter turns it on within a day.";
  if (change.forwarding === "missing" && change.waitingSince === undefined) return [`${to} isn't one of your Gmail forwarding addresses yet. When you say yes, Sifter adds it and Gmail emails it a link to confirm. ${off} Gmail may accept an address at your own domain at once.`];
  if (change.forwarding) return [`${to} hasn't confirmed yet that it accepts mail you forward. Gmail emailed it a link when it was added. ${off}`];
  return [];
}

/** The matching messages as a table: a caption, the column names and one row of cleaned cells per message. */
function previewTable(change: Change): { caption: string; columns: string[]; rows: string[][] } | undefined {
  const { preview } = change;
  if (!preview.rows.length) return undefined;
  const withSnippet = preview.rows.some((r) => r.snippet);
  const columns = ["Date", "Sender", "To", "Subject", "List", "Where", ...preview.columns, ...(withSnippet ? ["Match"] : [])];
  const rows = preview.rows.map((row) => [
    ...[
      row.date.slice(0, 10),
      row.from ? `${row.sender} (From ${row.from})` : row.sender,
      row.to,
      row.subject,
      row.listId ?? "",
      `${row.location === "trash" ? "deleted (in Trash)" : row.location}, ${row.unread ? "unread" : "read"}`,
      ...preview.columns.map((c) => row.values[c] ?? ""),
    ].map((c) => clean(c)),
    ...(withSnippet ? [matchCell(row)] : []),
  ]);
  return { caption: preview.total > preview.rows.length ? `The ${preview.rows.length} most recent of ${preview.total}:` : "Matching messages:", columns, rows };
}

/** Where the rule's words are in a message, in plain text: the first excerpt, each match wrapped in **. */
function matchCell({ found, snippet }: PreviewRow): string {
  if (!found?.count) return clean(snippet ?? "", MAX_EXCERPT_SHOWN);
  return shownParts(found.excerpts[0] ?? found.subject, MAX_EXCERPT_SHOWN).map((p) => (p.hit ? `**${p.text}**` : p.text)).join("").trim();
}

/** Whose matching the change's preview, and so its link, shows. */
const matchedBy = (change: Change): Enforcement => previewedBy(change.rule, change.enforcement);

/** The criteria the preview's link searches for: the member's own for a removal, otherwise the rule's. */
const previewCriteria = (change: Change): Criteria => (change.kind === "remove_member" ? memberCriteria([change.member!]) : change.rule.criteria);

/**
 * The preview email, in plain text (spec: How you use it): the Gmail links first (web, then phone), then
 * the mailbox, then what the change does, then the matching messages (decision 74).
 */
export function renderPreview(change: Change): string {
  const lines = [...linkLines(change.account, previewCriteria(change), "these messages", matchedBy(change)), `Mailbox: ${change.account}`, "", ...previewIntro(change)];
  const table = previewTable(change);
  if (table) {
    lines.push("", table.caption, "", table.columns.join(" | "));
    for (const row of table.rows) lines.push(row.map((c) => c.replace(/\|/g, "/")).join(" | "));
  }
  return lines.join("\n");
}

/** What a search looks for, in words, for a link's text: "from acme.example with "invoice" in the subject". */
function describeSearch(criteria: Criteria, withoutHeader: boolean): string | undefined {
  const parts = [
    criteria.from && `from ${someOf(criteria.from)}`,
    criteria.listId && `from the list ${someOf(criteria.listId)}`,
    criteria.to && `to ${someOf(criteria.to)}`,
    criteria.cc && `copied to ${someOf(criteria.cc)}`,
    criteria.deliveredTo && `delivered to ${someOf(criteria.deliveredTo)}`,
    criteria.subjectWords && `with "${clean(criteria.subjectWords, 80)}" in the subject`,
    criteria.hasWords && `containing "${clean(criteria.hasWords, 80)}"`,
    criteria.header && !withoutHeader && `with "${clean(criteria.header.value, 80)}" in the ${clean(criteria.header.name, 80)} header`,
  ].filter((part): part is string => !!part);
  // A header the link's search leaves out isn't named; excludeChats changes no mail a person reads.
  const described = new Set(["from", "listId", "to", "cc", "deliveredTo", "subjectWords", "hasWords", "header", "excludeChats"]);
  const more = Object.entries(criteria).some(([key, value]) => !described.has(key) && value !== undefined && value !== false);
  if (!parts.length) return undefined;
  return more ? `${parts.join(" ")} and more conditions` : parts.join(" ");
}

/** The most characters of an excerpt an email shows, and of the text before a match that is too far along to show from the start. */
const MAX_EXCERPT_SHOWN = 300;
const BEFORE_MATCH = 40;

/**
 * An excerpt or subject, flattened like clean() piece by piece and cut to about `max` characters. When its first match
 * ends past that, it starts shortly before the match instead, so a match that is counted is also seen (#160).
 */
function shownParts(parts: readonly MatchSegment[], max: number): MatchSegment[] {
  const flat = parts.map((p) => ({ ...p, text: flatten(p.text) }));
  const first = flat.findIndex((p) => p.hit);
  const before = flat.slice(0, Math.max(0, first)).map((p) => p.text).join("");
  const late = first >= 0 && before.length + flat[first]!.text.length >= max;
  const from = late ? [{ text: `…${before.slice(-BEFORE_MATCH).replace(/^[\udc00-\udfff]/, "")}`, hit: false }, ...flat.slice(first)] : flat;
  const out: MatchSegment[] = [];
  let left = max;
  for (const part of from) {
    if (left <= 0) break;
    const text = shorten(part.text, left);
    left -= text.length;
    out.push({ text, hit: part.hit });
  }
  return out;
}

/**
 * An excerpt or subject as HTML, each match bold, underlined and on a yellow background: Gmail keeps an inline
 * background-color, and the bold underline still shows where a dark theme changes the colours (#158). The text is
 * the sender's, so each piece is escaped.
 */
function highlighted(parts: readonly MatchSegment[], max: number): string {
  return shownParts(parts, max)
    .map((p) => (p.hit ? `<b style="background-color:#ffeb3b;color:#000;text-decoration:underline">${escapeHtml(p.text)}</b>` : escapeHtml(p.text)))
    .join("");
}

/** Escapes text for HTML, attributes included. */
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const paragraph = (text: string) => `<p>${escapeHtml(text)}</p>`;

/** An email's HTML part, from its pieces in HTML. */
const page = (parts: readonly string[]) => `<div style="font-family:Arial,sans-serif;font-size:14px">${parts.join("\n")}</div>`;

/**
 * One message, rule or group as a card, which fits a phone's width: the Gmail app on a phone neither scrolls a wide table
 * nor shrinks it, so a table's right-hand columns were cut off (#156). Long addresses break anywhere. The title and
 * lines are HTML; the line under the title is text.
 */
function card(kind: "message" | "rule" | "group", title: string, under: string, lines: readonly string[]): string {
  return (
    `<div data-sifter="${kind}" style="border:1px solid #ccc;border-radius:6px;padding:8px 10px;margin:0 0 8px;font-size:15px;overflow-wrap:anywhere">` +
    `<div style="font-weight:bold">${title}</div>` +
    (under ? `<div style="color:#666">${escapeHtml(under)}</div>` : "") +
    `${lines.join("")}</div>`
  );
}

/** A card's line: "Name: value". */
const cardLine = (name: string, value: string) => `<div><strong>${escapeHtml(name)}:</strong> ${escapeHtml(value)}</div>`;

/**
 * The preview email's HTML part: a link to the matching mail in Gmail, its text saying what it opens, then the
 * same search as a phone link (#148), the mailbox, what the change does and the matching messages as a table (decision 74). Every
 * value is escaped, since rule names, subjects and senders come from the AI or from mail.
 */
export function renderPreviewHtml(change: Change, note?: string, where: PreviewOn = "email"): string {
  const { preview } = change;
  const p = paragraph;
  const link = gmailSearchLink(change.account, previewCriteria(change), matchedBy(change));
  const many = preview.checkedNewest || !preview.total || (!link.missing && link.withoutHeader) ? "messages" : `${preview.total} message${preview.total === 1 ? "" : "s"}`;
  const linkText = `Open the ${many} ${describeSearch(previewCriteria(change), !link.missing && link.withoutHeader) ?? (!link.missing && link.withoutHeader ? "the rest of this rule matches" : "this rule matches")} in Gmail`;
  const parts = [
    ...(note ? [p(note)] : []),
    link.missing
      ? linkLines(change.account, previewCriteria(change), "these messages", matchedBy(change)).map(p).join("")
      : `<p style="font-size:16px"><a href="${escapeHtml(link.url)}">${escapeHtml(linkText)}</a></p>` +
        (link.withoutHeader ? p("Sifter checks the header itself, so the link leaves it out and shows the mail the rest of the rule matches, which can be more.") : "") +
        `<p><a href="${escapeHtml(link.phoneUrl)}">On your phone, open them here</a></p>`,
    p(`Mailbox: ${change.account}`),
    ...previewIntro(change, where).filter((line) => line !== "").map(p),
  ];
  const table = previewTable(change);
  if (table) {
    const at = (name: string) => table.columns.indexOf(name);
    const [date, when, subject] = [at("Date"), at("Where"), at("Subject")];
    const match = at("Match");
    const messageCard = (row: string[], r: number) => {
      // Where the rule's words are, highlighted; it replaces the one-line Match (#158).
      const found = change.preview.rows[r]?.found;
      const title = found?.subject.some((x) => x.hit) ? highlighted(found.subject, 120) : escapeHtml(row[subject] || "(no subject)");
      const where = found
        ? `<div><strong>Found ${found.count} time${found.count === 1 ? "" : "s"}${found.excerpts.length ? ":" : ", in the subject."}</strong></div>` +
          found.excerpts.map((excerpt) => `<div style="margin:2px 0 0 10px">${highlighted(excerpt, MAX_EXCERPT_SHOWN)}</div>`).join("")
        : "";
      const values = table.columns.map((name, i) => (i === date || i === when || i === subject || (found && i === match) || !row[i] ? "" : cardLine(name, row[i]!)));
      return card("message", title, `${row[date]} · ${row[when]}`, [...values, where]);
    };
    parts.push(p(table.caption), `<div>${table.rows.map(messageCard).join("")}</div>`);
  }
  return page(parts);
}

/**
 * The rule a command names in words: its exact name, or the only rule the
 * words match. Otherwise the outcome of saying so, or of asking which one,
 * with nothing planned (decision 34).
 */
async function ruleNamed(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, target: string, done: "deleted" | "changed", verb: "delete" | "change"): Promise<{ rule: StoredRule; all: StoredRule[]; exact: boolean } | { outcome: CommandOutcome }> {
  let found: Awaited<ReturnType<App["findRules"]>>;
  try {
    found = await deps.app.findRules(ctx, target);
  } catch (error) {
    return { outcome: await failedToPlan(deps, command, error) };
  }
  const { all, matches, exact } = found;
  if (!matches.length) return { outcome: await reply(deps, command, "refused", `No rule matches "${clean(target, 80)}", so nothing was ${done}. Send "list my rules" to see them.`) };
  if (matches.length > 1) {
    const names = matches.slice(0, 10).map((r) => `"${clean(r.name)}" (\`${clean(toGmailSearchQuery(r.criteria), 200)}\`)`).join(", ");
    const more = matches.length > 10 ? `, and ${matches.length - 10} more` : "";
    const how = exact ? "a word only the one you mean has, such as its sender" : `the full name of the one to ${verb}`;
    return { outcome: await reply(deps, command, "asked", `${matches.length} rules match "${clean(target, 80)}": ${names}${more}. Nothing was ${done}. Send the command again with ${how}.`) };
  }
  return { rule: matches[0]!, all, exact };
}

/** Previews turning off the rewrite rule a delete names, or asks which rule is meant; undefined when it names none, or exactly another rule. */
async function turnOffRewrite(deps: EmailAdapterDeps, rewrites: Rewrites, ctx: CallerContext, command: Command, target: string): Promise<CommandOutcome | undefined> {
  const wanted = target.trim().toLowerCase();
  let rewritten: ListedRewrite[];
  let matches: StoredRule[];
  try {
    rewritten = matchingRewrites(await rewrites.list(ctx), target);
    if (!rewritten.length) return undefined;
    if ((await deps.app.listRules(ctx)).some((r) => r.name.trim().toLowerCase() === wanted)) return undefined;
    matches = await deps.app.listRules(ctx, target);
  } catch (error) {
    return failedToPlan(deps, command, error);
  }
  const exact = rewritten.find((r) => r.title.toLowerCase() === wanted);
  const rule = exact ?? (rewritten.length === 1 && !matches.length ? rewritten[0] : undefined);
  if (rule) return answerWith(deps, command, () => planRewriteOff(rewrites, ctx, command, rule));
  const names = [...matches.map((r) => r.name), ...rewritten.map((r) => r.title)].slice(0, 10).map((n) => `"${clean(n)}"`).join(", ");
  return reply(deps, command, "asked", `More than one rule matches "${clean(target, 80)}", such as ${names}. Nothing was deleted. Send the command again with the full name of the one you mean.`);
}

/**
 * A delete names its rule in words, so the words must pick out one rule: its
 * exact name, or the only rule they match. Otherwise Sifter asks, and nothing
 * is planned (decision 34).
 */
async function planDelete(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, target: string): Promise<CommandOutcome> {
  if (deps.rewrites) {
    const answered = await turnOffRewrite(deps, deps.rewrites, ctx, command, target);
    if (answered) return answered;
  }
  const found = await ruleNamed(deps, ctx, command, target, "deleted", "delete");
  if ("outcome" in found) return found.outcome;
  const { rule, all, exact } = found;
  let change: Change;
  try {
    change = await deps.app.planDelete(ctx, rule.id, { changeId: command.messageId });
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", clean(error.message, REFUSAL_CHARS));
    return failedToPlan(deps, command, error);
  }
  // Confirm skips the preview only when your own words name this rule, as whole words, and no other rule (decision 34).
  if (!command.options.applyWithoutPreview) return preview(deps, command, change);
  const names = (r: { name: string }) => namesInText(command.text, r.name);
  if (exact && names(rule) && !all.some((r) => r.id !== rule.id && names(r))) return applyAndConfirm(deps, ctx, command, change);
  return preview(deps, command, change, "Your command didn't name the rule exactly, so nothing was deleted yet. Here is the preview.");
}

/** Adding a sender to an existing group: a rule that joins it, with the group's actions (spec: group changes). */
function planJoin(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, groupName: string, member: GroupMember, senderWords: readonly string[]): Promise<CommandOutcome> {
  return planAndAnswer(deps, ctx, command, () =>
    deps.app.planAddMember(ctx, groupName, member, {
      changeId: command.messageId,
      // The replied-to message is the sender evidence a whole domain needs.
      ...(command.repliedTo && !command.repliedTo.isSifterReply ? { messageId: command.repliedTo.messageId } : {}),
      processInbox: !command.options.newMailOnly,
      senderWords,
    }),
  );
}

/** Taking a sender out of a group. */
async function planLeave(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, groupName: string, member: GroupMember, senderWords: readonly string[]): Promise<CommandOutcome> {
  let change: Change;
  try {
    change = await deps.app.planRemoveMember(ctx, groupName, member, {
      changeId: command.messageId,
      ...(command.repliedTo && !command.repliedTo.isSifterReply ? { messageId: command.repliedTo.messageId } : {}),
      senderWords,
    });
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", clean(error.message, REFUSAL_CHARS));
    return failedToPlan(deps, command, error);
  }
  if (!command.options.applyWithoutPreview) return preview(deps, command, change);
  // A removal can delete rules, so, as for a delete, confirm skips the preview only when
  // your own words name the sender on its own and the group, and no other group (decision 36).
  let groups: StoredGroup[];
  try {
    groups = await deps.app.listGroups(ctx);
  } catch (error) {
    // A lasting failure would fail the same way on every retry and hold up later commands; the preview needs no groups.
    if (!isPermanent(error)) throw error;
    return preview(deps, command, change, "Sifter couldn't read your groups to check your words, so nothing was changed yet. Here is the preview.");
  }
  if (senderInText(command.text, change.member!) && onlyGroupNamed(command.text, change.rule.group!, groups.map((g) => g.name), change.member!)) {
    return applyAndConfirm(deps, ctx, command, change);
  }
  return preview(deps, command, change, "Your command didn't name the sender and the group exactly, so nothing was changed yet. Here is the preview.");
}

/** Plans a change and previews it, or applies it at once on a standalone confirm; a refusal is answered. */
async function planAndAnswer(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, plan: () => Promise<Change>): Promise<CommandOutcome> {
  let change: Change;
  try {
    change = await plan();
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", refusal(error, ctx, command));
    return failedToPlan(deps, command, error);
  }
  return confirmOrPreview(deps, ctx, command.options.applyWithoutPreview, command, change);
}

/** Lower case, one way of writing each character (composed, full-width as plain), and no invisible characters. */
function plainForm(text: string): string {
  return text.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase();
}

/** Plain form, one kind of dash and apostrophe, single spaces, and a line wrapped after a hyphen joined up. */
function foldText(text: string): string {
  return plainForm(text)
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/(\p{L})-\s+/gu, "$1-")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Every place the name appears in already folded text as words of its own, as
 * [start, end): bounded by a space, the text's ends, or ordinary punctuation. A
 * name glued to anything else ("auto_archive", "auto-archive" for "archive") isn't counted.
 * `loose` counts any place not inside a longer word, for names that must not appear.
 */
function placesOf(t: string, name: string, loose = false): [number, number][] {
  const places: [number, number][] = [];
  if (!name) return places;
  // Loose, for other groups: anything but a letter or digit ends a word, so more is counted.
  const edge = (c: string | undefined) => c === undefined || (loose ? !/[\p{L}\p{N}]/u.test(c) : /[\s,.;:!?"'`()[\]<>]/.test(c));
  for (let i = t.indexOf(name); i >= 0; i = t.indexOf(name, i + 1)) {
    if (edge(t[i - 1]) && edge(t[i + name.length])) places.push([i, i + name.length]);
  }
  return places;
}

/** A space-separated word without the brackets, quotes and punctuation around it, or a mailto: in front. */
function bareWord(word: string): string {
  return word.replace(/^[<(\["'`\u201c\u201d\u2018\u2019]+/, "").replace(/^mailto:/, "").replace(/[>)\]"'`\u201c\u201d\u2018\u2019,;:.!?]+$/, "");
}

/** The text with every word that passes the test blanked to spaces of the same length, so places still line up. */
function blankWords(t: string, test: (word: string) => boolean): string {
  return t.replace(/\S+/g, (w) => (test(bareWord(w)) ? " ".repeat(w.length) : w));
}

/** The forms a sender is written in: an address as it is, a domain with or without "@". */
function senderForms(member: GroupMember): string[] {
  const value = member.value.toLowerCase();
  return member.kind === "domain" ? [value.startsWith("@") ? value : `@${value}`, value.replace(/^@/, "")] : [value];
}

/**
 * The text names the chosen group outside any address or domain, and names no
 * other group, except inside the chosen name itself or as the sender's own
 * address. Exactly one group folds to the chosen name. Anything doubtful counts
 * against it, so the worst case is a preview.
 */
function onlyGroupNamed(text: string, chosen: string, groups: string[], member: GroupMember): boolean {
  const t = ` ${foldText(text)} `;
  const name = foldText(chosen);
  const folded = groups.map(foldText);
  if (folded.filter((g) => g === name).length !== 1) return false;
  // Where the chosen name counts: not in any address or anything that looks like a domain.
  const plain = blankWords(t, (w) => w.includes("@") || /[\p{L}\p{N}-]\.\p{L}{2,}/u.test(w));
  const mine = placesOf(plain, name);
  if (!mine.length) return false;
  // Where other groups count: everywhere but the sender's own word.
  const forms = senderForms(member);
  const rest = blankWords(t, (w) => forms.includes(w));
  return folded.filter((g) => g !== name).every((g) => placesOf(rest, g, true).every(([s, e]) => mine.some(([ms, me]) => ms <= s && e <= me)));
}

/**
 * The sender is a word of the text on its own: the whole of one space-separated
 * word, once brackets, quotes and punctuation around it are taken off. So
 * "news@shop.example" doesn't name "@shop.example", nor "bounce=news@shop.example"
 * "news@shop.example".
 */
function senderInText(text: string, member: GroupMember): boolean {
  const forms = senderForms(member);
  return text.toLowerCase().split(/\s+/).some((w) => forms.includes(bareWord(w)));
}

/** The name appears in the text as whole words (not inside a longer word), ignoring case, spacing and how its characters are written. */
function namesInText(text: string, name: string): boolean {
  const squash = (s: string) => plainForm(s).replace(/\s+/g, " ").trim();
  const n = squash(name);
  if (!n) return false;
  const t = ` ${squash(text)} `;
  for (let i = t.indexOf(n); i >= 0; i = t.indexOf(n, i + 1)) {
    if (!/[\p{L}\p{N}\p{M}]/u.test(t[i - 1] ?? " ") && !/[\p{L}\p{N}\p{M}]/u.test(t[i + n.length] ?? " ")) return true;
  }
  return false;
}

/** At most this many rules, or group senders, in one list reply. */
export const LIST_LIMIT = 100;

/** Answers a list command: one group's senders, or the rules (narrowed by words) and the groups. Changes nothing. */
async function list(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, groupName?: string, query?: string, pendingId?: string): Promise<CommandOutcome> {
  // Asked while a preview is pending: the reply is about that change too, so it is cleaned up with it.
  let listed: Rendered;
  try {
    listed = await listRendered(deps, ctx, groupName, query);
  } catch (error) {
    return failedToPlan(deps, command, error, pendingId, "Sifter couldn't read your rules");
  }
  return reply(deps, command, "listed", listed.text, pendingId, undefined, { html: listed.html });
}

/** An email's content as its plain-text part and its HTML part, which say the same. */
export interface Rendered {
  text: string;
  html: string;
}

const sentence = (text: string): Rendered => ({ text, html: page([paragraph(text)]) });

async function listRendered(deps: EmailAdapterDeps, ctx: CallerContext, groupName?: string, query?: string): Promise<Rendered> {
  if (groupName) {
    const group = await deps.app.getGroup(ctx, groupName);
    if (!group) return sentence(`There is no group named "${clean(groupName, 80)}". Send "list my rules" to see your rules and groups.`);
    const entries = (await deps.app.listRules(ctx)).filter((r) => r.group?.toLowerCase() === group.name.toLowerCase() && r.filterIds.length > 0);
    return renderGroup(ctx.account, group, entries);
  }
  const rules = await deps.app.listRules(ctx, query);
  const groups = query ? [] : await deps.app.listGroups(ctx);
  const rewrites = deps.rewrites ? matchingRewrites(await deps.rewrites.list(ctx), query) : [];
  return renderRules(ctx.account, rules, groups, query, rewrites);
}

/**
 * The most bytes of HTML a list reply's items take. Gmail cuts an email off at about 102,000 bytes of HTML and hides the rest
 * behind a link, so a list with long searches shows fewer than LIST_LIMIT items and says how many it left out.
 */
const MAX_LIST_HTML = 90_000;
/** The part of it that a list's groups, or a group's senders, may take, so the rules always have room. */
const MAX_LIST_HTML_ASIDE = 30_000;

/** The rules and groups: one card each in the HTML part, each with a Gmail link to the mail it matches, where there is one (spec: How you use it). */
export function renderRules(account: string, rules: StoredRule[], groups: StoredGroup[], query?: string, rewrites: readonly ListedRewrite[] = []): Rendered {
  const q = query ? clean(query, 80) : undefined;
  if (!rules.length && !groups.length && !rewrites.length) return sentence(q ? `No rules match "${q}".` : "You have no rules yet.");
  const heading = rules.length ? `${rules.length} rule${rules.length === 1 ? "" : "s"}${q ? ` matching "${q}"` : ""}:` : q ? `No other rules match "${q}".` : "You have no rules of your own yet.";
  const rewriteHeading = 'Rules that change what an email holds (to turn one off, send "turn off" and its name):';
  const rewriteItems = rewrites.map((r) => {
    const { title, does, state } = rewriteLine(r);
    return { text: `- ${clean(title)}: ${does} (${state})`, html: card("rule", escapeHtml(clean(title)), `${does} (${state})`, []) };
  });
  const groupHeading = 'Groups (send "list" and a group\'s name to see its senders):';
  const groupItems = capped(groups, (g) => groupItem(account, g, "- "), MAX_LIST_HTML_ASIDE);
  const ruleItems = capped(rules, (rule) => ruleItem(account, rule), MAX_LIST_HTML - htmlLength([...groupItems, ...rewriteItems]), 'Send "list" with a few words, such as a sender, to narrow it.');
  return {
    text: [heading, ...ruleItems.map((i) => i.text), ...(rewrites.length ? ["", rewriteHeading, ...rewriteItems.map((i) => i.text)] : []), ...(groups.length ? ["", groupHeading, ...groupItems.map((i) => i.text)] : [])].join("\n"),
    html: page([paragraph(heading), ...ruleItems.map((i) => i.html), ...(rewrites.length ? [paragraph(rewriteHeading), ...rewriteItems.map((i) => i.html)] : []), ...(groups.length ? [paragraph(groupHeading), ...groupItems.map((i) => i.html)] : [])]),
  };
}

/** One group: what it does, its senders, and the rules in it with conditions of their own, as cards in the HTML part. */
export function renderGroup(account: string, group: StoredGroup, entries: StoredRule[]): Rendered {
  const summary = groupItem(account, group, "");
  const senders = capped(group.members, (m) => {
    const sender = clean(m.kind === "listId" ? `list:${m.value}` : m.value, 200);
    return { text: `- ${sender}`, html: `<div style="margin:2px 0 0 10px;overflow-wrap:anywhere">${escapeHtml(sender)}</div>` };
  }, MAX_LIST_HTML_ASIDE);
  const entriesHeading = "Rules in the group with conditions of their own:";
  const rules = capped(entries, (rule) => ruleItem(account, rule, false), MAX_LIST_HTML - htmlLength([summary, ...senders]));
  return {
    text: [summary, ...senders].map((i) => i.text).concat(entries.length ? ["", entriesHeading, ...rules.map((i) => i.text)] : []).join("\n"),
    html: page([summary.html, ...(senders.length ? [paragraph("Senders:"), ...senders.map((i) => i.html)] : []), ...(entries.length ? [paragraph(entriesHeading), ...rules.map((i) => i.html)] : [])]),
  };
}

/**
 * The lines that link to the mail the criteria match in Gmail web (spec: How
 * you use it): for a header rule, the search leaves the header out, so it
 * says the link shows more; a search too long to link is said, not dropped.
 */
export function linkLines(account: string, criteria: Criteria, what: string, by: Enforcement = "gmail"): string[] {
  const link = gmailSearchLink(account, criteria, by);
  if (link.missing === "too-long") return [`No Gmail link for ${what}: the search is too long. Search Gmail for the filter above instead.`];
  if (link.missing === "header-only") return [`No Gmail link for ${what}: Sifter checks its header itself, and the rule matches nothing else.`];
  if (link.missing) return [];
  return [
    `Open ${what} in Gmail: ${link.url}`,
    `On your phone: ${link.phoneUrl}`,
    ...(link.withoutHeader ? ["Sifter checks the header itself, so the link leaves it out and shows the mail the rest of the rule matches, which can be more."] : []),
  ];
}

/** An item's Gmail links: in the text part on the next lines, indented, and in the HTML part as a card's line; or why there are none. */
function itemLink(account: string, criteria: Criteria, by: Enforcement = "gmail"): Rendered {
  const link = gmailSearchLink(account, criteria, by);
  if (link.missing === "account") return { text: "", html: "" };
  if (link.missing) {
    const why = `no link, ${link.missing === "too-long" ? "the search is too long" : "Sifter checks its header itself"}.`;
    return { text: `\n  Gmail: ${why}`, html: cardLine("Gmail", why) };
  }
  const note = link.withoutHeader ? " (without the header)" : "";
  return {
    text: `\n  Gmail${note}: ${link.url}\n  Phone: ${link.phoneUrl}`,
    html: `<div><a href="${escapeHtml(link.url)}">Open in Gmail</a>${note} · <a href="${escapeHtml(link.phoneUrl)}">On your phone</a></div>`,
  };
}

const htmlLength = (items: readonly Rendered[]) => items.reduce((sum, i) => sum + Buffer.byteLength(i.html), 0);

/** At most LIST_LIMIT items, and no more than `room` bytes of HTML, then how many more there are. */
function capped<T>(items: readonly T[], render: (item: T) => Rendered, room: number, hint = ""): Rendered[] {
  const shown: Rendered[] = [];
  let left = room;
  for (const item of items.slice(0, LIST_LIMIT)) {
    const next = render(item);
    left -= htmlLength([next]);
    if (left < 0) break;
    shown.push(next);
  }
  if (items.length > shown.length) {
    const more = `…and ${items.length - shown.length} more.${hint ? ` ${hint}` : ""}`;
    shown.push({ text: more, html: paragraph(more) });
  }
  return shown;
}

/** A group on one line, or as a card: its name (quoted in the text part), what it does and its size. */
function groupItem(account: string, group: StoredGroup, bullet: string): Rendered {
  const n = group.members.length;
  const f = group.filterIds.length;
  const name = clean(group.name, 80);
  const does = describeActions(group.actions);
  const size = `${n} sender${n === 1 ? "" : "s"}, ${f} Gmail filter${f === 1 ? "" : "s"}.`;
  const link = itemLink(account, memberCriteria(group.members));
  return { text: `${bullet}"${name}": ${does}. ${size}${link.text}`, html: card("group", escapeHtml(name), does, [`<div>${escapeHtml(size)}</div>`, link.html]) };
}

/**
 * One rule on one line, or as a card: its name (quoted in the text part, as it is someone's wording), its match and what
 * it does, or the group it joined. In a group's own reply, `withActions` is false: its rules all do what the group does.
 */
function ruleItem(account: string, rule: StoredRule, withActions = true): Rendered {
  const name = clean(rule.name);
  const query = clean(toGmailSearchQuery(rule.criteria), 300);
  const link = itemLink(account, rule.criteria, previewedBy(rule, rule.enforcement));
  const does = withActions ? describeRuleActions(rule) : "";
  return { text: `- "${name}": \`${query}\`${does ? ` → ${does}` : ""}${link.text}`, html: card("rule", escapeHtml(name), does, [cardLine("Filter", query), link.html]) };
}

/** What a rule does, or the group it joined, and who checks it. */
function describeRuleActions(rule: StoredRule): string {
  const group = rule.group ? `the group "${clean(rule.group, 80)}"` : "";
  const does = rule.group && rule.filterIds.length === 0 ? `in ${group}` : `${describeActions(rule.actions)}${group ? ` (in ${group})` : ""}`;
  return `${does}${rule.enforcement === "sifter" ? (rule.actions.forwardTo && rule.filterIds.length ? " (Gmail forwards, Sifter does the rest)" : " (checked by Sifter)") : ""}`;
}

const withoutForward = ({ forwardTo: _forward, ...rest }: Actions): Actions => rest;

/** At most this many filters are named in a reply. */
const MAX_FORWARDING_NAMED = 5;

/**
 * What still forwards to the address of a rule just undone or deleted
 * (decision 86): Sifter never deletes a filter it didn't make, and other rules
 * may forward there too. With no list, the check failed, so nothing is claimed.
 */
function stillForwarding(to: string | undefined, left: readonly ForwardingFilter[] | undefined): string {
  if (!to) return "";
  if (!left) return ` Sifter couldn't check whether another Gmail filter still forwards to ${to}; to see, look in Gmail's Settings, Filters and Blocked Addresses.`;
  if (!left.length) return ` No Gmail filter forwards to ${to} any more.`;
  const named = left.slice(0, MAX_FORWARDING_NAMED).map((f) => (f.rule !== undefined ? `your rule "${clean(f.rule)}"` : `a filter not made by a Sifter rule, \`${clean(gmailCriteriaText(f.criteria), 300)}\``));
  const more = left.length > named.length ? `; and ${left.length - named.length} more` : "";
  const own = left.some((f) => f.rule === undefined) ? " Delete a filter that isn't a Sifter rule in Gmail's Settings, Filters and Blocked Addresses, if you don't want it." : "";
  return ` Still forwarding to ${to}: ${named.join("; ")}${more}.${own}`;
}

/** What a filter matches, as Gmail holds it, written like a Gmail search. */
function gmailCriteriaText(c: ForwardingFilter["criteria"]): string {
  const parts = [
    c.from && `from:(${c.from})`,
    c.to && `to:(${c.to})`,
    c.subject && `subject:(${c.subject})`,
    c.query,
    c.negatedQuery && `-{${c.negatedQuery}}`,
    c.hasAttachment && "has:attachment",
    c.size && `${c.sizeComparison === "smaller" ? "smaller" : "larger"}:${c.size}`,
  ].filter(Boolean);
  return parts.join(" ") || "all mail";
}

/** The address a change of a rule, or its undo, stopped that rule from forwarding to, if it did. */
function addressLeft(change: Change): string | undefined {
  const earlier = change.kind === "change" ? change.result?.affectedRules?.[0]?.actions.forwardTo : undefined;
  const later = change.kind === "change" ? change.rule.actions.forwardTo : undefined;
  const [was, is] = change.status === "undone" ? [later, earlier] : [earlier, later];
  return was && (!is || canonicalAddress(was) !== canonicalAddress(is)) ? was : undefined;
}

/** The filters that still forward, or undefined when Gmail or the rules Sheet can't say: the change is done, so that never fails its reply. */
async function forwardingLeft(deps: EmailAdapterDeps, ctx: CallerContext, change: Change): Promise<ForwardingFilter[] | undefined> {
  try {
    return await deps.app.filtersStillForwarding(ctx, change);
  } catch (error) {
    log("WARNING", "Couldn't check which filters still forward.", { account: ctx.account, changeId: change.id, error: error instanceof Error ? error.name : "error" });
    return undefined;
  }
}

/** What undoing an applied change will do, for the page where the owner confirms it. */
export function describeUndo(change: Change): string[] {
  const query = clean(change.preview.query, 1300);
  const sorted = "Messages already sorted stay where they are.";
  if (change.kind === "remove_member") return [`This puts ${clean(change.member!.value, 200)} back in the group "${clean(change.rule.group!, 80)}", and the rules that named it back as they were.`];
  if (change.kind === "delete") return [`This brings back the deleted rule "${clean(change.rule.name)}": \`${query}\` → ${describeActions(change.rule.actions)}.`, "It acts on new mail from then on."];
  if (change.kind === "change" && change.before) {
    return [
      `This puts your rule "${clean(change.rule.name)}" back as it was.`,
      `Now: \`${query}\` → ${describeActions(change.rule.actions)}.`,
      `Then: \`${clean(toGmailSearchQuery(change.before.criteria), 1300)}\` → ${describeRuleActions(change.before)}.`,
      sorted,
    ];
  }
  return [`This removes the rule "${clean(change.rule.name)}" and the Gmail filters Sifter made for it: \`${query}\` → ${describeActions(change.rule.actions)}.`, sorted];
}

/** The reply to an undo; `left` holds the filters that still forward where the rule did, when that is known. */
export function renderUndone(change: Change, left?: readonly ForwardingFilter[]): string {
  const result = change.result;
  if (change.kind === "remove_member") {
    return `Put ${clean(change.member!.value, 200)} back in "${clean(change.rule.group!, 80)}", and the rules that named it back as they were.`;
  }
  if (change.kind === "delete") {
    return `Restored "${clean(change.rule.name)}": \`${clean(change.preview.query, 1300)}\` → ${describeActions(change.rule.actions)}${change.rule.group ? `, in the group "${clean(change.rule.group, 80)}"` : ""}.`;
  }
  if (change.kind === "change") {
    const earlier = result!.affectedRules![0]!;
    return `Undid the change: your rule "${clean(earlier.name)}" is back as it was: \`${clean(toGmailSearchQuery(earlier.criteria), 1300)}\` → ${describeRuleActions(earlier)}.${stillForwarding(addressLeft(change), left)}\nMessages already sorted stay where they are.`;
  }
  const name = `Undid "${clean(change.rule.name)}"`;
  const sorted = "Messages it already sorted stay where they are.";
  if (result?.group) {
    return `${name}: its senders are out of the group ${clean(result.group, 80)}, except any another rule still names, and the group's filters were rebuilt.\n${sorted}`;
  }
  const made = (result?.filterIds ?? []).filter((id) => !result?.adoptedFilterIds.includes(id)).length;
  return `${name}: the rule and the ${made} Gmail filter${made === 1 ? "" : "s"} Sifter made for it are removed. Filters that existed before Sifter, or that another rule also uses, stay.${stillForwarding(change.rule.actions.forwardTo, left)}\n${sorted}`;
}

/** The confirmation email; `left` as for renderUndone, for a delete. */
export function renderApplied(change: Change, left?: readonly ForwardingFilter[]): string {
  const result = change.result;
  const filters = result?.filterIds.length ?? 0;
  if (change.kind === "remove_member") {
    return [
      `Took ${clean(change.member!.value, 200)} out of "${clean(change.rule.group!, 80)}": the group now has ${filters} Gmail filter${filters === 1 ? "" : "s"}.`,
      "Messages already sorted stay where they are.",
      'Reply "undo" to put it back.',
    ].join("\n");
  }
  if (change.kind === "delete") {
    const what = result?.group
      ? `its senders are out of the group "${clean(result.group, 80)}", except any another rule still names.`
      : `${filters} Gmail filter${filters === 1 ? "" : "s"} removed. Filters that existed before Sifter, or that another rule also uses, stay.${stillForwarding(change.rule.actions.forwardTo, left)}`;
    return [`Deleted "${clean(change.rule.name)}": ${what}`, "Messages it already sorted stay where they are.", 'Reply "undo" to bring it back.'].join("\n");
  }
  const lines = [
    `${change.kind === "change" ? "Changed" : "Applied"} "${clean(change.rule.name)}": \`${clean(change.preview.query, 1300)}\` → ${describeActions(change.rule.actions)}.`,
    change.enforcement === "sifter"
      ? change.rule.actions.forwardTo
        ? "A Gmail filter forwards; Sifter does the rest itself."
        : "Sifter checks it itself; no Gmail filter."
      : result?.group
        ? `It is in the group ${clean(result.group, 80)}, now ${filters} Gmail filter${filters === 1 ? "" : "s"}.`
        : `${filters} Gmail filter${filters === 1 ? "" : "s"}.`,
  ];
  if (change.rule.actions.forwardTo) lines.push(`Gmail now sends each new matching email to ${change.rule.actions.forwardTo}.`);
  if (change.processInbox) lines.push(`${result?.processed ?? 0} message${result?.processed === 1 ? "" : "s"} in your inbox updated.`);
  lines.push(...linkLines(change.account, change.rule.criteria, "the mail it matches", matchedBy(change)));
  if (change.kind === "change") {
    const gone = stillForwarding(addressLeft(change), left).trim();
    if (gone) lines.push(gone);
    lines.push("Mail the rule sorted before stays where it is.", 'Reply "undo" to go back to the rule as it was, or reply with what else to change.');
  } else {
    lines.push('Reply "undo" to reverse it, or reply with what to change.');
  }
  return lines.join("\n");
}

/** How to answer the consolidation plan email. */
const PLAN_HOW =
  'Reply "yes" to apply every proposed change, or "yes" and the numbers, such as "yes 1 3", to apply only those. To reverse an applied plan, reply "undo" to Sifter\'s confirmation of it. For a new plan once this one is over, reply "new plan". Nothing was changed.';

/** A reply about an import plan that just asks for a new one. */
const NEW_PLAN = /^(please )?((make|send)( me)? )?(a )?new plan(,? please)?[.!]*$/i;
const NEW_PLAN_HOW = 'Reply "new plan" to get a new one.';

/**
 * Answers a reply to the consolidation plan email or to Sifter's answer about
 * it (spec: Importing and consolidating existing filters, step 5): "yes" (and
 * the numbers) applies, a standalone "undo" undoes. The words are read
 * exactly, never by the AI, and anything else is told how to answer, so
 * nothing is applied on a guess.
 */
async function answerImportPlan(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, planId: string): Promise<CommandOutcome> {
  const text = command.text.trim();
  const answer = (kind: Exclude<CommandOutcome["kind"], "already-answered">, body: string) => reply(deps, command, kind, body, undefined, undefined, { importId: planId });
  try {
    if (UNDO.test(withoutSignOff(text))) return answer("undone", renderImportUndone(await deps.app.undoImport(ctx, planId)));
    if (deps.requestImportPlan && NEW_PLAN.test(withoutSignOff(text.split(/\n\s*\n/, 1)[0]!))) {
      await deps.app.checkNewImport(ctx, planId);
      // Named for this email, so handling it again asks for the same plan.
      await deps.requestImportPlan(`plan-${command.messageId}`);
      return answer("import-requested", "Sifter will back up your Gmail filters again, make a new plan and email it to you, usually within a day. Nothing has changed in Gmail.");
    }
    const approval = readPlanApproval(text);
    if (!approval) return answer("not-available", PLAN_HOW);
    const plan = await deps.app.applyImport(ctx, planId, "numbers" in approval ? approval.numbers : undefined);
    return answer("applied", renderImportApplied(plan));
  } catch (error) {
    if (error instanceof PlanError) return answer("refused", clean(error.message, REFUSAL_CHARS) + (error instanceof ImportPlanOverError ? ` ${NEW_PLAN_HOW}` : ""));
    if (isPermanent(error)) {
      return failed(deps, command, error, (reason) => `Sifter couldn't finish this: ${reason}\n\nWhat was done so far is kept. Once the cause is fixed, reply again to finish it.`, undefined, { importId: planId });
    }
    throw error;
  }
}

/** Sifter's answer to an applied import plan. */
export function renderImportApplied(plan: ImportPlan): string {
  const progress = plan.progress!;
  const name = (id: string) => quotedName(plan.ruleNames[id] ?? id);
  const lines = ["Sifter applied the import plan, item by item:", ""];
  for (const number of progress.selected) {
    const skipped = progress.skipped.find((s) => s.number === number);
    if (skipped) lines.push(`${number}. Skipped: ${clean(skipped.reason, 200)}${skipped.ruleId ? ` (${name(skipped.ruleId)})` : ""}`);
    else lines.push(`${number}. Applied.`);
  }
  lines.push("", 'Reply "undo" to reverse the whole import.');
  return lines.join("\n");
}

/** Sifter's answer to an undone import plan. */
export function renderImportUndone(plan: ImportPlan): string {
  const lines = ["The import plan is undone: the rules it removed are back, and the groups it made are gone."];
  for (const kept of plan.undo?.groupsKept ?? []) lines.push(`${kept.number}. Kept: ${clean(kept.reason, 200)}`);
  return lines.join("\n");
}

/** The rules with these IDs, as a plan names them: "a", "b" and "c". */
const namesOf = (plan: ImportPlan) => (ids: readonly string[]) => {
  const all = ids.map((id) => quotedName(plan.ruleNames[id] ?? id));
  return all.length <= 1 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
};

/** What applying these items of an import plan does, a numbered line each. */
export function importItemLines(plan: ImportPlan, numbers: readonly number[]): string[] {
  const names = namesOf(plan);
  return plan.plan.items
    .filter((item) => numbers.includes(item.number))
    .map((item) => {
      const text =
        item.kind === "unused"
          ? `Remove ${names(item.remove)}: no mail found for it in the last year.`
          : item.kind === "duplicate"
            ? `Remove ${names(item.remove)}: the same as ${names(item.related)}, which stays.`
            : item.kind === "covered"
              ? `Remove ${names(item.remove)}: ${names(item.related)} already does all it does, for all its mail.`
              : `Merge ${names(item.remove)} into a new group "${clean(item.group!.name, 100)}" (${describeActions(item.group!.actions)}) with ${item.group!.members.length} senders: ${listWithin(item.group!.members.map((m) => clean(m.value, 320)), 1000)}.`;
      return `${item.number}. ${text}`;
    });
}

/** The consolidation plan email (spec: Importing and consolidating existing filters, step 4). Rule names are someone's wording, so they are quoted and flattened. */
export function renderConsolidationPlan(plan: ImportPlan): string {
  const names = namesOf(plan);
  const proposed = plan.plan.items.filter((i) => i.approvable);
  const conflicts = plan.plan.items.filter((i) => !i.approvable);
  const lines = [
    "Sifter backed up your Gmail filters to your Drive (JSON, and Gmail's own XML you can import in Gmail's settings) and took them over as rules. Nothing has changed yet.",
    "",
    proposed.length ? `Gmail filters now: ${plan.plan.before}. After this plan: ${plan.plan.after}.` : `Gmail filters now: ${plan.plan.before}. Sifter found nothing to consolidate.`,
  ];
  if (proposed.length) {
    lines.push("", "Proposed changes:");
    lines.push(...importItemLines(plan, proposed.map((i) => i.number)));
  }
  const more = plan.plan.mergesLeftOut;
  if (more) lines.push("", `${more} more ${more === 1 ? "merge" : "merges"} would make this plan too large to keep. Once this plan is applied, reply "new plan" to get ${more === 1 ? "it" : "them"}.`);
  if (conflicts.length) {
    lines.push("", "For you to decide (approving the plan doesn't change these; send a command to change or delete one):");
    for (const item of conflicts) {
      const trash = item.related.filter((id) => plan.snapshot[id]?.actions.trash);
      const keep = item.related.filter((id) => !trash.includes(id));
      lines.push(`${item.number}. ${names(trash)} ${trash.length === 1 ? "moves" : "move"} to Trash mail that ${names(keep)} ${keep.length === 1 ? "keeps" : "keep"}.`);
    }
  }
  if (plan.unmanaged.length) {
    lines.push("", "Left exactly as they are, because Sifter can't manage them:");
    for (const u of plan.unmanaged.slice(0, UNMANAGED_LISTED)) lines.push(`- ${u.search ? `${quotedName(u.search)}: ` : ""}${clean(u.reason, 300)}`);
    if (plan.unmanaged.length > UNMANAGED_LISTED) lines.push(`- and ${plan.unmanaged.length - UNMANAGED_LISTED} more.`);
  }
  if (proposed.length) {
    const expires = new Date(plan.expiresAt).toISOString().slice(0, 16).replace("T", " ");
    const example = proposed.slice(0, 2).map((i) => i.number).join(" ");
    lines.push("", `Reply "yes" to apply every proposed change, or "yes" and the numbers, such as "yes ${example}", to apply only those. This plan expires ${expires} UTC; after that, reply "new plan" to get a new one.`);
  }
  return lines.join("\n");
}

/** A rule's or filter's name in an email. It can hold a Gmail search with its own quotes; single quotes inside keep it one quoted unit. */
function quotedName(name: string): string {
  return `"${clean(name, 130).replace(/"/g, "'")}"`;
}

/** As many whole values as fit in `max` characters (always the first), then how many more there are. */
function listWithin(values: readonly string[], max: number): string {
  let text = values[0] ?? "";
  for (let i = 1; i < values.length; i++) {
    if (text.length + 2 + values[i]!.length > max) return `${text} and ${values.length - i} more`;
    text += `, ${values[i]}`;
  }
  return text;
}

/** What a rule that notifies does with mail another Gmail filter archives (decision 93). */
const ARCHIVED_MAIL = " It also acts on new mail that another filter keeps out of your inbox, but that can wait until the next new email reaches your inbox.";

/** "amount", "date" or "amount and date". */
function detailWords(details: NonNullable<Actions["notifyDetails"]>): string {
  return [...new Set(details)].sort().join(" and ");
}

function describeActions(actions: Actions): string {
  const parts: string[] = [];
  for (const label of actions.addLabels ?? []) parts.push(`label ${clean(label, 80)}`);
  if (actions.skipInbox) parts.push("skip inbox");
  if (actions.markRead) parts.push("mark read");
  if (actions.star) parts.push("star");
  if (actions.neverSpam) parts.push("never spam");
  if (actions.markNotImportant) parts.push("not important");
  if (actions.notify) {
    const extras = [...(actions.notifyDetails ? [detailWords(actions.notifyDetails)] : []), ...(actions.notifyLink ? [`"${clean(actions.notifyLink, 80)}" link`] : [])];
    parts.push(extras.length ? `send a Pushover notification with the email's ${extras.join(" and ")}` : "send a Pushover notification");
  }
  // Never cut short: the whole address is what the owner approves.
  if (actions.forwardTo) parts.push(`forward to ${actions.forwardTo}`);
  if (actions.trash) parts.push(actions.notify ? "then move to Trash" : "move to Trash");
  return parts.join(", ");
}
