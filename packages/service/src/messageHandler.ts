import { log } from "./server.js";
import type { MessageHandler } from "./notifications.js";

/**
 * The notification processor's handler for each new message: a command is
 * handled first, then the rules Sifter enforces itself run on the message
 * (spec: Sifter-enforced rules). Both are safe to run twice. A passing failure
 * of the rules (rate limits, server-side errors, network trouble) is thrown so
 * the processor retries the message; any other is logged and the message is
 * left as it is, since throwing it would hold up every later message for the
 * account, the command that would fix it included.
 */
export function createMessageHandler(
  handleCommand: MessageHandler,
  enforceRules: (account: string, messageId: string) => Promise<unknown>,
): MessageHandler {
  return async (account, messageId, signal) => {
    await handleCommand(account, messageId, signal);
    signal.throwIfAborted();
    try {
      await enforceRules(account, messageId);
    } catch (error) {
      if (passing(error)) throw error;
      log("ERROR", "Sifter's own rules failed on a message; it was left as it is.", { account, messageId, error: String(error) });
    }
  };
}

/** A failure a retry may get past: HTTP 408, 429 or 5xx, or the request never got an answer. */
function passing(error: unknown): boolean {
  const e = error as { status?: unknown; code?: unknown } | null;
  const status = typeof e?.status === "number" ? e.status : e?.code;
  if (typeof status === "number") return status === 408 || status === 429 || status >= 500;
  return error instanceof TypeError || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}
