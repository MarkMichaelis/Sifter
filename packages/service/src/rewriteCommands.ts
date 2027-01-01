import { randomUUID } from "node:crypto";
import { AiOutputError, type AiClient, type DraftedRewrite, type RewriteDraftRequest } from "@sifter/ai";
import { DraftError, rewriterNamed, withoutSignOff, type Rewriter } from "@sifter/core";
import { PlanError, WOULD_TRASH_LABEL, type CallerContext, type ListedRewrite, type PlannedRewrite, type RewriteChange, type OwedRewriteNotice, type RewriteNotice, type Rewrites, type RewriteSample, type SampleRefusal, type TriedEmail } from "@sifter/app";
import type { MailProvider, MessageHeader } from "@sifter/gmail";
import { COMMAND_TAGS, SIFTER_COMMAND_HEADER, SIFTER_KIND_HEADER, SIFTER_REWRITE_HEADER, type Command } from "./commandIntake.js";
import { isPermanent } from "./permanent.js";
import type { ReplyKind } from "./pushover.js";
import { clean } from "./plainText.js";

/**
 * Rewrite rules by email (spec: Rewrite rules, steps 1, 4 and 8): what
 * Sifter says for each command, reply and notice. All of it is fixed words,
 * from here and the rewriter; none comes from the AI or from mail.
 */

/** An answer to a command: what kind it is, its text, and the rewrite change it is about. */
export interface RewriteAnswer {
  kind: "previewed" | "applied" | "undone" | "refused" | "not-available" | "not-pending";
  text: string;
  rewriteId?: string;
}

const NOT_SET_UP = "Sifter can't change what an email holds yet, because its settings have no rewrite key. Nothing was changed. The hosting guide says how to add one.";
const HOW = 'Reply "yes" to apply it. To leave things as they are, don\'t reply. For anything else, send a new command. Nothing was changed.';
const HOW_SAMPLE = "Sifter has no ready-made way to take parts out of that sender's emails, but it can make one from an example. Nothing was changed. Reply to one of that sender's emails, with what you want taken out of them, or that you want to see each item only once.";

const refused = (text: string): RewriteAnswer => ({ kind: "refused", text });

/** Runs `plan`, and answers with its reason when it can't be done. */
async function orRefused(plan: () => Promise<RewriteAnswer>): Promise<RewriteAnswer> {
  try {
    return await plan();
  } catch (error) {
    if (error instanceof PlanError) return refused(error.message);
    throw error;
  }
}

const alreadyOn = (rewriter: Rewriter): RewriteAnswer => ({ kind: "not-pending", text: `"${rewriter.title}" is already on. Nothing was changed. To turn it off, send: turn off "${rewriter.title}".` });

/** Plans turning a rewriter of the catalog on, and previews it; a "confirm" never skips this preview. */
export function planRewriteRule(rewrites: Rewrites | undefined, ctx: CallerContext, command: Pick<Command, "messageId">, rewriterName: string): Promise<RewriteAnswer> {
  return orRefused(async () => {
    if (!rewriterNamed(rewriterName)) return refused(HOW_SAMPLE);
    if (!rewrites) return { kind: "not-available", text: NOT_SET_UP };
    const { change, rewriter, already } = await rewrites.planOn(ctx, rewriterName, command.messageId);
    if (already) return alreadyOn(rewriter);
    return { kind: "previewed", text: renderOn(ctx.account, rewriter), rewriteId: change.id };
  });
}

// --- Personal rules (spec: Custom rewriters for each user) ---

/** How many of the owner's commands about one personal rule the AI reads. */
const MAX_ASKED = 6;
const MAX_ASKED_CHARS = 2000;
/** Answers that ask for no other rule, so they get fixed words, not a draft. */
const NO_WISH = /^(?:no|no,? thanks?(?: you)?|thanks?(?: you)?|stop|cancel|never ?mind|ok(?:ay)?)[.!\s]*$/i;

/**
 * Drafts a personal rule from the email the command replied to, and previews
 * it with what it would do to the sender's latest emails. The AI reads that
 * one email, and only here; whose mail the rule is for comes from code.
 */
export function planPersonalRewrite(ai: AiClient, rewrites: Rewrites | undefined, ctx: CallerContext, command: Pick<Command, "messageId">, about: { sampleId?: string | undefined; asked: readonly string[] }): Promise<RewriteAnswer> {
  return orRefused(async () => {
    const { sampleId } = about;
    if (sampleId === undefined) return refused(HOW_SAMPLE);
    if (!rewrites || !ai.draftRewrite) return { kind: "not-available", text: NOT_SET_UP };
    return (await retried(rewrites, ctx, command)) ?? draftAndPreview(ai, rewrites, ctx, command, { sampleId, asked: about.asked });
  });
}

/** A retry of a command whose rule was planned already: previewed again as it was, without the AI. */
async function retried(rewrites: Rewrites, ctx: CallerContext, command: Pick<Command, "messageId">): Promise<RewriteAnswer | undefined> {
  const change = await rewrites.getChange(ctx, command.messageId);
  return change?.definition && change.status === "pending" ? previewPersonal(rewrites, ctx, change) : undefined;
}

async function draftAndPreview(ai: AiClient, rewrites: Rewrites, ctx: CallerContext, command: Pick<Command, "messageId">, about: { sampleId: string; asked: readonly string[]; replaces?: RewriteChange }): Promise<RewriteAnswer> {
  const { sampleId, replaces } = about;
  const sample = await rewrites.readSample(ctx, sampleId);
  if ("refused" in sample) return refused(`${SAMPLE_REFUSED[sample.refused]} Nothing was changed.`);
  const blocked = await rewrites.blockedFor(ctx, sample.sender);
  if (blocked) return refused(blocked);
  const asked = about.asked.slice(-MAX_ASKED).map((text) => text.slice(0, MAX_ASKED_CHARS));
  let planned: PlannedRewrite | string = NO_DRAFT;
  let previous: RewriteDraftRequest["previous"] = replaces?.definition ? { draft: draftedBefore(replaces) } : undefined;
  // A draft that a check refuses gets one more try, with the reason.
  for (let tries = 0; tries < 2 && typeof planned === "string"; tries++) {
    const drafted = await draft(ai, { commands: asked, sample: sample.outline, ...(previous ? { previous } : {}) });
    if (drafted === undefined) return refused(CANNOT);
    try {
      if (drafted === "schema") throw new DraftError(drafted);
      // Only the owner's own words may lead to Trash, whatever the AI makes of them.
      const trash = drafted.trash && asked.some((text) => TRASH_WORDS.test(text));
      planned = await rewrites.planPersonal(ctx, drafted.draft, sample, { trash, changeId: command.messageId, sampleId, asked: [...asked], ...(replaces ? { replaces: replaces.id } : {}) });
    } catch (error) {
      if (!(error instanceof DraftError)) throw error;
      planned = problemOf(error.check);
      previous = { ...(drafted === "schema" ? {} : { draft: drafted }), problem: planned };
    }
  }
  if (typeof planned === "string") return refused(`Sifter couldn't make a rule from that email that is safe to run: ${planned} Nothing was changed. You can try again with other words, or reply to another email of that sender.`);
  return previewPersonal(rewrites, ctx, planned.change);
}

/** What the AI is shown of an earlier draft: not whose mail it is for. */
function draftedBefore({ definition, trash }: RewriteChange): DraftedRewrite {
  const { markers, blocks, operation } = definition!;
  return { draft: { markers, blocks, operation }, trash: trash !== undefined };
}

const TRASH_WORDS = /\b(?:trash|delet(?:e|es|ed|ing)|bin|discard|throw|get rid|remove (?:the|those|these|such) (?:whole |entire )?(?:e-?)?mails?)\b/i;

/** The AI's draft, a fixed word when it gave none that can be read, or undefined when the wish can't be met. */
async function draft(ai: AiClient, request: RewriteDraftRequest): Promise<DraftedRewrite | "schema" | undefined> {
  try {
    return await ai.draftRewrite!(request);
  } catch (error) {
    if (error instanceof AiOutputError) return "schema";
    throw error;
  }
}

const CANNOT = "Sifter can do two things to a sender's emails: take out the parts that the sender marks, such as with \"(Sponsor)\", and show each linked item only once. It found no way to do what you asked with either. Nothing was changed.";
const NO_DRAFT = "it found no way to tell the parts apart.";

const SAMPLE_REFUSED: Readonly<Record<SampleRefusal, string>> = {
  gone: "The email you replied to no longer exists.",
  place: "The email you replied to is one you sent, a draft or spam, so Sifter can't make a rule from it.",
  size: "The email you replied to is too large for Sifter to change.",
  body: "Sifter can't read the email you replied to for certain, so it can't change emails like it.",
  own: "The email you replied to is signed by your own domain, as all mail through its groups is, so Sifter can't tell who wrote it.",
  shared: "The email you replied to is signed by a service that many senders use, and doesn't name a signed mailing list, so Sifter can't tell this sender's mail from others'.",
  sender: "Sifter can't tell who sent the email you replied to.",
  sifter: "The email you replied to was made by Sifter. Reply to an original email of that sender instead.",
  signature: "The email you replied to has no valid signature of its sender's domain, so Sifter can't be sure who sent it.",
  recipient: "The email you replied to wasn't sent to one of your addresses, so Sifter leaves mail like it alone.",
  date: "The date in the email you replied to isn't when it arrived, so Sifter leaves mail like it alone.",
};

/** What a draft's failed check means, for the owner and for the AI's second try. */
function problemOf(check: string): string {
  if (check === "schema") return "the draft had a value that isn't allowed.";
  if (check === "markers") return "the texts that should tell this kind of email from others aren't in it.";
  if (check === "markers-in-parts") return "the texts that should tell this kind of email from others are inside parts that could go.";
  if (check === "too-few-parts") return "it found fewer than two parts.";
  if (check === "nothing-marked") return "no part's title ends with the mark.";
  if (check === "item-twice") return "the same item is in two parts.";
  if (check.startsWith("text-") && check !== "text-between-parts") return "the plain-text half of the email doesn't show the same parts as the formatted half.";
  if (check === "text-between-parts" || check === "part-in-grid") return "something about the parts stands outside them, and would stay behind.";
  return "the parts can't be taken out whole.";
}

async function previewPersonal(rewrites: Rewrites, ctx: CallerContext, change: RewriteChange): Promise<RewriteAnswer> {
  return { kind: "previewed", text: await renderPersonal(rewrites, ctx, change), rewriteId: change.id };
}

/** Sifter's own words, then the sender's emails as they would become. */
async function renderPersonal(rewrites: Rewrites, ctx: CallerContext, change: RewriteChange): Promise<string> {
  const definition = change.definition!;
  const tried = await rewrites.tryOut(ctx, change);
  const from = change.from && change.from !== definition.domain ? ` The one you replied to came from ${line(change.from)}.` : "";
  return renderOn(ctx.account, rewrites.rewriterOf(change), [
    `- It only handles emails signed by ${line(definition.domain)}${definition.listId === undefined ? "" : `, sent to the list ${line(definition.listId)}`}.${from}`,
  ], [
    ...(change.trash === "trial" ? [TRIAL] : []),
    "",
    tried.length ? "What it would have done with the latest of these emails, oldest first:" : "Sifter found no recent email of this kind to try it on.",
    ...tried.flatMap((email) => renderTried(email, change.trash === "trial")),
    ...(change.sampleId === undefined ? [] : ["", "For something else, reply with what should be different, and Sifter makes a new preview."]),
  ]);
}

const OUTCOME: Readonly<Record<TriedEmail["outcome"], string>> = {
  kept: "stays as it is",
  replaced: "replaced by a copy",
  trashed: "moved to Trash",
  left: "left alone, because it is another kind of email, or has too few or too many parts",
  failed: "left alone, because Sifter couldn't find its parts for certain",
};
const MAX_TITLES = 12;
const TRIAL = `- Moving emails to Trash starts with a trial, because nobody but you has checked this rule. For at least 14 days, an email with nothing new stays in your inbox with the label ${WOULD_TRASH_LABEL}. Once there were 3 or more, Sifter asks you whether to start. Then it also lists for you, once a week, what it moved to Trash.`;

function renderTried(email: TriedEmail, trial: boolean): string[] {
  const when = new Date(email.receivedAt).toISOString().slice(0, 10);
  const some = (items: readonly string[]) => [...items.slice(0, MAX_TITLES), ...(items.length > MAX_TITLES ? [`and ${items.length - MAX_TITLES} more`] : [])];
  const quoted = (text: string) => `"${line(text, 80) || "(no title)"}"`;
  return [
    "",
    `"${line(email.subject, 100)}" (${when}${email.isSample ? ", the one you replied to" : ""}): ${trial && email.outcome === "trashed" ? "would go to Trash after the trial" : OUTCOME[email.outcome]}.`,
    ...(email.removed.length ? ["  Taken out:", ...some(email.removed.map((r) => r.words ? `${quoted(r.title)}, then: ${line(r.words, 160)}` : quoted(r.title))).map((t) => `  - ${t}`)] : []),
    ...(email.kept.length ? [`  Kept: ${some(email.kept.map(quoted)).join(", ")}`] : []),
  ];
}

/** Text from an email or a definition, on one line, with nothing in it that can't be seen. */
const line = (text: string, max = 200) => clean(text, max);

/** Plans turning a rewrite rule off, and previews it. */
export async function planRewriteOff(rewrites: Rewrites, ctx: CallerContext, command: Pick<Command, "messageId">, rule: ListedRewrite): Promise<RewriteAnswer> {
  const { change, title, sender } = await rewrites.planOff(ctx, rule.rule.rewriter, command.messageId);
  return {
    kind: "previewed",
    rewriteId: change.id,
    text: [`This turns off "${line(title)}".`, `New ${line(sender)} emails then stay as they arrive. Copies Sifter already made stay as they are.`, "", 'Reply "yes" to turn it off. Nothing has changed yet.'].join("\n"),
  };
}

/** What the rule does, in the rewriter's own fixed words. */
function renderOn(account: string, rewriter: Rewriter, about: readonly string[] = [], results: readonly string[] = []): string {
  return [
    `"${line(rewriter.title)}" changes new emails from ${rewriter.sender} in ${account}:`,
    "",
    `- ${line(rewriter.removes, 1000)}`,
    ...about,
    "- It puts a copy without those parts in your inbox, in place of the original. The rest of the email stays as it was sent.",
    `- ${rewriter.whenNothingLeft}`,
    "- Originals go to Trash, where Gmail keeps them for 30 days. During that time, reply just \"undo\" to a copy to get its original back.",
    `- It handles these emails: ${rewriter.templates.join("; ")}. It leaves every other email from ${rewriter.sender} alone, and any email it can't read for certain.`,
    ...(rewriter.remembers ? [`- When you say yes, Sifter reads the ${rewriter.sender} emails of your last 30 days to learn what you have already seen. It doesn't change them.`] : []),
    ...results,
    "",
    'Reply "yes" to turn it on. Nothing has changed yet.',
  ].join("\n");
}

/** Answers a reply to Sifter's email about a rewrite change: a "yes" and an "undo" are read exactly, never by the AI, which reads only what a personal rule should do instead. */
export async function answerRewrite(ai: AiClient, rewrites: Rewrites | undefined, ctx: CallerContext, command: Command, id: string, words: { yes: RegExp; undo: RegExp }): Promise<RewriteAnswer> {
  const answer = (kind: RewriteAnswer["kind"], text: string): RewriteAnswer => ({ kind, text, rewriteId: id });
  if (!rewrites) return answer("not-available", NOT_SET_UP);
  const text = withoutSignOff(command.text);
  try {
    const about = await rewrites.getChange(ctx, id);
    if (about?.kind === "list") return { ...(await answerList(rewrites, ctx, about, text, words.undo)), rewriteId: id };
    if (words.undo.test(text)) return answer("undone", renderUndoneRewrite(await rewrites.undoChange(ctx, id)));
    if (words.yes.test(text)) {
      const change = await rewrites.apply(ctx, id, command.messageId);
      // Applied by an earlier yes, and the rule may have changed since.
      const rules = await rewrites.list(ctx).catch((error: unknown) => {
        // The change is in place, so a Sheet that can't be read for good doesn't make the answer a failure.
        if (isPermanent(error)) return undefined;
        throw error;
      });
      const now = rules?.find((r) => r.rule.rewriter === change.rewriter)?.state;
      if (rules && now !== (change.kind === "on" ? "on" : undefined)) return answer("not-pending", renderSince(change, now));
      return answer("applied", renderAppliedRewrite(change));
    }
    const again = await retried(rewrites, ctx, command);
    if (again) {
      // The stopped try may not have come to this.
      await rewrites.replaced(ctx, id);
      return again;
    }
    const waiting = await rewrites.getChange(ctx, id);
    if (ai.draftRewrite && text.trim() && !NO_WISH.test(text.trim()) && waiting?.status === "pending" && waiting.kind === "on" && waiting.definition && waiting.sampleId !== undefined) {
      return await draftAndPreview(ai, rewrites, ctx, command, { sampleId: waiting.sampleId, asked: [...(waiting.asked ?? []), command.text], replaces: waiting });
    }
  } catch (error) {
    if (error instanceof PlanError) return answer("refused", error.message);
    throw error;
  }
  return answer("not-available", HOW);
}

const titleOf = (change: RewriteChange) => line(change.title ?? rewriterNamed(change.rewriter)?.title ?? change.rewriter);

function renderAppliedRewrite(change: RewriteChange): string {
  const title = titleOf(change);
  if (change.trash === "on") return `"${title}" is on. From now on, an email with nothing new in it goes to Trash, and once a week Sifter lists those. Reply "undo" to turn the whole rule off.`;
  if (change.kind === "off") return `"${title}" is off. Reply "undo" to turn it on again.`;
  return `"${title}" is on for new mail. Reply "undo" to turn it off. To get one original back, reply just "undo" to its copy.`;
}

/** For a yes to a change applied earlier, when the rule isn't as it left it. */
function renderSince(change: RewriteChange, state: ListedRewrite["state"] | undefined): string {
  const is = state === undefined ? "off" : state === "on" ? "on" : state === "paused" ? "paused" : "off until you approve it again";
  return `That was applied before, and "${titleOf(change)}" is ${is} now. Nothing was changed. Send a new command to change that.`;
}

function renderUndoneRewrite(change: RewriteChange): string {
  const title = titleOf(change);
  if (change.kind === "on") return `"${title}" is off. Copies Sifter already made stay as they are.`;
  return change.wasOn ? `"${title}" is on again.` : `"${title}" was paused or off before, so it stays off. To turn it on, send a new command.`;
}

/** Answers a reply that says just "undo" to a copy Sifter made; undefined when the reply isn't that. */
export async function undoRewrittenEmail(rewrites: Rewrites | undefined, ctx: CallerContext, command: Command, undo: RegExp): Promise<RewriteAnswer | undefined> {
  const to = command.repliedTo;
  if (!rewrites || !to || to.isSifterReply || !rewrites.looksLikeCopy(to) || !undo.test(withoutSignOff(command.text))) return undefined;
  try {
    const result = await rewrites.undoCopy(ctx, to.messageId);
    return { kind: "undone", text: result === "already" ? "That email was already undone. Nothing was changed." : "The original email is back in your inbox, and the copy is in Trash. The rule stays on for new mail." };
  } catch (error) {
    if (error instanceof PlanError) return { kind: "refused", text: error.message };
    throw error;
  }
}

/** The command with the evidence a copy lost put back on the email it is about, so its sender counts as verified. */
export async function withCopyEvidence(rewrites: Rewrites | undefined, ctx: CallerContext, command: Command): Promise<Command> {
  const to = command.repliedTo;
  if (!rewrites || !to || to.isSifterReply || !rewrites.looksLikeCopy(to)) return command;
  const evidence: MessageHeader[] = await rewrites.copyEvidence(ctx, { id: to.messageId, headers: to.headers });
  return evidence.length ? { ...command, repliedTo: { ...to, headers: [...evidence, ...to.headers] } } : command;
}

/** The rewrite rules whose own words hold every word of the query, a plural as its singular too. */
export function matchingRewrites(rules: readonly ListedRewrite[], query: string | undefined): ListedRewrite[] {
  const words = (query ?? "").toLowerCase().split(/[\s"']+/).filter(Boolean);
  return rules.filter((r) => {
    const own = `${r.title} ${r.rule.rewriter} ${r.rule.senderDomains.join(" ")} ${r.sender} ${r.removes ?? ""} rewrite rule`.toLowerCase();
    return words.every((w) => own.includes(w) || own.includes(w.replace(/s$/, "")));
  });
}

const TRASH = { trial: "trying out moving emails to Trash", on: "also moving emails to Trash" } as const;
const STATE = { on: "on", paused: "paused, because Sifter couldn't change several emails", changed: "off until you approve it again" } as const;

/** One line for each rewrite rule in a list reply. */
export function rewriteLine(rule: ListedRewrite): { title: string; does: string; state: string } {
  return { title: rule.title, does: `changes new ${rule.sender} emails`, state: rule.state === "on" && rule.trash ? `${STATE.on}, ${TRASH[rule.trash]}` : STATE[rule.state] };
}

export interface NoticeDependencies {
  mail: MailProvider;
  rewrites: Rewrites;
  /** Tells the owner by Pushover that Sifter emailed. Never throws. */
  notify?: (kind: ReplyKind) => Promise<void>;
}

/** Sends each email Sifter owes the owner about a rewrite rule, and marks it sent. */
export async function sendRewriteNotices(deps: NoticeDependencies, ctx: CallerContext): Promise<void> {
  for (const owed of await deps.rewrites.owed(ctx)) {
    const { notice, name } = owed;
    const answers = notice.kind === "paused" ? owed.resumeId : notice.changeId;
    const sent = await deps.mail.send({
      to: [commandAddress(ctx.account)],
      subject: SUBJECT[notice.kind](line(owed.title)),
      text: await renderNotice(deps.rewrites, ctx, owed),
      headers: {
        [SIFTER_COMMAND_HEADER]: `rewrite-notice-${randomUUID()}`,
        [SIFTER_KIND_HEADER]: KIND[notice.kind],
        ...(answers === undefined ? {} : { [SIFTER_REWRITE_HEADER]: answers }),
      },
    });
    // The command filter archives mail to the command address; the owner should see this.
    await deps.mail.showInInbox([sent.id]);
    await deps.rewrites.told(ctx, name, notice);
    // A weekly list waits for no answer.
    if (notice.kind !== "trashed") await deps.notify?.(KIND[notice.kind]);
  }
}

const KIND = { paused: "rewrite-paused", reapprove: "rewrite-reapprove", trial: "rewrite-trial", trashed: "rewrite-trashed" } as const;
const SUBJECT: Readonly<Record<RewriteNotice["kind"], (title: string) => string>> = {
  paused: (title) => `Sifter paused "${title}"`,
  reapprove: (title) => `Sifter needs a new yes for "${title}"`,
  trial: (title) => `Should "${title}" start moving emails to Trash?`,
  trashed: (title) => `What "${title}" moved to Trash`,
};

async function renderNotice(rewrites: Rewrites, ctx: CallerContext, owed: OwedRewriteNotice): Promise<string> {
  const { notice } = owed;
  if (notice.kind === "trashed") return renderTrashed(rewrites, ctx, line(owed.title), notice.changeId);
  const rewriter = owed.rewriter!;
  if (notice.kind === "paused") return renderPaused(rewrites, ctx, rewriter, notice, owed.resumeId);
  return notice.kind === "trial" ? renderTrialEnd(rewrites, ctx, rewriter, notice.changeId) : renderReapproval(rewrites, ctx, rewriter, notice.changeId);
}

/** The emails a change names, as lines, each with its number. */
async function numbered(rewrites: Rewrites, ctx: CallerContext, changeId: string): Promise<string[]> {
  return (await rewrites.emailsIn(ctx, changeId)).map(({ subject, receivedAt, gone }, i) => `${i + 1}. ${gone ? "(no longer in your mailbox)" : `"${line(subject, 100) || "(no subject)"}" (${new Date(receivedAt).toISOString().slice(0, 10)})`}`);
}

async function renderTrialEnd(rewrites: Rewrites, ctx: CallerContext, rewriter: Rewriter, changeId: string): Promise<string> {
  return [
    `The trial of "${rewriter.title}" is over. These emails from ${rewriter.sender} had nothing new in them, so the rule would have moved them to Trash. They stay where they are:`,
    "",
    ...(await numbered(rewrites, ctx, changeId)),
    "",
    'Reply "yes" to start: from then on, such an email goes to Trash, where Gmail keeps it for 30 days, and once a week Sifter lists them, so you can get any of them back.',
    `If you don't reply, nothing changes: such emails stay in your inbox with the label ${WOULD_TRASH_LABEL}.`,
  ].join("\n");
}

async function renderTrashed(rewrites: Rewrites, ctx: CallerContext, title: string, changeId: string): Promise<string> {
  return [`"${title}" moved these emails to Trash, because nothing in them was new to you:`, "", ...(await numbered(rewrites, ctx, changeId)), "", HOW_LIST].join("\n");
}

const HOW_LIST = 'To get emails back, reply "undo" and their numbers, such as "undo 2" or "undo 1, 3", or "undo all". Gmail deletes what is in Trash after 30 days.';
/** "undo 2", "undo 1, 3 and 4" or "undo all", and nothing else. */
const UNDO_LISTED = /^undo\s+(all|#?\d{1,3}(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and\s+)?)#?\d{1,3}){0,199})\s*[.!]*$/i;

/** Answers a reply to a list of trashed emails: read by these fixed forms, never by the AI. */
async function answerList(rewrites: Rewrites, ctx: CallerContext, list: RewriteChange, text: string, undo: RegExp): Promise<RewriteAnswer> {
  // A bare "undo" is clear only when the list has one email.
  const asked = undo.test(text) ? (list.messageIds?.length === 1 ? "all" : undefined) : UNDO_LISTED.exec(text.trim())?.[1]?.toLowerCase();
  if (asked === undefined) return { kind: "not-available", text: `${HOW_LIST} Nothing was changed.` };
  const { restored, gone, unknown } = await rewrites.restoreListed(ctx, list.id, asked === "all" ? "all" : (asked.match(/\d+/g) ?? []).map(Number));
  const these = (numbers: number[]) => (numbers.length === 1 ? `Email ${numbers[0]} ` : `Emails ${numbers.join(", ")} `);
  return {
    kind: restored.length ? "undone" : "refused",
    text: [
      ...(restored.length ? [`${these(restored)}${restored.length === 1 ? "is" : "are"} out of Trash. The rule stays as it is.`] : []),
      ...(gone.length ? [`${these(gone)}no longer ${gone.length === 1 ? "exists" : "exist"}: Gmail deletes what is in Trash after 30 days.`] : []),
      ...(unknown.length ? [`The list has no number ${unknown.join(", ")}.`] : []),
      ...(restored.length ? [] : ["Nothing was changed."]),
    ].join(" "),
  };
}

const PAUSED_WHY: Readonly<Record<Extract<RewriteNotice, { kind: "paused" }>["why"], (sender: string) => string>> = {
  layout: (sender) => `They failed a check of their layout, so ${sender} may have changed how its emails are built. The rewriter may need new code.`,
  gmail: () => "Gmail refused a request, so this may pass.",
  volume: () => "It had moved many more emails to Trash in a day than its trial would have, so something may have changed in them. Sifter also lists for you what it moved.",
};

async function renderPaused(rewrites: Rewrites, ctx: CallerContext, rewriter: Rewriter, notice: Extract<RewriteNotice, { kind: "paused" }>, resumeId: string | undefined): Promise<string> {
  const resume = resumeId === undefined ? undefined : await rewrites.getChange(ctx, resumeId);
  return [
    notice.why === "volume" ? `Sifter paused "${rewriter.title}". New emails from ${rewriter.sender} stay as they arrive.` : `Sifter paused "${rewriter.title}", because it couldn't change 3 emails from ${rewriter.sender} today. Those emails are in your inbox as they arrived.`,
    "",
    PAUSED_WHY[notice.why](rewriter.sender),
    "",
    ...(resume?.definition
      ? ['To turn the rule on again as it was, reply "yes". This is what it does:', "", await renderPersonal(rewrites, ctx, resume)]
      : [`To turn the rule on again, send a new command, such as: ${rewriter.title.toLowerCase()}. Sifter shows you its preview first.`]),
  ].join("\n");
}

async function renderReapproval(rewrites: Rewrites, ctx: CallerContext, rewriter: Rewriter, changeId: string): Promise<string> {
  const change = await rewrites.getChange(ctx, changeId);
  const preview = change?.definition ? await renderPersonal(rewrites, ctx, change) : renderOn(ctx.account, rewriter);
  return [`Sifter's code for "${rewriter.title}" changed, so the rule is off until you approve it again. Until then, ${rewriter.sender} emails stay as they arrive.`, "", preview].join("\n");
}

function commandAddress(account: string): string {
  const at = account.lastIndexOf("@");
  return `${account.slice(0, at)}+${COMMAND_TAGS[0]}${account.slice(at)}`;
}
