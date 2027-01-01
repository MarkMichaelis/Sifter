import { z } from "zod";
import { Actions, Criteria, GroupMember, REWRITERS } from "@sifter/core";

/** What a command asks for. */
export const INTENTS = [
  "create",
  "add_to_group",
  "remove_from_group",
  "list",
  "change",
  "delete",
  "undo",
  "revise",
  "rewrite",
  "unclear",
] as const;
export type Intent = (typeof INTENTS)[number];

/** A rule as the AI proposes it: validated against core's strict schemas. */
export const ProposedRule = z
  .object({
    name: z.string().trim().min(1).max(100),
    criteria: Criteria,
    actions: Actions,
    /** A group the person named for the sender: an existing one to join, or a new one to start. */
    group: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
export type ProposedRule = z.infer<typeof ProposedRule>;

/** The reviewed rewriters by name, or "none" for a sender that has none (spec: Rewrite rules). */
const REWRITER_NAMES = [...REWRITERS.map((r) => r.name), "none"];

const GroupName = z.string().trim().min(1).max(100);
const Target = z.string().trim().min(1).max(200);

/**
 * The AI's reading of a command. Every shape is strict, so the AI can't add
 * fields an intent doesn't use, and rules go through core's schemas, which
 * have no permanent deletion; forwarding is checked again by the application
 * API against the person's own words.
 */
export const Interpretation = z.discriminatedUnion("intent", [
  z.object({ intent: z.literal("create"), rule: ProposedRule }).strict(),
  z.object({ intent: z.literal("revise"), rule: ProposedRule }).strict(),
  z.object({ intent: z.literal("add_to_group"), group: GroupName, member: GroupMember }).strict(),
  z.object({ intent: z.literal("remove_from_group"), group: GroupName, member: GroupMember }).strict(),
  z.object({ intent: z.literal("list"), group: GroupName.optional(), target: Target.optional() }).strict(),
  z.object({ intent: z.literal("change"), target: Target }).strict(),
  z.object({ intent: z.literal("delete"), target: Target }).strict(),
  z.object({ intent: z.literal("undo"), target: Target.optional() }).strict(),
  z.object({ intent: z.literal("rewrite"), rewriter: z.enum(REWRITER_NAMES) }).strict(),
  z.object({ intent: z.literal("unclear"), question: z.string().trim().min(1).max(500) }).strict(),
]);
export type Interpretation = z.infer<typeof Interpretation>;

/** The AI's answer couldn't be used; the caller asks the person to rephrase. */
export class AiOutputError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AiOutputError";
  }
}

/** The AI's answer as an object, given as JSON text or an already parsed value. */
export function parseObject(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new AiOutputError("The AI's answer wasn't JSON.", { cause: error });
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AiOutputError("The AI's answer wasn't a JSON object.");
  }
  return value as Record<string, unknown>;
}

/** Parses and validates the AI's answer, given as JSON text or an already parsed value. */
export function parseInterpretation(raw: unknown): Interpretation {
  // Models often send every field, with null for those that don't apply.
  const given = withoutNulls(parseObject(raw)) as Record<string, unknown>;
  // Only this intent uses it, but a model may fill it in for another, such as "none", or the rule to delete.
  if (given["intent"] !== "rewrite") delete given["rewriter"];
  const result = Interpretation.safeParse(given);
  if (!result.success) {
    throw new AiOutputError(`The AI's answer didn't fit the schema: ${z.prettifyError(result.error)}`, { cause: result.error });
  }
  return result.data;
}

function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      // A model may send "" for an optional field it means to leave out.
      // [] means none only for the notification's details; an empty list of senders must stay an error, or the rule would widen.
      .filter(([k, v]) => !(k === "notifyDetails" && Array.isArray(v) && !v.length))
      .filter(([, v]) => v !== null && v !== undefined && !(typeof v === "string" && !v.trim()))
      .map(([k, v]) => [k, withoutNulls(v)]),
  );
}

const tokenList = { type: "array", items: { type: "string" } } as const;

/**
 * The JSON schema the model is asked to follow. It uses only the subset both
 * Gemini and Claude structured output accept; the refinements live in
 * parseInterpretation, which every answer goes through.
 */
export const INTERPRETATION_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["intent"],
  properties: {
    intent: { type: "string", enum: [...INTENTS] },
    rule: {
      type: "object",
      additionalProperties: false,
      required: ["name", "criteria", "actions"],
      properties: {
        name: { type: "string", description: "A short name for the rule, such as the sender's name." },
        group: { type: "string", description: "Only when the person names a group to put the sender in, such as Auto-archive." },
        criteria: {
          type: "object",
          additionalProperties: false,
          properties: {
            from: { ...tokenList, description: "Sender addresses, or whole domains written as @example.com." },
            to: tokenList,
            cc: tokenList,
            deliveredTo: tokenList,
            listId: { ...tokenList, description: "Mailing-list IDs from the List-ID header, without angle brackets." },
            subjectWords: { type: "string" },
            hasWords: { type: "string" },
            doesNotHave: { type: "string" },
            largerThanBytes: { type: "integer" },
            smallerThanBytes: { type: "integer" },
            hasAttachment: { type: "boolean" },
            filename: { type: "string" },
            category: { type: "string", enum: ["primary", "social", "promotions", "updates", "forums", "reservations", "purchases"] },
            hasLinked: { type: "string", enum: ["drive", "document", "spreadsheet", "presentation", "youtube"] },
            header: {
              type: "object",
              additionalProperties: false,
              required: ["name", "value"],
              properties: { name: { type: "string" }, value: { type: "string" } },
            },
            excludeChats: { type: "boolean" },
          },
        },
        actions: {
          type: "object",
          additionalProperties: false,
          // Claude's structured output allows at most 24 optional properties in
          // a schema, so the yes/no actions are required (false when unused).
          required: ["skipInbox", "markRead", "star", "neverSpam", "markNotImportant", "trash", "notify", "notifyLink", "notifyDetails", "forwardTo"],
          properties: {
            addLabels: tokenList,
            skipInbox: { type: "boolean" },
            markRead: { type: "boolean" },
            star: { type: "boolean" },
            neverSpam: { type: "boolean" },
            markNotImportant: { type: "boolean" },
            trash: { type: "boolean" },
            notify: { type: "boolean", description: "Send the person a Pushover notification for each matching new message." },
            notifyLink: { type: "string", description: 'With notify: the words on a link in the email to put in the notification, such as "Check activity"; "" for none.' },
            notifyDetails: { type: "array", items: { type: "string", enum: ["amount", "date"] }, description: "With notify: the payment's amount, its date or both, to show in the notification; [] for none." },
            forwardTo: { type: "string", description: 'The one address to forward to, exactly as the person wrote it in their command; "" for none.' },
          },
        },
      },
    },
    group: { type: "string", description: "The group's name, such as Auto-archive." },
    member: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "value"],
      properties: {
        kind: { type: "string", enum: ["address", "domain", "listId"] },
        value: { type: "string" },
      },
    },
    target: { type: "string", description: "The name of the rule to change, or of the rule or change to delete or undo; for list, words that narrow the list, such as a sender." },
    rewriter: { type: "string", enum: REWRITER_NAMES, description: "For rewrite: which rewriter." },
    question: { type: "string", description: "For unclear: one short question to ask the person." },
  },
} as const;
