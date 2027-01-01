import { checkDraft, CUSTOM_REWRITER, DraftError, firstHeader, headersFromList, LayoutError, parseAddress, planRewrite, RewriteDefinition, rewriteParts, rewriterNamed, rewriterVersion, type RewriteDraft, type Rewriter } from "@sifter/core";
import { buildMimeCopy, MimeError, readMimeParts, type MailMessage, type MailProvider, type MessageHeader, type RawMessage } from "@sifter/gmail";
import { emailOf } from "./notify.js";
import type { RuleStore, StatusLog, StoredRewrite } from "./ruleStore.js";
import { COPY_DOMAIN, copyKey, ifExists, MAX_REWRITE_BYTES, NOT_REWRITTEN, rawHeaders } from "./rewriteMail.js";
import { readSample, tryRewrite, type RewriteSample, type SampleRefusal, type TriedEmail } from "./rewritePreview.js";
import { approvalOf as hashOfApproval, eligibilityOf, isPersonalRewrite, overlaps, personalRewriteName, runnerFor, type RewriteRunner, type RewriterCatalog, type RewriteSender } from "./rewriteRunners.js";
import { rewriteHashes, type RewriteChange, type RewriteFailure, type RewriteNotice, type RewritePlan, type RewriteRuleState, type RewriteStore } from "./rewriteStore.js";
import { PlanError, type CallerContext } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A preview that isn't answered ends after 7 days, as for any rule. */
const PREVIEW_MS = 7 * DAY_MS;
/** How long a plan is kept, for undo and for the evidence of a reply to the copy. */
export const REWRITE_PLAN_MS = 90 * DAY_MS;
/** How many emails may fail in one day before the rule pauses. */
const MAX_FAILURES = 3;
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
}

/** A rule planned for a preview. `already`: it is on, just like that. */
export interface PlannedRewrite {
  change: RewriteChange;
  rewriter: Rewriter;
  already: boolean;
}

export interface OwedRewriteNotice {
  rewriter: Rewriter;
  notice: RewriteNotice;
}

export interface RewriteOutcome {
  outcome: "none" | "left" | "kept" | "replaced" | "trashed" | "failed";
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

  const resolve = (row: Pick<StoredRewrite, "rewriter" | "definition">) => runnerFor(catalog, row);
  function requireRunner(row: Pick<StoredRewrite, "rewriter" | "definition">): RewriteRunner {
    const runner = resolve(row);
    if (!runner) throw new PlanError("Sifter has no rewriter with that name.");
    return runner;
  }
  const rowFor = ({ rewriter, definition }: RewriteRunner, changeId: string): StoredRewrite => ({
    id: `rewrite-${rewriter.name}`, name: rewriter.title, rewriter: rewriter.name, senderDomains: [...rewriter.senderDomains], changeId, ...(definition ? { definition } : {}),
  });
  /** What the owner approved a row for; undefined when nothing runs it. */
  const approvalOf = (row: StoredRewrite) => {
    const runner = resolve(row);
    return runner && hashOfApproval(row, runner.code);
  };
  const approvalFor = (runner: RewriteRunner) => hashOfApproval(rowFor(runner, ""), runner.code);
  /** What a plan is made with: another one finds other parts, so it can't carry the plan out. */
  const versionOf = (runner: RewriteRunner) => (runner.definition ? approvalFor(runner) : runner.code);
  const rowOf = async (account: string, rewriter: string) => (await deps.rules.listRewrites(account)).find((r) => r.rewriter === rewriter);
  /** The rule's runner as the Sheet has it now. Only a personal rule needs the Sheet for that. */
  const runnerNow = async (account: string, rewriter: string) => resolve(isPersonalRewrite(rewriter) ? ((await rowOf(account, rewriter)) ?? { rewriter }) : { rewriter });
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
      const { failures: _failures, ...rest } = state;
      return { ...rest, paused: why, owed: [...(state.owed ?? []).filter((n) => n.kind !== "paused"), { kind: "paused", why }] };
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
        status: copyId === undefined ? `Moved to Trash: nothing in it was new to you (${parts(gone)} removed).` : `Replaced by a copy: ${parts(gone)} removed, ${plan.blocks - gone} kept. The original is in Trash.`,
      });
    });
  }

  /** Turns the rule on as `change` was previewed, or off. */
  async function setRule(account: string, change: RewriteChange, on: boolean, since: number): Promise<void> {
    if (!on) {
      // An approval that is gone already may be this undo's own, stopped before its end.
      const approval = isPersonalRewrite(change.rewriter) && change.kind === "on" ? (await stateOf(account, change.rewriter))?.approval : undefined;
      if (approval !== undefined && approval !== change.approval) throw new PlanError("That rule was changed since, so this can't be undone here. Nothing was changed. To turn it off, send \"turn off\" and its name.");
      await store.updateRule(account, change.rewriter, ({ rewriter }) => ({ rewriter }));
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
    const before = await stateOf(account, rewriter.name);
    const current = rows.find((r) => r.id === row.id);
    if (definition && current && before?.approval !== undefined && before.approval !== change.approval && !before.paused && approvalOf(current) === before.approval) throw new PlanError(`"${row.name}" is on and does something else now. Nothing was changed. Turn it off first to use this preview.`);
    if (others.length >= MAX_REWRITE_RULES) throw new PlanError(`You have ${others.length} rewrite rules, and ${MAX_REWRITE_RULES} is the most Sifter runs. Nothing was changed.`);
    await deps.rules.putRewrite(account, row);
    await store.updateRule(account, change.rewriter, ({ rewriter: name, reapproval }) => ({
      rewriter: name,
      approval: change.approval,
      since,
      ...(definition ? { code: runner.code, sender: { domain: definition.domain, ...(definition.listId === undefined ? {} : { listId: definition.listId }), ...(change.from ? { from: change.from } : {}) } } : {}),
      ...(reapproval ? { reapproval } : {}),
      ...(rewriter.remembers ? { backfill: { cutoff: since } } : {}),
    }));
  }

  async function plan(ctx: CallerContext, runner: RewriteRunner, changeId: string, personal: Pick<RewriteChange, "definition" | "sampleId" | "from" | "asked"> = {}): Promise<PlannedRewrite> {
    const { rewriter } = runner;
    const approval = approvalFor(runner);
    const rows = await deps.rules.listRewrites(ctx.account);
    refuseOverlap(rows, runner);
    const state = await stateOf(ctx.account, rewriter.name);
    const row = rows.find((r) => r.rewriter === rewriter.name);
    const already = state?.approval === approval && !state.paused && !!row && approvalOf(row) === approval;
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
      if (own && state?.approval !== undefined && !state.paused && approvalOf(own) === state.approval) return `"${own.name}" is on already. Nothing was changed. To have it do something else, turn it off first: send "turn off" and its name. Then send this again.`;
      return overlapOf(rows, name, { domains: [sender.domain], listId: sender.listId });
    },

    /**
     * Plans turning a personal rule on, as drafted from a sample. Code, not
     * the draft, says whose mail it is for. Throws core's DraftError when the
     * draft doesn't fit its sample. `replaces` is the preview it takes the place of.
     */
    async planPersonal(ctx: CallerContext, draft: RewriteDraft, sample: RewriteSample, about: { changeId: string; sampleId: string; asked: string[]; replaces?: string }): Promise<PlannedRewrite> {
      const parsed = RewriteDefinition.safeParse({ ...draft, ...sample.sender });
      if (!parsed.success) throw new DraftError("schema");
      const definition = parsed.data;
      checkDraft(definition, sample.parts);
      const planned = await plan(ctx, requireRunner({ rewriter: personalRewriteName(definition), definition }), about.changeId, { definition, sampleId: about.sampleId, from: sample.from, asked: about.asked });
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
        title, ...(row?.definition ? { definition: row.definition } : {}), ...(state?.sender?.from ? { from: state.sender.from } : {}),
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
      if (!change || change.status === "undone" || change.status === "replaced") throw new PlanError("That preview is no longer waiting. Send the command again for a new one. Nothing was changed.");
      if (change.status === "applied") return change;
      const since = (await read(approvedBy, ["Date"]))?.internalDate ?? now();
      await setRule(ctx.account, change, change.kind === "on", since);
      await store.putChangeStatus(ctx.account, id, "applied");
      return { ...change, status: "applied" };
    },

    /** Undoes an applied change: a rule it turned on goes off, one it turned off comes back if its rewriter is still the one approved. */
    async undoChange(ctx: CallerContext, id: string): Promise<RewriteChange> {
      const change = await store.getChange(ctx.account, id);
      if (!change || change.status === "pending" || change.status === "replaced") throw new PlanError("There's nothing to undo: that change was never applied. Nothing was changed.");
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
        const approved = rewriter !== undefined && state?.approval === approvalOf(rule);
        return { rule, title: rule.name, sender: rewriter?.sender ?? rule.senderDomains.join(", "), ...(rewriter ? { removes: rewriter.removes } : {}), state: !approved ? "changed" : state?.paused ? "paused" : "on" };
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
        const runner = row && resolve(row);
        if (!runner || approvalOf(row) !== state.approval) {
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
     * and plans its new approval, once per version. Returns the emails owed.
     */
    async owed(ctx: CallerContext): Promise<OwedRewriteNotice[]> {
      const { account } = ctx;
      const due: OwedRewriteNotice[] = [];
      for (let state of await store.listRules(account)) {
        if (state.approval === undefined) continue;
        const { rewriter: name } = state;
        const personal = isPersonalRewrite(name);
        // A personal rule's row is in the Sheet, so it is read only when there is something to tell.
        if (personal && !state.owed?.length && (state.code === catalog.version(CUSTOM_REWRITER) || state.reapproval === catalog.version(CUSTOM_REWRITER))) continue;
        const row = personal ? await rowOf(account, name) : undefined;
        const runner = resolve(personal ? (row ?? { rewriter: name }) : { rewriter: name });
        if (!runner) continue;
        // A row edited since isn't what the owner approved under the old code either, so Sifter doesn't offer it.
        const asApproved = !row || hashOfApproval(row, state.code ?? "") === state.approval;
        const approval = approvalFor(runner);
        if (state.approval !== approval && state.reapproval !== runner.code && asApproved) {
          const changeId = `rewrite-${name}-${runner.code.slice(0, 12)}-${now()}`;
          await store.createChange({
            id: changeId, account, kind: "on", rewriter: name, approval, status: "pending", version: 1, createdAt: now(), title: runner.rewriter.title,
            ...(runner.definition ? { definition: runner.definition } : {}), ...(state.sender?.from ? { from: state.sender.from } : {}),
          });
          state = await store.updateRule(account, name, (s): RewriteRuleState =>
            s.approval === undefined || s.reapproval === runner.code ? s : { ...s, reapproval: runner.code, owed: [...(s.owed ?? []).filter((n) => n.kind !== "reapprove"), { kind: "reapprove", changeId }] });
        }
        due.push(...(state.owed ?? []).map((notice) => ({ rewriter: runner.rewriter, notice })));
      }
      return due;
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
