import {
  firstHeader,
  headersFromList,
  identifySender,
  parseListId,
  suggestMatch,
  toGmailSearchQuery,
  type Actions,
} from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import { AiOutputError, type AiClient, type RepliedToSummary } from "@sifter/ai";
import { ChangeNotPendingError, PlanError, type App, type CallerContext, type Change } from "@sifter/app";
import { SIFTER_CHANGE_HEADER, SIFTER_COMMAND_HEADER, type Command, type OwnerConfig } from "./commandIntake.js";

/** Applies a pending change (#26). It owns the change's status from here on. */
export interface ChangeApplier {
  apply(ctx: CallerContext, change: Change): Promise<{ summary: string }>;
}

export interface EmailAdapterDeps {
  mail: MailProvider;
  ai: AiClient;
  app: App;
  apply: ChangeApplier;
  owner: OwnerConfig;
}

export type CommandOutcome =
  | { kind: "already-answered" }
  | { kind: "previewed" | "applied" | "rephrase" | "refused" | "asked" | "not-available" | "not-pending"; sentId: string };

/** A reply to Sifter's preview that just says yes. */
const YES = /^(yes|yep|yeah|ok|okay|sure|apply( it)?|confirm(ed)?|go ahead|do it)( please)?[.!]*$/i;

/**
 * The email command adapter: answers one command in its own thread, once.
 * A command answering Sifter's preview applies it ("yes") or revises it;
 * any other command is interpreted and previewed, or applied at once when it
 * says a standalone "confirm" in the owner's own words.
 */
export async function respondToCommand(deps: EmailAdapterDeps, ctx: CallerContext, command: Command): Promise<CommandOutcome> {
  if (await alreadyAnswered(deps.mail, command)) return { kind: "already-answered" };

  const changeId = command.repliedTo?.isSifterReply ? command.repliedTo.sifterChangeId : undefined;
  if (changeId) return answerPreview(deps, ctx, command, changeId);

  let interpretation;
  try {
    interpretation = await deps.ai.interpret({
      command: command.text,
      ...(command.repliedTo ? { repliedTo: summarise(command, ctx) } : {}),
    });
  } catch (error) {
    if (error instanceof AiOutputError) return reply(deps, command, "rephrase", REPHRASE);
    throw error;
  }
  if (interpretation.intent === "unclear") return reply(deps, command, "asked", interpretation.question);
  if (interpretation.intent !== "create" && interpretation.intent !== "revise") {
    return reply(deps, command, "not-available", notAvailable(interpretation.intent));
  }

  let change: Change;
  try {
    change = await deps.app.planRule(ctx, interpretation.rule, {
      changeId: command.messageId,
      ...(command.repliedTo && !command.repliedTo.isSifterReply ? { messageId: command.repliedTo.messageId } : {}),
      processInbox: !command.options.newMailOnly,
    });
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", error.message);
    throw error;
  }
  if (command.options.applyWithoutPreview) return applyAndConfirm(deps, ctx, command, change);
  return reply(deps, command, "previewed", renderPreview(change), change.id);
}

async function answerPreview(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, changeId: string): Promise<CommandOutcome> {
  let change: Change;
  try {
    change = await deps.app.getPending(ctx, changeId);
  } catch (error) {
    if (error instanceof ChangeNotPendingError) {
      return reply(deps, command, "not-pending", "That preview is no longer pending (it was applied, or it expired after 7 days). Send the command again for a new preview.");
    }
    throw error;
  }
  if (YES.test(command.text.trim())) return applyAndConfirm(deps, ctx, command, change);

  let interpretation;
  try {
    interpretation = await deps.ai.interpret({ command: command.text, pendingRule: change.rule });
  } catch (error) {
    if (error instanceof AiOutputError) return reply(deps, command, "rephrase", REPHRASE, change.id);
    throw error;
  }
  if (interpretation.intent === "unclear") return reply(deps, command, "asked", interpretation.question, change.id);
  if (interpretation.intent !== "create" && interpretation.intent !== "revise") {
    return reply(deps, command, "not-available", notAvailable(interpretation.intent), change.id);
  }
  try {
    const revised = await deps.app.revise(ctx, change.id, interpretation.rule);
    return reply(deps, command, "previewed", renderPreview(revised), revised.id);
  } catch (error) {
    if (error instanceof PlanError) return reply(deps, command, "refused", error.message, change.id);
    throw error;
  }
}

async function applyAndConfirm(deps: EmailAdapterDeps, ctx: CallerContext, command: Command, change: Change): Promise<CommandOutcome> {
  const { summary } = await deps.apply.apply(ctx, change);
  const outcome = await reply(deps, command, "applied", summary, change.id);
  // Applied without a preview: the confirmation goes straight to Trash (spec step 6, decision 5).
  if (command.options.applyWithoutPreview && "sentId" in outcome) await deps.mail.trash([outcome.sentId]);
  return outcome;
}

/** Step 6: the command's thread already holds Sifter's reply to it. */
async function alreadyAnswered(mail: MailProvider, command: Command): Promise<boolean> {
  const thread = await mail.getThread(command.threadId, [SIFTER_COMMAND_HEADER]);
  return thread.some((m) => firstHeader(headersFromList(m.headers), SIFTER_COMMAND_HEADER)?.trim() === command.messageId);
}

/** Sends Sifter's reply in the command's thread; always the last thing done for a command. */
async function reply(
  deps: EmailAdapterDeps,
  command: Command,
  kind: Exclude<CommandOutcome["kind"], "already-answered">,
  text: string,
  changeId?: string,
): Promise<CommandOutcome> {
  const headers: Record<string, string> = { [SIFTER_COMMAND_HEADER]: command.messageId };
  if (changeId) headers[SIFTER_CHANGE_HEADER] = changeId;
  const subject = /^\s*re:/i.test(command.subject) ? command.subject : `Re: ${command.subject || "Sifter"}`;
  const sent = await deps.mail.send({
    to: [deps.owner.addresses[0] ?? deps.mail.account],
    subject,
    text,
    threadId: command.threadId,
    ...(command.rfcMessageId ? { inReplyTo: command.rfcMessageId, references: [...command.references, command.rfcMessageId] } : {}),
    headers,
  });
  return { kind, sentId: sent.id };
}

/** The replied-to message's headers, summarised for the AI as untrusted data. */
function summarise(command: Command, ctx: CallerContext): RepliedToSummary {
  const headers = headersFromList(command.repliedTo?.headers ?? []);
  const summary: RepliedToSummary = {};
  for (const [key, name] of [["from", "From"], ["sender", "Sender"], ["replyTo", "Reply-To"], ["to", "To"], ["subject", "Subject"]] as const) {
    const value = firstHeader(headers, name);
    if (value) summary[key] = value;
  }
  const listId = parseListId(firstHeader(headers, "List-ID"));
  if (listId) summary.listId = listId;
  try {
    summary.suggestedMatch = toGmailSearchQuery(suggestMatch(identifySender(headers, { addresses: ctx.ownerAddresses })).criteria);
  } catch {
    // No identifiable sender: the AI chooses from the headers alone.
  }
  return summary;
}

const REPHRASE = "Sorry, I couldn't turn that into a rule. Could you rephrase it? For example: \"Label these Receipts and skip the inbox.\"";

function notAvailable(intent: string): string {
  return `Sifter can't ${intent.replace(/_/g, " ")} by email yet. Nothing was changed.`;
}

/** The preview email, in plain text (spec: How you use it). */
export function renderPreview(change: Change): string {
  const { preview } = change;
  const count = `${preview.total} message${preview.total === 1 ? "" : "s"}`;
  const samples = preview.samples.length ? `, for example: ${preview.samples.map((s) => `'${s}'`).join(", ")}` : "";
  const lines = [
    `This matches ${count}${samples}.`,
    `Filter: \`${preview.query}\` → ${describeActions(change.rule.actions)}.`,
    `Rule name (the AI's wording): ${change.rule.name}`,
    change.processInbox
      ? "It also applies to matching mail already in your mailbox."
      : "It applies to new mail only.",
    "",
    "Reply \"yes\" to apply, or reply with what to change.",
  ];
  if (preview.rows.length) {
    const columns = ["Date", "Sender", "To", "Subject", "List", "Where", ...preview.columns, ...(preview.rows.some((r) => r.snippet) ? ["Match"] : [])];
    lines.push("", preview.total > preview.rows.length ? `The ${preview.rows.length} most recent of ${preview.total}:` : "Matching messages:", "", columns.join(" | "));
    for (const row of preview.rows) {
      const cells = [
        row.date.slice(0, 10),
        row.from ? `${row.sender} (From ${row.from})` : row.sender,
        row.to,
        row.subject,
        row.listId ?? "",
        `${row.location}, ${row.unread ? "unread" : "read"}`,
        ...preview.columns.map((c) => row.values[c] ?? ""),
        ...(preview.rows.some((r) => r.snippet) ? [row.snippet ?? ""] : []),
      ];
      lines.push(cells.map((c) => c.replace(/[\r\n|]+/g, " ")).join(" | "));
    }
  }
  return lines.join("\n");
}

function describeActions(actions: Actions): string {
  const parts: string[] = [];
  for (const label of actions.addLabels ?? []) parts.push(`label ${label}`);
  if (actions.skipInbox) parts.push("skip inbox");
  if (actions.markRead) parts.push("mark read");
  if (actions.star) parts.push("star");
  if (actions.neverSpam) parts.push("never spam");
  if (actions.markNotImportant) parts.push("not important");
  if (actions.trash) parts.push("move to Trash");
  return parts.join(", ");
}
