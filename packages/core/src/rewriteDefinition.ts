import { z } from "zod";
import { allHeaders, domainOf, parseAddress, parseListId, type HeaderMap } from "./headers.js";
import { isSharedDomain } from "./matchSelection.js";
import { isPublicSuffix } from "./publicSuffix.js";
import { rewriteEligibility, type RewriteEligibility } from "./rewriteEligibility.js";
import { customRewriter, LayoutError, parseHtml, type CustomBlock, type CustomDefinition, type RewriteParts } from "./rewriters/index.js";

/** One line of literal text, with nothing in it that a reader can't see. */
const literal = (min: number, max: number) =>
  z
    .string()
    .transform((t) => t.replace(/\s+/g, " ").trim())
    .pipe(z.string().min(min).max(max).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]*$/u, "must be plain text"));

const Host = z
  .string()
  .max(200)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/, "must be a host name in lower case");

/** A link's address from its host on, in plain address characters, with up to 4 `*` and one `{id}`. */
const Pattern = z
  .string()
  .max(200)
  .regex(/^[^/*{}?]+\/(?:[\w\-.~:/?#@!$&'()*+,;=%]|\{id\})*$/, "must be a host, a slash and a path")
  .refine((p) => Host.safeParse(p.slice(0, p.indexOf("/"))).success, { message: "must start with a whole host name" })
  .refine((p) => p.split("*").length <= 5, { message: "may have at most 4 *" })
  .refine((p) => p.split("{id}").length <= 2, { message: "may have one {id}" })
  .refine((p) => !/[\w*-]\{id\}|\{id\}[\w*-]/.test(p), { message: "needs a sign such as / or = on each side of {id}" })
  // A bare host, or one with only a *, would take every link of the site for an item.
  .refine((p) => /[\w]|\{id\}/.test(p.slice(p.indexOf("/"))), { message: "needs a part of the path" });

const Blocks = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("links"), pattern: Pattern, through: z.object({ host: Host, parameter: z.string().regex(/^[\w.-]{1,50}$/) }).strict().optional() }).strict(),
  z.object({ kind: z.literal("headings"), texts: z.array(literal(3, 200)).max(10).optional() }).strict(),
]);
const Operation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("marked"), marker: literal(5, 100) }).strict(),
  z.object({ kind: z.literal("once"), days: z.number().int().min(1).max(365) }).strict(),
]);

const fits = (d: { blocks: z.infer<typeof Blocks>; operation: z.infer<typeof Operation> }) => d.operation.kind !== "once" || (d.blocks.kind === "links" && d.blocks.pattern.includes("{id}"));
const NEEDS_ID = { message: "Showing each item once needs links with an {id}." };

const drafted = { markers: z.array(literal(8, 200)).min(1).max(5), blocks: Blocks, operation: Operation };

/** What the AI may draft: never whose mail it is for, which code takes from the sample. */
export const RewriteDraft = z.object(drafted).strict().refine(fits, NEEDS_ID);
export type RewriteDraft = z.infer<typeof RewriteDraft>;

const MAX_DEFINITION = 4_096;

/** A List-ID as lists write it. The sender chooses it and it names the rule, so one that could read as an address or a sentence is refused. */
const ListId = z.string().max(200).regex(/^[a-z0-9._+=-]+$/, "must be a plain List-ID");

/** A personal rewriter as it is stored (spec: Custom rewriters for each user, item 1). */
export const RewriteDefinition = z
  .object({ domain: Host, listId: ListId.optional(), ...drafted })
  .strict()
  .refine(fits, NEEDS_ID)
  .refine((d) => Buffer.byteLength(JSON.stringify(d)) <= MAX_DEFINITION, { message: "is too long" });
export type RewriteDefinition = z.infer<typeof RewriteDefinition>;

/** A definition in one fixed form, so the same one always has the same hash, whatever the order it was written in. */
export function canonicalDefinition(definition: RewriteDefinition): string {
  const ordered = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(ordered) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, ordered(v)])) : value;
  return JSON.stringify(ordered(definition));
}

/** Whose mail a definition made from this sample may change, or why none can be made. */
export type SampleSender =
  | { domain: string; listId?: string }
  /** "own": signed by the owner's own domain, as mail that came through one of its groups is. "shared": a platform's, and the email names no list. */
  | { refused: "own" | "shared" | Extract<RewriteEligibility, { eligible: false }>["reason"] };

/**
 * The sender of the email a definition is drafted from: the domain whose
 * signature passed, when it is the From domain or a parent of it. Where many
 * senders share that domain, the signed List-ID is part of the sender too
 * (invariant 5).
 */
export function sampleSender(headers: HeaderMap, options: { addresses: readonly string[]; receivedAt: number }): SampleSender {
  const from = domainOf(parseAddress(allHeaders(headers, "From")[0])?.address ?? "");
  if (!from) return { refused: "sender" };
  const labels = from.split(".");
  const parents = labels.map((_, i) => labels.slice(i).join(".")).filter((d) => d.includes(".") && !isPublicSuffix(d));
  const found = parents.map((domain) => rewriteEligibility(headers, { ...options, senderDomains: [domain], aligned: true }));
  const signed = found.find((e) => e.eligible);
  // From the From domain up, so the reason is that of the widest domain, for which most was read.
  if (!signed?.eligible) return { refused: found.map((e) => (e.eligible ? "signature" : e.reason)).at(-1) ?? "sender" };
  const domain = signed.signingDomain;
  if (isSharedDomain(domain)) {
    const listId = parseListId(allHeaders(headers, "List-ID")[0]);
    const pinned = listId !== undefined && ListId.safeParse(listId).success && rewriteEligibility(headers, { ...options, senderDomains: [domain], aligned: true, listId }).eligible;
    return pinned ? { domain, listId } : { refused: "shared" };
  }
  const isOwn = options.addresses.some((a) => domainOf(a) === domain || domainOf(a).endsWith(`.${domain}`) || domain.endsWith(`.${domainOf(a)}`));
  return isOwn ? { refused: "own" } : { domain };
}

/** Why a draft can't be used on the email it was drafted from; the check's name, never the email's text. */
export class DraftError extends Error {
  constructor(readonly check: string) {
    super(`The draft doesn't fit its sample: ${check}.`);
    this.name = "DraftError";
  }
}

/** Checks a draft against its sample (spec: item 2), and returns the parts it finds there. */
export function checkDraft(definition: RewriteDefinition, sample: RewriteParts): CustomBlock[] {
  const rewriter = customRewriter("draft", definition);
  try {
    const document = parseHtml(sample.html);
    if (rewriter.templateOf(document) === undefined) throw new DraftError("markers");
    const blocks = rewriter.findBlocks(document, sample.text) as CustomBlock[];
    if (blocks.length < 2) throw new DraftError("too-few-parts");
    // A marker that goes with a part would make the copy another kind of email.
    let rest = "";
    let at = 0;
    for (const block of blocks) {
      rest += `${sample.html.slice(at, block.html.start)} `;
      at = block.html.end;
    }
    if (rewriter.templateOf(parseHtml(rest + sample.html.slice(at))) === undefined) throw new DraftError("markers-in-parts");
    if (definition.operation.kind === "marked" && !blocks.some((b) => b.sponsored)) throw new DraftError("nothing-marked");
    return blocks;
  } catch (error) {
    if (error instanceof LayoutError) throw new DraftError(error.check);
    throw error;
  }
}

/** The definition's type is the one the rewriter reads. */
const _sameShape: (d: RewriteDefinition) => CustomDefinition = (d) => d;
void _sameShape;
