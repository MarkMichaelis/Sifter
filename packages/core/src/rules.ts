import { z } from "zod";

/** Gmail inbox categories that filters can match with `category:`. */
export const GmailCategory = z.enum([
  "primary",
  "social",
  "promotions",
  "updates",
  "forums",
  "reservations",
  "purchases",
]);

/** Linked Google content a filter can match with `has:`. */
export const LinkedContent = z.enum(["drive", "document", "spreadsheet", "presentation", "youtube"]);

/**
 * Provider-neutral match criteria. Every field is optional; a message must
 * satisfy all fields that are present. List-valued fields match any value.
 */
export const Criteria = z
  .object({
    from: z.array(z.string().min(1)).min(1).optional(),
    to: z.array(z.string().min(1)).min(1).optional(),
    cc: z.array(z.string().min(1)).min(1).optional(),
    deliveredTo: z.array(z.string().min(1)).min(1).optional(),
    listId: z.array(z.string().min(1)).min(1).optional(),
    subjectWords: z.string().min(1).optional(),
    hasWords: z.string().min(1).optional(),
    doesNotHave: z.string().min(1).optional(),
    largerThanBytes: z.number().int().positive().optional(),
    smallerThanBytes: z.number().int().positive().optional(),
    hasAttachment: z.boolean().optional(),
    filename: z.string().min(1).optional(),
    category: GmailCategory.optional(),
    hasLinked: LinkedContent.optional(),
    header: z.object({ name: z.string().min(1), value: z.string().min(1) }).strict().optional(),
    excludeChats: z.boolean().optional(),
  })
  .strict()
  .refine((c) => Object.values(c).some((v) => v !== undefined), {
    message: "A rule needs at least one criterion.",
  })
  .refine((c) => !(c.largerThanBytes && c.smallerThanBytes), {
    message: "Gmail filters support only one size comparison per filter.",
  });
export type Criteria = z.infer<typeof Criteria>;

/**
 * What a rule does. The schema is strict, so forwarding, permanent deletion
 * or any other action not listed here can never be expressed.
 */
export const Actions = z
  .object({
    addLabels: z.array(z.string().min(1)).min(1).optional(),
    skipInbox: z.boolean().optional(),
    markRead: z.boolean().optional(),
    star: z.boolean().optional(),
    neverSpam: z.boolean().optional(),
    markNotImportant: z.boolean().optional(),
    trash: z.boolean().optional(),
  })
  .strict()
  .refine((a) => Object.values(a).some((v) => v !== undefined && v !== false), {
    message: "A rule needs at least one action.",
  });
export type Actions = z.infer<typeof Actions>;

/** How a rule is enforced: by a Gmail filter, or by Sifter itself when Gmail can't express it. */
export const Enforcement = z.enum(["gmail", "sifter"]);
export type Enforcement = z.infer<typeof Enforcement>;

export const Rule = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    criteria: Criteria,
    actions: Actions,
    enforcement: Enforcement,
    group: z.string().min(1).optional(),
  })
  .strict();
export type Rule = z.infer<typeof Rule>;

/** A member of a group: a sender address, a whole domain, or a mailing-list ID. */
export const GroupMember = z
  .object({
    kind: z.enum(["address", "domain", "listId"]),
    value: z.string().min(1),
  })
  .strict();
export type GroupMember = z.infer<typeof GroupMember>;

/** A named group such as "Auto-archive": one set of actions applied to many senders. */
export const Group = z
  .object({
    name: z.string().min(1),
    actions: Actions,
    members: z.array(GroupMember),
  })
  .strict();
export type Group = z.infer<typeof Group>;
