import {
  allHeaders,
  canonicalAddress,
  decodeEncodedWords,
  extractCommand,
  firstHeader,
  headersFromList,
  parseAddress,
  parseAddressList,
  readCommandOptions,
  type CommandOptions,
} from "@sifter/core";
import { GmailApiError, INVISIBLE, type MailMessage, type MailProvider, type MessageHeader } from "@sifter/gmail";
import { isPermanent } from "./permanent.js";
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
/** On Sifter's preview replies: the pending change the preview shows, which a "yes" applies. */
export const SIFTER_CHANGE_HEADER = "X-Sifter-Change";
/** On Sifter's preview replies only: the version of the change the preview shows. A "yes" applies only that version. */
export const SIFTER_PREVIEW_HEADER = "X-Sifter-Preview";
/** On every Sifter reply: what kind of answer it is, so a repeat knows what followed it. */
export const SIFTER_KIND_HEADER = "X-Sifter-Kind";
/** On Sifter's consolidation plan email: the import plan it shows, which a "yes" applies and an "undo" undoes. */
export const SIFTER_IMPORT_HEADER = "X-Sifter-Import";
/** On Sifter's question, refusal or request to rephrase (about a pending change too): the command it answered, so an answer is read with it (spec step 4). */
export const SIFTER_ASKED_HEADER = "X-Sifter-Asked";
/** On Sifter's question which of several waiting rules to apply: each change as ID:version, in the order numbered (#216). */
export const SIFTER_CHOICES_HEADER = "X-Sifter-Choices";
/** How many rules that question offers at most. */
export const MAX_CHOICES = 5;
/** How far back an answer to Sifter's question, or a correction of a command, is followed when it is read; and how far a question's exchange is cleaned up. */
export const MAX_ANSWER_WALK = 20;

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

/**
 * Headers only a delivery adds: the receiving server's, and a Google Group's.
 * A message sent from the mailbox has none. Received and Return-Path aren't
 * listed, because a message sent through Gmail's API or SMTP server can have them.
 */
export const DELIVERY_HEADERS = ["Delivered-To", "Authentication-Results", "List-ID", "X-Google-Group-Id"] as const;

const ROUTING_HEADERS = [
  ...DELIVERY_HEADERS,
  "From",
  "To",
  "Cc",
  "Bcc",
  "Subject",
  "Message-ID",
  "In-Reply-To",
  "References",
  "Content-Type",
  SIFTER_COMMAND_HEADER,
] as const;

export interface OwnerConfig {
  /** The owner's own addresses for this mailbox: its own address first, then the aliases. */
  addresses: readonly string[];
}

/** A pending change, at the version an email of Sifter's showed. */
export interface ChangeVersion {
  id: string;
  version: number;
}

export interface Command {
  /** The command's provider message ID: the key for claims, replies and pending changes. */
  messageId: string;
  threadId: string;
  /** The +sift or +sifter address the command was sent to, as written; Sifter's replies go there. */
  commandAddress: string;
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
  /** It is a reply (by its headers or subject), but the message it answers isn't in the thread, so what that said is unknown. */
  repliedToMissing?: true;
  /** The message being replied to, when it is in the command's thread. Untrusted. */
  repliedTo?: {
    messageId: string;
    headers: MessageHeader[];
    /**
     * It is one of Sifter's own replies (a preview being answered), not
     * someone's mail: it carries X-Sifter-Command and was sent from this
     * mailbox (fromMailbox), since anyone can add the header.
     */
    isSifterReply: boolean;
    /** The X-Sifter-Command value (the command it answered), only when isSifterReply. */
    sifterCommandId?: string;
    /** The X-Sifter-Change value (the pending change a preview shows), only when isSifterReply. */
    sifterChangeId?: string;
    /** The X-Sifter-Preview value (the change version a preview shows), only when isSifterReply. */
    sifterPreviewVersion?: number;
    /** The X-Sifter-Asked value (the command a question was about), only when isSifterReply. */
    sifterAskedId?: string;
    /** The X-Sifter-Import value (the import plan a plan email or its answer is about), only when isSifterReply. */
    sifterImportId?: string;
    /** The X-Sifter-Choices value (the waiting changes a question offers, in order), only when isSifterReply. */
    sifterChoices?: ChangeVersion[];
  };
}

/** What Sifter's reply to a message needs to know about it. */
export type AnswerTarget = Pick<Command, "messageId" | "threadId" | "commandAddress" | "rfcMessageId" | "references" | "subject">;

export type IntakeResult =
  | { kind: "command"; command: Command }
  | { kind: "ignored"; reason: "not-a-command" | "not-sent-by-owner" | "sifter-reply" | "draft" | "gone" | "receipt" }
  /** Sent from this mailbox to a +sift or +sifter address on an address the configuration doesn't list. */
  | { kind: "ignored"; reason: "unlisted-alias"; address: string }
  /**
   * Composed in this mailbox, but from an address neither the configuration nor Gmail lists as the owner's: answered,
   * not obeyed. `listRead` is false when Gmail refused to give its list.
   */
  | { kind: "ignored"; reason: "unlisted-sender"; from: string; listRead: boolean; answerTo: AnswerTarget };

export type UnlistedSender = Extract<IntakeResult, { reason: "unlisted-sender" }>;

/** How many unlisted aliases an instance logs at most, so the log can't be flooded. */
const MAX_LOGGED_ALIASES = 100;

/** For an address with a +sift or +sifter tag, the address without it (lower case); otherwise undefined. */
function untagged(address: string): string | undefined {
  const lower = address.trim().toLowerCase();
  const match = /^([^@+]+)\+(sift|sifter)(@.+)$/.exec(lower);
  return match ? `${match[1]}${match[3]}` : undefined;
}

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
  let meta: MailMessage;
  try {
    meta = await mail.getMessage(messageId, { headers: ROUTING_HEADERS });
  } catch (error) {
    // Deleted for good, or a draft replaced by its next autosave.
    if (error instanceof GmailApiError && error.status === 404) return { kind: "ignored", reason: "gone" };
    throw error;
  }
  if (meta.labelIds.includes("DRAFT")) return { kind: "ignored", reason: "draft" };
  const headers = headersFromList(meta.headers);

  const recipients = ["To", "Cc", "Bcc"].flatMap((name) =>
    allHeaders(headers, name).flatMap((value) => parseAddressList(value).map((a) => a.address)),
  );
  const commandAddress = recipients.find((r) => isCommandAddress(r, owner));
  if (!commandAddress) {
    // Most likely an alias of the owner's that isn't configured yet: worth telling them, though it isn't acted on.
    const alias = meta.labelIds.includes("SENT") ? recipients.map(untagged).find((a) => a !== undefined) : undefined;
    return alias ? { kind: "ignored", reason: "unlisted-alias", address: alias } : { kind: "ignored", reason: "not-a-command" };
  }
  if (firstHeader(headers, SIFTER_COMMAND_HEADER) !== undefined) return { kind: "ignored", reason: "sifter-reply" };

  const from = parseAddress(firstHeader(headers, "From"))?.address;
  // The SENT label proves nothing by itself: Gmail also puts it on delivered mail whose From is the mailbox's own
  // address or one it can send as, whoever wrote it (decisions 92 and 94).
  if (!from || !composedHere(meta)) return { kind: "ignored", reason: "not-sent-by-owner" };
  // A read receipt (a disposition notification) answering one of Sifter's replies is never a command.
  const contentType = firstHeader(headers, "Content-Type") ?? "";
  if (/^\s*multipart\/report\s*;/i.test(contentType) && /;\s*report-type\s*=\s*"?disposition-notification"?\s*(;|$)/i.test(contentType)) {
    return { kind: "ignored", reason: "receipt" };
  }
  const subject = firstHeader(headers, "Subject") ?? "";
  const references = messageIds(firstHeader(headers, "References"));
  const rfcMessageId = firstHeader(headers, "Message-ID")?.trim();
  const answerTo: AnswerTarget = { messageId, threadId: meta.threadId, commandAddress, references, subject, ...(rfcMessageId ? { rfcMessageId } : {}) };
  if (!owner.addresses.some((own) => canonicalAddress(own) === canonicalAddress(from))) {
    const listed = await sendAsAddresses(mail);
    if (!listed?.has(canonicalAddress(from))) return { kind: "ignored", reason: "unlisted-sender", from: from.toLowerCase(), listRead: listed !== undefined, answerTo };
  }

  let full: MailMessage;
  try {
    full = await mail.getMessage(messageId, { body: true });
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return { kind: "ignored", reason: "gone" };
    throw error;
  }
  const extracted = extractCommand(full.text ?? "");
  const inReplyTo = messageIds(firstHeader(headers, "In-Reply-To"));
  const command: Command = {
    ...answerTo,
    text: extracted.text,
    quoteFound: extracted.quoteFound,
    options: readCommandOptions(extracted.text),
  };

  // The message replied to: In-Reply-To first, then the last of References.
  const wanted = [...inReplyTo, ...references.slice(-1)];
  let original: MailMessage | undefined;
  if (wanted.length) {
    const thread = await mail.getThread(meta.threadId, [...new Set([...REPLIED_TO_HEADERS, ...DELIVERY_HEADERS]), SIFTER_COMMAND_HEADER, SIFTER_CHANGE_HEADER, SIFTER_PREVIEW_HEADER, SIFTER_ASKED_HEADER, SIFTER_IMPORT_HEADER, SIFTER_CHOICES_HEADER]);
    original = findRepliedTo({ id: messageId, headers: meta.headers }, thread);
    if (original) {
      const sifterCommandId = firstHeader(headersFromList(original.headers), SIFTER_COMMAND_HEADER)?.trim();
      const isSifterReply = sifterCommandId !== undefined && fromMailbox(original, owner);
      const sifterChangeId = firstHeader(headersFromList(original.headers), SIFTER_CHANGE_HEADER)?.trim();
      const previewHeader = firstHeader(headersFromList(original.headers), SIFTER_PREVIEW_HEADER)?.trim();
      const sifterPreviewVersion = previewHeader && /^[1-9]\d{0,8}$/.test(previewHeader) ? Number(previewHeader) : undefined;
      const sifterAskedId = firstHeader(headersFromList(original.headers), SIFTER_ASKED_HEADER)?.trim();
      const importHeader = firstHeader(headersFromList(original.headers), SIFTER_IMPORT_HEADER)?.trim();
      // Sifter's plan IDs are "first-run" or "plan-" and a Gmail message ID; anything else can't name a plan, so it isn't looked up.
      const sifterImportId = importHeader && /^[\w-]{1,100}$/.test(importHeader) ? importHeader : undefined;
      const sifterChoices = readChoices(firstHeader(headersFromList(original.headers), SIFTER_CHOICES_HEADER));
      command.repliedTo = {
        messageId: original.id,
        headers: original.headers.filter((h) => REPLIED_TO_HEADERS.some((n) => n.toLowerCase() === h.name.toLowerCase())),
        isSifterReply,
        ...(isSifterReply ? { sifterCommandId } : {}),
        ...(isSifterReply && sifterChangeId ? { sifterChangeId } : {}),
        ...(isSifterReply && sifterPreviewVersion ? { sifterPreviewVersion } : {}),
        ...(isSifterReply && sifterAskedId ? { sifterAskedId } : {}),
        ...(isSifterReply && sifterImportId ? { sifterImportId } : {}),
        ...(isSifterReply && sifterChoices ? { sifterChoices } : {}),
      };
    }
  }

  if (!original && (wanted.length || REPLY_SUBJECT.test(subject))) command.repliedToMissing = true;

  command.options = readCommandOptions(extracted.text, {
    quoteRemoved: await ownWordsOnly(mail, owner, headers, subject, full.text ?? "", extracted.text, extracted.quoteFound, original),
  });
  return { kind: "command", command };
}

/** Reads X-Sifter-Choices; undefined when there is none or it isn't one Sifter writes. */
export function readChoices(value: string | undefined): ChangeVersion[] | undefined {
  const entries = value?.trim().split(/\s+/) ?? [];
  if (!entries.length || entries.length > MAX_CHOICES || !entries.every((e) => /^[\w-]{1,100}:[1-9]\d{0,8}$/.test(e))) return undefined;
  return entries.map((e) => ({ id: e.slice(0, e.indexOf(":")), version: Number(e.slice(e.indexOf(":") + 1)) }));
}

/** The addresses Gmail lets the mailbox send as; undefined when Gmail refuses to list them for good. */
async function sendAsAddresses(mail: MailProvider): Promise<Set<string> | undefined> {
  try {
    return new Set((await mail.listSendAsAddresses()).map(canonicalAddress));
  } catch (error) {
    // Thrown for a retry, unless it would fail again and hold up every later command.
    if (!isPermanent(error)) throw error;
    log("WARNING", "Gmail refused to list the mailbox's send-as addresses.", { account: mail.account, error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** Whether the message shows it was delivered to the mailbox rather than composed in it. Needs DELIVERY_HEADERS to have been read. */
function wasDelivered(message: MailMessage): boolean {
  const headers = headersFromList(message.headers);
  return DELIVERY_HEADERS.some((name) => firstHeader(headers, name) !== undefined);
}

/**
 * Composed in this mailbox, whatever address it was sent from: the SENT label
 * alone doesn't show that, since Gmail also puts it on mail that arrived
 * through a group. It says nothing about whether that address is the owner's:
 * readCommand checks that, and clean-up only asks about a command one of
 * Sifter's own replies names. Needs DELIVERY_HEADERS to have been read.
 */
export function composedHere(message: MailMessage): boolean {
  return message.labelIds.includes("SENT") && !wasDelivered(message);
}

/**
 * Composed in this mailbox and sent from its own address, as every reply of
 * Sifter's is. Needs DELIVERY_HEADERS to have been read.
 */
export function fromMailbox(message: MailMessage, owner: OwnerConfig): boolean {
  const from = parseAddress(firstHeader(headersFromList(message.headers), "From"))?.address;
  const own = owner.addresses[0];
  return !!from && own !== undefined && composedHere(message) && canonicalAddress(from) === canonicalAddress(own);
}

/**
 * Whether the extracted text is certainly the owner's own words, so a
 * standalone "confirm" in it may skip the preview (invariant 7). Quote
 * detection is heuristic, so this errs towards showing the preview:
 * - a fresh email counts only if nothing quoted was found in it and it isn't
 *   a forward;
 * - a reply counts only if its quoted original was recognised and removed,
 *   the replied-to message was found, the replied-to message didn't point
 *   replies at the command address (a sender could do that so an ordinary
 *   reply such as "Confirm." becomes a command), and no rendering of the
 *   replied-to message (its subject, plain or HTML part) itself holds a
 *   standalone confirm or apply, since a sender controls every part and a
 *   client may quote any of them in a way that isn't recognised.
 */
async function ownWordsOnly(
  mail: MailProvider,
  owner: OwnerConfig,
  headers: ReturnType<typeof headersFromList>,
  subject: string,
  body: string,
  text: string,
  quoteFound: boolean,
  original: MailMessage | undefined,
): Promise<boolean> {
  // Nothing to skip, so no need to read the original.
  if (!readCommandOptions(text, { quoteRemoved: true }).applyWithoutPreview) return false;
  if (FORWARD_MARKER.test(body)) return false;
  const isReply =
    nonBlank(firstHeader(headers, "In-Reply-To")) || nonBlank(firstHeader(headers, "References")) || REPLY_SUBJECT.test(subject);
  const paragraphs = text.split(/\n\s*\n/);
  const firstParagraph = paragraphs[0] ?? "";
  if (!isReply) {
    // A forward in a language the checks above don't know still carries a
    // header block or separator after the owner's words.
    if (quoteFound || FORWARD_SUBJECT.test(subject)) return false;
    if (!readCommandOptions(firstParagraph, { quoteRemoved: true }).applyWithoutPreview) return false;
    return !text.split("\n").some((line) => looksAddedByClient(line, { allowAddress: true }));
  }
  if (!original || !quoteFound) return false;
  // Everything a client adds to a reply (attribution, header block, quoted
  // text) comes after the owner's words, and every part of it is the
  // sender's to shape. So only a confirm in the first paragraph counts, and
  // not when that paragraph itself looks like an attribution or header block.
  if (!readCommandOptions(firstParagraph, { quoteRemoved: true }).applyWithoutPreview) return false;
  if (firstParagraph.split("\n").some((line) => looksAddedByClient(line))) return false;
  // An unrecognised header block further down means quoted text was kept.
  if (text.split("\n").some((line) => looksAddedByClient(line, { allowAddress: true }))) return false;
  let full: MailMessage;
  try {
    full = await mail.getMessage(original.id, { body: true });
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return false;
    throw error;
  }
  const originalHeaders = headersFromList(full.headers.length ? full.headers : original.headers);
  // Every header is checked, not just Reply-To/To/Cc/From/Sender: clients
  // also reply to Mail-Reply-To, Mail-Followup-To or List-Post. The raw value
  // is scanned too, so a form the parser can't read ("Group: a@b;", a quoted
  // local part, a trailing dot) can't hide the command address.
  const values = [...new Set([...full.headers, ...original.headers].map((h) => h.value))];
  // A header too long to check cheaply could hide anything: show the preview.
  if (values.some((v) => v.length > MAX_CHECKED_HEADER_CHARS)) return false;
  // An encoded-word in a charset that isn't a plain ASCII superset (UTF-7, UTF-16, EBCDIC...) can't be read reliably: show the preview.
  if (values.some((v) => [...v.matchAll(ENCODED_WORD)].some((m) => !ASCII_SUPERSET.test((m[1] ?? "").split("*")[0]!)))) return false;
  const pointsAtCommand = values
    // A mailto: URL may percent-encode the address (user%2Bsift%40...), and a
    // display name or address may be an RFC 2047 encoded-word, so decoded forms are checked too.
    .flatMap((value) => {
      const unescaped = (v: string) => [v, percentDecoded(v), asciiDecoded(v)];
      const first = unescaped(value);
      // Encoded-words decoded properly and byte for byte, also with adjacent words joined
      // (a split base64 quantum), then unescaped again, since the two may be layered either way.
      const words = [...first, ...first.map(joinedEncodedWords)].flatMap((v) => [encodedWordsDecoded(v), looseEncodedWords(v)]);
      return [...new Set([...first, ...words.flatMap(unescaped)])];
    })
    .some(
      (value) =>
        parseAddressList(value).some((a) => isCommandAddress(a.address, owner)) ||
        rawAddresses(value.replace(/mailto:/gi, " ")).some((a) => isCommandAddress(a, owner) || /\+sift(er)?@/.test(a)) ||
        // Failing closed: whatever a client might drop or read differently (spaces and folding,
        // comments, quotes, escapes, invisible, combining and control characters, compatibility
        // forms, stray bytes), "+sift@" anywhere among the letters and digits counts.
        squashedForms(value).some((form) => /\+sift(er)?@/.test(form)) ||
        // A bare tagged local part that a client might complete with the owner's own domain.
        value.toLowerCase().split(/[\s<>,;:()"]+/).some((t) => /\+sift(er)?$/.test(t)),
    );
  if (pointsAtCommand) return false;
  const renderings = [...(full.texts ?? [full.text ?? ""]), firstHeader(originalHeaders, "Subject") ?? ""];
  // The sender also controls its address headers, whose display names a
  // client writes into the attribution line above the quote.
  const addressHeaders = ["From", "Sender", "Reply-To", "To", "Cc"].flatMap((name) => allHeaders(originalHeaders, name));
  renderings.push(
    ...addressHeaders,
    ...addressHeaders.map((value) => value.replace(/[\\"]/g, "")),
    ...addressHeaders.flatMap((value) => parseAddressList(value).map((a) => a.name ?? "")),
  );
  if (renderings.some((r) => readCommandOptions(r.replace(INVISIBLE, ""), { quoteRemoved: true }).applyWithoutPreview)) {
    return false;
  }
  const addresses = addressHeaders
    .flatMap((value) => [...parseAddressList(value).map((a) => a.address.toLowerCase()), ...rawAddresses(value)])
    .filter((a) => a.includes("@"));
  const originalText = normalise(renderings.join("\n"));
  return !text
    .split("\n")
    .map(normalise)
    .some((line) => line.length > 0 && (originalText.includes(line) || addresses.some((a) => line.includes(a))));
}

/**
 * Decodes only the ASCII %XX escapes, one by one, so an invalid byte beside
 * them (which a lenient client may drop or replace) can't keep `%2B` hidden.
 */
function asciiDecoded(value: string): string {
  return value.replace(/%([0-7][0-9a-f])/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** RFC 2047 encoded-words decoded, or the value as it is if they can't be. */
function encodedWordsDecoded(value: string): string {
  try {
    return decodeEncodedWords(value);
  } catch {
    return value;
  }
}

/** Longer header values (a long References chain is the usual one) aren't checked: the preview is shown. */
const MAX_CHECKED_HEADER_CHARS = 16_000;

/**
 * A header value reduced to the letters, digits, "+" and "@" a client might
 * still read as an address: folded to compatibility forms and lower case,
 * with %XX escapes dropped; once with comments and their text kept, and once
 * with quoted-pairs and (innermost) comments removed.
 */
function squashedForms(value: string): string[] {
  const folded = value.normalize("NFKC").toLowerCase().replace(/%[0-9a-f]{2}/g, "");
  const keep = (text: string) => text.replace(/[^a-z0-9+@]/g, "");
  let uncommented = folded.replace(/\\./g, "");
  // Linear per pass; a few passes remove nested comments.
  for (let i = 0; i < 3; i++) uncommented = uncommented.replace(/\([^()]*\)/g, "");
  return [keep(folded), keep(uncommented)];
}

/** An RFC 2047 encoded-word: charset, encoding, data. */
const ENCODED_WORD = /=\?([^?]*)\?([bq])\?([^?]*)\?=/gi;
/** Charsets whose ASCII bytes mean ASCII, so a byte-for-byte reading can't hide "+sift@". */
const ASCII_SUPERSET = /^(utf-?8|us-ascii|ascii|iso-8859-\d{1,2}|latin-?\d|(windows|cp)-?125\d|gb2312|gbk|gb18030|big5|euc-(jp|kr)|shift[_-]jis|sjis|koi8-[ru]|iso-2022-(jp|kr))$/i;

/** Adjacent encoded-words with the same charset and encoding joined into one, as some decoders read them. */
function joinedEncodedWords(value: string): string {
  return value.replace(/(?:=\?[^?]*\?[bq]\?[^?]*\?=\s*){2,}/gi, (run) => {
    const words = [...run.matchAll(ENCODED_WORD)];
    const [cs, enc] = [words[0]![1]!.toLowerCase(), words[0]![2]!.toLowerCase()];
    if (!words.every((w) => w[1]!.toLowerCase() === cs && w[2]!.toLowerCase() === enc)) return run;
    return `=?${cs}?${enc}?${words.map((w) => w[3]).join("")}?=`;
  });
}

/** Encoded-words decoded byte for byte (latin1), whatever charset they name, for charsets the real decoder doesn't know. */
function looseEncodedWords(value: string): string {
  return value.replace(/=\?[^?]*\?([bq])\?([^?]*)\?=/gi, (_m, encoding: string, data: string) =>
    encoding.toLowerCase() === "b"
      ? Buffer.from(data, "base64").toString("latin1")
      : data.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_e, hex: string) => String.fromCharCode(parseInt(hex, 16))),
  );
}

/** Decodes %XX escapes, leaving any run that isn't valid UTF-8 as it is. */
function percentDecoded(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** The address without trailing dots, in linear time. */
function trimTrailingDots(address: string): string {
  let end = address.length;
  while (end > 0 && address[end - 1] === ".") end--;
  return address.slice(0, end);
}

/** Anything shaped like an address in a raw header value, with quotes, escapes and comments removed. */
function rawAddresses(value: string): string[] {
  const cleaned = value.toLowerCase().replace(/\([^()]*\)/g, " ").replace(/["\\]/g, "");
  // Split rather than matched, so a long value takes linear time.
  return cleaned
    .split(/[\s<>,;:()[\]]+/)
    .filter((t) => /.@./.test(t))
    .map(trimTrailingDots);
}

/**
 * A line a mail client may have written: one ending in a colon (an
 * attribution in any language), a "Name: value" header line, one holding an
 * address, or a separator rule.
 */
function looksAddedByClient(line: string, options: { allowAddress?: boolean } = {}): boolean {
  const trimmed = line.replace(INVISIBLE, "").trim();
  return (
    /[:：]$/.test(trimmed) ||
    // "Name: value" in any script: letters with combining marks, an
    // optional *bold* wrapper, and a fullwidth colon needing no space.
    /^[*_]{0,2}[\p{L}\p{M}][\p{L}\p{M}\p{N} .'’()\/-]{0,30}\s*(?::[*_]{0,2}(?:\s|$)|：)/u.test(trimmed) ||
    (!options.allowAddress && trimmed.includes("@")) ||
    /^[-_=*]{3,}/.test(trimmed)
  );
}

// Common reply and forward subject prefixes, English and other languages.
const REPLY_SUBJECT = /^\s*(re|aw|sv|vs|antw|res|rif|odp|ref)\s*:/i;
const FORWARD_SUBJECT = /^\s*(fwd?|wg|tr|rv|enc|vb|doorst|i|vl|pd)\s*:/i;
// A "---- Forwarded message ----" line in any language, or Apple Mail's marker.
const FORWARD_MARKER = /^\s*(-{2,}[^\n-][^\n]*?-{2,}\s*$|begin forwarded message:)/im;

/**
 * The part of a command in which an address is certainly the owner's own
 * writing, for a forwarding address (decision 81), or "" when that can't be
 * told. The command's text can still hold a quoted email whose quote wasn't
 * recognised, so a reply counts only when the address stands nowhere in the
 * message replied to: its headers and every rendering of its body, which is
 * all its sender can have a client quote. Everything a client adds otherwise
 * comes after the owner's words, so only the first paragraph counts, and in
 * a fresh email only up to the first line that looks added by a client, as
 * an unrecognised forward's header block has.
 */
export async function wordsForAddress(mail: MailProvider, command: Command, address: string): Promise<string> {
  const firstParagraph = command.text.split(/\n\s*\n/)[0] ?? "";
  if (command.repliedToMissing) return "";
  if (!command.repliedTo) {
    const lines = firstParagraph.split("\n");
    const added = lines.findIndex((line) => looksAddedByClient(line, { allowAddress: true }));
    return (added < 0 ? lines : lines.slice(0, added)).join("\n");
  }
  let original: MailMessage;
  try {
    original = await mail.getMessage(command.repliedTo.messageId, { body: true });
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return "";
    throw error;
  }
  const headers = [...original.headers, ...command.repliedTo.headers].map((h) => h.value);
  const values = [...headers, ...headers.map(encodedWordsDecoded), ...(original.texts ?? [original.text ?? ""])];
  const holds = (value: string) => value.replace(INVISIBLE, "").normalize("NFKC").toLowerCase().includes(address);
  return values.some((value) => holds(value) || holds(percentDecoded(value))) ? "" : firstParagraph;
}

function normalise(text: string): string {
  return text.replace(INVISIBLE, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function nonBlank(value: string | undefined): boolean {
  return (value ?? "").trim().length > 0;
}

/** The <...> message IDs in a Message-ID, In-Reply-To or References header, lower-cased. */
function messageIds(value: string | undefined): string[] {
  return (value?.match(/<[^<>\s]+>/g) ?? []).map((id) => id.toLowerCase());
}

/**
 * The message in the thread that a message replies to: In-Reply-To first,
 * then the last of References. Two messages with one Message-ID leave no
 * telling which was replied to, so none.
 */
export function findRepliedTo<M extends { id: string; headers: MessageHeader[] }>(message: { id: string; headers: MessageHeader[] }, thread: readonly M[]): M | undefined {
  const headers = headersFromList(message.headers);
  const wanted = [...messageIds(firstHeader(headers, "In-Reply-To")), ...messageIds(firstHeader(headers, "References")).slice(-1)];
  for (const id of wanted) {
    const found = thread.filter((m) => m.id !== message.id && messageIds(firstHeader(headersFromList(m.headers), "Message-ID"))[0] === id);
    if (found.length > 1) return undefined;
    if (found[0]) return found[0];
  }
  return undefined;
}

export interface CommandHandlerOptions {
  /** The mail provider for a configured mailbox. */
  providerFor(account: string): MailProvider;
  /** The owner's addresses for a configured mailbox. */
  ownerFor(account: string): OwnerConfig;
  /** Handles an accepted command (interpreting, previewing, applying). */
  onCommand(account: string, command: Command, signal: AbortSignal): Promise<void>;
  /** Tells the owner that a command they sent from an address that isn't listed as theirs wasn't used. */
  onUnlistedSender(account: string, refused: UnlistedSender): Promise<void>;
}

/**
 * The notification processor's message handler for commands: reads each new
 * message and passes commands on. Anything else is left alone, and a message
 * to the command address that the owner didn't send is logged and ignored.
 */
export function createCommandHandler(
  options: CommandHandlerOptions,
): (account: string, messageId: string, signal: AbortSignal) => Promise<void> {
  // Logged once per instance, so a busy alias doesn't fill the log.
  const loggedAliases = new Set<string>();
  return async (account, messageId, signal) => {
    const result = await readCommand(options.providerFor(account), options.ownerFor(account), messageId);
    if (result.kind === "ignored") {
      if (result.reason === "unlisted-alias") {
        const key = `${account}\u0000${result.address}`;
        if (!loggedAliases.has(key) && loggedAliases.size < MAX_LOGGED_ALIASES) {
          loggedAliases.add(key);
          log("WARNING", "Ignored mail sent to a +sift or +sifter address that isn't one of the account's configured addresses; if it is an alias of yours, add it to use it.", {
            account,
            alias: result.address,
            messageId,
          });
        }
        return;
      }
      if (result.reason === "unlisted-sender") {
        log("WARNING", "Refused a command sent from an address that isn't listed as the owner's.", { account, messageId });
        await options.onUnlistedSender(account, result);
        return;
      }
      if (result.reason === "not-sent-by-owner") {
        log("WARNING", "Ignored a message to the command address that the owner didn't send.", { account, messageId });
      }
      return;
    }
    await options.onCommand(account, result.command, signal);
  };
}
