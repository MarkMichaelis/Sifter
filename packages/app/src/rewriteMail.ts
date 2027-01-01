import { firstHeader, headersFromList, parseHeaderBlock, type HeaderMap } from "@sifter/core";
import { GmailApiError, type MessageHeader, type RawMessage } from "@sifter/gmail";

/** Larger emails are left alone. */
export const MAX_REWRITE_BYTES = 2_000_000;
/** An email with one of these labels is never rewritten. */
export const NOT_REWRITTEN: readonly string[] = ["SENT", "DRAFT", "TRASH", "SPAM", "CHAT"];

export const rawHeaders = (raw: RawMessage): HeaderMap => parseHeaderBlock(raw.raw.toString("latin1"));

/** The domain of a copy's Message-ID, which no mail server can have. */
export const COPY_DOMAIN = "rewrite.sifter.invalid";

/** The plan's key in a copy's Message-ID. */
export function copyKey(headers: HeaderMap | readonly MessageHeader[]): string | undefined {
  const id = firstHeader(headers instanceof Map ? headers : headersFromList([...(headers as readonly MessageHeader[])]), "Message-ID")?.trim();
  return id ? new RegExp(`^<([0-9a-f]{40})@${COPY_DOMAIN.replaceAll(".", "\\.")}>$`).exec(id)?.[1] : undefined;
}

/** What `reading` gives, or undefined when the message no longer exists. */
export async function ifExists<T>(reading: Promise<T>): Promise<T | undefined> {
  try {
    return await reading;
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return undefined;
    throw error;
  }
}
