import type { AiClient } from "@sifter/ai";
import type { App, CallerContext, ListedRewrite } from "@sifter/app";
import type { Confirmation, Confirmations } from "./confirmations.js";

/** One signed-in person's Sifter, as the tools use it. */
export interface McpSession {
  app: App;
  ai: AiClient;
  ctx: CallerContext;
  confirmations: Confirmations;
  /** Where the owner confirms it. */
  confirmationUrl(confirmation: Confirmation): string;
  /** The rules that replace an email with a shorter copy, which only email can turn on or off; left out where there are none to have. */
  listRewrites?(): Promise<ListedRewrite[]>;
  /** Runs work that changes rules or filters after the account's earlier such work. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** Told of a failure the client is given no details of. */
  onError(tool: string, error: unknown): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
