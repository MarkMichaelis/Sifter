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

/** True when an address looks machine-sent (noreply@, notifications@ and similar). */
export function isAutomatedAddress(address: string): boolean {
  return AUTOMATED_LOCAL_PART.test(address.slice(0, address.lastIndexOf("@")));
}

/**
 * Chooses default criteria for "filter messages like this one", following the
 * plan's order: List-ID, then the sender's domain for automated senders, then
 * the exact sender address. Anything the user states explicitly is applied by
 * the caller on top of this suggestion and always wins.
 *
 * Never returns a plain "from: owner" filter: for mail that only appears to
 * come from the owner it adds the newsletter's name, or falls back to a rule
 * Sifter enforces itself using the real sender.
 */
export function suggestMatch(identity: SenderIdentity): MatchSuggestion {
  if (identity.listId) {
    return {
      criteria: { listId: [identity.listId] },
      enforcement: "gmail",
      basis: "list-id",
      explanation: `Matches the mailing list ${identity.listId}, whichever address it is sent from.`,
    };
  }

  if (identity.appearsFromOwner) {
    if (identity.via && identity.displayName) {
      return {
        criteria: { from: [identity.via.address], hasWords: quote(identity.displayName) },
        enforcement: "gmail",
        basis: "owner-address-and-name",
        explanation: `It arrives from your own address ${identity.via.address}, so this matches that address together with the name "${identity.displayName}".`,
      };
    }
    if (identity.address) {
      return {
        criteria: { from: [identity.address] },
        enforcement: "sifter",
        basis: "sifter-enforced",
        explanation: `It appears to come from you, so Sifter matches the real sender ${identity.address} itself rather than with a Gmail filter.`,
      };
    }
  }

  if (identity.address && identity.domain && isAutomatedAddress(identity.address)) {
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

function quote(text: string): string {
  return `"${text.replace(/"/g, "")}"`;
}
