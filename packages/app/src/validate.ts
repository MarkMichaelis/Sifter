import {
  canonicalAddress,
  isSharedDomain,
  type Criteria,
  type SenderIdentity,
} from "@sifter/core";
import { PlanError, RuleInput, type CallerContext } from "./types.js";

/** Headers that name a sender; matching one of them is matching a sender, not content. */
const SENDER_HEADERS = new Set(["from", "sender", "reply-to", "return-path", "x-original-from", "x-original-sender"]);
/** Headers that every message to you carries, or that the mail system adds: never a content term. */
const NOT_CONTENT_HEADERS = new Set([
  ...SENDER_HEADERS,
  "to",
  "cc",
  "bcc",
  "delivered-to",
  "x-original-to",
  "received",
  "date",
  "message-id",
  "mime-version",
  "content-type",
  "authentication-results",
]);

const ADDRESS = /^[A-Za-z0-9.!#$%&+/=?^_`|~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const DOMAIN = /^@?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const LIST_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;

/**
 * Gmail search operators. In free text they would change what the filter
 * matches rather than add words to it, so they are refused there: a known
 * operator with or without spaces before its colon, and any word directly
 * followed by a colon and a value. Quoted phrases are left alone.
 */
const KNOWN_OPERATOR =
  /(?:^|[^A-Za-z])(?:from|to|cc|bcc|subject|list|label|deliveredto|has|is|in|category|filename|larger|smaller|size|after|before|older|newer|older_than|newer_than|rfc822msgid|around|header|replyto|header_name)\s*:/i;
const ANY_OPERATOR = /[A-Za-z_]:\S/;
/** A word negated outside a quoted phrase: that is what doesNotHave is for. */
const NEGATED = /(?:^|[\s(])-/;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/u;

/**
 * Checks a rule against the schema and the sender invariants the schema
 * can't express (spec: "Same rules for every door"). `evidence` is the
 * identity of the message the command is about, when there is one.
 */
export function validateRuleInput(input: unknown, ctx: CallerContext, evidence?: SenderIdentity): RuleInput {
  const parsed = RuleInput.safeParse(input);
  if (!parsed.success) throw new PlanError(`That rule isn't valid: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  const rule = parsed.data;
  const { criteria } = rule;

  for (const field of ["subjectWords", "hasWords", "doesNotHave"] as const) {
    const text = criteria[field];
    if (!text) continue;
    if (CONTROL.test(text)) throw new PlanError(`The ${field} words must be on one line, without control characters.`);
    const unquoted = text.replace(/"[^"]*"/g, " ");
    if (KNOWN_OPERATOR.test(unquoted) || ANY_OPERATOR.test(unquoted)) {
      throw new PlanError(`The ${field} words can't contain a Gmail search operator such as "from:"; use the rule's own fields instead.`);
    }
    if (field !== "doesNotHave" && NEGATED.test(unquoted)) {
      throw new PlanError(`The ${field} words can't exclude words; use "doesn't have" for that.`);
    }
  }
  for (const id of criteria.listId ?? []) {
    if (!LIST_ID.test(id)) throw new PlanError(`"${id}" isn't a mailing-list ID.`);
  }

  const owners = new Set(ctx.ownerAddresses.map(canonicalAddress));
  // A group the evidence came through delivers to the owner, configured or not.
  if (evidence?.via) owners.add(canonicalAddress(evidence.via.address));
  const ownerDomains = new Set([...owners].map((a) => a.slice(a.lastIndexOf("@") + 1)));

  const senderHeader = criteria.header && SENDER_HEADERS.has(criteria.header.name.toLowerCase()) ? criteria.header : undefined;
  const from = [...(criteria.from ?? []), ...(senderHeader ? [senderHeader.value] : [])];
  for (const entry of from) {
    if (!ADDRESS.test(entry) && !DOMAIN.test(entry)) throw new PlanError(`"${entry}" isn't a plain sender address or domain.`);
  }
  const narrowedByContent = hasContentTerm(criteria);

  const ownAddress = from.some((f) => isAddress(f) && owners.has(canonicalAddress(f)));
  const ownDomain = from.some((f) => !isAddress(f) && ownerDomains.has(f.replace(/^@/, "").toLowerCase()));
  if ((ownAddress || ownDomain) && !narrowedByContent) {
    throw new PlanError(
      "A rule can't match on your own address alone, since that would catch your own mail. Add the newsletter's name or list ID.",
    );
  }

  for (const domain of from.filter((f) => !isAddress(f)).map((f) => f.replace(/^@/, "").toLowerCase())) {
    if (isSharedDomain(domain)) {
      throw new PlanError(`${domain} is shared by many unrelated senders, so a rule can't match all of it.`);
    }
    if (ownerDomains.has(domain)) continue; // Already narrowed by content, above.
    if (!coveredBy(domain, evidence)) {
      throw new PlanError(
        `Matching everything from ${domain} needs a message DKIM-signed by ${domain} as evidence; reply to one of its messages, or match the exact address.`,
      );
    }
  }

  // Mail that came through a group: the original sender is forgeable, so
  // matching it needs the newsletter's list ID or the group's own address.
  if (evidence?.via && evidence.address) {
    const original = canonicalAddress(evidence.address);
    const via = canonicalAddress(evidence.via.address);
    const namesOriginal = from.some((f) => isAddress(f) && canonicalAddress(f) === original);
    const narrowedByGroup =
      !!criteria.listId || [...(criteria.to ?? []), ...(criteria.deliveredTo ?? [])].some((a) => canonicalAddress(a) === via);
    if (namesOriginal && !narrowedByGroup) {
      throw new PlanError(
        `This message came through the group ${evidence.via.address}, so a rule can't match its original sender alone; use the newsletter's list ID or the group address with its name.`,
      );
    }
  }
  return rule;
}

function isAddress(entry: string): boolean {
  return entry.includes("@") && !entry.startsWith("@");
}

/**
 * A whole domain is only matched when a DKIM signature on the evidence covers
 * it: the signing domain itself or a subdomain of it, never a parent.
 */
function coveredBy(domain: string, evidence: SenderIdentity | undefined): boolean {
  if (!evidence) return false;
  return evidence.signingDomains.some((d) => d.includes(".") && (domain === d || domain.endsWith(`.${d}`)));
}

function hasContentTerm(criteria: Criteria): boolean {
  const contentHeader = !!criteria.header && !NOT_CONTENT_HEADERS.has(criteria.header.name.toLowerCase());
  return !!(criteria.listId || criteria.subjectWords || criteria.hasWords || contentHeader);
}
