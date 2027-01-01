import { checkDraft, CUSTOM_REWRITER, DraftError, firstHeader, headersFromList, LayoutError, parseAddress, planRewrite, RewriteDefinition, rewriteParts, rewriterNamed, rewriterVersion, type RewriteDraft, type Rewriter } from "@sifter/core";
import { buildMimeCopy, MimeError, readMimeParts, type MailMessage, type MailProvider, type MessageHeader, type RawMessage } from "@sifter/gmail";
import { emailOf } from "./notify.js";
import type { RuleStore, StatusLog, StoredRewrite } from "./ruleStore.js";
import { COPY_DOMAIN, copyKey, ifExists, MAX_REWRITE_BYTES, NOT_REWRITTEN, rawHeaders } from "./rewriteMail.js";
import { readSample, tryRewrite, type RewriteSample, type SampleRefusal, type TriedEmail } from "./rewritePreview.js";
import { approvalOf as hashOfApproval, eligibilityOf, isPersonalRewrite, overlaps, personalRewriteName, runnerFor, type RewriteRunner, type RewriterCatalog, type RewriteSender, type TrashMode } from "./rewriteRunners.js";
import { rewriteHashes, type RewriteChange, type RewriteFailure, type RewriteNotice, type RewritePause, type RewritePlan, type RewriteRuleState, type RewriteStore, type RewriteTrash, type RewriteTrashed } from "./rewriteStore.js";
import { PlanError, type CallerContext } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A preview that isn't answered ends after 7 days, as for any rule. */
const PREVIEW_MS = 7 * DAY_MS;
/** How long a plan is kept, for undo and for the evidence of a reply to the copy. */
export const REWRITE_PLAN_MS = 90 * DAY_MS;
/** How many emails may fail in one day before the rule pauses. */
const MAX_FAILURES = 3;
/** On an email a personal rule would move to Trash, while it only tries that out. */
export const WOULD_TRASH_LABEL = "_sift/would-trash";
/** A trial ends with a question after this long and this many emails; its email IDs are kept up to a limit. */
const TRIAL_MS = 14 * DAY_MS;
const TRIAL_EMAILS = 3;
const MAX_TRIAL_EMAILS = 300;
/** How long a list takes an "undo 2": longer than Gmail keeps what is in Trash. */
const LIST_KEPT_MS = 90 * DAY_MS;
/** How often a rule that moves emails to Trash lists them, and how many may wait for one list. */
const LIST_MS = 7 * DAY_MS;
const MAX_LISTED = 200;
/** A rule that moved this many emails to Trash in 24 hours pauses, if that is more than twice what its trial ever had. */
const MANY_TRASHED = 5;
export const MAX_REWRITE_RULES = 20;
/** How far back approval fills the seen list, and how many emails it reads at most. */
const BACKFILL_MS = 30 * DAY_MS;
const BACKFILL_EMAILS = 500;
const BACKFILL_BATCH = 10;
/** How long a retry waits for a copy that was just added to show in search. */
const SEARCH_WAIT_MS = 30_000;
/** Labels a copy doesn't take from the original. */
const NOT_COPIED = new Set(["SENT", "DRAFT", "TRASH", "SPAM", "CHAT"]);

export interface RewriteDependencies {
  mail: MailProvider;
  rules: Pick<RuleStore, "listRewrites" | "putRewrite" | "deleteRewrite">;
  store: RewriteStore;
  /** The settings' rewrite key. */
  key: string;
  /** Whether a failure may pass, so the message should run again. */
  passing(error: unknown): boolean;
  status?: StatusLog;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The rewriters there are (tests). */
  rewriters?: RewriterCatalog;
}

/** A rewrite rule as a list shows it. */
export interface ListedRewrite {
  rule: StoredRewrite;
  title: string;
  /** Who its mail is from, and what it removes, in the rewriter's fixed words; missing when it has no rewriter any more. */
  sender: string;
  removes?: string;
  /** "changed": the row or the rewriter isn't what the owner approved, so the rule waits for a new yes. */
  state: "on" | "paused" | "changed";
  trash?: TrashMode;
}

/** A rule planned for a preview. `already`: it is on, just like that. */
export interface PlannedRewrite {
  change: RewriteChange;
  rewriter: Rewriter;
  already: boolean;
}

/** An email Sifter owes the owner about a rule. */
export interface OwedRewriteNotice {
  name: string;
  title: string;
  notice: RewriteNotice;
  /** Missing for a list of trashed emails: its rule may be off by now. */
  rewriter?: Rewriter;
  /** For a personal rule that is paused, the planned change that turns it on again. */
  resumeId?: string;
}

export interface RewriteOutcome {
  outcome: "none" | "left" | "kept" | "replaced" | "trashed" | "would-trash" | "failed";
  why?: string;
}

/** Undoing a rewrite isn't possible; the message says why, for the owner. */
export class RewriteUndoError extends PlanError {
  constructor(message: string) {
    super(message);
    this.name = "RewriteUndoError";
  }
}

export type Rewrites = ReturnType<typeof createRewrites>;

/**
 * Rewrite rules for one mailbox (spec: Rewrite rules; decisions 78, 112 and
 * 116): planning and applying one, rewriting a new email, undoing it, and
 * what a copy needs to stand in for its original.
 */
export function createRewrites(deps: RewriteDependencies) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const catalog: RewriterCatalog = deps.rewriters ?? { named: rewriterNamed, version: (name) => rewriterVersion(name) ?? "" };
  const { mail, store } = deps;
  const hash = rewriteHashes(deps.key, mail.account);

  /** One rule's items, so two that remember never read each other's. */
  const itemHash = (runner: RewriteRunner) => (item: string) => hash("item", `${runner.scope}\0${item}`);

  const resolve = (row: Pick<StoredRewrite, "rewriter" | "definition">, trash?: TrashMode) => runnerFor(catalog, row, trash);
  function requireRunner(row: Pick<RewriteChange, "rewriter" | "definition" | "trash">): RewriteRunner {
    const runner = resolve(row, row.trash);
    if (!runner) throw new PlanError("Sifter has no rewriter with that name.");
    return runner;
  }
  const rowFor = ({ rewriter, definition }: RewriteRunner, changeId: string): StoredRewrite => ({
    id: `rewrite-${rewriter.name}`, name: rewriter.title, rewriter: rewriter.name, senderDomains: [...rewriter.senderDomains], changeId, ...(definition ? { definition } : {}),
  });
  /** What the owner approved a row for; undefined when nothing runs it. */
  const approvalOf = (row: StoredRewrite, trash?: TrashMode) => {
    const runner = resolve(row, trash);
    return runner && hashOfApproval(row, runner.code, trash);
  };
  const approvalFor = (runner: RewriteRunner) => hashOfApproval(rowFor(runner, ""), runner.code, runner.trash);
  /** What a plan is made with: another one finds other parts, so it can't carry the plan out. */
  const versionOf = (runner: RewriteRunner) => (runner.definition ? approvalFor(runner) : runner.code);
  const rowOf = async (account: string, rewriter: string) => (await deps.rules.listRewrites(account)).find((r) => r.rewriter === rewriter);
  /** The rule's runner as the Sheet has it now. Only a personal rule needs the Sheet for that. */
  async function runnerNow(account: string, rewriter: string): Promise<RewriteRunner | undefined> {
    if (!isPersonalRewrite(rewriter)) return resolve({ rewriter });
    const [row, state] = await Promise.all([rowOf(account, rewriter), stateOf(account, rewriter)]);
    return row && resolve(row, state?.trash?.mode);
  }
  /** Whose mail a rule is about, without reading the Sheet. */
  function senderOf(state: RewriteRuleState): RewriteSender | undefined {
    if (!isPersonalRewrite(state.rewriter)) return resolve(state)?.sender;
    return state.sender && { domains: [state.sender.domain], listId: state.sender.listId };
  }
  /** Why a rule can't be on beside another one for the same mail: an email is rewritten once. Undefined when nothing stands in its way. */
  function overlapOf(rows: readonly StoredRewrite[], rewriter: string, sender: RewriteSender): string | undefined {
    const other = rows.find((r) => r.rewriter !== rewriter && overlaps(sender, { domains: r.senderDomains, listId: r.definition?.listId }));
    return other && `"${other.name}" already changes mail from that sender, and only one rule can. Nothing was changed. To use another one, turn that off first: send "turn off" and its name.`;
  }
  function refuseOverlap(rows: readonly StoredRewrite[], { rewriter, sender }: RewriteRunner): void {
    const why = overlapOf(rows, rewriter.name, sender);
    if (why) throw new PlanError(why);
  }
  const stateOf = async (account: string, rewriter: string) => (await store.listRules(account)).find((s) => s.rewriter === rewriter);

  /** The plan of the copy this message is, by its Message-ID and, once it is recorded, its Gmail ID. */
  async function planOfCopy(account: string, message: Pick<MailMessage, "id" | "headers">): Promise<RewritePlan | undefined> {
    const key = copyKey(message.headers);
    const plan = key ? await store.getPlan(account, key) : undefined;
    if (!plan || plan.expiresAt <= now() || plan.outcome !== "replace" || plan.messageId === message.id) return undefined;
    return plan.copyId === undefined || plan.copyId === message.id ? plan : undefined;
  }

  async function read(id: string, headers?: readonly string[]): Promise<MailMessage | undefined> {
    return ifExists(mail.getMessage(id, headers ? { headers } : {}));
  }

  /** Counts a failed email once, and pauses the rule at the limit. */
  async function countFailure(account: string, rewriter: string, messageId: string, why: RewriteFailure): Promise<void> {
    const day = new Date(now()).toISOString().slice(0, 10);
    await store.updateRule(account, rewriter, (state) => {
      if (state.paused || state.approval === undefined) return state;
      const before = state.failures?.day === day ? state.failures.messageIds : [];
      if (before.includes(messageId)) return state;
      const messageIds = [...before, messageId];
      if (messageIds.length < MAX_FAILURES) return { ...state, failures: { day, messageIds } };
      return paused(state, why);
    });
  }

  /** Reads an email and says what its rewriter makes of it; `fail` when a check failed. */
  async function decide(account: string, runner: RewriteRunner, raw: RawMessage, signingDomain: string) {
    let parts;
    try {
      parts = readMimeParts(raw.raw);
    } catch (error) {
      if (error instanceof MimeError) return { outcome: "leave" as const, reason: error.reason };
      throw error;
    }
    const { rewriter } = runner;
    const since = raw.internalDate - runner.lookBack;
    const hashOf = itemHash(runner);
    const decision = await planRewrite(rewriter, parts, {
      seen: async (items) => {
        const seen = await store.lastSeen(account, items.map(hashOf));
        return new Set(items.filter((i) => (seen.get(hashOf(i)) ?? -Infinity) >= since));
      },
    });
    if (decision.outcome === "leave" || decision.outcome === "failed") return decision;
    const { outcome, blocks, removed } = decision;
    const plan: RewritePlan = {
      key: hash("copy", raw.id),
      messageId: raw.id,
      rewriter: rewriter.name,
      version: versionOf(runner),
      signingDomain,
      outcome,
      removed: removed.map((index) => ({ index, ...(blocks[index]!.item === undefined ? {} : { item: hashOf(blocks[index]!.item!) }) })),
      blocks: blocks.length,
      items: rewriter.remembers ? [...new Set(blocks.flatMap((b) => (b.item === undefined ? [] : [hashOf(b.item)])))] : [],
      receivedAt: raw.internalDate,
      ...(outcome === "trash" && runner.trash === "trial" ? { trial: true as const } : {}),
      status: "planned",
      expiresAt: now() + REWRITE_PLAN_MS,
    };
    if (outcome === "replace") buildCopy(runner, raw, plan);
    return { outcome: "plan" as const, plan };
  }

  /** The copy the plan stands for. The blocks it removes are found again, and must hold what the plan says. */
  function buildCopy(runner: RewriteRunner, raw: RawMessage, plan: RewritePlan): Buffer {
    const parts = readMimeParts(raw.raw);
    const copy = rewriteParts(runner.rewriter, parts, plan.removed.map((r) => r.index), (blocks) =>
      blocks.length === plan.blocks && plan.removed.every(({ index, item }) => (blocks[index]?.item === undefined ? undefined : itemHash(runner)(blocks[index]!.item!)) === item),
    );
    return buildMimeCopy(raw.raw, copy, `<${plan.key}@${COPY_DOMAIN}>`);
  }

  /** The copy an earlier try added, if its ID was never recorded. */
  async function findCopy(plan: RewritePlan, raw: RawMessage): Promise<string | undefined> {
    const from = parseAddress(firstHeader(rawHeaders(raw), "From"))?.address;
    if (!from) return undefined;
    const search = async () => (await mail.search({ from: [from] }, { rfcMessageId: `${plan.key}@${COPY_DOMAIN}`, includeSpamTrash: true, max: 2 })).ids[0];
    const found = await search();
    if (found) return found;
    await sleep(SEARCH_WAIT_MS);
    return search();
  }

  /** Does what a plan says, from wherever an earlier try stopped. */
  async function carryOut(account: string, plan: RewritePlan, resumed: boolean, signal?: AbortSignal): Promise<RewriteOutcome> {
    // A rule that was turned off or changed meanwhile has none that can build this copy.
    const runner = await runnerNow(account, plan.rewriter);
    let { copyId } = plan;
    let moved = false;
    try {
      if (plan.outcome !== "keep") {
        if (plan.outcome === "replace" && copyId === undefined) {
          const raw = await ifExists(mail.getRawMessage(plan.messageId));
          if (raw && resumed) copyId = await findCopy(plan, raw);
          signal?.throwIfAborted();
          if (!raw || (copyId === undefined && raw.labelIds.includes("TRASH"))) {
            // The owner deleted it meanwhile; a copy would bring it back.
            await store.updatePlan(account, plan.key, { status: "failed" });
            return { outcome: "left", why: "deleted" };
          }
          if (copyId === undefined) {
            if (!runner || plan.version !== versionOf(runner)) throw new LayoutError("rewriter-changed");
            copyId = (await mail.insertMessage(buildCopy(runner, raw, plan), raw.labelIds.filter((l) => !NOT_COPIED.has(l)))).id;
          }
          await store.updatePlan(account, plan.key, { copyId });
        }
        if (resumed && copyId !== undefined) {
          // The owner may have deleted the copy meanwhile, or a failed try took it back: the original must not go too.
          const copy = await read(copyId, []);
          if (!copy || copy.labelIds.includes("TRASH")) {
            await store.updatePlan(account, plan.key, { status: "failed" });
            return { outcome: "left", why: "copy-deleted" };
          }
        }
        signal?.throwIfAborted();
        if (plan.outcome === "trash" && isPersonalRewrite(plan.rewriter)) {
          const may = await noteTrash(account, plan);
          if (may === "leave") {
            await store.updatePlan(account, plan.key, { status: "failed" });
            return { outcome: "left", why: "may-not-trash" };
          }
          if (may === "label") {
            await mail.applyActions([plan.messageId], { addLabels: [WOULD_TRASH_LABEL] });
            await store.recordSeen(account, plan.items, plan.receivedAt);
            await store.updatePlan(account, plan.key, { status: "done" });
            recordStatus(account, runner?.rewriter.title ?? "A rule that is off now", plan, undefined);
            return { outcome: "would-trash" };
          }
        }
        await mail.trash([plan.messageId]);
        moved = true;
      }
      if (plan.items.length) await store.recordSeen(account, plan.items, plan.receivedAt);
      await store.updatePlan(account, plan.key, { status: "done" });
    } catch (error) {
      if (signal?.aborted || deps.passing(error)) throw error;
      const why = error instanceof LayoutError || error instanceof MimeError ? "layout" : "gmail";
      if (moved) {
        // The email was handled; only its record wasn't.
        await countFailure(account, plan.rewriter, plan.messageId, why).catch(() => undefined);
        throw error;
      }
      // It will fail the same way again: the original stays, and a copy that was added goes. The record comes first:
      // stopping between the two leaves both in the inbox, never both in Trash.
      await store.updatePlan(account, plan.key, { status: "failed", ...(copyId === undefined ? {} : { copyId }) });
      if (copyId !== undefined) await mail.trash([copyId]);
      await countFailure(account, plan.rewriter, plan.messageId, why);
      return { outcome: "failed", why: error instanceof LayoutError ? error.check : error instanceof MimeError ? error.reason : error instanceof Error ? error.name : "error" };
    }
    if (plan.outcome === "keep") return { outcome: "kept" };
    recordStatus(account, runner?.rewriter.title ?? "A rule that is off now", plan, copyId);
    return { outcome: plan.outcome === "replace" ? "replaced" : "trashed" };
  }

  /**
   * Whether a personal rule may move this email to Trash now, noted before it
   * does, so each one is listed and counted: "label" while it only tries that
   * out, "leave" when it may not, or moved too many already and so pauses.
   */
  async function noteTrash(account: string, plan: RewritePlan): Promise<"trash" | "label" | "leave"> {
    let may: "trash" | "label" | "leave" = "leave";
    let dropped: string[] = [];
    await store.updateRule(account, plan.rewriter, (state) => {
      may = "leave";
      dropped = [];
      const { trash, trashed } = state;
      const email = { id: plan.messageId, at: now() };
      // A stopped try noted it already.
      if (trashed?.emails.some((e) => e.id === email.id)) {
        may = "trash";
        return state;
      }
      if (!trash || state.approval === undefined || state.paused || (plan.trial === true) !== (trash.mode === "trial")) return state;
      if (trash.mode === "trial") {
        may = "label";
        if (trash.would.some((e) => e.id === email.id)) return state;
        const would = [...trash.would, email];
        dropped = would.slice(0, -MAX_TRIAL_EMAILS).map((e) => e.id);
        return { ...state, trash: { ...trash, would: would.slice(-MAX_TRIAL_EMAILS), peak: Math.max(trash.peak ?? 0, would.filter((e) => e.at > email.at - DAY_MS).length) } };
      }
      const emails = trashed?.emails ?? [];
      const waiting = emails.filter((e) => !e.listed).length;
      // A new approval starts the count again.
      const today = emails.filter((e) => e.at > Math.max(email.at - DAY_MS, state.since ?? 0)).length;
      if ((today >= MANY_TRASHED && today > 2 * (trash.peak ?? 0)) || waiting >= MAX_LISTED) return paused(state, "volume");
      may = "trash";
      return { ...state, trashed: { title: trash.title, from: waiting ? trashed!.from : email.at, emails: [...emails.filter((e) => !e.listed || e.at > email.at - DAY_MS), email] } };
    });
    if (dropped.length) await mail.removeLabel(dropped, WOULD_TRASH_LABEL);
    return may;
  }

  /** The rule's state once it paused, with the email owed about that. */
  function paused(state: RewriteRuleState, why: RewritePause): RewriteRuleState {
    const { failures: _failures, ...rest } = state;
    return { ...rest, paused: why, owed: [...(state.owed ?? []).filter((n) => n.kind !== "paused"), { kind: "paused", why }] };
  }

  function recordStatus(account: string, rule: string, plan: RewritePlan, copyId: string | undefined): void {
    deps.status?.(async (put) => {
      const message = await read(copyId ?? plan.messageId, ["From", "Message-ID"]);
      if (!message) return;
      const gone = plan.removed.length;
      const parts = (n: number) => `${n} ${n === 1 ? "part" : "parts"}`;
      await put({
        id: `${plan.messageId} rewrite`,
        ...emailOf(account, { internalDate: plan.receivedAt }, headersFromList(message.headers)),
        what: "Rewrite",
        rule,
        status: plan.trial ? "Stays in the inbox, labelled: nothing in it was new to you, and the rule only tries out moving such emails to Trash." : copyId === undefined ? `Moved to Trash: nothing in it was new to you (${parts(gone)} removed).` : `Replaced by a copy: ${parts(gone)} removed, ${plan.blocks - gone} kept. The original is in Trash.`,
      });
    });
  }

  /** Turns the rule on as `change` was previewed, or off. */
  async function setRule(account: string, change: RewriteChange, on: boolean, since: number): Promise<void> {
    const before = await stateOf(account, change.rewriter);
    if (!on) {
      // An approval that is gone already may be this undo's own, stopped before its end.
      if (isPersonalRewrite(change.rewriter) && change.kind === "on" && before?.approval !== undefined && before.approval !== change.approval) throw new PlanError('That rule was changed since, so this can\'t be undone here. Nothing was changed. To turn it off, send "turn off" and its name.');
      await endTrial(before?.trash);
      await store.updateRule(account, change.rewriter, (state) => ({ rewriter: state.rewriter, ...listsOf(state) }));
      await deps.rules.deleteRewrite(account, `rewrite-${change.rewriter}`);
      return;
    }
    const runner = requireRunner(change);
    const { rewriter, definition } = runner;
    const row = rowFor(runner, change.id);
    if (approvalFor(runner) !== change.approval) throw new PlanError("Sifter's rewriter for this sender has changed since that preview, so nothing was changed. Send the command again for a new preview.");
    const rows = await deps.rules.listRewrites(account);
    const others = rows.filter((r) => r.id !== row.id);
    refuseOverlap(others, runner);
    /** Whether the owner has approved just this definition before, in this mode. */
    const was = (trash?: TrashMode) => before?.approval !== undefined && before.trash?.mode === trash && hashOfApproval(row, before.code ?? "", trash) === before.approval;
    // Only the running trial's own question starts Trash, not one from before the trial began again.
    const starts = change.kind === "on" && change.trash === "on" && was("trial") && before?.trash?.asked === change.id;
    // Only a trial leads to Trash.
    if (change.kind === "on" && change.trash === "on" && !starts && !was("on")) throw new PlanError(`"${row.name}" was turned off or changed since that email. Nothing was changed. To use it again, send a new command.`);
    if (definition && before?.approval !== undefined && before.approval !== change.approval && !starts) {
      const current = rows.find((r) => r.id === row.id);
      const runs = current && !before.paused && approvalOf(current, before.trash?.mode) === before.approval;
      // Undoing an "off" has no preview, so it never takes the place of a rule approved since, one that is paused included.
      if (runs || change.kind === "off") throw new PlanError(`"${row.name}" is on and does something else now. Nothing was changed. Turn it off first to use this one.`);
    }
    if (starts && before?.paused) throw new PlanError(`"${row.name}" is paused. Nothing was changed. Answer Sifter's email about that first; then Sifter asks this again.`);
    if (others.length >= MAX_REWRITE_RULES) throw new PlanError(`You have ${others.length} rewrite rules, and ${MAX_REWRITE_RULES} is the most Sifter runs. Nothing was changed.`);
    const goesOn = change.trash !== undefined && was(change.trash);
    if (!goesOn) await endTrial(before?.trash);
    await deps.rules.putRewrite(account, row);
    await store.updateRule(account, change.rewriter, ({ rewriter: name, reapproval, trash, ...state }) => ({
      rewriter: name,
      approval: change.approval,
      since,
      ...(definition ? { code: runner.code, sender: { domain: definition.domain, ...(definition.listId === undefined ? {} : { listId: definition.listId }), ...(change.from ? { from: change.from } : {}) } } : {}),
      ...(reapproval ? { reapproval } : {}),
      ...(change.trash ? { trash: goesOn && trash ? withoutQuestion(trash) : { mode: change.trash, title: rewriter.title, since, would: [], ...(starts && trash?.peak ? { peak: trash.peak } : {}) } } : {}),
      ...listsOf(state),
      // What the trial saw is in the list already.
      ...(rewriter.remembers && !starts ? { backfill: { cutoff: since } } : {}),
    }));
  }

  /** What a rule still has to tell about the emails it moved to Trash, whatever becomes of it. */
  function listsOf({ trashed, owed }: Pick<RewriteRuleState, "trashed" | "owed">): Pick<RewriteRuleState, "trashed" | "owed"> {
    const lists = owed?.filter((n) => n.kind === "trashed") ?? [];
    return { ...(trashed ? { trashed } : {}), ...(lists.length ? { owed: lists } : {}) };
  }

  /** Takes the trial's label off its emails. Before the state forgets them, so a stopped try does it again. */
  async function endTrial(trash: RewriteTrash | undefined): Promise<void> {
    if (trash?.mode === "trial" && trash.would.length) await mail.removeLabel(trash.would.map((e) => e.id), WOULD_TRASH_LABEL);
  }

  /** The same trial under a new approval: its question stands for the old one, so it is asked again. */
  function withoutQuestion({ asked: _asked, ...trash }: RewriteTrash): RewriteTrash {
    return trash;
  }

  async function plan(ctx: CallerContext, runner: RewriteRunner, changeId: string, personal: Pick<RewriteChange, "definition" | "sampleId" | "from" | "asked" | "trash"> = {}): Promise<PlannedRewrite> {
    const { rewriter } = runner;
    const approval = approvalFor(runner);
    const rows = await deps.rules.listRewrites(ctx.account);
    refuseOverlap(rows, runner);
    const state = await stateOf(ctx.account, rewriter.name);
    const row = rows.find((r) => r.rewriter === rewriter.name);
    const already = state?.approval === approval && !state.paused && !!row && approvalOf(row, state.trash?.mode) === approval;
    const change = await store.createChange({
      id: changeId, account: ctx.account, kind: "on", rewriter: rewriter.name, approval, status: "pending", version: 1, createdAt: now(), expiresAt: now() + PREVIEW_MS, title: rewriter.title, ...personal,
    });
    return { change, rewriter, already };
  }

  return {
    /** Whether a message is a copy Sifter made, which no command, rule, code push or rewrite may act on. */
    async isCopy(ctx: CallerContext, messageId: string): Promise<boolean> {
      const message = await read(messageId, ["Message-ID"]);
      return !!message && (await planOfCopy(ctx.account, message)) !== undefined;
    },

    /**
     * The header that stands for the DKIM evidence a copy lost: the domain
     * verified on the original. Only for a copy Sifter made, known by its
     * Gmail ID; anything else gives none.
     */
    async copyEvidence(ctx: CallerContext, message: Pick<MailMessage, "id" | "headers">): Promise<MessageHeader[]> {
      const plan = await planOfCopy(ctx.account, message);
      if (!plan || plan.copyId !== message.id) return [];
      return [{ name: "Authentication-Results", value: `mx.google.com; dkim=pass header.d=${plan.signingDomain}` }];
    },

    /** Whether a message looks like a copy, by its Message-ID alone; an old one has no plan any more. */
    looksLikeCopy: (message: Pick<MailMessage, "headers">): boolean => copyKey(message.headers) !== undefined,

    /** Plans turning a rewriter of the catalog on, for a preview; changes nothing in the mailbox. */
    planOn: (ctx: CallerContext, rewriterName: string, changeId: string): Promise<PlannedRewrite> => plan(ctx, requireRunner({ rewriter: rewriterName }), changeId),

    /** The email a personal rule is to be drafted from, or why it can't be. */
    readSample: (ctx: CallerContext, messageId: string): Promise<RewriteSample | { refused: SampleRefusal }> => readSample(mail, ctx, messageId),

    /** Why no personal rule can be planned for a sender now, before the AI reads anything; undefined when one can. */
    async blockedFor(ctx: CallerContext, sender: RewriteSample["sender"]): Promise<string | undefined> {
      const name = personalRewriteName(sender);
      const rows = await deps.rules.listRewrites(ctx.account);
      const own = rows.find((r) => r.rewriter === name);
      const state = own && (await stateOf(ctx.account, name));
      if (own && state?.approval !== undefined && !state.paused && approvalOf(own, state.trash?.mode) === state.approval) return `"${own.name}" is on already. Nothing was changed. To have it do something else, turn it off first: send "turn off" and its name. Then send this again.`;
      return overlapOf(rows, name, { domains: [sender.domain], listId: sender.listId });
    },

    /**
     * Plans turning a personal rule on, as drafted from a sample. Code, not
     * the draft, says whose mail it is for. Throws core's DraftError when the
     * draft doesn't fit its sample. `trash`: the owner asked for emails with nothing new
     * to go to Trash, which starts with a trial. `replaces` is the preview it takes the place of.
     */
    async planPersonal(ctx: CallerContext, draft: RewriteDraft, sample: RewriteSample, about: { changeId: string; sampleId: string; asked: string[]; trash?: boolean; replaces?: string }): Promise<PlannedRewrite> {
      const parsed = RewriteDefinition.safeParse({ ...draft, ...sample.sender });
      if (!parsed.success) throw new DraftError("schema");
      const definition = parsed.data;
      checkDraft(definition, sample.parts);
      const trash = about.trash && definition.operation.kind === "once" ? { trash: "trial" as const } : {};
      const planned = await plan(ctx, requireRunner({ rewriter: personalRewriteName(definition), definition, ...trash }), about.changeId, { ...trash, definition, sampleId: about.sampleId, from: sample.from, asked: about.asked });
      if (about.replaces !== undefined) await this.replaced(ctx, about.replaces);
      return planned;
    },

    /** Notes that a new preview took a waiting one's place, so that one takes no "yes" any more. */
    async replaced(ctx: CallerContext, id: string): Promise<void> {
      if ((await store.getChange(ctx.account, id))?.status === "pending") await store.putChangeStatus(ctx.account, id, "replaced");
    },

    /** The rewriter a planned change turns on. */
    rewriterOf: (change: RewriteChange): Rewriter => requireRunner(change).rewriter,

    /** What a planned personal rule would do with the sender's latest emails. It is read from the mailbox each time, and never stored. */
    async tryOut(ctx: CallerContext, change: RewriteChange): Promise<TriedEmail[]> {
      return tryRewrite(mail, ctx, requireRunner(change), { sampleId: change.sampleId, from: change.from });
    },

    /** Plans turning a rewrite rule off, for a preview. */
    async planOff(ctx: CallerContext, rewriterName: string, changeId: string): Promise<{ change: RewriteChange; title: string; sender: string }> {
      const row = await rowOf(ctx.account, rewriterName);
      const runner = resolve(row ?? { rewriter: rewriterName });
      const title = runner?.rewriter.title ?? row?.name;
      if (title === undefined) throw new PlanError("Sifter has no rewriter with that name.");
      const state = await stateOf(ctx.account, rewriterName);
      const change = await store.createChange({
        id: changeId, account: ctx.account, kind: "off", rewriter: rewriterName, approval: state?.approval ?? "", status: "pending", version: 1,
        createdAt: now(), expiresAt: now() + PREVIEW_MS, wasOn: state?.approval !== undefined && !state.paused,
        title, ...(row?.definition ? { definition: row.definition } : {}), ...(state?.trash ? { trash: state.trash.mode } : {}), ...(state?.sender?.from ? { from: state.sender.from } : {}),
      });
      return { change, title, sender: runner?.rewriter.sender ?? row!.senderDomains.join(", ") };
    },

    /** A change as stored; a pending one past its time counts as gone. */
    async getChange(ctx: CallerContext, id: string): Promise<RewriteChange | undefined> {
      const change = await store.getChange(ctx.account, id);
      return !change || (change.status === "pending" && change.expiresAt !== undefined && change.expiresAt <= now()) ? undefined : change;
    },

    /** Applies a planned change by its ID. `approvedBy` is the email that said yes: mail received before it fills the seen list. */
    async apply(ctx: CallerContext, id: string, approvedBy: string): Promise<RewriteChange> {
      const change = await this.getChange(ctx, id);
      if (!change || change.kind === "list" || change.status === "undone" || change.status === "replaced") throw new PlanError("That preview is no longer waiting. Send the command again for a new one. Nothing was changed.");
      if (change.status === "applied") return change;
      const since = (await read(approvedBy, ["Date"]))?.internalDate ?? now();
      await setRule(ctx.account, change, change.kind === "on", since);
      await store.putChangeStatus(ctx.account, id, "applied");
      return { ...change, status: "applied" };
    },

    /** Undoes an applied change: a rule it turned on goes off, one it turned off comes back if its rewriter is still the one approved. */
    async undoChange(ctx: CallerContext, id: string): Promise<RewriteChange> {
      const change = await store.getChange(ctx.account, id);
      if (!change || change.kind === "list" || change.status === "pending" || change.status === "replaced") throw new PlanError("There's nothing to undo: that change was never applied. Nothing was changed.");
      if (change.status === "undone") return change;
      if (change.kind === "on") await setRule(ctx.account, change, false, now());
      else if (change.wasOn) await setRule(ctx.account, change, true, now());
      await store.putChangeStatus(ctx.account, id, "undone");
      return { ...change, status: "undone" };
    },

    /** The account's rewrite rules, each with whether it runs. */
    async list(ctx: CallerContext): Promise<ListedRewrite[]> {
      const [rows, states] = await Promise.all([deps.rules.listRewrites(ctx.account), store.listRules(ctx.account)]);
      return rows.map((rule) => {
        const state = states.find((s) => s.rewriter === rule.rewriter);
        const rewriter = resolve(rule)?.rewriter;
        const approved = rewriter !== undefined && state?.approval === approvalOf(rule, state?.trash?.mode);
        return { rule, title: rule.name, sender: rewriter?.sender ?? rule.senderDomains.join(", "), ...(rewriter ? { removes: rewriter.removes } : {}), state: !approved ? "changed" : state?.paused ? "paused" : "on", ...(approved && state?.trash ? { trash: state.trash.mode } : {}) };
      });
    },

    /**
     * Rewrites one new email, or finishes one a stopped try began. An email
     * that can't be rewritten is left as it is; only a failure that may pass
     * is thrown, so the message runs again.
     */
    async run(ctx: CallerContext, messageId: string, signal?: AbortSignal): Promise<RewriteOutcome> {
      const { account } = ctx;
      const started = await store.getPlan(account, hash("copy", messageId));
      if (started) return started.status === "planned" ? carryOut(account, started, true, signal) : { outcome: "none" };

      const states = (await store.listRules(account)).filter((s) => s.approval !== undefined);
      if (!states.length) return { outcome: "none" };
      const message = await read(messageId);
      if (!message || !message.labelIds.includes("INBOX") || message.labelIds.some((l) => NOT_REWRITTEN.includes(l))) return { outcome: "none" };
      const headers = headersFromList(message.headers);
      // Another rule may be about this email still, so one that leaves it alone doesn't end the search.
      let left: RewriteOutcome | undefined;
      for (const state of states) {
        const sender = senderOf(state);
        if (!sender || state.paused) continue;
        const eligible = eligibilityOf(headers, sender, isPersonalRewrite(state.rewriter), { addresses: ctx.ownerAddresses, receivedAt: message.internalDate });
        if (!eligible.eligible) {
          if (eligible.reason !== "sender") left ??= { outcome: "left", why: eligible.reason };
          continue;
        }
        // Earlier mail only fills the seen list, so an email can't find its own homes there.
        if (message.internalDate < (state.since ?? 0)) {
          left ??= { outcome: "left", why: "before-approval" };
          continue;
        }
        const row = await rowOf(account, state.rewriter);
        const runner = row && resolve(row, state.trash?.mode);
        if (!runner || approvalOf(row, state.trash?.mode) !== state.approval) {
          left ??= { outcome: "left", why: "not-approved" };
          continue;
        }
        const raw = await ifExists(mail.getRawMessage(messageId));
        if (!raw) return { outcome: "none" };
        if (raw.raw.length > MAX_REWRITE_BYTES) return { outcome: "left", why: "size" };
        let decision;
        try {
          decision = await decide(account, runner, raw, eligible.signingDomain);
        } catch (error) {
          if (!(error instanceof MimeError || error instanceof LayoutError)) throw error;
          decision = { outcome: "failed" as const, check: error instanceof MimeError ? error.reason : error.check };
        }
        if (decision.outcome === "leave") return { outcome: "left", why: decision.reason };
        if (decision.outcome === "failed") {
          await countFailure(account, state.rewriter, messageId, "layout");
          return { outcome: "failed", why: decision.check };
        }
        signal?.throwIfAborted();
        return carryOut(account, await store.createPlan(account, decision.plan), false, signal);
      }
      return left ?? { outcome: "none" };
    },

    /** Puts a copy's original back in the inbox and moves the copy to Trash. What was seen stays seen. */
    async undoCopy(ctx: CallerContext, copyId: string): Promise<"undone" | "already"> {
      const copy = await read(copyId, ["Message-ID"]);
      const plan = copy && (await planOfCopy(ctx.account, copy));
      if (!plan || plan.copyId !== copyId) throw new RewriteUndoError("Sifter keeps what it needs to undo a rewritten email for 90 days, and that time is over, so nothing was changed.");
      if (plan.status === "undone") {
        // An earlier try may have stopped before this.
        await mail.trash([copyId]);
        return "already";
      }
      if (!(await mail.restore(plan.messageId))) throw new RewriteUndoError("The original email no longer exists: Gmail deletes what is in Trash after 30 days. Nothing was changed, and the copy stays.");
      // Before the copy goes, so a retry of an unfinished rewrite doesn't move the original again.
      await store.updatePlan(ctx.account, plan.key, { status: "undone" });
      await mail.trash([copyId]);
      return "undone";
    },

    /**
     * Notes each rule that is off only because its rewriter's code changed,
     * and plans its new approval, once per version; ends each trial that is
     * due with its question; and lists what went to Trash, once a week.
     * Returns the emails owed.
     */
    async owed(ctx: CallerContext): Promise<OwedRewriteNotice[]> {
      const { account } = ctx;
      const due: OwedRewriteNotice[] = [];
      for (let state of await store.listRules(account)) {
        const { rewriter: name } = state;
        state = await listTrashed(ctx, state);
        for (const notice of state.owed ?? []) if (notice.kind === "trashed") due.push({ name, title: state.trashed?.title ?? "", notice });
        if (state.approval === undefined) continue;
        const personal = isPersonalRewrite(name);
        const trialEnds = state.trash?.mode === "trial" && !state.trash.asked && !state.paused && now() - state.trash.since >= TRIAL_MS && state.trash.would.length >= TRIAL_EMAILS;
        const code = catalog.version(CUSTOM_REWRITER);
        // A personal rule's row is in the Sheet, so it is read only when there is something to tell.
        if (personal && !trialEnds && !state.owed?.some((n) => n.kind !== "trashed") && (state.code === code || state.reapproval === code)) continue;
        const row = personal ? await rowOf(account, name) : undefined;
        const trash = state.trash?.mode;
        const runner = resolve(personal ? (row ?? { rewriter: name }) : { rewriter: name }, trash);
        if (!runner) continue;
        const { rewriter, definition } = runner;
        /** A planned change for the owner to say yes to, with no time limit. */
        const ask = async (what: string, approval: string, more: Partial<RewriteChange>): Promise<string> => {
          const id = `rewrite-${what}-${name}-${now()}`;
          await store.createChange({
            id, account, kind: "on", rewriter: name, approval, status: "pending", version: 1, createdAt: now(), title: rewriter.title,
            ...(definition ? { definition } : {}), ...(trash ? { trash } : {}), ...(state.sender?.from ? { from: state.sender.from } : {}), ...more,
          });
          return id;
        };
        // A row edited since isn't what the owner approved under the old code either, so Sifter doesn't offer it.
        const asApproved = !row || hashOfApproval(row, state.code ?? "", trash) === state.approval;
        const approval = approvalFor(runner);
        if (state.approval !== approval && state.reapproval !== runner.code && asApproved) {
          const changeId = await ask(runner.code.slice(0, 12), approval, {});
          state = await store.updateRule(account, name, (s): RewriteRuleState =>
            s.approval === undefined || s.reapproval === runner.code ? s : { ...s, reapproval: runner.code, owed: [...(s.owed ?? []).filter((n) => n.kind !== "reapprove"), { kind: "reapprove", changeId }] });
        } else if (trialEnds && state.approval === approval) {
          const next = requireRunner({ rewriter: name, definition, trash: "on" });
          const changeId = await ask("trial", approvalFor(next), { trash: "on", messageIds: state.trash!.would.map((e) => e.id) });
          state = await store.updateRule(account, name, (s): RewriteRuleState =>
            s.approval !== approval || !s.trash || s.trash.asked ? s : { ...s, trash: { ...s.trash, asked: changeId }, owed: [...(s.owed ?? []).filter((n) => n.kind !== "trial"), { kind: "trial", changeId }] });
        }
        for (const notice of state.owed ?? []) {
          if (notice.kind === "trashed") continue;
          // A personal rule has no command of its own, so its owner answers the email.
          const resumeId = notice.kind === "paused" && definition && state.paused && state.approval === approval ? await ask("resume", approval, {}) : undefined;
          due.push({ name, title: rewriter.title, rewriter, notice, ...(resumeId ? { resumeId } : {}) });
        }
      }
      return due;
    },

    /** The emails a list or a trial's question names, in its order, read from the mailbox now. */
    async emailsIn(ctx: CallerContext, changeId: string): Promise<{ subject: string; receivedAt: number; gone: boolean }[]> {
      const ids = (await store.getChange(ctx.account, changeId))?.messageIds ?? [];
      return inGroups(ids, async (id) => {
        const message = await read(id, ["Subject"]);
        return { subject: message ? (firstHeader(headersFromList(message.headers), "Subject") ?? "") : "", receivedAt: message?.internalDate ?? 0, gone: !message };
      });
    },

    /** Puts emails that a list named back in the inbox, by their numbers in it. What was seen stays seen. */
    async restoreListed(ctx: CallerContext, changeId: string, numbers: readonly number[] | "all"): Promise<{ restored: number[]; gone: number[]; unknown: number[] }> {
      const ids = (await store.getChange(ctx.account, changeId))?.messageIds ?? [];
      const asked = numbers === "all" ? ids.map((_, i) => i + 1) : [...new Set(numbers)];
      const unknown = asked.filter((n) => ids[n - 1] === undefined);
      const known = asked.filter((n) => ids[n - 1] !== undefined);
      const back = await inGroups(known, async (n) => {
        // One that is no longer in Trash was put back already, and may have been filed since.
        const message = await read(ids[n - 1]!, []);
        return !!message && (!message.labelIds.includes("TRASH") || (await mail.restore(message.id)));
      });
      return { restored: known.filter((_, i) => back[i]), gone: known.filter((_, i) => !back[i]), unknown };
    },

    /** Marks an owed email as sent. */
    async told(ctx: CallerContext, rewriter: string, notice: RewriteNotice): Promise<void> {
      await store.updateRule(ctx.account, rewriter, (state) => {
        const left = (state.owed ?? []).filter((n) => JSON.stringify(n) !== JSON.stringify(notice));
        const { owed: _owed, ...rest } = state;
        return left.length ? { ...rest, owed: left } : rest;
      });
    },

    /**
     * Fills the seen list from the sender's emails of the 30 days before the
     * approval, oldest first, until `deadline`; a later call goes on from
     * there. It only reads mail. Returns whether it finished.
     */
    async backfill(ctx: CallerContext, deadline: number): Promise<boolean> {
      const { account } = ctx;
      for (const state of await store.listRules(account)) {
        const task = state.backfill;
        if (!task || state.approval === undefined) continue;
        const runner = await runnerNow(account, state.rewriter);
        // One that was edited fills the list once it is approved again.
        if (!runner || (runner.definition && approvalFor(runner) !== state.approval)) continue;
        const domains = new Set([...runner.sender.domains, ...(state.sender?.from ? [state.sender.from] : [])]);
        const since = task.doneUntil ?? task.cutoff - BACKFILL_MS;
        const { ids } = await mail.search({ from: [...domains].map((d) => `@${d}`) }, { receivedSince: since, receivedBefore: task.cutoff + 1000, includeTrash: true, max: BACKFILL_EMAILS });
        const sameTask = (s: RewriteRuleState) => s.backfill?.cutoff === task.cutoff;
        const oldestFirst = [...ids].reverse();
        for (let i = 0; i < oldestFirst.length; i += BACKFILL_BATCH) {
          if (now() >= deadline) return false;
          const read = await Promise.all(oldestFirst.slice(i, i + BACKFILL_BATCH).map((id) => backfillOne(ctx, runner, id, task.cutoff)));
          const doneUntil = Math.max(since, ...read);
          await store.updateRule(account, state.rewriter, (s) => (sameTask(s) ? { ...s, backfill: { cutoff: task.cutoff, doneUntil } } : s));
        }
        await store.updateRule(account, state.rewriter, (s) => {
          if (!sameTask(s)) return s;
          const { backfill: _done, ...rest } = s;
          return rest;
        });
      }
      return true;
    },
  };

  /** Plans the list of what a rule moved to Trash, a week after the first of them, or at once when the rule is off. */
  async function listTrashed(ctx: CallerContext, state: RewriteRuleState): Promise<RewriteRuleState> {
    const { account } = ctx;
    const { trashed } = state;
    const waiting = trashed?.emails.filter((e) => !e.listed) ?? [];
    if (!trashed || !waiting.length || (state.approval !== undefined && now() - trashed.from < LIST_MS && waiting.length < MAX_LISTED)) return state;
    const inTrash = await inGroups(waiting, async ({ id }) => (await read(id, []))?.labelIds.includes("TRASH") === true);
    const messageIds = waiting.filter((_, i) => inTrash[i]).map((e) => e.id);
    const changeId = `rewrite-list-${state.rewriter}-${now()}`;
    if (messageIds.length) await store.createChange({ id: changeId, account, kind: "list", rewriter: state.rewriter, approval: "", status: "applied", version: 1, createdAt: now(), expiresAt: now() + LIST_KEPT_MS, title: trashed.title, messageIds });
    // One noted just now may still be on its way to Trash, so it waits for the next list.
    const listed = new Set(waiting.filter((e, i) => inTrash[i] || e.at <= now() - DAY_MS).map((e) => e.id));
    return store.updateRule(account, state.rewriter, (s): RewriteRuleState => {
      // Another run listed them meanwhile.
      if (!s.trashed || !s.trashed.emails.some((e) => listed.has(e.id) && !e.listed)) return s;
      const emails = s.trashed.emails.map((e) => (listed.has(e.id) ? { ...e, listed: true as const } : e)).filter((e) => !e.listed || e.at > now() - DAY_MS);
      const next = emails.find((e) => !e.listed);
      // The title stays for the email that is owed.
      return { ...s, trashed: { ...s.trashed, from: next?.at ?? s.trashed.from, emails }, ...(messageIds.length ? { owed: [...(s.owed ?? []), { kind: "trashed" as const, changeId }] } : {}) };
    });
  }

  /** Records what one earlier email showed; returns when it was received. */
  async function backfillOne(ctx: CallerContext, runner: RewriteRunner, id: string, cutoff: number): Promise<number> {
    let raw: RawMessage | undefined;
    try {
      raw = await ifExists(mail.getRawMessage(id));
    } catch (error) {
      // One that fails for good is skipped, or it would hold up the rest for ever.
      if (deps.passing(error)) throw error;
    }
    if (!raw) return 0;
    const at = raw.internalDate;
    if (at >= cutoff || raw.labelIds.some((l) => l === "SENT" || l === "DRAFT" || l === "SPAM" || l === "CHAT") || raw.raw.length > MAX_REWRITE_BYTES) return Math.min(at, cutoff);
    if (!eligibilityOf(rawHeaders(raw), runner.sender, !!runner.definition, { addresses: ctx.ownerAddresses, receivedAt: at }).eligible) return at;
    // An email with a plan is the live rule's own.
    if (await store.getPlan(ctx.account, hash("copy", id))) return at;
    try {
      const decision = await planRewrite(runner.rewriter, readMimeParts(raw.raw), { seen: async () => new Set() });
      if (decision.outcome === "keep") await store.recordSeen(ctx.account, [...new Set(decision.blocks.flatMap((b) => (b.item === undefined ? [] : [itemHash(runner)(b.item)])))], at);
    } catch (error) {
      if (deps.passing(error)) throw error;
    }
    return at;
  }
}

/** Runs `work` on each, a few at a time, and gives the results in order. */
async function inGroups<T, R>(all: readonly T[], work: (one: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < all.length; i += BACKFILL_BATCH) results.push(...(await Promise.all(all.slice(i, i + BACKFILL_BATCH).map(work))));
  return results;
}
