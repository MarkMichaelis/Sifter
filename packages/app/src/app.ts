import { asksBeyondSender, exactSender, insistsOnThisSender, mentionsThisSender, namesThisSender, type Actions, type AnalysisFinding, analyzeRules, buildConsolidationPlan, criteriaLength, filtersToJson, filtersToXml, importFilter, DEFAULT_MAX_FILTER_CHARS, enforcementFor, findPaymentDetail, NotifyDetail, headersFromList, identifySender, matchesHeaders, plainSubjectWords, SIFTER_CRITERIA, type Criteria, verifiedSenderDomain, type Enforcement, type GroupMember, type SenderIdentity } from "@sifter/core";
import { emailOf, notificationFor, notificationStatus, type RuleCodes, type RuleNotifier } from "./notify.js";
import type { MailProvider } from "@sifter/gmail";
import { applyChange, checkGroupFits, groupMembers, mergeMembers, ruleFilters, sameMember } from "./apply.js";
import { memberCriteria, normalMember } from "./members.js";
import { undoChange } from "./undo.js";
import type { ChangeStore } from "./changeStore.js";
import type { RuleStore, StatusLog, StoredGroup, StoredRule, UnmanagedFilter } from "./ruleStore.js";
import type { ImportPlan, ImportPlanStore } from "./importPlanStore.js";
import { buildPreview, getIfExists } from "./preview.js";
import { ChangeNotPendingError, ImportUnfinishedError, PlanError, RuleInput, type CallerContext, type Change } from "./types.js";
import { checkForwarding, filtersStillForwarding, narrowed, type ForwardingFilter } from "./forwarding.js";
import { echoedRecipients, unusedQuotes } from "./commandCheck.js";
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
    return identifySender(headersFromList(message.headers), { addresses: ctx.ownerAddresses });
  }

  async function plan(ctx: CallerContext, input: unknown, messageId: string | undefined, ownWords: readonly string[], senderWords?: readonly string[]) {
    const evidence = await evidenceFor(ctx, messageId);
    let rule = validateRuleInput(forThisSender(input, senderWords, evidence), ctx, evidence);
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
    let enforcement = enforcementFor(rule.criteria, rule.actions);
    let missesRepliedTo = messageId ? await missedConditions(deps.mail, messageId, rule.criteria, previewedBy(rule, enforcement)) : undefined;
    if (messageId && missesRepliedTo?.includes("header") && (await sifterFinds(ctx, rule, evidence, messageId, enforcement))) {
      enforcement = "sifter";
      missesRepliedTo = undefined;
    }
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
  async function sifterFinds(ctx: CallerContext, rule: RuleInput, evidence: SenderIdentity | undefined, messageId: string, enforcement: Enforcement): Promise<boolean> {
    if (enforcement === "sifter" || rule.actions.forwardTo) return false;
    try {
      validateRuleInput(rule, ctx, evidence, "sifter");
    } catch (error) {
      if (error instanceof PlanError) return false;
      throw error;
    }
    return (await missedConditions(deps.mail, messageId, rule.criteria, "sifter")) === undefined;
  }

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

    /** Re-plans a pending change with a revised rule, keeping its ID and options. */
    async revise(ctx: CallerContext, changeId: string, input: unknown, options: { messageId?: string; ownWords?: readonly string[]; senderWords?: readonly string[] } = {}): Promise<Change> {
      const change = await this.getPending(ctx, changeId);
      if (change.kind !== "rule") throw new PlanError("Only a new rule can be changed this way. Send a new command instead.");
      const evidenceMessageId = options.messageId ?? change.evidenceMessageId;
      const words = options.senderWords ?? [];
      // A domain asked for before stays through a mere mention of the sender (#208).
      const staysWide = change.beyondSender && !insistsOnThisSender(words);
      const planned = await plan(ctx, input, evidenceMessageId, [
        ...(options.ownWords ?? []),
        // The address the pending rule already forwards to came from the owner's words when it was planned.
        ...(change.rule.actions.forwardTo ? [change.rule.actions.forwardTo] : []),
      ], staysWide ? undefined : words);
      // A revised rule needs a new yes, so it no longer waits on the old one; what was found wrong with the old rule goes with it.
      const { forwarding: _forwarding, waitingSince: _waiting, missesRepliedTo: _misses, movedFromSubject: _moved, droppedTo: _dropped, unusedWords: _unused, beyondSender: _beyond, reliesOnHeader: _relies, ...rest } = change;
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
      const plan = buildConsolidationPlan(imported, findings, groups.map((g) => g.name), others, {
        ...(deps.rules.maxGroupMembersLength === undefined ? {} : { maxGroupMembersLength: deps.rules.maxGroupMembersLength }),
      });
      const named = new Set(plan.items.flatMap((i) => [...i.remove, ...i.related]));
      const created = now();
      return deps.importPlans.createIfAbsent({
        id: options.changeId,
        account: ctx.account,
        status: "pending",
        version: 1,
        createdAt: created,
        expiresAt: created + CHANGE_TTL_MS,
        backupFileIds: backup.fileIds,
        unmanaged: unmanaged.map((u) => ({ filterId: u.filterId, reason: u.reason })),
        plan,
        ruleNames: Object.fromEntries(imported.filter((r) => named.has(r.id)).map((r) => [r.id, r.name])),
        snapshot: Object.fromEntries(imported.filter((r) => named.has(r.id)).map((r) => [r.id, { criteria: r.criteria, actions: r.actions, filterIds: r.filterIds }])),
      });
    },

    /** Applies an approved import plan, all of its proposed items or the numbers named; see applyImportPlan. */
    applyImport(ctx: CallerContext, planId: string, numbers?: readonly number[]): Promise<ImportPlan> {
      if (!deps.importPlans) throw new Error("No import plan store is configured, so a plan can't be applied.");
      return applyImportPlan({ mail: deps.mail, rules: deps.rules, plans: deps.importPlans, now }, ctx, planId, numbers);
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
      return undoImportPlan({ mail: deps.mail, rules: deps.rules, plans: deps.importPlans, now }, ctx, planId);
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
      const rule: RuleInput = { name: record.name, criteria: record.criteria, actions: record.actions, ...(record.group ? { group: record.group } : {}) };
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
        // What undoing the delete would create again: for a rule Sifter enforces, its forwarding filter only if it has one,
        // so forwarding written into the rules Sheet by hand never starts.
        filters: record.enforcement === "sifter" && !record.filterIds.length ? [] : ruleFilters(rule.criteria, rule.actions, record.enforcement),
        processInbox: false,
        preview: await buildPreview(deps.mail, ctx, rule.criteria, previewedBy(rule, record.enforcement)),
        channel: ctx.channel,
        createdAt: created,
        expiresAt: created + CHANGE_TTL_MS,
      });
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

    /** The account's groups, by name. */
    async listGroups(ctx: CallerContext): Promise<StoredGroup[]> {
      return (await deps.rules.listGroups(ctx.account)).sort((a, b) => a.name.localeCompare(b.name));
    },

    /** A group by name, ignoring case. */
    getGroup(ctx: CallerContext, name: string): Promise<StoredGroup | undefined> {
      return deps.rules.getGroup(ctx.account, name);
    },

    /** The filters that still forward to a change's address once it is undone, or its delete applied; read-only. */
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
