import { suggestMatch, toGmailSearchQuery, asksBeyondSender, exactSender, insistsOnThisSender, mentionsThisSender, namesThisSender, type Actions, type AnalysisFinding, analyzeRules, buildConsolidationPlan, criteriaLength, filterSearchQuery, filtersToJson, filtersToXml, importFilter, DEFAULT_MAX_FILTER_CHARS, enforcementFor, findPaymentDetail, NotifyDetail, headersFromList, identifySender, matchesHeaders, plainSubjectWords, SIFTER_CRITERIA, type Criteria, verifiedSenderDomain, type Enforcement, type GroupMember, type SenderIdentity } from "@sifter/core";
import { emailOf, notificationFor, notificationStatus, type RuleCodes, type RuleNotifier } from "./notify.js";
import type { MailMessage, MailProvider, MessageHeader } from "@sifter/gmail";
import { applyChange, asInput, checkFinished, checkGroupFits, groupMembers, mergeMembers, restoredFilters, ruleFilters, sameActions, sameMember, sameRule } from "./apply.js";
import { memberCriteria, normalMember } from "./members.js";
import { undoChange } from "./undo.js";
import type { ChangeStore } from "./changeStore.js";
import type { LogEntry, RuleStore, StatusLog, StoredGroup, StoredRule, UnmanagedFilter } from "./ruleStore.js";
import { UNMANAGED_LISTED, type ImportPlan, type ImportPlanStore } from "./importPlanStore.js";
import { cutText, buildPreview, getIfExists } from "./preview.js";
import { ChangeNotPendingError, ImportUnfinishedError, PlanError, RuleInput, type CallerContext, type Change } from "./types.js";
import { checkForwarding, filtersStillForwarding, forwardsNow, narrowed, type ForwardingFilter } from "./forwarding.js";
import { echoedRecipients, unusedQuotes } from "./commandCheck.js";
import { summariseEmail, type EmailSummary } from "./emailSummary.js";
import { asBodyWords, missedConditions } from "./repliedTo.js";
import { validateRuleInput } from "./validate.js";
import { checkForMail, checkKey } from "./importChecks.js";
import { applyImportPlan, checkNewImportPlan, unfinishedImport } from "./importApply.js";
import { undoImportPlan } from "./importUndo.js";

/** Imported rules are named for the filter they took over. */
const IMPORT_PREFIX = "import-";
/** How many filters are imported in one go: each takes a few calls to the rules Sheet, which allows about 60 reads and 60 writes a minute. */
const IMPORT_BATCH = 200;

/** The headers matchesHeaders reads, besides a rule's own header. */
const SIFTER_HEADERS = ["From", "To", "Cc", "Delivered-To", "List-Id", "Subject", "Message-ID", "Authentication-Results"];

/** Pending changes expire after 7 days (spec: MCP server and the application API). */
export const CHANGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The headers sender identity reads from an evidence message. */
const EVIDENCE_HEADERS = [
  "Message-ID",
  "From",
  "To",
  "Sender",
  "Reply-To",
  "List-Id",
  "Delivered-To",
  "X-Original-To",
  "X-Original-From",
  "X-Original-Sender",
  "Authentication-Results",
  "Return-Path",
];

export interface AppDependencies {
  mail: MailProvider;
  changes: ChangeStore;
  rules: RuleStore;
  /** Where filter backups are saved (the account's own Drive); without one, backupFilters refuses. */
  backups?: BackupStore;
  /** Where import plans are kept; without one, planImport refuses. */
  importPlans?: ImportPlanStore;
  /** Sends a rule's Pushover notification (decision 68); without one, a rule that notifies is refused. */
  notifier?: RuleNotifier;
  /** Finds verification codes for those notifications; without it, they show the subject. */
  codes?: RuleCodes;
  /** Records what happened to each email a rule notifies about or forwards; without it, nothing is recorded. */
  status?: StatusLog;
  /** The DKIM evidence of a rewritten copy's original, which the copy lost (spec: Rewrite rules, step 8); none for any other email. */
  copyEvidence?: (ctx: CallerContext, message: MailMessage) => Promise<MessageHeader[]>;
  now?: () => number;
}

/** Saves a backup file for an account; returns the file's ID. */
export interface BackupStore {
  save(account: string, name: string, mimeType: string, content: string): Promise<string>;
}

export interface PlanOptions {
  /** The change's ID; for email, the command's message ID. */
  changeId: string;
  /** A message whose headers are evidence for the sender (a reply's original). */
  messageId?: string;
  /** Also apply the actions to matching mail already in the mailbox. */
  processInbox: boolean;
  /** The owner's own words asking for the rule: a rule may forward only to an address written in them (decision 81). */
  ownWords?: readonly string[];
  /**
   * The owner didn't say the subject words are in the subject, so when the
   * replied-to email has them only elsewhere, the rule looks there (#204).
   */
  subjectIsGuess?: boolean;
  /** The owner's own words for the whole request, which the rule is checked against (#205); without them it isn't. */
  commandWords?: readonly string[];
  /** The owner's own words that may say "this sender", which is the evidence message's exact address (#208). */
  senderWords?: readonly string[];
}

/** The lines a notification shows for the values a rule asks for; one that isn't in the text says so. */
function detailLines(wanted: readonly NotifyDetail[], text: string): string[] {
  return NotifyDetail.options.filter((d) => wanted.includes(d)).map((d) => `${d === "amount" ? "Amount" : "Date"}: ${findPaymentDetail(d, text) ?? "not found"}`);
}

/** The rule with the sender's exact address, when the owner's words say "this sender" (#208). Anything invalid is left for validation to refuse. */
function forThisSender(input: unknown, words: readonly string[] | undefined, evidence: SenderIdentity | undefined): unknown {
  if (!words || !evidence?.address || !namesThisSender(words, evidence)) return input;
  const parsed = RuleInput.safeParse(input);
  if (!parsed.success) return input;
  const { name, criteria } = parsed.data;
  const exact = exactSender(criteria, evidence);
  if (exact === criteria) return input;
  // A rule that joins a group is named for its sender.
  const namedForSender = [...(criteria.from ?? []), ...(criteria.listId ?? [])].includes(name);
  return { ...parsed.data, criteria: exact, ...(namedForSender ? { name: evidence.address } : {}) };
}

/** Each way a group may hold a sender, narrowest first. */
function membersFor({ address, listId, domain }: SenderIdentity): GroupMember[] {
  return [
    ...(address ? [{ kind: "address" as const, value: address }] : []),
    ...(listId ? [{ kind: "listId" as const, value: listId }] : []),
    ...(domain ? [{ kind: "domain" as const, value: `@${domain}` }] : []),
  ];
}

const isSender = (member: GroupMember, evidence: SenderIdentity) => membersFor(evidence).some((m) => sameMember(m, member));

/** Whether a message's usual headers alone decide if it meets the criteria. A header of the rule's own is left to Gmail, which may read it more loosely than Sifter. */
const checkableByHeaders = (criteria: Criteria) => Object.entries(criteria).every(([k, v]) => v === undefined || (k !== "header" && SIFTER_CRITERIA.has(k as keyof Criteria) && (k !== "subjectWords" || plainSubjectWords(v as string))));

/** Whose matching the preview shows: Gmail's for a rule that forwards, since its filter decides what is sent on. */
export const previewedBy = (rule: Pick<RuleInput, "actions">, enforcement: Enforcement): Enforcement => (rule.actions.forwardTo ? "gmail" : enforcement);

/**
 * The rule without the recipients the AI made up from its sender (#205). Only
 * for a command that isn't a reply: a reply's rule is checked against the
 * replied-to email itself. Anything else is left for validation to refuse.
 */
function withoutEchoedRecipients(ctx: CallerContext, input: unknown, options: PlanOptions): { input: unknown; droppedTo?: string[] } {
  const parsed = RuleInput.safeParse(input);
  if (!parsed.success || !options.commandWords || options.messageId) return { input };
  const droppedTo = echoedRecipients(parsed.data, options.commandWords, ctx.ownerAddresses);
  if (!droppedTo.length) return { input };
  const { to, ...rest } = parsed.data.criteria;
  const kept = to?.filter((t) => !droppedTo.includes(t));
  return { input: { ...parsed.data, criteria: { ...rest, ...(kept?.length ? { to: kept } : {}) } }, droppedTo };
}

/** The application API: every use case, shared by the email and MCP adapters. */
export function createApp(deps: AppDependencies) {
  const now = deps.now ?? Date.now;

  async function evidenceFor(ctx: CallerContext, messageId: string | undefined): Promise<SenderIdentity | undefined> {
    if (!messageId) return undefined;
    const message = await getIfExists(deps.mail, messageId, EVIDENCE_HEADERS);
    if (!message) return undefined;
    const verified = (await deps.copyEvidence?.(ctx, message)) ?? [];
    return identifySender(headersFromList([...verified, ...message.headers]), { addresses: ctx.ownerAddresses });
  }

  async function plan(ctx: CallerContext, input: unknown, messageId: string | undefined, ownWords: readonly string[], senderWords?: readonly string[], changing?: StoredRule) {
    const evidence = await evidenceFor(ctx, messageId);
    let rule = validateRuleInput(forThisSender(input, senderWords, evidence), ctx, evidence, undefined, changing?.criteria);
    const forwarding = await checkForwarding(deps.mail, ctx, rule, ownWords, evidence?.via?.address);
    // A rule joining an existing group takes the group's actions, so the preview shows what will happen.
    const group = rule.group ? await deps.rules.getGroup(ctx.account, rule.group) : undefined;
    if (group) rule = { ...rule, actions: group.actions };
    const joining = rule.group ? groupMembers(rule.criteria) : undefined;
    if (rule.group && joining) checkGroupFits(deps.rules, group?.name ?? rule.group, mergeMembers(group?.members ?? [], joining));
    if (criteriaLength(rule.criteria) > DEFAULT_MAX_FILTER_CHARS) {
      throw new PlanError(`That filter is too long for Gmail (over ${DEFAULT_MAX_FILTER_CHARS} characters); split it or use a group.`);
    }
    if (rule.actions.notify && !deps.notifier) {
      throw new PlanError('Pushover isn\'t set up for this mailbox, so Sifter can\'t send notifications. Add "pushover": { "userKey", "appToken" } to its settings, then send the command again.');
    }
    let enforcement = (changing && keptEnforcement(ctx, rule, evidence, changing)) ?? enforcementFor(rule.criteria, rule.actions);
    let missesRepliedTo = messageId ? await missedConditions(deps.mail, messageId, rule.criteria, previewedBy(rule, enforcement)) : undefined;
    if (messageId && missesRepliedTo?.includes("header") && (await sifterFinds(ctx, rule, evidence, messageId, enforcement, changing?.criteria))) {
      enforcement = "sifter";
      missesRepliedTo = undefined;
    }
    // A change often leaves out the very email the rule was made from, so that is no warning.
    if (changing) missesRepliedTo = undefined;
    const preview = await buildPreview(deps.mail, ctx, rule.criteria, previewedBy(rule, enforcement));
    const reliesOnHeader = rule.criteria.header && enforcement === "gmail" && !narrowed(rule.criteria, ctx, evidence?.via?.address);
    return {
      rule,
      enforcement,
      filters: ruleFilters(rule.criteria, rule.actions, enforcement),
      preview,
      ...(evidence && senderWords && asksBeyondSender(senderWords, evidence) ? { beyondSender: true as const } : {}),
      ...(forwarding ? { forwarding } : {}),
      ...(missesRepliedTo ? { missesRepliedTo } : {}),
      ...(reliesOnHeader ? { reliesOnHeader: true as const } : {}),
    };
  }

  /**
   * Whether Sifter's own check finds the replied-to email by a header when
   * Gmail's search for the same rule misses it, so the rule works only if
   * Sifter enforces it (decision 113). Never for a rule that forwards:
   * Gmail's filter does that, so the preview warns instead.
   */
  async function sifterFinds(ctx: CallerContext, rule: RuleInput, evidence: SenderIdentity | undefined, messageId: string, enforcement: Enforcement, kept?: Criteria): Promise<boolean> {
    if (enforcement === "sifter" || rule.actions.forwardTo) return false;
    if (!sifterMay(ctx, rule, evidence, kept)) return false;
    return (await missedConditions(deps.mail, messageId, rule.criteria, "sifter")) === undefined;
  }

  /** Whether Sifter's own check can enforce a rule: every condition is one it can check, and the rule is safe under it. */
  function sifterMay(ctx: CallerContext, rule: RuleInput, evidence: SenderIdentity | undefined, kept?: Criteria): boolean {
    try {
      validateRuleInput(rule, ctx, evidence, "sifter", kept);
      return true;
    } catch (error) {
      if (error instanceof PlanError) return false;
      throw error;
    }
  }

  /**
   * Who enforces a changed rule: Sifter still does for one it enforces whose
   * header stays the same, as applied rules aren't converted (decision 113).
   */
  function keptEnforcement(ctx: CallerContext, rule: RuleInput, evidence: SenderIdentity | undefined, changing: StoredRule): Enforcement | undefined {
    const [now, then] = [rule.criteria.header, changing.criteria.header];
    const same = now && then && now.name.toLowerCase() === then.name.toLowerCase() && now.value === then.value;
    return same && changing.enforcement === "sifter" && !rule.actions.forwardTo && sifterMay(ctx, rule, evidence, changing.criteria) ? "sifter" : undefined;
  }

  /**
   * Plans the new version of a rule (#222). "This sender" narrows it only when
   * the owner insists on it, since the rule's own match was settled before.
   */
  async function planReplacement(ctx: CallerContext, before: StoredRule, input: unknown, messageId: string | undefined, ownWords: readonly string[], senderWords: readonly string[]) {
    const group = before.group?.toLowerCase();
    const planned = await plan(ctx, input, messageId, ownWords, insistsOnThisSender(senderWords) ? senderWords : undefined, before);
    const asked = RuleInput.safeParse(input);
    if (group && asked.success && planned.rule.group?.toLowerCase() === group && !sameActions(asked.data.actions, planned.rule.actions)) {
      throw new PlanError(`The rule "${before.name}" is in the group "${before.group}", and every sender in a group gets the group's actions, so this rule can't do something else there. To give it actions of its own, say to take the rule out of the group as well.`);
    }
    if (sameRule(planned.rule, before) && planned.rule.name === before.name) {
      throw new PlanError(`The rule "${before.name}" does that already, so there is nothing to change.`);
    }
    return { ...planned, ...((await earlierFilterStays(ctx, before, planned)) ? { earlierFilterStays: true as const } : {}) };
  }

  /** Whether an adopted filter, which Sifter never deletes, goes on doing what the new version no longer does. */
  async function earlierFilterStays(ctx: CallerContext, before: StoredRule, planned: Awaited<ReturnType<typeof plan>>): Promise<boolean> {
    if (before.group && !before.filterIds.length) {
      const stays = planned.rule.group?.toLowerCase() === before.group.toLowerCase() ? (groupMembers(planned.rule.criteria) ?? []) : [];
      const leaves = (groupMembers(before.criteria) ?? []).some((m) => !stays.some((s) => sameMember(s, m)));
      return leaves && !!(await deps.rules.getGroup(ctx.account, before.group))?.adoptedFilterIds.length;
    }
    const goesOn = new Set(planned.filters.map((f) => JSON.stringify(f)));
    const made = restoredFilters(before);
    // A rule's filters are in the order they are planned; a record that doesn't fit that counts as staying.
    return before.filterIds.some((id, i) => before.adoptedFilterIds.includes(id) && (made.length !== before.filterIds.length || !goesOn.has(JSON.stringify(made[i]))));
  }

  /** The address a rule forwards to now, which the owner settled before (decision 81). */
  const keptAddress = async (rule: StoredRule): Promise<string[]> => ((await forwardsNow(deps.mail, rule)) ? [rule.actions.forwardTo!] : []);

  /**
   * The plan with its subject words looked for in the whole email instead,
   * when they are the only condition the replied-to email misses and the
   * result is valid and matches it; otherwise undefined (#204).
   */
  async function movedFromSubject(ctx: CallerContext, planned: Awaited<ReturnType<typeof plan>>, messageId: string | undefined, ownWords: readonly string[]) {
    const { subjectWords, ...rest } = planned.rule.criteria;
    const [missed, ...others] = planned.missesRepliedTo ?? [];
    // Sifter checks its own rules by headers alone, so those can't look in the body.
    if (missed !== "subjectWords" || others.length || !subjectWords || rest.hasWords || planned.enforcement === "sifter") return undefined;
    const hasWords = asBodyWords(subjectWords);
    if (!hasWords) return undefined;
    try {
      const moved = await plan(ctx, { ...planned.rule, criteria: { ...rest, hasWords } }, messageId, ownWords);
      return moved.missesRepliedTo ? undefined : { ...moved, movedFromSubject: subjectWords };
    } catch (error) {
      if (error instanceof PlanError) return undefined;
      throw error;
    }
  }

  /**
   * Records each rule whose Gmail filter forwards mail like a new message
   * (spec: The Status tab). Gmail forwards by itself and says nothing about
   * it, so the row only says that the message matches. Headers decide where
   * they can, at no cost; any other condition is left to Gmail's own search.
   */
  function recordForwards(ctx: CallerContext, rules: readonly StoredRule[], messageId: string): void {
    const forwarding = rules.filter((r) => r.actions.forwardTo);
    if (!forwarding.length) return;
    deps.status?.(async (put) => {
      const message = await getIfExists(deps.mail, messageId, SIFTER_HEADERS);
      // Filters see only mail that arrives, and Gmail forwards no spam.
      if (!message || message.labelIds.some((l) => l === "SENT" || l === "DRAFT" || l === "SPAM")) return;
      const headers = headersFromList(message.headers);
      for (const rule of forwarding) {
        const matches = checkableByHeaders(rule.criteria)
          ? matchesHeaders(rule.criteria, headers)
          : // Gmail searches by the second, so start just before the message.
            (await deps.mail.search(rule.criteria, { receivedSince: message.internalDate - 1000, includeSpamTrash: true })).ids.includes(messageId);
        if (!matches) continue;
        await put({
          id: `${messageId} forward ${rule.id}`,
          ...emailOf(ctx.account, message, headers),
          what: `Forward to ${rule.actions.forwardTo}`,
          rule: rule.name,
          status: "The email matches the rule. Gmail does the forwarding and doesn't tell Sifter whether it was sent.",
        });
      }
    });
  }

  return {
    /** Validates a rule, compiles its filters and previews it, storing a pending change; touches nothing in Gmail. */
    async planRule(ctx: CallerContext, input: unknown, options: PlanOptions): Promise<Change> {
      const existing = await deps.changes.get(ctx.account, options.changeId);
      if (existing) return existing;
      const ownWords = options.ownWords ?? [];
      const { input: asked, droppedTo } = withoutEchoedRecipients(ctx, input, options);
      const asGiven = await plan(ctx, asked, options.messageId, ownWords, options.senderWords);
      const moved = options.subjectIsGuess ? await movedFromSubject(ctx, asGiven, options.messageId, ownWords) : undefined;
      const planned = moved ? { ...moved, ...(asGiven.beyondSender ? { beyondSender: true as const } : {}) } : asGiven;
      const unusedWords = options.commandWords ? unusedQuotes(planned.rule, options.commandWords) : [];
      const created = now();
      return deps.changes.createIfAbsent({
        ...(options.messageId ? { evidenceMessageId: options.messageId } : {}),
        id: options.changeId,
        account: ctx.account,
        kind: "rule",
        status: "pending",
        version: 1,
        ...planned,
        ...(droppedTo ? { droppedTo } : {}),
        ...(unusedWords.length ? { unusedWords } : {}),
        processInbox: options.processInbox,
        channel: ctx.channel,
        createdAt: created,
        expiresAt: created + CHANGE_TTL_MS,
      });
    },

    /**
     * Plans a new version of an applied rule, which keeps its ID (#222): as
     * planRule, it stores a pending change and touches nothing in Gmail.
     */
    async planRuleChange(ctx: CallerContext, ruleId: string, input: unknown, options: Pick<PlanOptions, "changeId" | "messageId" | "processInbox" | "ownWords" | "senderWords">): Promise<Change> {
      const existing = await deps.changes.get(ctx.account, options.changeId);
      if (existing) return existing;
      const before = await deps.rules.getRule(ctx.account, ruleId);
      if (!before) throw new PlanError("That rule doesn't exist any more, so it can't be changed. Send a new command to create it.");
      await checkFinished(deps, ctx, before);
      // The email the rule was made from is still evidence for its sender, when the command isn't about another one.
      const evidenceMessageId = options.messageId ?? (await deps.changes.get(ctx.account, before.changeId))?.evidenceMessageId;
      const planned = await planReplacement(ctx, before, input, evidenceMessageId, [...(options.ownWords ?? []), ...(await keptAddress(before))], options.senderWords ?? []);
      const created = now();
      return deps.changes.createIfAbsent({
        ...(evidenceMessageId ? { evidenceMessageId } : {}),
        id: options.changeId,
        account: ctx.account,
        kind: "change",
        ruleId,
        before,
        status: "pending",
        version: 1,
        ...planned,
        processInbox: options.processInbox,
        channel: ctx.channel,
        createdAt: created,
        expiresAt: created + CHANGE_TTL_MS,
      });
    },

    /** A rule as it is recorded now, by its ID. */
    getRule(ctx: CallerContext, ruleId: string): Promise<StoredRule | undefined> {
      return deps.rules.getRule(ctx.account, ruleId);
    },

    /** Re-plans a pending change with a revised rule, keeping its ID and options. */
    async revise(ctx: CallerContext, changeId: string, input: unknown, options: { messageId?: string; ownWords?: readonly string[]; senderWords?: readonly string[] } = {}): Promise<Change> {
      const change = await this.getPending(ctx, changeId);
      if (change.kind !== "rule" && change.kind !== "change") throw new PlanError("Only a new rule can be changed this way. Send a new command instead.");
      const evidenceMessageId = options.messageId ?? change.evidenceMessageId;
      const words = options.senderWords ?? [];
      // A domain asked for before stays through a mere mention of the sender (#208).
      const staysWide = change.beyondSender && !insistsOnThisSender(words);
      const ownWords = [
        ...(options.ownWords ?? []),
        // The address the pending rule already forwards to came from the owner's words when it was planned.
        ...(change.rule.actions.forwardTo ? [change.rule.actions.forwardTo] : []),
        ...(change.before ? await keptAddress(change.before) : []),
      ];
      const planned = change.before
        ? await planReplacement(ctx, change.before, input, evidenceMessageId, ownWords, words)
        : await plan(ctx, input, evidenceMessageId, ownWords, staysWide ? undefined : words);
      // A revised rule needs a new yes, so it no longer waits on the old one; what was found wrong with the old rule goes with it.
      const { forwarding: _forwarding, waitingSince: _waiting, missesRepliedTo: _misses, movedFromSubject: _moved, droppedTo: _dropped, unusedWords: _unused, beyondSender: _beyond, reliesOnHeader: _relies, earlierFilterStays: _stays, ...rest } = change;
      const revised: Change = {
        ...rest,
        ...(evidenceMessageId ? { evidenceMessageId } : {}),
        ...planned,
        ...(staysWide ? { beyondSender: true as const } : {}),
        version: change.version + 1,
      };
      // Only while still pending: an apply that took the change meanwhile keeps it.
      // Nor may one that took it and went back to pending have left filters this revision doesn't know of.
      const left = (c: Change) => (c.progress?.createdFilterIds ?? []).join();
      await deps.changes.replace(revised, change.version, (s) => s.status === "pending" && left(s) === left(change));
      return revised;
    },

    /** The change in whatever status it is in, or undefined; a pending change past its expiry counts as gone. */
    async getChange(ctx: CallerContext, changeId: string): Promise<Change | undefined> {
      const change = await deps.changes.get(ctx.account, changeId);
      if (!change || (change.status === "pending" && now() > change.expiresAt)) return undefined;
      return change;
    },

    /**
     * Applies the rules Sifter enforces itself to one new message (spec:
     * Sifter-enforced rules): when the message is in the inbox, each such rule
     * whose criteria its headers meet has its actions applied. A rule that
     * notifies also acts on received mail outside the inbox, which a Gmail
     * filter archived (decision 93). Returns the IDs of the rules that acted.
     * The caller runs it once per new message; a repeat after a crash can
     * only push again, and the other actions repeat harmlessly.
     */
    async enforceRules(ctx: CallerContext, messageId: string): Promise<string[]> {
      const all = await deps.rules.listRules(ctx.account);
      recordForwards(ctx, all, messageId);
      const rules = all.filter((r) => r.enforcement === "sifter");
      if (!rules.length) return [];
      const names = rules.flatMap((r) => (r.criteria.header ? [r.criteria.header.name] : []));
      const message = await getIfExists(deps.mail, messageId, [...new Set([...SIFTER_HEADERS, ...names])]);
      if (!message) return [];
      const inInbox = message.labelIds.includes("INBOX");
      // Outside the inbox, only received mail that a filter archived: not the owner's own, Spam or Trash.
      if (!inInbox && message.labelIds.some((l) => l === "SENT" || l === "DRAFT" || l === "SPAM" || l === "TRASH")) return [];
      const headers = headersFromList(message.headers);
      const matching = rules.filter((r) => (inInbox || r.actions.notify) && matchesHeaders(r.criteria, headers));
      if (!matching.length) return [];
      // Everything but taking the message out of the inbox first, rule by rule; one failing doesn't stop the others.
      // With a notification due, marking it read waits for the push too, so an alert nobody was told of stays unread.
      const notifies = matching.some((r) => r.actions.notify);
      const failures: unknown[] = [];
      for (const rule of matching) {
        const { skipInbox: _skip, trash: _trash, notify: _notify, notifyLink: _link, notifyDetails: _details, forwardTo: _forward, ...rest } = rule.actions;
        if (notifies) delete rest.markRead;
        if (!Object.values(rest).some((v) => v === true || (Array.isArray(v) && v.length > 0))) continue;
        try {
          await deps.mail.applyActions([messageId], rest as Actions);
        } catch (error) {
          failures.push(error);
        }
      }
      // While anything failed the message stays where it is, so a retry runs every matching rule again.
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, `${failures.length} of Sifter's rules failed on message ${messageId}.`);
      // Then one notification, however many rules ask. If it didn't go through, the message stays where
      // it is, so an alert is never trashed unseen (decision 68).
      if (notifies) {
        // A notifier that throws counts as not sent.
        // The body is read at most once. A rule that names a link has its links used only from a verified sender, the only
        // mail whose link can be pushed. A failed read pushes the Gmail link: the alert matters more than its button.
        const words = matching.flatMap((r) => (r.actions.notify && r.actions.notifyLink ? [r.actions.notifyLink] : []));
        const linked = words.length > 0 && !!verifiedSenderDomain(headers);
        // A code email's push shows the code alone, which copies in one step, in place of the subject (decision 85).
        const code = await deps.codes?.find(messageId);
        // The amount and date a rule asks for, from any sender, since only the values themselves are pushed (decision 93).
        const wanted = code ? [] : matching.flatMap((r) => (r.actions.notify ? (r.actions.notifyDetails ?? []) : []));
        const body = linked || wanted.length ? await getIfExists(deps.mail, messageId, [], true).catch(() => undefined) : undefined;
        const links = linked ? (body?.links ?? []) : [];
        const details = detailLines(wanted, body?.text ?? "");
        const note = { ...notificationFor(ctx.account, headers, matching.some((r) => r.actions.trash), words.length ? { words, links } : undefined, ctx.ownerAddresses, details), ...code };
        let reason: string | undefined;
        const sent = deps.notifier ? await deps.notifier.notify(note, (why) => void (reason = why)).catch(() => false) : false;
        deps.status?.((put) =>
          put({
            id: `${messageId} notification`,
            ...emailOf(ctx.account, message, headers),
            what: "Phone notification",
            rule: matching.filter((r) => r.actions.notify).map((r) => r.name).join(", "),
            status: deps.notifier ? notificationStatus(sent, reason) : "Failed: this mailbox has no Pushover keys.",
          }),
        );
        if (sent && code) deps.codes?.sent(messageId);
        if (!sent) return matching.map((r) => r.id);
      }
      // Then out of the inbox in one call: Trash when any rule asks (it leaves the inbox too), else archive;
      // with a notification, marking read goes in the same call.
      const markRead = notifies && matching.some((r) => r.actions.markRead) ? { markRead: true } : {};
      if (matching.some((r) => r.actions.trash)) await deps.mail.applyActions([messageId], { trash: true, ...markRead } as Actions);
      else if (matching.some((r) => r.actions.skipInbox)) await deps.mail.applyActions([messageId], { skipInbox: true, ...markRead } as Actions);
      else if (markRead.markRead) await deps.mail.applyActions([messageId], markRead as Actions);
      return matching.map((r) => r.id);
    },

    /**
     * Backs up every filter in the mailbox, before Sifter changes any of them
     * (spec: Importing and consolidating existing filters): a JSON file with
     * every field, and an XML file in Gmail's own format that Gmail's settings
     * can import back. Touches no filter. Returns how many filters were saved,
     * how many forward mail, and the two files' IDs.
     */
    async backupFilters(ctx: CallerContext): Promise<{ filters: number; forwarding: number; fileIds: string[] }> {
      if (!deps.backups) throw new Error("No backup store is configured, so filters can't be backed up.");
      const filters = await deps.mail.listFilters();
      const exportedAt = new Date(now()).toISOString();
      const stamp = exportedAt.replace(/\.\d+Z$/, "Z").replace(/:/g, "-");
      const name = `Sifter filter backup ${stamp}`;
      // JSON first: it is the complete copy, so it exists even if the XML can't be saved.
      const json = await deps.backups.save(ctx.account, `${name}.json`, "application/json", filtersToJson(filters, exportedAt));
      const xml = await deps.backups.save(ctx.account, `${name}.xml`, "application/xml", filtersToXml(filters, exportedAt));
      return { filters: filters.length, forwarding: filters.filter((f) => f.forward).length, fileIds: [json, xml] };
    },

    /**
     * Takes over the mailbox's existing filters as rules (spec: Importing and
     * consolidating existing filters, step 2), after backupFilters. Each
     * filter Sifter doesn't already manage becomes a rule that matches and
     * does the same and owns that filter (deleting the rule removes it); one
     * Sifter can't manage is recorded as unmanaged, with why, and left alone.
     * Touches no filter, and importing again changes nothing; one stopped
     * partway (a Sheets rate limit, say) is finished by running it again. It
     * must run one at a time with the account's other commands: a filter a
     * change is still creating isn't yet recorded anywhere import can see.
     * Filters are recorded many at a time, since the rules Sheet allows few
     * calls a minute; past `deadline` it starts no more (ImportUnfinishedError).
     */
    async importFilters(ctx: CallerContext, options: { deadline?: number } = {}): Promise<{ imported: string[]; alreadyManaged: number; unmanaged: Array<{ filterId: string; reason: string }> }> {
      const [filters, rules, groups, unmanaged] = await Promise.all([
        deps.mail.listFilters(),
        deps.rules.listRules(ctx.account),
        deps.rules.listGroups(ctx.account),
        deps.rules.listUnmanaged(ctx.account),
      ]);
      const managed = new Set([
        ...rules.flatMap((r) => r.filterIds),
        ...groups.flatMap((g) => [...g.filterIds, ...g.staleFilterIds]),
        ...unmanaged.map((u) => u.filterId),
      ]);
      const result = { imported: [] as string[], alreadyManaged: 0, unmanaged: [] as Array<{ filterId: string; reason: string }> };
      const fresh = filters.filter((f) => !managed.has(f.id));
      result.alreadyManaged = filters.length - fresh.length;
      for (let start = 0; start < fresh.length; start += IMPORT_BATCH) {
        if (now() >= (options.deadline ?? Infinity)) throw new ImportUnfinishedError(`with ${start} of ${fresh.length} new filters taken over`);
        const rules: StoredRule[] = [];
        const unmanaged: UnmanagedFilter[] = [];
        for (const filter of fresh.slice(start, start + IMPORT_BATCH)) {
          const taken = importFilter(filter);
          const id = `${IMPORT_PREFIX}${filter.id}`;
          if ("reason" in taken) unmanaged.push({ filterId: filter.id, reason: taken.reason, filter });
          else rules.push({ id, ...taken.rule, enforcement: "gmail", filterIds: [filter.id], adoptedFilterIds: [], changeId: id });
        }
        await deps.rules.putAllUnmanaged(ctx.account, unmanaged);
        // The log rows first: they are idempotent, and the rules then mark their filters as managed, so a re-run after a crash between them completes the pairs.
        const time = now();
        await deps.rules.logChanges(
          ctx.account,
          rules.map((r) => ({ time, changeId: r.id, action: "created", ruleId: r.id, name: r.name, criteria: r.criteria, actions: r.actions, filterIds: r.filterIds })),
        );
        await deps.rules.putRules(ctx.account, rules);
        result.imported.push(...rules.flatMap((r) => r.filterIds));
        result.unmanaged.push(...unmanaged.map(({ filterId, reason }) => ({ filterId, reason })));
      }
      return result;
    },

    /**
     * Finds what can be consolidated among the imported rules (spec:
     * Importing and consolidating existing filters, step 3): duplicates,
     * rules covered by a broader one, unused rules, conflicts and merges.
     * A rule is unused when a search finds no mail it matches received in
     * the last year, Spam and Trash included; one that moves mail to Trash
     * is never called unused, since Trash empties after 30 days. Changes
     * no rule or filter. With an import plan store it keeps each search's
     * result, so a run that stops, past `deadline` (ImportUnfinishedError) or
     * on an error, is finished by running it again.
     */
    async analyzeImport(ctx: CallerContext, options: { deadline?: number } = {}): Promise<{ analyzed: number; findings: AnalysisFinding[] }> {
      const imported = (await deps.rules.listRules(ctx.account)).filter((r) => r.id.startsWith(IMPORT_PREFIX) && !r.group);
      const toCheck = imported.filter((r) => !r.actions.trash);
      const checks = await checkForMail({ mail: deps.mail, plans: deps.importPlans, now }, ctx.account, toCheck.map((r) => r.criteria), options.deadline);
      const unused = new Set(toCheck.filter((r) => !checks[checkKey(r.criteria)]!.found).map((r) => r.id));
      return { analyzed: imported.length, findings: analyzeRules(imported, unused) };
    },

    /**
     * Plans the takeover of the account's existing filters (spec: Importing
     * and consolidating existing filters, steps 1-4): backs them up, imports
     * them as rules, analyzes them and stores a numbered consolidation plan.
     * Touches no filter. While a plan is pending (7 days), planning again
     * returns it rather than making another backup. Given `backupFileIds`,
     * it uses that backup instead of making one. Past `deadline` it stops
     * with ImportUnfinishedError, and planning again goes on from there.
     * Applying it is a separate call, on approval.
     */
    async planImport(ctx: CallerContext, options: { changeId: string; backupFileIds?: readonly string[]; deadline?: number }): Promise<ImportPlan> {
      if (!deps.importPlans) throw new Error("No import plan store is configured, so a plan can't be kept.");
      // A change ID already used names its plan, whatever its state; the adapter answers from the status.
      const existing = await deps.importPlans.get(ctx.account, options.changeId);
      if (existing) return existing;
      const pending = await deps.importPlans.getPending(ctx.account, now());
      if (pending) return pending;
      // A backup the caller already made (the first run makes one, so a planning run cut short makes no second).
      const backup = options.backupFileIds ? { fileIds: [...options.backupFileIds] } : await this.backupFilters(ctx);
      const time = options.deadline === undefined ? {} : { deadline: options.deadline };
      await this.importFilters(ctx, time);
      const { findings } = await this.analyzeImport(ctx, time);
      const [rules, groups, unmanaged, filters] = await Promise.all([
        deps.rules.listRules(ctx.account),
        deps.rules.listGroups(ctx.account),
        deps.rules.listUnmanaged(ctx.account),
        deps.mail.listFilters(),
      ]);
      const imported = rules.filter((r) => r.id.startsWith(IMPORT_PREFIX) && !r.group);
      const importedFilters = new Set(imported.flatMap((r) => r.filterIds));
      const others = filters.filter((f) => !importedFilters.has(f.id)).length;
      const created = now();
      const planWith = (maxMerges: number): ImportPlan => {
        const plan = buildConsolidationPlan(imported, findings, groups.map((g) => g.name), others, {
          maxMerges,
          ...(deps.rules.maxGroupMembersLength === undefined ? {} : { maxGroupMembersLength: deps.rules.maxGroupMembersLength }),
        });
        const named = new Set(plan.items.flatMap((i) => [...i.remove, ...i.related]));
        return {
          id: options.changeId,
          account: ctx.account,
          status: "pending",
          version: 1,
          createdAt: created,
          expiresAt: created + CHANGE_TTL_MS,
          backupFileIds: backup.fileIds,
          // Only those listed carry their search, cut to what a name shows, so 1,000 of them don't fill the stored plan.
          unmanaged: unmanaged.map((u, i) => ({ filterId: u.filterId, reason: u.reason, ...(i < UNMANAGED_LISTED ? { search: filterSearchQuery(u.filter.criteria).slice(0, 200) } : {}) })),
          plan,
          ruleNames: Object.fromEntries(imported.filter((r) => named.has(r.id)).map((r) => [r.id, r.name])),
          snapshot: Object.fromEntries(imported.filter((r) => named.has(r.id)).map((r) => [r.id, { criteria: r.criteria, actions: r.actions, filterIds: r.filterIds }])),
        };
      };
      return deps.importPlans.createIfAbsent(largestPlan(planWith, deps.importPlans.maxPlanBytes));
    },

    /** Applies an approved import plan, all of its proposed items or the numbers named; see applyImportPlan. */
    applyImport(ctx: CallerContext, planId: string, numbers?: readonly number[]): Promise<ImportPlan> {
      if (!deps.importPlans) throw new Error("No import plan store is configured, so a plan can't be applied.");
      return applyImportPlan({ mail: deps.mail, rules: deps.rules, changes: deps.changes, plans: deps.importPlans, now }, ctx, planId, numbers);
    },

    /** An import plan, whatever its state. */
    async getImport(ctx: CallerContext, planId: string): Promise<ImportPlan | undefined> {
      return deps.importPlans?.get(ctx.account, planId);
    },

    /** Whether a new plan may replace `planId`; see checkNewImportPlan. */
    checkNewImport(ctx: CallerContext, planId: string): Promise<void> {
      if (!deps.importPlans) throw new Error("No import plan store is configured, so a plan can't be made.");
      return checkNewImportPlan({ plans: deps.importPlans, now }, ctx, planId);
    },

    /** What is left to do on the newest import plan, when applying or undoing it stopped partway. */
    async unfinishedImport(ctx: CallerContext): Promise<"applying" | "undoing" | undefined> {
      return deps.importPlans && unfinishedImport({ plans: deps.importPlans }, ctx);
    },

    /** Undoes an applied import plan as a whole; see undoImportPlan. */
    undoImport(ctx: CallerContext, planId: string): Promise<ImportPlan> {
      if (!deps.importPlans) throw new Error("No import plan store is configured, so a plan can't be undone.");
      return undoImportPlan({ mail: deps.mail, rules: deps.rules, changes: deps.changes, plans: deps.importPlans, now }, ctx, planId);
    },

    /**
     * Applies a change at the version the caller saw; see applyChange. A rule
     * whose forwarding address hasn't confirmed yet waits: ForwardingWaitError.
     * `finishing` is for finishing such a change later, without a new yes.
     */
    apply(ctx: CallerContext, changeId: string, expectedVersion: number, options: { finishing?: boolean } = {}): Promise<Change> {
      return applyChange({ ...deps, now }, ctx, changeId, expectedVersion, options);
    },

    /** The changes listed as waiting for a forwarding address to confirm, each as it is now, whether it still waits or not, and whether its time ran out. */
    async listWaiting(ctx: CallerContext): Promise<Array<{ id: string; change?: Change; expired: boolean }>> {
      const ids = await deps.changes.listWaiting(ctx.account);
      return Promise.all(
        ids.map(async (id) => {
          const change = await deps.changes.get(ctx.account, id);
          return { id, ...(change ? { change } : {}), expired: change?.status === "pending" && now() > change.expiresAt };
        }),
      );
    },

    /** Takes a change off the waiting list, once it was dealt with. */
    async doneWaiting(ctx: CallerContext, changeId: string): Promise<void> {
      await deps.changes.setWaiting(ctx.account, changeId, false);
    },

    /** Drops a change that waits for its forwarding address: a later yes no longer applies it. The address stays in Gmail. */
    async stopWaiting(ctx: CallerContext, changeId: string): Promise<void> {
      const change = await this.getPending(ctx, changeId);
      const { waitingSince: _waiting, ...rest } = change;
      await deps.changes.replace({ ...rest, version: change.version + 1, expiresAt: now() - 1 }, change.version, (s) => s.status === "pending");
      await deps.changes.setWaiting(ctx.account, changeId, false);
    },

    /** Plans deleting a rule: a pending change previewing the mail it matches now; touches nothing in Gmail. */
    async planDelete(ctx: CallerContext, ruleId: string, options: { changeId: string }): Promise<Change> {
      const existing = await deps.changes.get(ctx.account, options.changeId);
      if (existing) return existing;
      const record = await deps.rules.getRule(ctx.account, ruleId);
      if (!record) throw new PlanError("That rule doesn't exist, so there is nothing to delete.");
      const rule = asInput(record);
      const created = now();
      return deps.changes.createIfAbsent({
        id: options.changeId,
        account: ctx.account,
        kind: "delete",
        ruleId,
        status: "pending",
        version: 1,
        rule,
        enforcement: record.enforcement,
        // What undoing the delete would create again.
        filters: restoredFilters(record),
        processInbox: false,
        preview: await buildPreview(deps.mail, ctx, rule.criteria, previewedBy(rule, record.enforcement)),
        channel: ctx.channel,
        createdAt: created,
        expiresAt: created + CHANGE_TTL_MS,
      });
    },

    /** Plans adding a sender to an existing group: a rule that joins it, with the group's actions (spec: group changes). */
    async planAddMember(ctx: CallerContext, groupName: string, member: GroupMember, options: PlanOptions): Promise<Change> {
      const group = await deps.rules.getGroup(ctx.account, groupName);
      if (!group) {
        const name = cutText(groupName.replace(/\s+/g, " ").trim(), 80);
        throw new PlanError(`There is no group named "${name}" yet, so nothing was changed. To start one, send a rule that names it, such as "archive these, in a group called ${name}".`);
      }
      return this.planRule(ctx, { name: normalMember(member).value, criteria: memberCriteria([member]), actions: group.actions, group: group.name }, options);
    },

    /** Plans taking a sender out of a group: a pending change previewing the mail it matches now; touches nothing in Gmail. */
    async planRemoveMember(ctx: CallerContext, groupName: string, member: GroupMember, options: { changeId: string; messageId?: string; senderWords?: readonly string[] }): Promise<Change> {
      const existing = await deps.changes.get(ctx.account, options.changeId);
      if (existing) return existing;
      const group = await deps.rules.getGroup(ctx.account, groupName);
      if (!group) throw new PlanError(`There is no group named "${groupName}".`);
      const wanted = normalMember(member);
      const evidence = mentionsThisSender(options.senderWords ?? []) ? await evidenceFor(ctx, options.messageId) : undefined;
      // "This sender" may have joined by its List-ID or domain, so what the group holds for it is taken out, narrowest first (#208).
      const candidates = evidence && namesThisSender(options.senderWords!, evidence) && isSender(wanted, evidence) ? membersFor(evidence) : [];
      const found = [...candidates, wanted].map((c) => group.members.find((m) => sameMember(m, c))).find((m) => m !== undefined);
      if (!found) throw new PlanError(`${wanted.value} isn't in the group "${group.name}", so there is nothing to take out.`);
      const criteria = memberCriteria([found]);
      const created = now();
      return deps.changes.createIfAbsent({
        id: options.changeId,
        account: ctx.account,
        kind: "remove_member",
        member: found,
        status: "pending",
        version: 1,
        rule: { name: found.value, criteria, actions: group.actions, group: group.name },
        enforcement: "gmail",
        filters: [],
        processInbox: false,
        preview: await buildPreview(deps.mail, ctx, criteria),
        channel: ctx.channel,
        createdAt: created,
        expiresAt: created + CHANGE_TTL_MS,
      });
    },

    /**
     * The account's rules, by name. With a query, only rules whose name, group,
     * senders, lists, other criteria or labels contain every word, ignoring case.
     */
    async listRules(ctx: CallerContext, query?: string): Promise<StoredRule[]> {
      const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const rules = await deps.rules.listRules(ctx.account);
      // The rule's wording, not its structure: criteria values without field names, so "from" or "list" alone match nothing extra.
      const text = (r: StoredRule) => [r.name, r.group ?? "", criteriaWords(r.criteria), ...(r.actions.addLabels ?? [])].join(" ").toLowerCase();
      return rules.filter((r) => words.every((w) => text(r).includes(w))).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },

    /**
     * The rules a person's words name: those with exactly that name, or else
     * those the words match (decision 34). A caller acts only on a single one.
     */
    async findRules(ctx: CallerContext, words: string): Promise<{ all: StoredRule[]; matches: StoredRule[]; exact: boolean }> {
      const all = await this.listRules(ctx);
      const named = all.filter((r) => r.name.trim().toLowerCase() === words.trim().toLowerCase());
      return named.length ? { all, matches: named, exact: true } : { all, matches: await this.listRules(ctx, words), exact: false };
    },

    /** The log, newest first, from `since` (epoch ms) on. */
    async listChanges(ctx: CallerContext, since = 0): Promise<LogEntry[]> {
      return (await deps.rules.readLog(ctx.account)).filter((e) => e.time >= since).reverse();
    },

    /**
     * The real sender Sifter finds for a message, and the match it would use,
     * as a Gmail search; undefined when the message doesn't exist. Every value
     * comes from the message, so none can be trusted as more than that.
     */
    async explainSender(ctx: CallerContext, messageId: string): Promise<{ sender: SenderIdentity; match?: string } | undefined> {
      const sender = await evidenceFor(ctx, messageId);
      if (!sender) return undefined;
      try {
        return { sender, match: toGmailSearchQuery(suggestMatch(sender).criteria) };
      } catch {
        // No identifiable sender, or no safe match for it.
        return { sender };
      }
    },

    /** An email a command is about, for the AI to read it with; undefined when it doesn't exist. */
    async summariseMessage(ctx: CallerContext, messageId: string, words: readonly string[]): Promise<EmailSummary | undefined> {
      const message = await getIfExists(deps.mail, messageId, [...EVIDENCE_HEADERS, "Subject"]);
      return message && summariseEmail([...((await deps.copyEvidence?.(ctx, message)) ?? []), ...message.headers], ctx.ownerAddresses, words);
    },

    /** The account's groups, by name. */
    async listGroups(ctx: CallerContext): Promise<StoredGroup[]> {
      return (await deps.rules.listGroups(ctx.account)).sort((a, b) => a.name.localeCompare(b.name));
    },

    /** A group by name, ignoring case. */
    getGroup(ctx: CallerContext, name: string): Promise<StoredGroup | undefined> {
      return deps.rules.getGroup(ctx.account, name);
    },

    /** The filters that still forward to the address of a rule that is gone: undone, deleted, or changed to another one; read-only. */
    filtersStillForwarding(ctx: CallerContext, change: Change): Promise<ForwardingFilter[]> {
      return filtersStillForwarding(deps, ctx, change);
    },

    /** Reverses an applied change; see undoChange. */
    undo(ctx: CallerContext, changeId: string): Promise<Change> {
      return undoChange({ ...deps, now }, ctx, changeId);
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

/** Every value in a rule's criteria, as text, without the field names. */
function criteriaWords(criteria: unknown): string {
  if (criteria === null || criteria === undefined) return "";
  if (typeof criteria === "boolean") return "";
  if (typeof criteria === "object") return Object.values(criteria as Record<string, unknown>).map(criteriaWords).join(" ");
  return String(criteria);
}

/** The plan with as many merges as fit in `maxBytes` of JSON; with none when it is too large even so, which the store then refuses. */
function largestPlan(planWith: (maxMerges: number) => ImportPlan, maxBytes = Infinity): ImportPlan {
  const fits = (plan: ImportPlan) => Buffer.byteLength(JSON.stringify(plan), "utf8") <= maxBytes;
  const whole = planWith(Infinity);
  if (fits(whole)) return whole;
  let best = planWith(0);
  let low = 1;
  let high = whole.plan.items.filter((i) => i.kind === "merge").length - 1;
  while (low <= high) {
    const merges = Math.floor((low + high) / 2);
    const plan = planWith(merges);
    if (fits(plan)) {
      best = plan;
      low = merges + 1;
    } else high = merges - 1;
  }
  return best;
}
