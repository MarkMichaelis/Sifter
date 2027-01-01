import { isPublicSuffix } from "./publicSuffix.js";
import type { Criteria, Enforcement } from "./rules.js";
import type { SenderIdentity } from "./senderIdentity.js";
import { enforcementFor } from "./sifterMatch.js";

export type MatchBasis =
  | "list-id"
  | "sender-domain"
  | "sender-address"
  | "owner-address-and-name"
  | "owner-address-and-original-sender";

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

/** "This sender", also "this exact sender" and the like. */
const THIS_SENDER = /\b(?:this|that|same)\s+(?:[\p{L}-]+\s+)?sender\b/iu;
/** Words that ask for more than one address; a bare "Company" or "Others" may be a label or a group. */
const MORE_THAN_THIS_SENDER =
  /\bdomain\b|\b(?:this|that|the|their|whole|entire|same|sender['\u2019]s)\s+(?:(?:whole|entire)\s+)?(?:company|organi[sz]ation)\b|\b(?:any|every)(?:one|body)\s+(?:else|at|from|in|there)\b|\b(?:any|every)thing\s+else\b|\b(?:any|all|every|other)\s+(?:e-?mail\s+)?address(?:es)?\b|\b(?:and|plus)\s+(?:all\s+)?(?:the\s+)?others\b|\bother\s+senders?\b|\b(?:whole|entire)\s+(?:mailing\s+)?list\b/i;
/** Words that leave this sender out. */
const NOT_THIS_SENDER = /\b(?:not|except|excluding|besides|other\s+than)\s+(?:just\s+|only\s+|for\s+)?(?:(?:e-?)?mails?\s+)?(?:from\s+)?(?:this|that|the\s+same)\s+(?:[\p{L}-]+\s+)?sender\b/iu;
/**
 * A wider match the owner says no to ("not the whole domain", "don't use the
 * domain", "not everyone at shop.example"), up to the end of the clause. The
 * "no" must be about the wide words themselves: "never send this sender's
 * domain to spam" does ask for the domain.
 */
const REFUSED =
  /\b(?:not|never|no|without|instead\s+of|rather\s+than|(?:do|does|did)n['\u2019]?t)\s+(?:(?:want|touch|rest|use|using|match|matching|include|including|cover|covering|for|from|just|all|of|the|its|their|this|that|any|whole|entire|full)\s+)*(?:domain\b|company\b|organi[sz]ation\b|(?:any|every)(?:one|body)\b|others?\b|(?:e-?mail\s+)?address(?:es)?\b|@?[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)(?:(?!\bbut\b)[^,;!?.]|\.(?=\S))*/giu;
/** "Only this sender", "this sender instead", "this exact sender"; "only" about anything else doesn't count. */
const ONLY_THIS_SENDER =
  /\b(?:only|just|exactly)\s+(?:(?:e-?)?mails?\s+)?(?:from\s+|for\s+|to\s+)?(?:this|that|the\s+same)\s+(?:[\p{L}-]+\s+)?sender\b|\bsender\s+(?:only|alone|instead)\b(?!\s+(?:if|when))|\bexact\s+sender\b/iu;

/** The owner's words, without those in quotes, which are something to match or a name. */
function unquoted(texts: readonly string[]): string {
  return texts.map((t) => t.replace(/["\u201c\u201d][^"\u201c\u201d]*["\u201c\u201d]/g, " ")).join(".\n");
}

/** Whether the owner's words speak of the sender's domain, by that word or its name, or of others there (#208). */
export function asksBeyondSender(texts: readonly string[], identity: SenderIdentity): boolean {
  const said = unquoted(texts).replace(REFUSED, " ").toLowerCase();
  if (MORE_THAN_THIS_SENDER.test(said)) return true;
  // The domain or a parent as a word of its own; in "this sender at shop.example" it only names the sender.
  const words = said.replace(/\bsender\s+(?:(?:at|from)\s+|\(\s*)[\p{L}\p{N}.@+_-]+/gu, " ").split(/[\s,;:!?()<>]+/);
  const labels = identity.domain?.toLowerCase().split(".") ?? [];
  const domains = new Set(labels.slice(0, -1).map((_, i) => labels.slice(i).join(".")));
  return words.some((w) => domains.has(w.replace(/^\*?@/, "").replace(/(?:['\u2019]s?|\.+)$/, "")));
}

/** Whether the words say "this sender" at all, before the sender is known. */
export function mentionsThisSender(texts: readonly string[]): boolean {
  const said = unquoted(texts);
  return THIS_SENDER.test(said) && !NOT_THIS_SENDER.test(said);
}

/**
 * Whether the owner's words say "this sender", which means the exact address
 * (#208), and ask for nothing beyond it.
 */
export function namesThisSender(texts: readonly string[], identity: SenderIdentity): boolean {
  return mentionsThisSender(texts) && !asksBeyondSender(texts, identity);
}

/** Whether a later request for "this sender" replaces a domain asked for before ("no, only this sender"). */
export function insistsOnThisSender(texts: readonly string[]): boolean {
  return mentionsThisSender(texts) && ONLY_THIS_SENDER.test(unquoted(texts));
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
      return value === address.toLowerCase() || isWithin(domain.toLowerCase(), value);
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
 * DKIM-signed by that organization and the domain isn't a shared mailbox,
 * newsletter-platform or public suffix domain. Anything the user states explicitly is applied by
 * the caller on top of this suggestion and always wins; `thisSender` says the
 * owner's words were "this sender", which is the exact address (#208).
 *
 * Never returns a plain "from: owner" filter: for mail that only appears to
 * come from the owner it adds the newsletter's name, or else the header that
 * holds the real sender. Throws when no sender is known, or when only
 * Reply-To names it: no rule on that is safe.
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
    // Anyone can set Reply-To on their own mail, so a rule on the group's address and that header is refused (#79).
    if (identity.via && identity.source === "reply-to") throw new Error("No safe match: only Reply-To names the original sender.");
    if (identity.via && identity.address) {
      // Both the group address and the original sender are required, so a
      // sender who forges the rewrite headers can't point a rule at someone else.
      const header = ORIGINAL_SENDER_HEADER[identity.source ?? "x-original-from"] ?? "X-Original-From";
      return {
        criteria: { from: [identity.via.address], header: { name: header, value: identity.address } },
        enforcement: enforcementFor({ header: { name: header, value: identity.address } }),
        basis: "owner-address-and-original-sender",
        explanation: `It arrives from your own address ${identity.via.address}, so this matches that address together with the original sender ${identity.address}.`,
      };
    }
  }

  if (
    !exact &&
    identity.address &&
    identity.domain &&
    isAutomatedAddress(identity.address) &&
    !isSharedDomain(identity.domain) &&
    !isPublicSuffix(identity.domain) &&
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

/** True when the domain is the other one or a subdomain of it; a domain without a dot holds nothing. */
function isWithin(domain: string, parent: string): boolean {
  return parent.includes(".") && (domain === parent || domain.endsWith(`.${parent}`));
}

/**
 * True when one of the DKIM-passing domains is the domain itself or a parent
 * of it; a subdomain's signature never covers its parent. A public suffix
 * covers nothing: a platform such as myshopify.com signs for every name on it,
 * so its signature says nothing about whose name it is (#103).
 */
export function signatureCovers(domain: string, signingDomains: readonly string[]): boolean {
  return signingDomains.some((d) => isWithin(domain, d) && !isPublicSuffix(d));
}

/** The header each identity source corresponds to. */
const ORIGINAL_SENDER_HEADER: Partial<Record<string, string>> = {
  "x-original-from": "X-Original-From",
  "x-original-sender": "X-Original-Sender",
  sender: "Sender",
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
