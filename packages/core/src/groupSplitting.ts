import type { Criteria, Group, GroupMember } from "./rules.js";
import { toGmailFilterCriteria } from "./gmailQuery.js";

/**
 * Gmail's practical limit for one filter's criteria is about 1,500
 * characters; staying well under it keeps filters reliable.
 */
export const DEFAULT_MAX_FILTER_CHARS = 1200;

/**
 * Splits a group's members into as few filter criteria as possible, each
 * under the size limit. Addresses and domains go in `from`; mailing-list IDs
 * go in a `list:` query, because Gmail matches them through search operators.
 * Output is deterministic (sorted and de-duplicated): the same members always
 * produce the same filters. Adding or removing a member can shift every later
 * chunk, so a rebuild replaces all of the group's filters.
 */
export function splitGroup(group: Group, maxChars = DEFAULT_MAX_FILTER_CHARS): Criteria[] {
  const senders = unique(group.members.filter((m) => m.kind !== "listId").map(senderValue));
  const lists = unique(group.members.filter((m) => m.kind === "listId").map((m) => m.value.toLowerCase()));
  return [
    ...chunk(senders, maxChars, (values) => ({ from: values })),
    ...chunk(lists, maxChars, (values) => ({ listId: values })),
  ];
}

/** Total characters a criteria object takes once compiled for Gmail. */
export function criteriaLength(criteria: Criteria): number {
  const gmail = toGmailFilterCriteria(criteria);
  return (gmail.from?.length ?? 0) + (gmail.to?.length ?? 0) + (gmail.subject?.length ?? 0) +
    (gmail.query?.length ?? 0) + (gmail.negatedQuery?.length ?? 0);
}

function chunk(values: string[], maxChars: number, build: (values: string[]) => Criteria): Criteria[] {
  const result: Criteria[] = [];
  let current: string[] = [];
  for (const value of values) {
    const candidate = [...current, value];
    if (criteriaLength(build(candidate)) <= maxChars) {
      current = candidate;
      continue;
    }
    if (current.length === 0) {
      throw new Error(`"${value}" is too long to fit in a single Gmail filter.`);
    }
    result.push(build(current));
    current = [value];
    if (criteriaLength(build(current)) > maxChars) {
      throw new Error(`"${value}" is too long to fit in a single Gmail filter.`);
    }
  }
  if (current.length) result.push(build(current));
  return result;
}

function senderValue(member: GroupMember): string {
  const value = member.value.toLowerCase();
  return member.kind === "domain" && !value.startsWith("@") ? `@${value}` : value;
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}
