import { canonicalAddress, enforcementFor, type Actions, type Criteria } from "@sifter/core";
import type { MailProvider } from "@sifter/gmail";
import { PlanError, type CallerContext, type RuleInput } from "./types.js";

/**
 * The checks a rule that forwards must pass before it is planned (spec:
 * Forwarding; decision 81). Forwarded mail can't be called back, so the
 * address must come from the owner's own words, never the AI's or an
 * email's, and the owner must already have added it in Gmail.
 */
export async function checkForwarding(mail: MailProvider, ctx: CallerContext, rule: RuleInput, ownWords: readonly string[]): Promise<void> {
  const address = rule.actions.forwardTo;
  if (!address) return;
  if (!ownWords.some((text) => holdsAddress(text, address))) {
    throw new PlanError(`Sifter forwards only to an address you write yourself, and it can't be sure you wrote ${address}. Send a new email, not a reply, with the full address in its first paragraph, in a sentence without a colon.`);
  }
  checkForwardingRule(ctx, rule);
  await checkForwardingAccepted(mail, rule.actions);
}

/** The checks on the rule itself, which hold however it is made: planned, or brought back by undoing a delete. */
export function checkForwardingRule(ctx: CallerContext, rule: RuleInput): void {
  const address = rule.actions.forwardTo;
  if (!address) return;
  if (ctx.ownerAddresses.some((own) => canonicalAddress(own) === canonicalAddress(address))) {
    throw new PlanError(`${address} is this mailbox's own address, so there is nowhere to forward to.`);
  }
  if (rule.group) throw new PlanError("A rule that forwards can't join a group, since every sender added to the group later would be forwarded too. Send it as a rule of its own.");
  if (enforcementFor(rule.criteria, rule.actions) === "sifter") {
    throw new PlanError("Gmail does the forwarding, so a rule that forwards can't also match a header or send a notification. Send those as two commands.");
  }
  if (!narrowed(rule.criteria, ctx)) {
    throw new PlanError("That would forward nearly all your mail. Name a sender, a mailing list, words in the email, or a recipient other than you.");
  }
}

/** Refuses forwarding to an address Gmail doesn't hold as an accepted forwarding address of this mailbox. */
export async function checkForwardingAccepted(mail: MailProvider, actions: Actions): Promise<void> {
  const address = actions.forwardTo;
  if (!address) return;
  const known = (await mail.listForwardingAddresses()).find((f) => f.address === address);
  if (known?.accepted) return;
  throw new PlanError(
    known
      ? `Gmail is still waiting for ${address} to confirm it accepts your forwarded mail. Once they have, send the command again.`
      : `Add ${address} in Gmail first: Settings, Forwarding and POP/IMAP, Add a forwarding address. Then send the command again.`,
  );
}

/** Whether the text holds exactly this address, ignoring case, not as part of a longer one. */
export function holdsAddress(text: string, address: string): boolean {
  const literal = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}.!#$%&*+/=?^_\`{|}~@-])(?<![\\p{L}\\p{N}]')${literal}(?![\\p{L}\\p{N}\\p{M}_@-]|\\.[\\p{L}\\p{N}])`, "iu").test(text);
}

/** Whether something narrows the rule to part of the mail: your own address as the recipient, a size or an attachment doesn't. */
function narrowed(criteria: Criteria, ctx: CallerContext): boolean {
  if (criteria.from || criteria.listId || criteria.subjectWords || criteria.hasWords || criteria.filename) return true;
  const own = new Set(ctx.ownerAddresses.map((a) => a.toLowerCase()));
  const ownDomains = new Set([...own].map((a) => a.slice(a.lastIndexOf("@") + 1)));
  // Any one entry is enough to match, so every entry must be someone else's (or one of your plus addresses).
  const others = (entries: readonly string[] | undefined) =>
    !!entries && entries.every((e) => {
      const entry = e.toLowerCase();
      return !own.has(entry) && (/^[^@]+@/.test(entry) || !ownDomains.has(entry.replace(/^@/, "")));
    });
  return others(criteria.to) || others(criteria.cc) || others(criteria.deliveredTo);
}
