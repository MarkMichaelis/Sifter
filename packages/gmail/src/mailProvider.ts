import type { Actions, Criteria, ExistingFilter } from "@sifter/core";

/**
 * The mailbox operations Sifter needs, independent of the mail service. One
 * provider acts on one mailbox. Criteria and actions are `core`'s
 * provider-neutral types and labels are named, never provider IDs; each
 * implementation compiles them itself, so a rule can't reach a mail service
 * without passing through `core`'s schema (which has no permanent deletion,
 * and forwarding only to one plain address).
 */
export interface SearchOptions {
  max?: number;
  inboxOnly?: boolean;
  /** Only mail that is not in the inbox. */
  outsideInbox?: boolean;
  /** Only mail received at or after this time (milliseconds since the epoch). */
  receivedSince?: number;
  /** Only mail received before this time (milliseconds since the epoch), to the second. */
  receivedBefore?: number;
  /** Only the message with this Message-ID, without its angle brackets; the caller makes sure it holds no search syntax. */
  rfcMessageId?: string;
  /** Search Spam and Trash too, which Gmail leaves out by default. */
  includeSpamTrash?: boolean;
  /** Search Trash too, but not Spam or Sifter's own commands and replies in Trash (#202). */
  includeTrash?: boolean;
}

/** What changed in a mailbox since a history ID (see MailProvider.listAddedMessages). */
export interface MailboxChanges {
  messageIds: string[];
  archivedThreadIds: string[];
  historyId: string;
}

export interface MailProvider {
  /** The mailbox this provider acts on. */
  readonly account: string;

  /**
   * IDs of messages added after `startHistoryId`, oldest first, across all
   * pages; the threads that had a message taken out of the inbox in that
   * time (archived or trashed), once each, in history order; and the
   * mailbox's history ID as of the first page (never newer than the records
   * listed). Throws HistoryExpiredError when the mailbox no longer has
   * history that far back.
   */
  listAddedMessages(startHistoryId: string): Promise<MailboxChanges>;

  /** Reads one message: its headers (all, or only those named), labels and, when asked, its plain-text body. */
  getMessage(id: string, options?: { headers?: readonly string[]; body?: boolean }): Promise<MailMessage>;

  /** Reads every message of a thread, Trash included where the service allows, with only the named headers. */
  getThread(threadId: string, headers: readonly string[]): Promise<MailMessage[]>;

  /**
   * Finds messages matching the criteria, newest first, up to `max` (default
   * 100), with the service's estimate of the total; only those in the inbox
   * when `inboxOnly` is set, and only those outside it with `outsideInbox`.
   */
  search(criteria: Criteria, options?: SearchOptions): Promise<{ ids: string[]; estimatedTotal: number }>;

  /**
   * Applies a rule's actions to existing messages (labels by name, created
   * when missing). Never forwards them: only a filter forwards, new mail only.
   */
  applyActions(ids: readonly string[], actions: Actions): Promise<void>;

  /** Takes a label off messages, by its name; one that is gone or never had it counts as done. */
  removeLabel(ids: readonly string[], name: string): Promise<void>;

  /** Moves messages to Trash; never deletes permanently. A message already gone counts as trashed. */
  trash(ids: readonly string[]): Promise<void>;

  /** Reads one message as it was received, byte for byte, with its labels (for a rewrite's copy). */
  getRawMessage(id: string): Promise<RawMessage>;

  /**
   * Adds a message to the mailbox as it is, without sending it or checking it
   * for spam: with these label IDs, in a thread of its own, dated from its
   * Date header. Never retried after a failure that might have added it, so a
   * caller looks for its Message-ID before adding it again.
   */
  insertMessage(raw: Uint8Array, labelIds: readonly string[]): Promise<{ id: string; threadId: string }>;

  /** Takes a message out of Trash and puts it in the inbox, its other labels unchanged; false when it no longer exists. */
  restore(id: string): Promise<boolean>;

  /** Puts messages in the inbox as unread, such as a reply Sifter sends that needs an answer. */
  showInInbox(ids: readonly string[]): Promise<void>;

  /**
   * Creates a filter from validated criteria and actions; returns its ID.
   * Creating one identical to an existing filter returns that filter's ID
   * with `existed` set, so a retried apply is safe. A caller replacing
   * filters must never delete an old ID that is also among the new ones, and
   * must not treat a filter that existed before as its own. Gmail allows only
   * one added label per filter.
   */
  createFilter(criteria: Criteria, actions: Actions): Promise<{ id: string; existed: boolean }>;

  /** Every filter in the mailbox, as Gmail holds it, forwarding included (for backup, import, and saying what still forwards). */
  listFilters(): Promise<ExistingFilter[]>;

  /**
   * The mailbox's forwarding addresses, in lower case, and whether each is
   * accepted, so a filter may forward to it.
   */
  listForwardingAddresses(): Promise<ForwardingAddress[]>;

  /** The addresses the mailbox may send as, in lower case: its own, and each one the service has accepted. */
  listSendAsAddresses(): Promise<string[]>;

  /** Whether Sifter may add forwarding addresses in this mailbox: the admin authorized the extra scope (decision 82). */
  canAddForwardingAddress(): Promise<boolean>;

  /**
   * Adds a forwarding address to the mailbox. Gmail emails it a link to
   * confirm, unless it accepts it at once (the owner's own domain); until it
   * is accepted, no filter can forward to it. One already listed is returned
   * as it is, and not emailed again.
   */
  addForwardingAddress(address: string): Promise<ForwardingAddress>;

  /** Deletes a filter; deleting one that no longer exists succeeds. */
  deleteFilter(id: string): Promise<void>;

  /**
   * Sends a message, threaded as a reply when `inReplyTo` and `threadId` are
   * given. Never retried after a failure that might have sent it, so a caller
   * checks the thread before sending again.
   */
  send(message: OutgoingMessage): Promise<{ id: string; threadId: string }>;

  /** Starts or renews push notifications for messages with any of the named labels, which must exist. */
  watch(labelNames: readonly string[], topicName: string): Promise<{ historyId: string; expiration: number }>;
}

/** A message as it was received. */
export interface RawMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  /** When the message was received, in milliseconds since the epoch. */
  internalDate: number;
  raw: Buffer;
}

export interface ForwardingAddress {
  address: string;
  accepted: boolean;
}

export interface MessageHeader {
  name: string;
  value: string;
}

export interface MailMessage {
  id: string;
  threadId: string;
  /** Provider label IDs, including system labels such as INBOX, UNREAD, SENT and TRASH. */
  labelIds: string[];
  headers: MessageHeader[];
  snippet: string;
  /** When the message was received, in milliseconds since the epoch. */
  internalDate: number;
  /** The plain-text body, when asked for (HTML-only messages are converted to text). */
  text?: string;
  /**
   * Every text rendering of the body, when asked for: each text/plain part,
   * then each text/html part converted to text, once with the text of its
   * images. A sender controls each part
   * separately, and mail clients may show or quote any of them.
   */
  texts?: string[];
  /** Each text/html part as written, when the body was asked for, with what `texts` leaves out, such as link addresses. */
  htmlParts?: string[];
  /** Set when a text part is in a charset Sifter can't read reliably, so `texts` may miss what a mail client shows. */
  unreadable?: true;
  /**
   * The links in the message's own HTML body, when the body was asked for:
   * each `<a href>` with its text, in order. The sender wrote every one.
   */
  links?: MailLink[];
}

/** One link in a message's HTML body: its address (entities decoded) and the text shown for it. */
export interface MailLink {
  url: string;
  text: string;
}

export interface OutgoingMessage {
  to: readonly string[];
  subject: string;
  text: string;
  /** An HTML version of the same message, sent beside the text as an alternative. Every value in it must be escaped by the caller. */
  html?: string;
  /** The thread to add the message to. */
  threadId?: string;
  /** The Message-ID of the message being replied to. */
  inReplyTo?: string;
  /** The References chain of the message being replied to, which this message extends. */
  references?: readonly string[];
  /** Extra headers, such as X-Sifter-Command. Names must be X- headers and values single lines. */
  headers?: Readonly<Record<string, string>>;
}

/** The mailbox's history no longer reaches back to the requested history ID. */
export class HistoryExpiredError extends Error {
  constructor(startHistoryId: string) {
    super(`Mailbox history no longer reaches back to ${startHistoryId}.`);
    this.name = "HistoryExpiredError";
  }
}
