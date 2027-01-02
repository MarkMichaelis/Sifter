import { Actions, allHeaders, COMMAND_LABEL, Criteria, firstHeader, headersFromList, parseAddress, parseHeaderBlock, parseListId, toGmailFilterAction, toGmailFilterCriteria, type ExistingFilter } from "@sifter/core";
import { assertFilterLabels, buildMime, GmailApiError, htmlTexts, linksIn } from "./gmailProvider.js";
import { readMimeParts } from "./mimeCopy.js";
import {
  HistoryExpiredError,
  type ForwardingAddress,
  type MailboxChanges,
  type MailMessage,
  type MailProvider,
  type OutgoingMessage,
  type RawMessage,
  type SearchOptions,
} from "./mailProvider.js";

interface StoredMessage extends MailMessage {
  addedAt: bigint;
  /** The time Gmail searches by, which can be later than internalDate. */
  arrivedAt: number;
  html?: string;
  raw?: Buffer;
}

/**
 * An in-memory mailbox for tests of code that uses a MailProvider. Search
 * understands only simple criteria (from, to, listId, subjectWords,
 * hasWords, without search operators, or one quoted phrase) and throws on anything else rather
 * than guess what Gmail would do. User labels get opaque IDs (see labelId).
 */
export class FakeMailProvider implements MailProvider {
  readonly filters = new Map<string, { criteria: Criteria; actions: Actions }>();
  /** Filters made outside Sifter, in Gmail's own form (forwarding included), as listFilters returns them. */
  readonly existingFilters = new Map<string, ExistingFilter>();
  /** The mailbox's forwarding addresses, as the owner set them in Gmail. */
  readonly forwardingAddresses: ForwardingAddress[] = [];
  /** The addresses the mailbox may send as, besides its own, as the owner set them up in Gmail. */
  readonly sendAsAddresses: string[] = [];
  /** Whether the admin authorized Sifter to add forwarding addresses. */
  mayAddForwarding = false;
  /** Every address Gmail emailed a confirmation link, in order. */
  readonly confirmationsSent: string[] = [];
  readonly sent: OutgoingMessage[] = [];
  /** The ID of every message added with insertMessage, in order. */
  readonly inserted: string[] = [];
  private readonly messages = new Map<string, StoredMessage>();
  private readonly labelIds = new Map<string, string>();
  private history = 1000n;
  private readonly inboxRemovals: { threadId: string; at: bigint }[] = [];
  private expiredBefore = 0n;
  private nextId = 1;

  constructor(readonly account: string) {}

  /** The mailbox's current history ID. */
  get historyId(): string {
    return String(this.history);
  }

  /** Adds a message as if it had just arrived; returns its ID. */
  addMessage(message: {
    headers?: Record<string, string>;
    labelIds?: string[];
    threadId?: string;
    snippet?: string;
    text?: string;
    /** An HTML part alongside the plain text, as a sender may send. */
    html?: string;
    /** When it was received (milliseconds since the epoch); otherwise a number that only orders messages. */
    internalDate?: number;
    /** When it arrived, if later than internalDate, as for mail through a group the mailbox can send as (#213); searches go by it. */
    arrivedAt?: number;
  }): string {
    const id = `msg-${this.nextId++}`;
    this.history += 10n;
    const internalDate = message.internalDate ?? Number(this.history);
    this.messages.set(id, {
      id,
      threadId: message.threadId ?? `thread-${id}`,
      labelIds: message.labelIds ?? ["INBOX", "UNREAD"],
      headers: Object.entries(message.headers ?? {}).map(([name, value]) => ({ name, value })),
      snippet: message.snippet ?? "",
      internalDate,
      arrivedAt: message.arrivedAt ?? internalDate,
      text: message.text ?? "",
      ...(message.html !== undefined ? { html: message.html } : {}),
      addedAt: this.history,
    });
    return id;
  }

  /** Adds a message from its raw MIME, with its headers and body read from it; returns its ID. */
  addRawMessage(raw: Uint8Array, options: { labelIds?: string[]; internalDate?: number; arrivedAt?: number } = {}): string {
    const parts = bodyOf(raw);
    const id = this.addMessage({ ...options, ...parts });
    const stored = this.require(id);
    stored.headers = [...parseHeaderBlock(Buffer.from(raw).toString("latin1"))].flatMap(([name, values]) => values.map((value) => ({ name, value })));
    stored.raw = Buffer.from(raw);
    return id;
  }

  async getRawMessage(id: string): Promise<RawMessage> {
    const { threadId, labelIds, internalDate, raw } = this.require(id);
    if (!raw) throw new Error("FakeMailProvider has the raw form only of a message added with addRawMessage or insertMessage.");
    return { id, threadId, labelIds: [...labelIds], internalDate, raw };
  }

  async insertMessage(raw: Uint8Array, labelIds: readonly string[]): Promise<{ id: string; threadId: string }> {
    const date = Date.parse(firstHeader(parseHeaderBlock(Buffer.from(raw).toString("latin1")), "Date") ?? "");
    if (!Number.isFinite(date)) throw new GmailApiError(400, "messages.insert", "Invalid Date header");
    const id = this.addRawMessage(raw, { labelIds: [...labelIds], internalDate: date });
    this.inserted.push(id);
    return { id, threadId: this.require(id).threadId };
  }

  async restore(id: string): Promise<boolean> {
    const m = this.messages.get(id);
    if (!m) return false;
    m.labelIds = [...m.labelIds.filter((l) => l !== "TRASH" && l !== "INBOX"), "INBOX"];
    return true;
  }

  /** Deletes a message for good, as Gmail does 30 days after it went to Trash. */
  deleteForever(id: string): void {
    this.messages.delete(id);
  }

  /** The opaque ID of a user label, as Gmail would report it in a message's labelIds; created on first use. */
  labelId(name: string): string {
    const key = name.toLowerCase();
    let id = this.labelIds.get(key);
    if (!id) {
      id = `Label_${this.labelIds.size + 1}`;
      this.labelIds.set(key, id);
    }
    return id;
  }

  /** Takes every message of a thread out of the inbox, as archiving a conversation in Gmail does, and records it in history. */
  archiveThread(threadId: string): void {
    const inInbox = [...this.messages.values()].filter((m) => m.threadId === threadId && m.labelIds.includes("INBOX"));
    if (!inInbox.length) return;
    for (const m of inInbox) m.labelIds = m.labelIds.filter((l) => l !== "INBOX");
    this.history += 10n;
    this.inboxRemovals.push({ threadId, at: this.history });
  }

  /** Makes history before this ID unavailable, as Gmail does after a while. */
  expireHistoryBefore(historyId: string): void {
    this.expiredBefore = BigInt(historyId);
  }

  async listAddedMessages(startHistoryId: string): Promise<MailboxChanges> {
    const start = BigInt(startHistoryId);
    if (start < this.expiredBefore) throw new HistoryExpiredError(startHistoryId);
    const messageIds = [...this.messages.values()]
      .filter((m) => m.addedAt > start)
      .sort((a, b) => (a.addedAt < b.addedAt ? -1 : 1))
      .map((m) => m.id);
    const archivedThreadIds = [...new Set(this.inboxRemovals.filter((r) => r.at > start).map((r) => r.threadId))];
    return { messageIds, archivedThreadIds, historyId: this.historyId };
  }

  async getMessage(id: string, options: { headers?: readonly string[]; body?: boolean } = {}): Promise<MailMessage> {
    const stored = this.require(id);
    const names = options.headers?.map((h) => h.toLowerCase());
    return {
      id: stored.id,
      threadId: stored.threadId,
      labelIds: [...stored.labelIds],
      headers: stored.headers.filter((h) => !names || options.body || names.includes(h.name.toLowerCase())),
      snippet: stored.snippet,
      internalDate: stored.internalDate,
      ...(options.body
        ? { text: stored.text ?? "", texts: [stored.text ?? "", ...(stored.html !== undefined ? htmlTexts(stored.html) : [])], ...(stored.html !== undefined ? { htmlParts: [stored.html] } : {}), links: stored.html !== undefined ? linksIn(stored.html) : [] }
        : {}),
    };
  }

  async getThread(threadId: string, headers: readonly string[]): Promise<MailMessage[]> {
    const ids = [...this.messages.values()].filter((m) => m.threadId === threadId).map((m) => m.id);
    return Promise.all(ids.map((id) => this.getMessage(id, { headers })));
  }

  async search(criteria: Criteria, options: SearchOptions = {}): Promise<{ ids: string[]; estimatedTotal: number }> {
    const parsed = Criteria.parse(criteria);
    const supported = new Set(["from", "to", "listId", "subjectWords", "hasWords", "header"]);
    for (const key of Object.keys(parsed)) {
      if (!supported.has(key)) throw new Error(`FakeMailProvider can't evaluate the ${key} criterion.`);
    }
    for (const text of [parsed.subjectWords, parsed.hasWords]) {
      if (text && !PHRASE.test(text) && /["()\-]|\b(OR|AND)\b|[{}]|:/.test(text)) {
        throw new Error(`FakeMailProvider can't evaluate search operators in ${JSON.stringify(text)}.`);
      }
    }
    const sifters = this.labelIds.get(COMMAND_LABEL);
    const searched = ({ labelIds }: { labelIds: readonly string[] }) => {
      if (options.includeTrash) return !labelIds.includes("SPAM") && !(labelIds.includes("TRASH") && sifters !== undefined && labelIds.includes(sifters));
      return options.includeSpamTrash || (!labelIds.includes("TRASH") && !labelIds.includes("SPAM"));
    };
    const found = [...this.messages.values()]
      .filter((m) => searched(m) && matches(m, parsed))
      .filter((m) => !options.inboxOnly || m.labelIds.includes("INBOX"))
      .filter((m) => !options.outsideInbox || !m.labelIds.includes("INBOX"))
      .filter((m) => options.rfcMessageId === undefined || firstHeader(headersFromList(m.headers), "Message-ID") === `<${options.rfcMessageId}>`)
      .filter((m) => options.receivedSince === undefined || m.arrivedAt >= options.receivedSince)
      .filter((m) => options.receivedBefore === undefined || m.arrivedAt < options.receivedBefore)
      // Newest received first, as Gmail lists them.
      .sort((a, b) => b.internalDate - a.internalDate || (a.addedAt > b.addedAt ? -1 : 1))
      .map((m) => m.id);
    const max = options.max ?? 100;
    if (max <= 0) return { ids: [], estimatedTotal: 0 };
    return { ids: found.slice(0, max), estimatedTotal: found.length };
  }

  async applyActions(ids: readonly string[], actions: Actions): Promise<void> {
    const parsed = Actions.parse(actions);
    for (const id of ids) {
      const m = this.require(id);
      const labels = new Set(m.labelIds);
      for (const name of parsed.addLabels ?? []) labels.add(this.labelId(name));
      if (parsed.star) labels.add("STARRED");
      if (parsed.skipInbox) labels.delete("INBOX");
      if (parsed.markRead) labels.delete("UNREAD");
      if (parsed.neverSpam) labels.delete("SPAM");
      if (parsed.markNotImportant) labels.delete("IMPORTANT");
      if (parsed.trash) {
        labels.delete("INBOX");
        labels.add("TRASH");
      }
      m.labelIds = [...labels];
    }
  }

  async removeLabel(ids: readonly string[], name: string): Promise<void> {
    for (const id of ids) {
      const m = this.messages.get(id);
      if (m) m.labelIds = m.labelIds.filter((l) => l !== this.labelId(name));
    }
  }

  async trash(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const m = this.messages.get(id);
      if (!m) continue; // already gone counts as trashed, as with Gmail
      if (!m.labelIds.includes("TRASH")) m.labelIds = [...m.labelIds.filter((l) => l !== "INBOX"), "TRASH"];
    }
  }

  async showInInbox(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const m = this.require(id);
      m.labelIds = [...m.labelIds.filter((l) => l !== "INBOX" && l !== "UNREAD"), "INBOX", "UNREAD"];
    }
  }

  async createFilter(criteria: Criteria, actions: Actions): Promise<{ id: string; existed: boolean }> {
    const filter = { criteria: Criteria.parse(criteria), actions: Actions.parse(actions) };
    assertFilterLabels(filter.actions);
    // Like Gmail, a filter forwards only to an accepted forwarding address.
    const { forwardTo } = filter.actions;
    if (forwardTo && !this.forwardingAddresses.some((f) => f.accepted && f.address === forwardTo)) {
      throw new GmailApiError(400, "filters.create", "Unrecognized forwarding address");
    }
    // Like Gmail, a filter's labels exist once it does.
    for (const name of filter.actions.addLabels ?? []) this.labelId(name);
    // Like Gmail, an identical filter isn't created twice.
    for (const [id, existing] of this.filters) {
      if (JSON.stringify(existing) === JSON.stringify(filter)) return { id, existed: true };
    }
    const id = `filter-${this.nextId++}`;
    this.filters.set(id, filter);
    return { id, existed: false };
  }

  async canAddForwardingAddress(): Promise<boolean> {
    return this.mayAddForwarding;
  }

  async addForwardingAddress(address: string): Promise<ForwardingAddress> {
    if (!this.mayAddForwarding) throw new GmailApiError(403, "forwardingAddresses.create", "Insufficient Permission");
    const existing = this.forwardingAddresses.find((f) => f.address === address);
    if (existing) return { ...existing };
    // Like Gmail, the mailbox's own domain needs no confirmation.
    const added = { address, accepted: address.endsWith(this.account.slice(this.account.lastIndexOf("@")).toLowerCase()) };
    this.forwardingAddresses.push(added);
    if (!added.accepted) this.confirmationsSent.push(address);
    return { ...added };
  }

  async listForwardingAddresses(): Promise<ForwardingAddress[]> {
    return this.forwardingAddresses.map((f) => ({ ...f }));
  }

  async listSendAsAddresses(): Promise<string[]> {
    return [this.account.toLowerCase(), ...this.sendAsAddresses.map((a) => a.toLowerCase())];
  }

  async deleteFilter(id: string): Promise<void> {
    this.filters.delete(id);
    this.existingFilters.delete(id);
  }

  /** Adds a filter made outside Sifter; returns its ID. */
  addExistingFilter(filter: Omit<ExistingFilter, "id">): string {
    const id = `filter-${this.nextId++}`;
    this.existingFilters.set(id, { id, ...filter });
    return id;
  }

  async listFilters(): Promise<ExistingFilter[]> {
    const made = [...this.filters].map(([id, f]): ExistingFilter => {
      const action = toGmailFilterAction(f.actions, (name) => name);
      // The fake's user labels have their name as ID.
      const label = (l: string) => (["INBOX", "UNREAD", "STARRED", "IMPORTANT", "TRASH", "SPAM"].includes(l) ? { id: l } : { id: l, name: l });
      return { id, criteria: toGmailFilterCriteria(f.criteria), addLabels: (action.addLabelIds ?? []).map(label), removeLabels: (action.removeLabelIds ?? []).map(label), ...(action.forward ? { forward: action.forward } : {}) };
    });
    return [...made, ...this.existingFilters.values()].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  }

  async send(message: OutgoingMessage): Promise<{ id: string; threadId: string }> {
    buildMime(message); // the same checks the Gmail provider makes
    this.sent.push(message);
    const headers: Record<string, string> = {
      From: this.account,
      To: message.to.join(", "),
      Subject: message.subject,
      // Gmail gives every sent message a Message-ID.
      "Message-ID": `<sent-${this.nextId}@fake.example>`,
      ...message.headers,
    };
    if (message.inReplyTo) headers["In-Reply-To"] = message.inReplyTo;
    if (message.references?.length) headers.References = message.references.join(" ");
    const id = this.addMessage({ headers, labelIds: ["SENT"], threadId: message.threadId, text: message.text, ...(message.html !== undefined ? { html: message.html } : {}) });
    return { id, threadId: this.require(id).threadId };
  }

  async watch(labelNames: readonly string[]): Promise<{ historyId: string; expiration: number }> {
    if (!labelNames.length) throw new Error("Watch needs at least one label.");
    const system = new Set(["INBOX", "SENT", "UNREAD", "STARRED", "IMPORTANT", "TRASH", "SPAM"]);
    for (const name of labelNames) {
      if (!system.has(name.toUpperCase()) && !this.labelIds.has(name.toLowerCase())) {
        throw new Error(`Can't watch label ${JSON.stringify(name)}: it doesn't exist.`);
      }
    }
    return { historyId: this.historyId, expiration: Date.now() + 7 * 24 * 3600_000 };
  }

  private require(id: string): StoredMessage {
    const m = this.messages.get(id);
    if (!m) throw new GmailApiError(404, "messages.get", `no message ${id}`);
    return m;
  }
}

/** One quoted phrase and nothing else. */
const PHRASE = /^"[^"]+"$/;

function matches(message: StoredMessage, criteria: Criteria): boolean {
  const headers = headersFromList(message.headers);
  const contains = (value: string | undefined, needle: string) => (value ?? "").toLowerCase().includes((PHRASE.test(needle) ? needle.slice(1, -1) : needle).toLowerCase());
  if (criteria.from) {
    const from = parseAddress(firstHeader(headers, "From"))?.address ?? "";
    if (!criteria.from.some((f) => contains(from, f))) return false;
  }
  if (criteria.to && !criteria.to.some((t) => contains(firstHeader(headers, "To"), t))) return false;
  if (criteria.listId) {
    const listId = parseListId(firstHeader(headers, "List-Id")) ?? "";
    if (!criteria.listId.some((l) => listId.toLowerCase() === l.toLowerCase())) return false;
  }
  // As the live check showed for a word (#33); a longer value is taken to match anywhere in the header.
  if (criteria.header && !allHeaders(headers, criteria.header.name).some((v) => contains(v, criteria.header!.value.replace(/^<(.*)>$/, "$1")))) return false;
  if (criteria.subjectWords && !contains(firstHeader(headers, "Subject"), criteria.subjectWords)) return false;
  if (criteria.hasWords && !contains(`${message.snippet} ${message.text ?? ""}`, criteria.hasWords)) return false;
  return true;
}

/** A raw message's body, as far as a rewrite can read it. */
function bodyOf(raw: Uint8Array): { text?: string; html?: string } {
  try {
    return readMimeParts(raw);
  } catch {
    return {};
  }
}
