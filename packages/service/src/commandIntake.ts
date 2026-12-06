import {
  allHeaders,
  canonicalAddress,
  extractCommand,
  firstHeader,
  headersFromList,
  parseAddress,
  parseAddressList,
  readCommandOptions,
  type CommandOptions,
} from "@sifter/core";
import type { MailProvider, MessageHeader } from "@sifter/gmail";
import { log } from "./server.js";

/**
 * Command intake: steps 1 to 3 of the processing flow. Decides whether a new
 * message is a command (addressed to the command address, in Sent, from one
 * of the owner's own addresses, and not one of Sifter's replies), then reads
 * the owner's own words and the headers of the message being replied to.
 */

/** The plus tags of the command address. */
export const COMMAND_TAGS = ["sift", "sifter"] as const;

/** The header Sifter puts on every reply it sends, naming the command it answers. */
export const SIFTER_COMMAND_HEADER = "X-Sifter-Command";

/**
 * Headers read from the replied-to message: everything sender identity and
 * match selection use, plus what the preview shows. Its content is
 * untrusted data, never instructions.
 */
export const REPLIED_TO_HEADERS = [
  "From",
  "Sender",
  "Reply-To",
  "To",
  "Cc",
  "Delivered-To",
  "X-Original-From",
  "X-Original-Sender",
  "X-Original-To",
  "List-ID",
  "Authentication-Results",
  "Return-Path",
  "Subject",
  "Date",
  "Message-ID",
] as const;

const ROUTING_HEADERS = [
  "From",
  "To",
  "Cc",
  "Bcc",
  "Subject",
  "Message-ID",
  "In-Reply-To",
  "References",
  SIFTER_COMMAND_HEADER,
] as const;

export interface OwnerConfig {
  /** The owner's own addresses (primary and aliases) for this mailbox. */
  addresses: readonly string[];
}

export interface Command {
  /** The command's provider message ID: the key for claims, replies and pending changes. */
  messageId: string;
  threadId: string;
  /** The command's RFC Message-ID, for threading Sifter's reply. */
  rfcMessageId?: string;
  /** The command's References chain; Sifter's reply appends rfcMessageId to it. */
  references: string[];
  subject: string;
  /** The owner's own words, with the quoted original removed. */
  text: string;
  /** Whether a quoted original was found and removed. */
  quoteFound: boolean;
  options: CommandOptions;
  /** The message being replied to, when it is in the command's thread. Untrusted. */
  repliedTo?: { messageId: string; headers: MessageHeader[] };
}

export type IntakeResult =
  | { kind: "command"; command: Command }
  | { kind: "ignored"; reason: "not-a-command" | "not-sent-by-owner" | "sifter-reply" };

/** Whether an address is one of the owner's addresses with a +sift or +sifter tag. */
export function isCommandAddress(address: string, owner: OwnerConfig): boolean {
  const lower = address.trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at < 0) return false;
  const local = lower.slice(0, at);
  const plus = local.indexOf("+");
  if (plus < 0) return false;
  const tag = local.slice(plus + 1);
  if (!(COMMAND_TAGS as readonly string[]).includes(tag)) return false;
  const base = `${local.slice(0, plus)}${lower.slice(at)}`;
  return owner.addresses.some((a) => canonicalAddress(a) === base);
}

/**
 * Reads a new message and returns the command it carries, or why it was
 * ignored. Only reads the body of a message that is a command.
 */
export async function readCommand(mail: MailProvider, owner: OwnerConfig, messageId: string): Promise<IntakeResult> {
  const meta = await mail.getMessage(messageId, { headers: ROUTING_HEADERS });
  const headers = headersFromList(meta.headers);

  const recipients = ["To", "Cc", "Bcc"].flatMap((name) =>
    allHeaders(headers, name).flatMap((value) => parseAddressList(value).map((a) => a.address)),
  );
  if (!recipients.some((r) => isCommandAddress(r, owner))) return { kind: "ignored", reason: "not-a-command" };
  if (firstHeader(headers, SIFTER_COMMAND_HEADER) !== undefined) return { kind: "ignored", reason: "sifter-reply" };

  // The Sent label can't be set by anyone else; the From line alone could be faked.
  const from = parseAddress(firstHeader(headers, "From"))?.address;
  const ownAddresses = new Set(owner.addresses.map(canonicalAddress));
  if (!meta.labelIds.includes("SENT") || !from || !ownAddresses.has(canonicalAddress(from))) {
    return { kind: "ignored", reason: "not-sent-by-owner" };
  }

  const full = await mail.getMessage(messageId, { body: true });
  // A reply whose quoted original wasn't recognised may still contain it, so
  // only a fresh email (or a reply whose quote was found and removed) counts
  // as the owner's own words for skipping the preview.
  const inReplyTo = messageIds(firstHeader(headers, "In-Reply-To"))[0];
  const isReply = inReplyTo !== undefined || messageIds(firstHeader(headers, "References")).length > 0;
  const extracted = extractCommand(full.text ?? "");
  const rfcMessageId = firstHeader(headers, "Message-ID")?.trim();
  const command: Command = {
    messageId,
    threadId: meta.threadId,
    references: messageIds(firstHeader(headers, "References")),
    subject: firstHeader(headers, "Subject") ?? "",
    text: extracted.text,
    quoteFound: extracted.quoteFound,
    options: readCommandOptions(extracted.text, { quoteRemoved: extracted.quoteFound || !isReply }),
  };
  if (rfcMessageId) command.rfcMessageId = rfcMessageId;

  if (inReplyTo) {
    const thread = await mail.getThread(meta.threadId, [...REPLIED_TO_HEADERS]);
    const original = thread.find(
      (m) => m.id !== messageId && messageIds(firstHeader(headersFromList(m.headers), "Message-ID"))[0] === inReplyTo,
    );
    if (original) {
      command.repliedTo = {
        messageId: original.id,
        headers: original.headers.filter((h) => REPLIED_TO_HEADERS.some((n) => n.toLowerCase() === h.name.toLowerCase())),
      };
    }
  }
  return { kind: "command", command };
}

/** The <...> message IDs in a Message-ID, In-Reply-To or References header, lower-cased. */
function messageIds(value: string | undefined): string[] {
  return (value?.match(/<[^<>\s]+>/g) ?? []).map((id) => id.toLowerCase());
}

export interface CommandHandlerOptions {
  /** The mail provider for a configured mailbox. */
  providerFor(account: string): MailProvider;
  /** The owner's addresses for a configured mailbox. */
  ownerFor(account: string): OwnerConfig;
  /** Handles an accepted command (interpreting, previewing, applying). */
  onCommand(account: string, command: Command, signal: AbortSignal): Promise<void>;
}

/**
 * The notification processor's message handler for commands: reads each new
 * message and passes commands on. Anything else is left alone, and a message
 * to the command address that the owner didn't send is logged and ignored.
 */
export function createCommandHandler(
  options: CommandHandlerOptions,
): (account: string, messageId: string, signal: AbortSignal) => Promise<void> {
  return async (account, messageId, signal) => {
    const result = await readCommand(options.providerFor(account), options.ownerFor(account), messageId);
    if (result.kind === "ignored") {
      if (result.reason === "not-sent-by-owner") {
        log("WARNING", "Ignored a message to the command address that the owner didn't send.", { account, messageId });
      }
      return;
    }
    await options.onCommand(account, result.command, signal);
  };
}
