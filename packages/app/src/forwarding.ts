import { canonicalAddress, gmailHeaderTerm, type Actions, type Criteria, type ExistingFilter } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import type { ChangeStore } from "./changeStore.js";
import type { RuleStore, StoredRule } from "./ruleStore.js";
import { ownFilters } from "./remove.js";
import { ForwardingWaitError, PlanError, type CallerContext, type Change, type RuleInput } from "./types.js";

/**
 * How long a change waits for its forwarding address to confirm. Under the 30
 * days Gmail keeps Trash, where the command may be: Sifter answers it at the end.
 */
export const FORWARDING_WAIT_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * The checks a rule that forwards must pass before it is planned (spec:
 * Forwarding; decision 81). Forwarded mail can't be called back, so the
 * address must come from the owner's own words, never the AI's or an
 * email's. Returns what is still to do before Gmail forwards to it, which
 * the preview says: nothing (undefined), Sifter adding the address on the
 * owner's yes, or the address confirming (decision 82). Adds nothing itself.
 * `via` is the group the replied-to email came through, when there was one.
 */
export async function checkForwarding(mail: MailProvider, ctx: CallerContext, rule: RuleInput, ownWords: readonly string[], via?: string): Promise<Change["forwarding"]> {
  const address = rule.actions.forwardTo;
  if (!address) return undefined;
  // An MCP client's arguments aren't the owner's words, and a client fooled by an email mustn't widen what a rule forwards (spec: Safety for MCP).
  if (ctx.channel === "mcp") throw new PlanError("A rule that forwards mail can only be made or changed by email, from your own words. Nothing was changed.");
  if (!ownWords.some((text) => holdsAddress(text, address))) {
    throw new PlanError(`Sifter forwards only to an address you write yourself, and it can't be sure you wrote ${address}. Send a new email, not a reply, with the full address in its first paragraph, in a sentence without a colon.`);
  }
  checkForwardingRule(ctx, rule, via);
  const known = await findForwarding(mail, address);
  if (known) return known.accepted ? undefined : "unconfirmed";
  if (!(await mail.canAddForwardingAddress())) throw addItYourself(address);
  return "missing";
}

/**
 * Run when the owner says yes, before the change is taken: returns once Gmail
 * accepts the rule's forwarding address. One that isn't on the mailbox's list
 * is added, so Gmail emails it a link to confirm, but only when the preview
 * said so and this change hasn't added it before: one gone from the list since
 * was taken off by the owner. While it hasn't confirmed,
 * the change is marked waiting and stays pending, and ForwardingWaitError is
 * thrown. `finishing` is the daily check, not the owner's yes: it never adds
 * an address.
 */
export async function settleForwarding(deps: { mail: MailProvider; changes: ChangeStore; now: () => number }, change: Change, finishing: boolean): Promise<void> {
  const address = change.rule.actions.forwardTo;
  if (!address) return;
  let known = await findForwarding(deps.mail, address);
  let emailed = false;
  if (!known) {
    if (finishing || change.forwarding !== "missing" || change.waitingSince !== undefined) {
      throw new PlanError(`${address} is no longer one of your Gmail forwarding addresses, so the rule was not applied and nothing is forwarded. Send the command again for a new preview.`);
    }
    if (!(await deps.mail.canAddForwardingAddress())) throw addItYourself(address);
    known = await deps.mail.addForwardingAddress(address);
    emailed = true;
  }
  if (known.accepted) return;
  if (!finishing) {
    // The change first, then the list: whoever finds it on the list finds it marked.
    // The time counts from the first yes, so asking again can't keep it waiting past the command's 30 days in Trash.
    const since = change.waitingSince ?? deps.now();
    await deps.changes.replace({ ...change, waitingSince: since, expiresAt: since + FORWARDING_WAIT_MS }, change.version, (s) => s.status === "pending");
    await deps.changes.setWaiting(change.account, change.id, true);
  }
  throw new ForwardingWaitError(address, emailed);
}

/** The checks on the rule itself, which hold however it is made: planned, or brought back by undoing a delete. */
export function checkForwardingRule(ctx: CallerContext, rule: RuleInput, via?: string): void {
  const address = rule.actions.forwardTo;
  if (!address) return;
  if (ctx.ownerAddresses.some((own) => canonicalAddress(own) === canonicalAddress(address))) {
    throw new PlanError(`${address} is this mailbox's own address, so there is nowhere to forward to.`);
  }
  if (rule.group) throw new PlanError("A rule that forwards can't join a group, since every sender added to the group later would be forwarded too. Send it as a rule of its own.");
  // Gmail does the forwarding, so its filter must be able to check the header: left to Sifter, the filter would forward too much.
  if (rule.criteria.header && !gmailHeaderTerm(rule.criteria.header)) {
    throw new PlanError(`Gmail does the forwarding, and a Gmail filter can't reliably check the header value "${rule.criteria.header.value}". Match the sender, the mailing list, a recipient or words in the email instead.`);
  }
  if (!narrowed(rule.criteria, ctx, via)) {
    if (rule.criteria.header) throw new PlanError("A header alone isn't enough for a rule that forwards, since some headers are on nearly all your mail. Also name a sender, a mailing list, words in the email, or a recipient other than you.");
    throw new PlanError("That would forward nearly all your mail. Name a sender, a mailing list, words in the email, or a recipient other than you.");
  }
}

/** Refuses forwarding to an address Gmail doesn't hold as an accepted forwarding address of this mailbox. */
export async function checkForwardingAccepted(mail: MailProvider, actions: Actions): Promise<void> {
  const address = actions.forwardTo;
  if (!address) return;
  const known = await findForwarding(mail, address);
  if (known?.accepted) return;
  if (!known) throw addItYourself(address);
  throw new PlanError(`Gmail is still waiting for ${address} to confirm it accepts your forwarded mail. Once they have, send the command again.`);
}

/** Whether a Gmail filter of the rule's own really forwards to its address; the rules Sheet's word alone doesn't count (decision 81). */
export async function forwardsNow(mail: MailProvider, rule: StoredRule): Promise<boolean> {
  const to = rule.actions.forwardTo;
  return !!to && (await mail.listFilters()).some((f) => rule.filterIds.includes(f.id) && f.forward && canonicalAddress(f.forward) === canonicalAddress(to));
}

async function findForwarding(mail: MailProvider, address: string) {
  return (await mail.listForwardingAddresses()).find((f) => f.address === address);
}

function addItYourself(address: string): PlanError {
  return new PlanError(`Add ${address} in Gmail first: Settings, Forwarding and POP/IMAP, Add a forwarding address. Then send the command again.`);
}

/** Whether the text holds exactly this address, ignoring case, not as part of a longer one. */
export function holdsAddress(text: string, address: string): boolean {
  const literal = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}.!#$%&*+/=?^_\`{|}~@-])(?<![\\p{L}\\p{N}]')${literal}(?![\\p{L}\\p{N}\\p{M}_@-]|\\.[\\p{L}\\p{N}])`, "iu").test(text);
}

/**
 * Whether something besides a header narrows the rule to part of the mail:
 * your own address as the sender or the recipient, the group `via` a message
 * came through, a size or an attachment doesn't.
 */
export function narrowed(criteria: Criteria, ctx: CallerContext, via?: string): boolean {
  if (criteria.listId || criteria.subjectWords || criteria.hasWords || criteria.filename) return true;
  const own = new Set([...ctx.ownerAddresses, ...(via ? [via] : [])].map((a) => a.toLowerCase()));
  const ownDomains = new Set([...own].map((a) => a.slice(a.lastIndexOf("@") + 1)));
  // Any one entry is enough to match, so every entry must be someone else's (or one of your plus addresses).
  const others = (entries: readonly string[] | undefined) =>
    !!entries && entries.every((e) => {
      const entry = e.toLowerCase();
      return !own.has(entry) && (/^[^@]+@/.test(entry) || !ownDomains.has(entry.replace(/^@/, "")));
    });
  // Your own plus addresses are still you as the sender.
  const ownSenders = new Set([...own].map(canonicalAddress));
  const otherSenders = others(criteria.from) && criteria.from!.every((f) => !ownSenders.has(canonicalAddress(f)));
  return otherSenders || others(criteria.to) || others(criteria.cc) || others(criteria.deliveredTo);
}

/** A Gmail filter that forwards: the Sifter rule it belongs to, or else what it matches, as Gmail holds it. */
export interface ForwardingFilter {
  rule?: string;
  criteria: ExistingFilter["criteria"];
}

/**
 * The mailbox's filters that still forward to a change's address once the
 * change is undone, or its delete applied (decision 86); for an applied change
 * of a rule, to the address the rule had before (#222). Gmail may still list
 * a filter just deleted, so the ones the change removed don't count, unless
 * another rule took one over.
 */
export async function filtersStillForwarding(deps: { mail: MailProvider; rules: RuleStore }, ctx: CallerContext, change: Change): Promise<ForwardingFilter[]> {
  const earlier = change.kind === "change" && change.status === "applied" ? change.result?.affectedRules?.[0] : undefined;
  const address = (earlier ?? change.rule).actions.forwardTo;
  if (!address) return [];
  const [filters, rules] = await Promise.all([deps.mail.listFilters(), deps.rules.listRules(ctx.account)]);
  const removed = new Set(ownFilters(earlier ?? change.result));
  return filters
    .filter((f) => f.forward && canonicalAddress(f.forward) === canonicalAddress(address))
    .map((f) => ({ id: f.id, rule: rules.find((r) => r.filterIds.includes(f.id))?.name, criteria: f.criteria }))
    .filter((f) => f.rule !== undefined || !removed.has(f.id))
    .map(({ rule, criteria }) => ({ ...(rule !== undefined ? { rule } : {}), criteria }));
}
