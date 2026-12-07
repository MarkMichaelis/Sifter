import {
  canonicalAddress,
  isSharedDomain,
  signedBySameOrganization,
  type Criteria,
  type SenderIdentity,
} from "@sifter/core";
import { PlanError, RuleInput, type CallerContext } from "./types.js";

/**
 * Checks a rule against the schema and the sender invariants the schema
 * can't express (spec: "Same rules for every door"). `evidence` is the
 * identity of the message the command is about, when there is one.
 */
export function validateRuleInput(input: unknown, ctx: CallerContext, evidence?: SenderIdentity): RuleInput {
  const parsed = RuleInput.safeParse(input);
  if (!parsed.success) throw new PlanError(`That rule isn't valid: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  const rule = parsed.data;
  const from = rule.criteria.from ?? [];
  const owners = new Set(ctx.ownerAddresses.map(canonicalAddress));
  const narrowedByContent = hasContentTerm(rule.criteria);

  if (from.some((f) => f.includes("@") && !f.startsWith("@") && owners.has(canonicalAddress(f))) && !narrowedByContent) {
    throw new PlanError(
      "A rule can't match on your own address alone, since that would catch your own mail. Add the newsletter's name or list ID.",
    );
  }

  for (const domain of from.filter(isDomainEntry).map((f) => f.replace(/^@/, "").toLowerCase())) {
    if (isSharedDomain(domain)) {
      throw new PlanError(`${domain} is shared by many unrelated senders, so a rule can't match all of it.`);
    }
    if (!evidence || !signedBySameOrganization(domain, evidence.signingDomains)) {
      throw new PlanError(
        `Matching everything from ${domain} needs a message DKIM-signed by ${domain} as evidence; reply to one of its messages, or match the exact address.`,
      );
    }
  }

  // Mail that came through a group: the original sender alone is forgeable.
  if (evidence?.via && evidence.address) {
    const onlyOriginal =
      from.length > 0 &&
      from.every((f) => canonicalAddress(f) === canonicalAddress(evidence.address!)) &&
      !rule.criteria.listId &&
      !rule.criteria.to &&
      !rule.criteria.deliveredTo;
    if (onlyOriginal) {
      throw new PlanError(
        `This message came through the group ${evidence.via.address}, so a rule can't match its original sender alone; use the newsletter's list ID or the group address with its name.`,
      );
    }
  }
  return rule;
}

function isDomainEntry(entry: string): boolean {
  return entry.startsWith("@") || !entry.includes("@");
}

function hasContentTerm(criteria: Criteria): boolean {
  return !!(criteria.listId || criteria.subjectWords || criteria.hasWords || criteria.header);
}
