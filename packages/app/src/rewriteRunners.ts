import { createHash } from "node:crypto";
import { canonicalDefinition, CUSTOM_REWRITER, customRewriter, rewriteEligibility, type HeaderMap, type RewriteDefinition, type RewriteEligibility, type Rewriter } from "@sifter/core";
import type { StoredRewrite } from "./ruleStore.js";
import { SEEN_MS } from "./rewriteStore.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * What a personal rule does with an email whose items were all seen: without
 * a mode it stays; "trial" labels what would go to Trash; "on" moves it
 * there (spec: Custom rewriters for each user, item 5).
 */
export type TrashMode = "trial" | "on";

/** Whose mail a rewrite rule may change. */
export interface RewriteSender {
  /** The domains that must have signed it. */
  domains: readonly string[];
  /** For a personal rule about one list on a domain that many senders share. */
  listId?: string | undefined;
}

/** One rule's rewriter, ready to run: from the catalog, or from the owner's own definition. */
export interface RewriteRunner {
  rewriter: Rewriter;
  definition?: RewriteDefinition;
  sender: RewriteSender;
  trash?: TrashMode;
  /** The version of the code that runs. */
  code: string;
  /** What its items are remembered under, so another way to find parts never reads them. */
  scope: string;
  /** How long an item counts as seen. */
  lookBack: number;
}

/** A personal rule's name for its rewriter: one for each sender, so an account has at most one rule for each. */
export const personalRewriteName = (sender: Pick<RewriteDefinition, "domain" | "listId">) => `${PERSONAL}${sha256([sender.domain, sender.listId ?? ""]).slice(0, 16)}`;
const PERSONAL = `${CUSTOM_REWRITER}-`;
export const isPersonalRewrite = (rewriter: string) => rewriter.startsWith(PERSONAL);

export interface RewriterCatalog {
  named(name: string): Rewriter | undefined;
  version(name: string): string;
}

/** The runner a rule's row stands for; undefined when there is no such rewriter, or the row has no definition that fits it. */
export function runnerFor(catalog: RewriterCatalog, { rewriter: name, definition }: Pick<StoredRewrite, "rewriter" | "definition">, trash?: TrashMode): RewriteRunner | undefined {
  if (isPersonalRewrite(name)) {
    if (!definition || personalRewriteName(definition) !== name) return undefined;
    const { domain, listId, operation } = definition;
    return {
      rewriter: customRewriter(name, definition, { trashesEmpty: trash !== undefined }),
      definition,
      ...(trash ? { trash } : {}),
      sender: { domains: [domain], ...(listId === undefined ? {} : { listId }) },
      code: catalog.version(CUSTOM_REWRITER),
      scope: `${name}:${sha256(JSON.parse(canonicalDefinition(definition)).blocks)}`,
      lookBack: operation.kind === "once" ? operation.days * DAY_MS : SEEN_MS,
    };
  }
  const rewriter = catalog.named(name);
  return rewriter && { rewriter, sender: { domains: rewriter.senderDomains }, code: catalog.version(name), scope: name, lookBack: SEEN_MS };
}

/** What the owner approves: whose mail, which rewriter, its code and, for a personal rule, all it does, moving mail to Trash included. */
export function approvalOf(row: Pick<StoredRewrite, "rewriter" | "senderDomains" | "definition">, code: string, trash?: TrashMode): string {
  return sha256([row.senderDomains, row.rewriter, code, ...(row.definition ? [canonicalDefinition(row.definition), trash ?? "never-trashes"] : [])]);
}

/** Whether a rule about this sender may change an email, by its headers. A personal rule's signature must be by the From domain or a parent of it. */
export function eligibilityOf(headers: HeaderMap, sender: RewriteSender, personal: boolean, options: { addresses: readonly string[]; receivedAt: number }): RewriteEligibility {
  return rewriteEligibility(headers, { ...options, senderDomains: sender.domains, ...(personal ? { aligned: true, listId: sender.listId } : {}) });
}

/** Whether two rules could both change one email: only one of them may be on. */
export function overlaps(a: RewriteSender, b: RewriteSender): boolean {
  if (a.listId !== undefined && b.listId !== undefined && a.listId !== b.listId) return false;
  const within = (x: string, y: string) => x === y || x.endsWith(`.${y}`);
  return a.domains.some((x) => b.domains.some((y) => within(x, y) || within(y, x)));
}
