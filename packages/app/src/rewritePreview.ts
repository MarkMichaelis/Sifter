import { allHeaders, domainOf, firstHeader, outlineOf, parseAddress, parseHtml, LayoutError, planRewrite, sampleSender, type CustomBlock, type RewriteParts, type SampleSender } from "@sifter/core";
import { MimeError, readMimeParts, type MailProvider } from "@sifter/gmail";
import { copyKey, ifExists, MAX_REWRITE_BYTES, NOT_REWRITTEN, rawHeaders } from "./rewriteMail.js";
import { eligibilityOf, type RewriteRunner } from "./rewriteRunners.js";
import type { CallerContext } from "./types.js";

/** How many recent emails of the sender a preview tries the rule on, besides the sample, and how many it looks at to find them. */
const TRIED_EMAILS = 5;
const SEARCHED_EMAILS = 25;
/** How much of a removed part a preview shows. */
const SHOWN_WORDS = 10;
/** The most of a sample the AI reads (spec: Custom rewriters for each user, item 2). */
const MAX_OUTLINE = 20_000;

/** The email a personal rule is drafted from. */
export interface RewriteSample {
  sender: Exclude<SampleSender, { refused: string }>;
  /** The domain of its From address. */
  from: string;
  parts: RewriteParts;
  /** What the AI reads of it. */
  outline: string;
}

/** Why an email can't be a sample. "body": Sifter can't read it for certain. */
export type SampleRefusal = Extract<SampleSender, { refused: string }>["refused"] | "gone" | "place" | "size" | "body";

/** What a rule would do with one email. All text in it is the sender's. */
export interface TriedEmail {
  subject: string;
  receivedAt: number;
  from: string;
  isSample: boolean;
  /** "left": not an email of this kind, or too few or too many parts. "failed": a check failed. */
  outcome: "kept" | "replaced" | "trashed" | "left" | "failed";
  kept: string[];
  removed: { title: string; words: string }[];
}

/** Reads the email a command replied to as a sample. */
export async function readSample(mail: MailProvider, ctx: CallerContext, id: string): Promise<RewriteSample | { refused: SampleRefusal }> {
  const raw = await ifExists(mail.getRawMessage(id));
  if (!raw) return { refused: "gone" };
  // One in Trash is fine: the owner may reply to what they just deleted.
  if (raw.labelIds.some((l) => l !== "TRASH" && NOT_REWRITTEN.includes(l))) return { refused: "place" };
  if (raw.raw.length > MAX_REWRITE_BYTES) return { refused: "size" };
  const headers = rawHeaders(raw);
  if (copyKey(headers)) return { refused: "sifter" };
  const sender = sampleSender(headers, { addresses: ctx.ownerAddresses, receivedAt: raw.internalDate });
  if ("refused" in sender) return sender;
  try {
    const parts = readMimeParts(raw.raw);
    return { sender, from: fromDomain(headers), parts, outline: outlineOf(parseHtml(parts.html), MAX_OUTLINE) };
  } catch (error) {
    if (error instanceof MimeError || error instanceof LayoutError) return { refused: "body" };
    throw error;
  }
}

const fromDomain = (headers: ReturnType<typeof rawHeaders>) => domainOf(parseAddress(allHeaders(headers, "From")[0])?.address ?? "");

/**
 * Runs a rule on the sender's latest emails and its sample, oldest first, as
 * if it had been on, and changes nothing. What each one showed counts as
 * seen in the next, and nothing else does.
 */
export async function tryRewrite(mail: MailProvider, ctx: CallerContext, runner: RewriteRunner, about: { sampleId?: string | undefined; from?: string | undefined }): Promise<TriedEmail[]> {
  const domains = [...new Set([...runner.sender.domains, ...(about.from ? [about.from] : [])])];
  const { ids } = await mail.search({ from: domains.map((d) => `@${d}`) }, { includeTrash: true, max: SEARCHED_EMAILS });
  const tried: { receivedAt: number; run: () => Promise<TriedEmail> }[] = [];
  const seen = new Map<string, number>();
  const take = async (id: string, isSample: boolean) => {
    const raw = await ifExists(mail.getRawMessage(id));
    if (!raw || raw.raw.length > MAX_REWRITE_BYTES || raw.labelIds.some((l) => l !== "TRASH" && NOT_REWRITTEN.includes(l))) return;
    const headers = rawHeaders(raw);
    if (!eligibilityOf(headers, runner.sender, !!runner.definition, { addresses: ctx.ownerAddresses, receivedAt: raw.internalDate }).eligible) return;
    const email: TriedEmail = { subject: firstHeader(headers, "Subject") ?? "", receivedAt: raw.internalDate, from: fromDomain(headers), isSample, outcome: "failed", kept: [], removed: [] };
    const run = async (): Promise<TriedEmail> => {
      let decision;
      try {
        decision = await planRewrite(runner.rewriter, readMimeParts(raw.raw), { seen: async (asked) => new Set(asked.filter((i) => (seen.get(i) ?? -Infinity) >= raw.internalDate - runner.lookBack)) });
      } catch (error) {
        if (error instanceof MimeError || error instanceof LayoutError) return email;
        throw error;
      }
      if (decision.outcome === "leave") return { ...email, outcome: "left" };
      if (decision.outcome === "failed") return email;
      const blocks = decision.blocks as CustomBlock[];
      if (runner.rewriter.remembers) for (const b of blocks) if (b.item !== undefined) seen.set(b.item, raw.internalDate);
      const gone = new Set(decision.removed);
      return {
        ...email,
        outcome: OUTCOMES[decision.outcome],
        kept: blocks.filter((_, i) => !gone.has(i)).map((b) => b.title ?? ""),
        removed: blocks.filter((_, i) => gone.has(i)).map((b) => ({ title: b.title ?? "", words: firstWords(b.says ?? "", b.title ?? "") })),
      };
    };
    tried.push({ receivedAt: raw.internalDate, run });
  };
  if (about.sampleId !== undefined) await take(about.sampleId, true);
  const others = ids.filter((id) => id !== about.sampleId);
  const enough = TRIED_EMAILS + tried.length;
  // A few at a time, newest first: most are eligible, so most of the 25 are never read.
  for (let i = 0; i < others.length && tried.length < enough; i += TRIED_EMAILS) {
    const before = tried.length;
    await Promise.all(others.slice(i, i + TRIED_EMAILS).map((id) => take(id, false)));
    tried.splice(before, Infinity, ...tried.slice(before).sort((a, b) => b.receivedAt - a.receivedAt).slice(0, enough - before));
  }
  const results: TriedEmail[] = [];
  for (const email of tried.sort((a, b) => a.receivedAt - b.receivedAt)) results.push(await email.run());
  return results;
}

const OUTCOMES = { keep: "kept", replace: "replaced", trash: "trashed" } as const;

/** What a part says after its title. */
const firstWords = (text: string, title: string) => {
  const words = (text.startsWith(title) ? text.slice(title.length) : text).split(/\s+/).filter(Boolean);
  return words.slice(0, SHOWN_WORDS).join(" ") + (words.length > SHOWN_WORDS ? "..." : "");
};
