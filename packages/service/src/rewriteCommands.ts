import { randomUUID } from "node:crypto";
import { rewriterNamed, withoutSignOff, type Rewriter } from "@sifter/core";
import { PlanError, type CallerContext, type ListedRewrite, type RewriteChange, type RewriteNotice, type Rewrites } from "@sifter/app";
import type { MailProvider, MessageHeader } from "@sifter/gmail";
import { COMMAND_TAGS, SIFTER_COMMAND_HEADER, SIFTER_KIND_HEADER, SIFTER_REWRITE_HEADER, type Command } from "./commandIntake.js";
import { isPermanent } from "./permanent.js";
import type { ReplyKind } from "./pushover.js";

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
const NO_REWRITER = "Sifter has no way to take parts out of that sender's emails. Nothing was changed. Each sender needs code written for its layout.";
const HOW = 'Reply "yes" to apply it. To leave things as they are, don\'t reply. For anything else, send a new command. Nothing was changed.';

/** Plans turning a rewriter on, and previews it; a "confirm" never skips this preview. */
export async function planRewriteRule(rewrites: Rewrites | undefined, ctx: CallerContext, command: Pick<Command, "messageId">, rewriterName: string): Promise<RewriteAnswer> {
  if (rewriterName === "none" || !rewriterNamed(rewriterName)) return { kind: "refused", text: NO_REWRITER };
  if (!rewrites) return { kind: "not-available", text: NOT_SET_UP };
  const { change, rewriter, already } = await rewrites.planOn(ctx, rewriterName, command.messageId);
  if (already) return { kind: "not-pending", text: `"${rewriter.title}" is already on. Nothing was changed. To turn it off, send: turn off "${rewriter.title}".` };
  return { kind: "previewed", text: renderOn(ctx.account, rewriter), rewriteId: change.id };
}

/** Plans turning a rewrite rule off, and previews it. */
export async function planRewriteOff(rewrites: Rewrites, ctx: CallerContext, command: Pick<Command, "messageId">, rule: ListedRewrite): Promise<RewriteAnswer> {
  const { change, rewriter } = await rewrites.planOff(ctx, rule.rule.rewriter, command.messageId);
  return {
    kind: "previewed",
    rewriteId: change.id,
    text: [`This turns off "${rewriter.title}".`, `New ${rewriter.sender} emails then stay as they arrive. Copies Sifter already made stay as they are.`, "", 'Reply "yes" to turn it off. Nothing has changed yet.'].join("\n"),
  };
}

/** What the rule does, in the rewriter's own fixed words. */
function renderOn(account: string, rewriter: Rewriter): string {
  return [
    `"${rewriter.title}" changes new emails from ${rewriter.sender} in ${account}:`,
    "",
    `- ${rewriter.removes}`,
    "- It puts a copy without those parts in your inbox, in place of the original. The rest of the email stays as it was sent.",
    `- ${rewriter.whenNothingLeft}`,
    "- Originals go to Trash, where Gmail keeps them for 30 days. During that time, reply just \"undo\" to a copy to get its original back.",
    `- It handles these emails: ${rewriter.templates.join("; ")}. It leaves every other email from ${rewriter.sender} alone, and any email it can't read for certain.`,
    ...(rewriter.remembers ? [`- When you say yes, Sifter reads the ${rewriter.sender} emails of your last 30 days to learn what you have already seen. It doesn't change them.`] : []),
    "",
    'Reply "yes" to turn it on. Nothing has changed yet.',
  ].join("\n");
}

/** Answers a reply to Sifter's email about a rewrite change: read exactly, never by the AI. */
export async function answerRewrite(rewrites: Rewrites | undefined, ctx: CallerContext, command: Command, id: string, words: { yes: RegExp; undo: RegExp }): Promise<RewriteAnswer> {
  const answer = (kind: RewriteAnswer["kind"], text: string): RewriteAnswer => ({ kind, text, rewriteId: id });
  if (!rewrites) return answer("not-available", NOT_SET_UP);
  const text = withoutSignOff(command.text);
  try {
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
  } catch (error) {
    if (error instanceof PlanError) return answer("refused", error.message);
    throw error;
  }
  return answer("not-available", HOW);
}

const titleOf = (change: RewriteChange) => rewriterNamed(change.rewriter)?.title ?? change.rewriter;

function renderAppliedRewrite(change: RewriteChange): string {
  const title = titleOf(change);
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
    const rewriter = rewriterNamed(r.rule.rewriter);
    const own = `${r.title} ${r.rule.rewriter} ${r.rule.senderDomains.join(" ")} ${rewriter?.sender ?? ""} ${rewriter?.removes ?? ""} rewrite rule`.toLowerCase();
    return words.every((w) => own.includes(w) || own.includes(w.replace(/s$/, "")));
  });
}

const STATE = { on: "on", paused: "paused, because Sifter couldn't change several emails", changed: "off until you approve it again" } as const;

/** One line for each rewrite rule in a list reply. */
export function rewriteLine(rule: ListedRewrite): { title: string; does: string; state: string } {
  const sender = rewriterNamed(rule.rule.rewriter)?.sender ?? rule.rule.senderDomains.join(", ");
  return { title: rule.title, does: `changes new ${sender} emails`, state: STATE[rule.state] };
}

export interface NoticeDependencies {
  mail: MailProvider;
  rewrites: Rewrites;
  /** Tells the owner by Pushover that Sifter emailed. Never throws. */
  notify?: (kind: ReplyKind) => Promise<void>;
}

/** Sends each email Sifter owes the owner about a rewrite rule, and marks it sent. */
export async function sendRewriteNotices(deps: NoticeDependencies, ctx: CallerContext): Promise<void> {
  for (const { rewriter, notice } of await deps.rewrites.owed(ctx)) {
    const sent = await deps.mail.send({
      to: [commandAddress(ctx.account)],
      subject: notice.kind === "paused" ? `Sifter paused "${rewriter.title}"` : `Sifter needs a new yes for "${rewriter.title}"`,
      text: notice.kind === "paused" ? renderPaused(rewriter, notice) : renderReapproval(ctx.account, rewriter),
      headers: {
        [SIFTER_COMMAND_HEADER]: `rewrite-notice-${randomUUID()}`,
        [SIFTER_KIND_HEADER]: notice.kind === "paused" ? "rewrite-paused" : "rewrite-reapprove",
        ...(notice.kind === "reapprove" ? { [SIFTER_REWRITE_HEADER]: notice.changeId } : {}),
      },
    });
    // The command filter archives mail to the command address; the owner should see this.
    await deps.mail.showInInbox([sent.id]);
    await deps.rewrites.told(ctx, rewriter.name, notice);
    await deps.notify?.(notice.kind === "paused" ? "rewrite-paused" : "rewrite-reapprove");
  }
}

function renderPaused(rewriter: Rewriter, notice: Extract<RewriteNotice, { kind: "paused" }>): string {
  return [
    `Sifter paused "${rewriter.title}", because it couldn't change 3 emails from ${rewriter.sender} today. Those emails are in your inbox as they arrived.`,
    "",
    notice.why === "layout" ? `They failed a check of their layout, so ${rewriter.sender} may have changed how its emails are built. The rewriter may need new code.` : "Gmail refused a request, so this may pass.",
    "",
    `To turn the rule on again, send a new command, such as: ${rewriter.title.toLowerCase()}. Sifter shows you its preview first.`,
  ].join("\n");
}

function renderReapproval(account: string, rewriter: Rewriter): string {
  return [`Sifter's code for "${rewriter.title}" changed, so the rule is off until you approve it again. Until then, ${rewriter.sender} emails stay as they arrive.`, "", renderOn(account, rewriter)].join("\n");
}

function commandAddress(account: string): string {
  const at = account.lastIndexOf("@");
  return `${account.slice(0, at)}+${COMMAND_TAGS[0]}${account.slice(at)}`;
}
