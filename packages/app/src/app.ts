import { criteriaLength, DEFAULT_MAX_FILTER_CHARS, headersFromList, identifySender, type Actions, type SenderIdentity } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import type { ChangeStore } from "./changeStore.js";
import { buildPreview } from "./preview.js";
import { ChangeNotPendingError, PlanError, type CallerContext, type Change, type PlannedFilter, type RuleInput } from "./types.js";
import { validateRuleInput } from "./validate.js";

/** Pending changes expire after 7 days (spec: MCP server and the application API). */
export const CHANGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AppDependencies {
  mail: MailProvider;
  changes: ChangeStore;
  now?: () => number;
}

export interface PlanOptions {
  /** The change's ID; for email, the command's message ID. */
  changeId: string;
  /** A message whose headers are evidence for the sender (a reply's original). */
  messageId?: string;
  /** Also apply the actions to matching mail already in the mailbox. */
  processInbox: boolean;
}

/** The application API: every use case, shared by the email and MCP adapters. */
export function createApp(deps: AppDependencies) {
  const now = deps.now ?? Date.now;

  async function evidenceFor(ctx: CallerContext, messageId: string | undefined): Promise<SenderIdentity | undefined> {
    if (!messageId) return undefined;
    const message = await deps.mail.getMessage(messageId);
    return identifySender(headersFromList(message.headers), { addresses: ctx.ownerAddresses });
  }

  async function plan(ctx: CallerContext, input: unknown, evidence: SenderIdentity | undefined) {
    const rule = validateRuleInput(input, ctx, evidence);
    if (criteriaLength(rule.criteria) > DEFAULT_MAX_FILTER_CHARS) {
      throw new PlanError(`That filter is too long for Gmail (over ${DEFAULT_MAX_FILTER_CHARS} characters); split it or use a group.`);
    }
    const preview = await buildPreview(deps.mail, ctx, rule.criteria);
    return { rule, filters: filtersFor(rule), preview };
  }

  return {
    /** Validates a rule, compiles its filters and previews it, storing a pending change; touches nothing in Gmail. */
    async planRule(ctx: CallerContext, input: unknown, options: PlanOptions): Promise<Change> {
      const existing = await deps.changes.get(ctx.account, options.changeId);
      if (existing) return existing;
      const { rule, filters, preview } = await plan(ctx, input, await evidenceFor(ctx, options.messageId));
      const created = now();
      return deps.changes.createIfAbsent({
        id: options.changeId,
        account: ctx.account,
        kind: "rule",
        status: "pending",
        version: 1,
        rule,
        enforcement: "gmail",
        filters,
        processInbox: options.processInbox,
        preview,
        channel: ctx.channel,
        createdAt: created,
        expiresAt: created + CHANGE_TTL_MS,
      });
    },

    /** Re-plans a pending change with a revised rule, keeping its ID and options. */
    async revise(ctx: CallerContext, changeId: string, input: unknown, options: { messageId?: string } = {}): Promise<Change> {
      const change = await this.getPending(ctx, changeId);
      const { rule, filters, preview } = await plan(ctx, input, await evidenceFor(ctx, options.messageId));
      const revised: Change = { ...change, rule, filters, preview, version: change.version + 1 };
      await deps.changes.replace(revised, change.version);
      return revised;
    },

    /** The change, if it is still pending and not expired. */
    async getPending(ctx: CallerContext, changeId: string): Promise<Change> {
      const change = await deps.changes.get(ctx.account, changeId);
      if (!change) throw new ChangeNotPendingError(changeId, "doesn't exist");
      if (change.status !== "pending") throw new ChangeNotPendingError(changeId, `is ${change.status}`);
      if (now() > change.expiresAt) throw new ChangeNotPendingError(changeId, "has expired");
      return change;
    },
  };
}

export type App = ReturnType<typeof createApp>;

/** One filter per added label, since a Gmail filter adds only one; the other actions go on each. */
function filtersFor(rule: RuleInput): PlannedFilter[] {
  const { addLabels, ...rest } = rule.actions;
  if (!addLabels?.length) return [{ criteria: rule.criteria, actions: rule.actions }];
  return addLabels.map((label) => ({ criteria: rule.criteria, actions: { ...rest, addLabels: [label] } as Actions }));
}
