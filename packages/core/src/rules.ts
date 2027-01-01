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
 * An attachment name: letters, digits, marks, single spaces (the query quotes the name) and a little plain punctuation.
 * Nothing that could end the quotes or group (no quote, bracket or backslash of any kind, look-alikes included),
 * and nothing invisible.
 */
const FILE_NAME = /^[\p{L}\p{N}\p{M}._'&+!#@$%=~](?:[\p{L}\p{N}\p{M}._'&+!#@$%=~-]| (?! ))*$/u;
/** Letters and marks that draw nothing (fillers, variation selectors), and letters that look like a double quote. */
const UNSAFE_LETTER = /[\p{Default_Ignorable_Code_Point}\u02ba\u02ee\u05f2]/u;
const spaces = (text: string) => text.split(" ").length;
/** Also holds the name to the rule as Gmail may fold it: U+2474, a digit, becomes "(1)", and some letters gain a space. */
function isPlainFileName(name: string): boolean {
  const folded = name.normalize("NFKC");
  return !UNSAFE_LETTER.test(name) && FILE_NAME.test(name) && FILE_NAME.test(folded) && spaces(folded) === spaces(name);
}

const FileName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isPlainFileName, "Must be a file name of letters, digits, spaces and . _ ' & + ! # @ $ % = ~ - only, not starting with a dash.");

/** An address, domain (`@example.com`) or list ID: one token, no spaces, quotes, grouping or leading minus. */
const Token = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\s"(){}-][^\s"(){}]*$/, "Must be a single address, domain or ID without spaces, quotes or brackets.");

/** Free search text: balanced quotes and parentheses, no braces, not blank. */
export const SearchText = z
  .string()
  .trim()
  .min(1)
  .refine((text) => !/[{}]/.test(text), "Braces are not allowed.")
  .refine((text) => (text.match(/"/g) ?? []).length % 2 === 0, "Quotes must be balanced.")
  .refine(balancedParentheses, "Parentheses must be balanced.");

/**
 * Provider-neutral match criteria. Every field is optional; a message must
 * satisfy all fields that are present. List-valued fields match any value.
 * At least one field must actually narrow the match: modifiers such as
 * `excludeChats`, `hasAttachment: false` or `doesNotHave` can't stand alone.
 */
export const Criteria = z
  .object({
    from: z.array(Token).min(1).optional(),
    to: z.array(Token).min(1).optional(),
    cc: z.array(Token).min(1).optional(),
    deliveredTo: z.array(Token).min(1).optional(),
    listId: z.array(Token).min(1).optional(),
    subjectWords: SearchText.optional(),
    hasWords: SearchText.optional(),
    doesNotHave: SearchText.optional(),
    largerThanBytes: z.number().int().positive().optional(),
    smallerThanBytes: z.number().int().positive().optional(),
    hasAttachment: z.boolean().optional(),
    filename: FileName.optional(),
    category: GmailCategory.optional(),
    hasLinked: LinkedContent.optional(),
    header: z
      .object({
        name: z.string().regex(/^[A-Za-z0-9-]+$/, "Header names may only contain letters, digits and hyphens."),
        value: Token,
      })
      .strict()
      .optional(),
    excludeChats: z.boolean().optional(),
  })
  .strict()
  .refine(
    (c) =>
      c.from !== undefined ||
      c.to !== undefined ||
      c.cc !== undefined ||
      c.deliveredTo !== undefined ||
      c.listId !== undefined ||
      c.subjectWords !== undefined ||
      c.hasWords !== undefined ||
      c.filename !== undefined ||
      c.category !== undefined ||
      c.hasLinked !== undefined ||
      c.header !== undefined ||
      c.largerThanBytes !== undefined ||
      c.smallerThanBytes !== undefined ||
      c.hasAttachment === true,
    { message: "A rule needs at least one criterion that narrows which messages match." },
  )
  .refine((c) => !(c.largerThanBytes && c.smallerThanBytes), {
    message: "Gmail filters support only one size comparison per filter.",
  });
export type Criteria = z.infer<typeof Criteria>;

function balancedParentheses(text: string): boolean {
  let depth = 0;
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') inQuotes = !inQuotes;
    if (inQuotes) continue;
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

/** Gmail's system label names, which a user label must never shadow. */
const RESERVED_LABELS = new Set([
  "inbox", "spam", "trash", "unread", "starred", "important", "sent", "draft", "chat",
]);

/** One plain address to forward to: no display name, list, quotes or brackets; kept in lower case. */
const ForwardAddress = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[a-z0-9_%+'.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/, "Forwarding needs one plain email address.");

/** What a notification can show from the email's text (decision 93). */
export const NotifyDetail = z.enum(["amount", "date"]);
export type NotifyDetail = z.infer<typeof NotifyDetail>;

/**
 * What a rule does. The schema is strict, so permanent deletion or any other
 * action not listed here can never be expressed.
 */
export const Actions = z
  .object({
    addLabels: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .refine((name) => !RESERVED_LABELS.has(name.toLowerCase()) && !/^category_/i.test(name), "That is a Gmail system label."),
      )
      .min(1)
      .optional(),
    skipInbox: z.boolean().optional(),
    markRead: z.boolean().optional(),
    star: z.boolean().optional(),
    neverSpam: z.boolean().optional(),
    markNotImportant: z.boolean().optional(),
    trash: z.boolean().optional(),
    /** Send the owner a Pushover notification for each matching new message; Sifter does this itself (decision 68). */
    notify: z.boolean().optional(),
    /**
     * With notify: the words on a link in the email to push in place of the Gmail link, such as
     * "Check activity"; pushed only from a DKIM-verified sender, to its own domain (decision 69).
     */
    notifyLink: z.string().trim().min(1).max(80).optional(),
    /** With notify: values Sifter's own code reads from the email's text and adds to the push (decision 93). */
    notifyDetails: z.array(NotifyDetail).min(1).max(NotifyDetail.options.length).optional(),
    /**
     * Forward each new matching message to this one address, by the Gmail filter itself (decision 81).
     * The schema only shapes it: the application API also requires the owner's own words to hold the
     * address and Gmail to list it as an accepted forwarding address.
     */
    forwardTo: ForwardAddress.optional(),
  })
  .strict()
  .refine((a) => Object.values(a).some((v) => v !== undefined && v !== false), {
    message: "A rule needs at least one action.",
  })
  .refine((a) => !(a.trash && (a.star || a.neverSpam || a.markNotImportant)), {
    message: "Moving to Trash can't be combined with starring, never-spam or not-important.",
  });
export type Actions = z.infer<typeof Actions>;

/**
 * A group's actions: any but forwarding. Senders join a group without its
 * actions being named again, so a forwarding group would send on mail from
 * senders nobody approved for that (decision 81).
 */
export const GroupActions = Actions.refine((a) => a.forwardTo === undefined, { message: "A group can't forward mail." });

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
    value: Token,
  })
  .strict();
export type GroupMember = z.infer<typeof GroupMember>;

/**
 * The length of a group's member list as stored (JSON), which a rule store
 * may limit: a Google Sheets cell holds at most 50,000 characters.
 */
export function groupMembersLength(members: readonly GroupMember[]): number {
  return JSON.stringify(members).length;
}

/** A named group such as "Auto-archive": one set of actions applied to many senders. */
export const Group = z
  .object({
    name: z.string().min(1),
    actions: GroupActions,
    members: z.array(GroupMember),
  })
  .strict();
export type Group = z.infer<typeof Group>;
