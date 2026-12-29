import type { Criteria, Enforcement } from "./rules.js";
import type { SenderIdentity } from "./senderIdentity.js";

export type MatchBasis =
  | "list-id"
  | "sender-domain"
  | "sender-address"
  | "owner-address-and-name"
  | "sifter-enforced";

export interface MatchSuggestion {
  criteria: Criteria;
  enforcement: Enforcement;
  basis: MatchBasis;
  /** One plain-English sentence explaining the choice, for the preview. */
  explanation: string;
}

const AUTOMATED_LOCAL_PART =
  /^(no-?reply|do-?not-?reply|donotreply|notifications?|notify|alerts?|news(letters?)?|updates?|info|hello|team|mailer|bounces?|marketing|email|postmaster|digest|support)([+._-].*)?$/i;

/**
 * Domains shared by many unrelated senders: public mailbox providers and
 * newsletter platforms. Matching a whole one of these would catch strangers.
 */
const SHARED_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com",
  "proton.me", "protonmail.com", "gmx.com", "gmx.net", "mail.com", "zoho.com", "fastmail.com",
  "substack.com", "beehiiv.com", "ghost.io", "mailchimp.com", "convertkit.com", "kit.com",
  "medium.com", "buttondown.email", "googlegroups.com", "groups.io",
  // Sending platforms whose bounce and signing domains many senders share.
  "sendgrid.net", "amazonses.com", "mcsv.net", "mailgun.org", "mandrillapp.com", "sparkpostmail.com",
  "rsgsv.net", "mailchimpapp.net", "hubspotemail.net",
]);

/** True when the domain is shared by many unrelated senders. */
export function isSharedDomain(domain: string): boolean {
  const lower = domain.toLowerCase();
  return [...SHARED_DOMAINS].some((d) => lower === d || lower.endsWith(`.${d}`));
}

/** True when an address looks machine-sent (noreply@, notifications@ and similar). */
export function isAutomatedAddress(address: string): boolean {
  return AUTOMATED_LOCAL_PART.test(address.slice(0, address.lastIndexOf("@")));
}

const THIS_SENDER = /\b(?:this|that|same)\s+sender\b/i;
/** Words that make the request about more than one address. */
const MORE_THAN_THIS_SENDER = /\b(?:domains?|compan(?:y|ies)|organi[sz]ations?|(?:any|every)(?:one|body)|(?:any|every)thing\s+else|(?:any|all|every|other)\s+(?:e-?mail\s+)?address(?:es)?|others|other\s+senders?)\b/i;
/** Words that leave this sender out. */
const NOT_THIS_SENDER = /\b(?:not|except|excluding|besides|other\s+than)\s+(?:just\s+|only\s+|for\s+)?(?:(?:e-?)?mails?\s+)?(?:from\s+)?(?:this|that|the\s+same)\s+sender\b/i;
/** "Not the whole domain" only stresses this sender. */
const NOT_THE_DOMAIN = /\bnot\s+(?:from\s+)?(?:(?:the|its|their|this|that)\s+)?(?:(?:whole|entire|full)\s+)?domain\b/gi;

/**
 * Whether the owner's words say "this sender", which means the exact address
 * (#208). Words in quotes are something to match. A request that also speaks
 * of the domain, by that word or by its name, or of more than this sender,
 * doesn't count.
 */
export function namesThisSender(texts: readonly string[], identity: SenderIdentity): boolean {
  const said = texts.join("\n").replace(/["\u201c\u201d][^"\u201c\u201d]*["\u201c\u201d]/g, " ").replace(NOT_THE_DOMAIN, " ").toLowerCase();
  if (!THIS_SENDER.test(said) || MORE_THAN_THIS_SENDER.test(said) || NOT_THIS_SENDER.test(said)) return false;
  // The domain on its own; inside the sender's address it is only that address.
  const withoutAddresses = said.replace(/[^\s@<>()]+@[^\s@<>()]+/g, " ");
  return !identity.domain || !withoutAddresses.includes(identity.domain.toLowerCase());
}

/**
 * The criteria with the sender's exact address in place of its domain, or of
 * its List-ID when that is all that names the sender (#208). Mail that came
 * through one of your own addresses keeps its match: its original sender
 * alone could be forged.
 */
export function exactSender(criteria: Criteria, identity: SenderIdentity): Criteria {
  const { address, domain, listId, appearsFromOwner } = identity;
  if (!address || !domain || appearsFromOwner) return criteria;
  const { from, listId: lists, ...rest } = criteria;
  if (from) {
    const covers = (entry: string) => {
      const value = entry.toLowerCase().replace(/^@/, "");
      return value === address.toLowerCase() || signatureCovers(domain.toLowerCase(), [value]);
    };
    if (!from.some(covers)) return criteria;
    return { ...criteria, from: [...new Set(from.map((entry) => (covers(entry) ? address : entry)))] };
  }
  if (listId && lists?.length === 1 && lists[0]!.toLowerCase() === listId.toLowerCase()) return { from: [address], ...rest };
  return criteria;
}

/**
 * Chooses default criteria for "filter messages like this one", following the
 * plan's order: List-ID, then the sender's domain for automated senders, then
 * the exact sender address. A domain is only widened to when the message was
 * DKIM-signed by that organization and the domain isn't a shared mailbox or
 * newsletter-platform domain. Anything the user states explicitly is applied by
 * the caller on top of this suggestion and always wins; `thisSender` says the
 * owner's words were "this sender", which is the exact address (#208).
 *
 * Never returns a plain "from: owner" filter: for mail that only appears to
 * come from the owner it adds the newsletter's name, or falls back to a rule
 * Sifter enforces itself using the real sender.
 */
export function suggestMatch(identity: SenderIdentity, options: { thisSender?: boolean } = {}): MatchSuggestion {
  const exact = options.thisSender === true && identity.address !== undefined && !identity.appearsFromOwner;
  if (identity.listId && !exact) {
    return {
      criteria: { listId: [identity.listId] },
      enforcement: "gmail",
      basis: "list-id",
      explanation: `Matches the mailing list ${identity.listId}, whichever address it is sent from.`,
    };
  }

  if (identity.appearsFromOwner) {
    if (identity.via && identity.displayName && isDistinctiveName(identity.displayName)) {
      return {
        criteria: { from: [identity.via.address], hasWords: quote(identity.displayName) },
        enforcement: "gmail",
        basis: "owner-address-and-name",
        explanation: `It arrives from your own address ${identity.via.address}, so this matches that address together with the name "${identity.displayName}".`,
      };
    }
    if (identity.via && identity.address) {
      // Both the group address and the original sender are required, so a
      // sender who forges the rewrite headers can't point a rule at someone else.
      const header = ORIGINAL_SENDER_HEADER[identity.source ?? "x-original-from"] ?? "X-Original-From";
      return {
        criteria: { from: [identity.via.address], header: { name: header, value: identity.address } },
        enforcement: "sifter",
        basis: "sifter-enforced",
        explanation: `It arrives from your own address ${identity.via.address}, so Sifter matches that address together with the original sender ${identity.address} itself rather than with a Gmail filter.`,
      };
    }
  }

  if (
    !exact &&
    identity.address &&
    identity.domain &&
    isAutomatedAddress(identity.address) &&
    !isSharedDomain(identity.domain) &&
    signatureCovers(identity.domain, identity.signingDomains)
  ) {
    return {
      criteria: { from: [`@${identity.domain}`] },
      enforcement: "gmail",
      basis: "sender-domain",
      explanation: `${identity.address} is an automated address, so this matches everything from ${identity.domain}.`,
    };
  }

  if (identity.address) {
    return {
      criteria: { from: [identity.address] },
      enforcement: "gmail",
      basis: "sender-address",
      explanation: `Matches messages from ${identity.address}.`,
    };
  }

  throw new Error("The sender could not be identified from the message headers.");
}

/** True when one of the DKIM-passing domains is the domain itself or a parent of it; a subdomain's signature never covers its parent, and a domain without a dot covers nothing. */
export function signatureCovers(domain: string, signingDomains: readonly string[]): boolean {
  return signingDomains.some((d) => d.includes(".") && (domain === d || domain.endsWith(`.${d}`)));
}

/** The header each identity source corresponds to. */
const ORIGINAL_SENDER_HEADER: Partial<Record<string, string>> = {
  "x-original-from": "X-Original-From",
  "x-original-sender": "X-Original-Sender",
  sender: "Sender",
  "reply-to": "Reply-To",
};

/**
 * A name only narrows a group-address filter if Gmail can match it as words:
 * a name of quotes or punctuation would leave a filter on the group's From alone.
 */
function isDistinctiveName(name: string): boolean {
  return /[\p{L}\p{N}]\p{M}*[\p{L}\p{N}]/u.test(name.replace(/"/g, ""));
}

function quote(text: string): string {
  return `"${text.replace(/"/g, "")}"`;
}
