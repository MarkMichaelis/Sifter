import type { DeploymentContext } from "./context.js";
import type { RewriteDraft } from "@sifter/core";
import type { Interpretation, ProposedRule } from "./interpretation.js";
import type { RewriteDraftRequest } from "./rewriteDraft.js";

/** A summary of the message the command replied to. Untrusted: someone else wrote it. */
export interface RepliedToSummary {
  from?: string;
  sender?: string;
  replyTo?: string;
  to?: string;
  listId?: string;
  subject?: string;
  /** What core's match selection suggests matching on, such as "list:news.example". */
  suggestedMatch?: string;
}

export interface InterpretRequest {
  /** The person's own words, with the quoted original removed. */
  command: string;
  repliedTo?: RepliedToSummary;
  /** The rule a revise command changes: one that waits for a yes, or one already applied (#222). */
  pendingRule?: ProposedRule;
  /**
   * When the command answers a question Sifter asked, or corrects an
   * earlier command: the person's earlier commands, oldest first, each with
   * the question Sifter asked about it, if it did (written by the model, so
   * context only).
   */
  earlier?: Array<{ command: string; question?: string }>;
}

export interface AiClient {
  /**
   * Turns a command into a validated interpretation. Throws AiOutputError when
   * the answer can't be used (the caller asks the person to rephrase); other
   * errors are the provider's and may be retried.
   */
  interpret(request: InterpretRequest, options?: { signal?: AbortSignal }): Promise<Interpretation>;
  /**
   * Drafts a personal rewrite definition from a sample email, or gives
   * undefined when none can do what the person wants. Throws as `interpret`
   * does. A client without it can't make personal rewrite rules.
   */
  draftRewrite?(request: RewriteDraftRequest, options?: { signal?: AbortSignal }): Promise<RewriteDraft | undefined>;
}

export interface AiClientOptions {
  model: string;
  context: DeploymentContext;
}
