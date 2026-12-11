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
  /** Pushes a verification code (decision 67). Last, once the rules are done, so a retried message isn't pushed twice; never throws. */
  pushCode?: (account: string, messageId: string) => Promise<unknown>,
): MessageHandler {
  return async (account, messageId, signal) => {
    await handleCommand(account, messageId, signal);
    signal.throwIfAborted();
    try {
      await enforceRules(account, messageId);
    } catch (error) {
      if (passing(error)) throw error;
      const errors = error instanceof AggregateError ? error.errors : [error];
      log("ERROR", "Sifter's own rules failed on a message; it was left as it is.", { account, messageId, errors: errors.map(String) });
    }
    // A run past its time budget stops here: its retry checks again, so a code isn't pushed by both.
    if (pushCode) {
      signal.throwIfAborted();
      await pushCode(account, messageId);
    }
  };
}

/**
 * A failure a retry may get past: HTTP 408, 429 or 5xx, Gmail's rate limits
 * (GmailApiError.rateLimited), or a request that never got an answer. A
 * programming error is not.
 */
function passing(error: unknown): boolean {
  // Several rules failed: worth a retry when any of them is.
  if (error instanceof AggregateError) return error.errors.some(passing);
  if ((error as { rateLimited?: unknown } | null)?.rateLimited === true) return true;
  const e = error as { status?: unknown; code?: unknown } | null;
  const status = typeof e?.status === "number" ? e.status : e?.code;
  const message = error instanceof Error ? error.message : "";
  if (typeof status === "number") return status === 408 || status === 429 || status >= 500;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return true;
  return error instanceof TypeError && /fetch failed|network|socket|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(`${message} ${String((error as { cause?: unknown }).cause ?? "")}`);
}
