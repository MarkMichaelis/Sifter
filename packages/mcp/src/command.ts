import { randomUUID } from "node:crypto";
import { readCommandOptions } from "@sifter/core";
import { asInput, namesSubject, PlanError, type Change, type ListedRewrite, type PlanOptions, type StoredRule } from "@sifter/app";
import type { InterpretRequest } from "@sifter/ai";
import { changeData, groupData, ruleData, type Answer } from "./results.js";
import type { McpSession } from "./session.js";

/** An ID for a change planned by an MCP client. Email's changes are named for their command instead. */
export const newChangeId = (): string => `mcp-${randomUUID()}`;

const nothing = "Nothing was planned or changed.";

/**
 * Plans what a command in plain English asks for, as the same words by email
 * would (spec: MCP tools). It never applies anything, whatever the words say.
 */
export async function previewCommand(session: McpSession, text: string, messageId?: string): Promise<Answer> {
  const { app, ai, ctx } = session;
  const words = [text];
  const about = messageId === undefined ? undefined : await app.summariseMessage(ctx, messageId, words);
  if (messageId !== undefined && !about) throw new PlanError("That message isn't in the mailbox.");
  const email: Pick<InterpretRequest, "repliedTo"> = about ? { repliedTo: about } : {};
  const { newMailOnly } = readCommandOptions(text);
  // No ownWords: a client's text isn't certainly the owner's, so it can't name a forwarding address (spec: Safety for MCP).
  const options: PlanOptions = { changeId: newChangeId(), processInbox: !newMailOnly, senderWords: words, ...(messageId === undefined ? {} : { messageId }) };

  const asked = await ai.interpret({ command: text, ...email });
  switch (asked.intent) {
    case "create":
    case "revise":
      return planned(await app.planRule(ctx, asked.rule, { ...options, commandWords: words, subjectIsGuess: !namesSubject(text) }));
    case "add_to_group":
      return planned(await app.planAddMember(ctx, asked.group, asked.member, options));
    case "remove_from_group":
      return planned(await app.planRemoveMember(ctx, asked.group, asked.member, options));
    case "delete": {
      const rule = await theRule(asked.target);
      return "summary" in rule ? rule : planned(await app.planDelete(ctx, rule.id, { changeId: options.changeId }));
    }
    case "change": {
      const rule = await theRule(asked.target);
      if ("summary" in rule) return rule;
      const change = await ai.interpret({ command: text, pendingRule: asInput(rule), ...email });
      if (change.intent === "unclear") return question(change.question);
      if (change.intent !== "create" && change.intent !== "revise") return { summary: `Sifter read that as something other than a change of one rule. ${nothing}`, data: {} };
      return planned(await app.planRuleChange(ctx, rule.id, change.rule, options));
    }
    case "list":
      if (asked.group) {
        const group = await app.getGroup(ctx, asked.group);
        return group ? { summary: "The group.", data: { group: groupData(group) } } : { summary: "There is no group with that name.", data: {} };
      }
      return listedWith(await app.listRules(ctx, asked.target), asked.target ? undefined : await session.listRewrites?.());
    case "undo": {
      // The newest change still in place whose rule the words name, or the newest of all.
      const named = asked.target?.trim().toLowerCase();
      for (const entry of await app.listChanges(ctx)) {
        if (named && !entry.name.toLowerCase().includes(named)) continue;
        const change = await app.getChange(ctx, entry.changeId);
        if (change?.status === "applied") return { summary: `Nothing was undone yet. To undo this change, call undo_change with changeId "${change.id}".`, data: { change: changeData(change) } };
      }
      return { summary: "Sifter found no applied change to undo.", data: {} };
    }
    case "rewrite":
      return { summary: `Rewrite rules can only be turned on by email so far. ${nothing}`, data: {} };
    case "unclear":
      return question(asked.question);
  }

  /** The one rule the words name, or an answer that says why there isn't one (decision 34). */
  async function theRule(target: string): Promise<StoredRule | Answer> {
    const { matches } = await app.findRules(ctx, target);
    if (matches.length === 1) return matches[0]!;
    return matches.length
      ? { summary: `${matches.length} rules match those words. ${nothing} Call again with the full name of one, or use its ruleId.`, data: { rules: matches.slice(0, 20).map(ruleData) } }
      : { summary: `No rule matches those words. ${nothing}`, data: {} };
  }
}

/** The AI writes the question and may repeat the email's words in it, so it is data, not part of the summary. */
const question = (text: string): Answer => ({ summary: `Sifter needs to know more. ${nothing} Ask the person the question in the data, then call again with the whole command.`, data: { question: text } });

export const listedWith = (rules: readonly StoredRule[], rewrites: readonly ListedRewrite[] = []): Answer => ({
  summary: `${rules.length} rule${rules.length === 1 ? "" : "s"}.`,
  data: { rules: rules.map(ruleData), ...(rewrites.length ? { rewriteRules: rewrites.map(({ title, state }) => ({ title, state })) } : {}) },
});

/** The answer to every preview. */
export function planned(change: Change): Answer {
  const { total, checkedNewest } = change.preview;
  const warned = changeData(change).warnings.length ? " Tell the person the warnings in the data." : "";
  return {
    summary: `This is a preview; nothing has changed in Gmail. It matches ${checkedNewest ? "at least " : ""}${total} message${total === 1 ? "" : "s"} now.${warned} When the person wants it, call apply_change with changeId "${change.id}"; Sifter then asks them to confirm on its own page.`,
    data: { change: changeData(change) },
  };
}
