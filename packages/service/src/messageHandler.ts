import type { MessageHandler } from "./notifications.js";

/**
 * The notification processor's handler for each new message: a command is
 * handled first, then the rules Sifter enforces itself run on the message
 * (spec: Sifter-enforced rules). Both are safe to run twice, so a failure is
 * thrown for the processor to retry the whole message.
 */
export function createMessageHandler(
  handleCommand: MessageHandler,
  enforceRules: (account: string, messageId: string) => Promise<unknown>,
): MessageHandler {
  return async (account, messageId, signal) => {
    await handleCommand(account, messageId, signal);
    signal.throwIfAborted();
    await enforceRules(account, messageId);
  };
}
