import type { Rewriter } from "./rewrite.js";
import { tldrSponsors } from "./tldr-sponsors.js";
import { REWRITER_VERSIONS } from "./versions.js";
import { zillowListings } from "./zillow-listings.js";

export { LayoutError } from "./html.js";
export { MAX_REWRITE_BLOCKS, planRewrite, rewriteParts, type Range, type RewriteBlock, type RewriteDecision, type Rewriter, type RewriteParts, type RewriteState } from "./rewrite.js";

/** Every rewriter Sifter has (spec: Rewrite rules). Each is reviewed code; the AI only names one. */
export const REWRITERS: readonly Rewriter[] = [zillowListings, tldrSponsors];

export function rewriterNamed(name: string): Rewriter | undefined {
  return REWRITERS.find((r) => r.name === name);
}

/** The hash of all the code a rewriter runs; a rule is approved for one version only. */
export function rewriterVersion(name: string): string | undefined {
  return Object.hasOwn(REWRITER_VERSIONS, name) ? REWRITER_VERSIONS[name] : undefined;
}
