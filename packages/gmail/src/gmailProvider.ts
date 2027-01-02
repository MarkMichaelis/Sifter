import { randomBytes } from "node:crypto";
import { Actions, asciiCharset, charsetName, Criteria, toGmailFilterAction, toGmailFilterCriteria, toGmailSearchQuery, withTrash, type ExistingFilter, type GmailFilterCriteria } from "@sifter/core";
import { decodeHTML, decodeHTMLAttribute } from "entities";
import { DelegationRefusedError, type TokenSource } from "./delegatedTokens.js";
import {
  HistoryExpiredError,
  type ForwardingAddress,
  type MailboxChanges,
  type MailLink,
  type MailMessage,
  type MailProvider,
  type MessageHeader,
  type OutgoingMessage,
  type RawMessage,
  type SearchOptions,
} from "./mailProvider.js";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const MAX_ATTEMPTS = 3;
const BATCH_MODIFY_LIMIT = 1000;
const LIST_PAGE_LIMIT = 500;
const TRASH_CONCURRENCY = 10;
const REQUEST_TIMEOUT_MS = 30_000;
/** Gmail allows one user-defined label per filter. */
const MAX_FILTER_USER_LABELS = 1;

/** A Gmail API call failed. */
export class GmailApiError extends Error {
  constructor(
    readonly status: number,
    readonly operation: string,
    detail: string,
    /** Gmail refused for a rate limit (429, or a 403 whose reason is a rate, daily or quota limit): a later try may pass. */
    readonly rateLimited = false,
  ) {
    super(`Gmail ${operation} failed (${status})${detail ? `: ${detail}` : ""}.`);
    this.name = "GmailApiError";
  }
}

export interface GmailProviderOptions {
  account: string;
  tokens: TokenSource;
  /** Tokens for the one call that needs `gmail.settings.sharing`, adding a forwarding address; without it, none can be added. */
  sharingTokens?: TokenSource;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface Request {
  method?: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string | number | readonly string[] | undefined>;
  body?: unknown;
  /**
   * Whether a server error or network failure may be retried. False for
   * calls that may already have taken effect when they fail, such as send,
   * so the caller's own repeat-safe path decides instead.
   */
  retryUnsure?: boolean;
  /** The tokens to call with, when not the usual ones. */
  tokens?: TokenSource;
}

/**
 * MailProvider over the Gmail REST API, called with plain `fetch`. Every rule
 * passes through `core`'s schema and compilers here, so nothing reaches Gmail
 * that the schema can't express (no permanent deletion).
 */
export class GmailProvider implements MailProvider {
  readonly account: string;
  private readonly tokens: TokenSource;
  private readonly sharingTokens: TokenSource | undefined;
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private labels: Promise<Map<string, string>> | undefined;

  constructor(options: GmailProviderOptions) {
    this.account = options.account;
    this.tokens = options.tokens;
    this.sharingTokens = options.sharingTokens;
    this.fetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async listAddedMessages(startHistoryId: string): Promise<MailboxChanges> {
    const messageIds: string[] = [];
    const seen = new Set<string>();
    const archivedThreadIds = new Set<string>();
    let historyId: string | undefined;
    let pageToken: string | undefined;
    do {
      let page: HistoryPage;
      try {
        page = await this.call<HistoryPage>("history.list", {
          path: "/history",
          query: { startHistoryId, historyTypes: ["messageAdded", "labelRemoved"], maxResults: LIST_PAGE_LIMIT, pageToken },
        });
      } catch (error) {
        if (error instanceof GmailApiError && error.status === 404) throw new HistoryExpiredError(startHistoryId);
        throw error;
      }
      historyId ??= page.historyId;
      for (const record of page.history ?? []) {
        for (const added of record.messagesAdded ?? []) {
          const id = added.message?.id;
          if (id && !seen.has(id)) {
            seen.add(id);
            messageIds.push(id);
          }
        }
        // A message taken out of the inbox (archived or trashed): its thread may now be archived as a whole (decision 80).
        for (const removed of record.labelsRemoved ?? []) {
          const threadId = removed.message?.threadId;
          if (threadId && removed.labelIds?.includes("INBOX")) archivedThreadIds.add(threadId);
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    if (!historyId) throw new GmailApiError(200, "history.list", "the response had no historyId");
    return { messageIds, archivedThreadIds: [...archivedThreadIds], historyId };
  }

  async getMessage(id: string, options: { headers?: readonly string[]; body?: boolean } = {}): Promise<MailMessage> {
    const message = await this.call<GmailMessage>("messages.get", {
      path: `/messages/${encodeURIComponent(id)}`,
      query: options.body
        ? { format: "full" }
        : { format: "metadata", metadataHeaders: options.headers },
    });
    return toMailMessage(message, options.body ?? false);
  }

  async getThread(threadId: string, headers: readonly string[]): Promise<MailMessage[]> {
    const thread = await this.call<{ messages?: GmailMessage[] }>("threads.get", {
      path: `/threads/${encodeURIComponent(threadId)}`,
      query: { format: "metadata", metadataHeaders: headers },
    });
    return (thread.messages ?? []).map((m) => toMailMessage(m, false));
  }

  async search(criteria: Criteria, options: SearchOptions = {}): Promise<{ ids: string[]; estimatedTotal: number }> {
    const search = toGmailSearchQuery(Criteria.parse(criteria));
    const query = options.includeTrash ? withTrash(search) : search;
    const scopes = [
      ...(options.inboxOnly ? ["in:inbox"] : []),
      ...(options.outsideInbox ? ["-in:inbox"] : []),
      ...(options.rfcMessageId !== undefined ? [`rfc822msgid:${options.rfcMessageId}`] : []),
      ...(options.receivedSince !== undefined ? [`after:${Math.floor(options.receivedSince / 1000)}`] : []),
      ...(options.receivedBefore !== undefined ? [`before:${Math.ceil(options.receivedBefore / 1000)}`] : []),
    ];
    const q = scopes.length ? `(${query}) ${scopes.join(" ")}` : query;
    const max = options.max ?? 100;
    if (max <= 0) return { ids: [], estimatedTotal: 0 };
    const ids: string[] = [];
    let estimatedTotal = 0;
    let pageToken: string | undefined;
    do {
      const page = await this.call<{ messages?: { id: string }[]; nextPageToken?: string; resultSizeEstimate?: number }>(
        "messages.list",
        { path: "/messages", query: { q, maxResults: Math.min(max - ids.length, LIST_PAGE_LIMIT), pageToken, ...(options.includeSpamTrash || options.includeTrash ? { includeSpamTrash: "true" } : {}) } },
      );
      if (!ids.length) estimatedTotal = page.resultSizeEstimate ?? 0;
      ids.push(...(page.messages ?? []).map((m) => m.id));
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < max);
    return { ids: ids.slice(0, max), estimatedTotal: Math.max(estimatedTotal, ids.length) };
  }

  async applyActions(ids: readonly string[], actions: Actions): Promise<void> {
    if (!ids.length) return;
    const parsed = Actions.parse(actions);
    // Trash goes through the trash call, which Gmail treats as the user's own move to Trash.
    // A notification is Sifter's own action, never a Gmail change, and existing mail is never forwarded.
    const { trash, notify: _notify, notifyLink: _link, notifyDetails: _details, forwardTo: _forward, ...rest } = parsed;
    const hasOther = Object.values(rest).some((v) => v !== undefined && v !== false);
    if (hasOther) {
      const labelIds = await this.labelIdsFor(rest.addLabels ?? []);
      const change = toGmailFilterAction(rest as Actions, (name) => labelIds.get(name)!);
      for (let i = 0; i < ids.length; i += BATCH_MODIFY_LIMIT) {
        await this.call("messages.batchModify", {
          method: "POST",
          path: "/messages/batchModify",
          body: { ids: ids.slice(i, i + BATCH_MODIFY_LIMIT), ...change },
        });
      }
    }
    if (trash) await this.trash(ids);
  }

  async removeLabel(ids: readonly string[], name: string): Promise<void> {
    if (!ids.length) return;
    let label = (await this.loadLabels()).get(name.toLowerCase());
    if (label === undefined) {
      // Another instance may have made it since the labels were read.
      this.labels = undefined;
      label = (await this.loadLabels()).get(name.toLowerCase());
    }
    if (label === undefined) return;
    for (let i = 0; i < ids.length; i += BATCH_MODIFY_LIMIT) {
      await this.call("messages.batchModify", { method: "POST", path: "/messages/batchModify", body: { ids: ids.slice(i, i + BATCH_MODIFY_LIMIT), removeLabelIds: [label] } });
    }
  }

  async getRawMessage(id: string): Promise<RawMessage> {
    const message = await this.call<GmailMessage & { raw?: string }>("messages.get", { path: `/messages/${encodeURIComponent(id)}`, query: { format: "raw" } });
    return {
      id: message.id,
      threadId: message.threadId,
      labelIds: message.labelIds ?? [],
      internalDate: Number(message.internalDate ?? 0),
      raw: Buffer.from(message.raw ?? "", "base64url"),
    };
  }

  async insertMessage(raw: Uint8Array, labelIds: readonly string[]): Promise<{ id: string; threadId: string }> {
    return this.call<{ id: string; threadId: string }>("messages.insert", {
      method: "POST",
      path: "/messages",
      query: { internalDateSource: "dateHeader" },
      body: { raw: Buffer.from(raw).toString("base64url"), labelIds },
      // One that failed on the server may still have gone in.
      retryUnsure: false,
    });
  }

  async restore(id: string): Promise<boolean> {
    try {
      await this.call("messages.untrash", { method: "POST", path: `/messages/${encodeURIComponent(id)}/untrash` });
      await this.call("messages.modify", { method: "POST", path: `/messages/${encodeURIComponent(id)}/modify`, body: { addLabelIds: ["INBOX"] } });
      return true;
    } catch (error) {
      if (error instanceof GmailApiError && error.status === 404) return false;
      throw error;
    }
  }

  async showInInbox(ids: readonly string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += BATCH_MODIFY_LIMIT) {
      await this.call("messages.batchModify", {
        method: "POST",
        path: "/messages/batchModify",
        body: { ids: ids.slice(i, i + BATCH_MODIFY_LIMIT), addLabelIds: ["INBOX", "UNREAD"] },
      });
    }
  }

  async trash(ids: readonly string[]): Promise<void> {
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (next < ids.length && !failed) {
        const id = ids[next++]!;
        try {
          await this.call("messages.trash", { method: "POST", path: `/messages/${encodeURIComponent(id)}/trash` });
        } catch (error) {
          // Already deleted for good: nothing left to trash.
          if (!(error instanceof GmailApiError && error.status === 404)) {
            failed = true;
            throw error;
          }
        }
      }
    };
    // Stop every worker at the first failure, and return only once they have all stopped.
    const results = await Promise.allSettled(Array.from({ length: Math.min(TRASH_CONCURRENCY, ids.length) }, worker));
    const failure = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failure) throw failure.reason;
  }

  async createFilter(criteria: Criteria, actions: Actions): Promise<{ id: string; existed: boolean }> {
    const parsedCriteria = Criteria.parse(criteria);
    const parsedActions = Actions.parse(actions);
    assertFilterLabels(parsedActions);
    const labelIds = await this.labelIdsFor(parsedActions.addLabels ?? []);
    const body = {
      criteria: toGmailFilterCriteria(parsedCriteria),
      action: toGmailFilterAction(parsedActions, (name) => labelIds.get(name)!),
    };
    try {
      const filter = await this.call<{ id: string }>("filters.create", { method: "POST", path: "/settings/filters", body });
      return { id: filter.id, existed: false };
    } catch (error) {
      // An earlier attempt created it (its response was lost): use that filter.
      if (!(error instanceof GmailApiError && error.status === 400 && /already exists/i.test(error.message))) throw error;
      const existing = await this.call<{ filter?: { id: string; criteria?: unknown; action?: unknown }[] }>(
        "filters.list",
        { path: "/settings/filters" },
      );
      const match = (existing.filter ?? []).find(
        (f) => sameJson(f.criteria, body.criteria) && sameJson(f.action, body.action),
      );
      if (!match) throw error;
      return { id: match.id, existed: true };
    }
  }

  async listFilters(): Promise<ExistingFilter[]> {
    const [listed, labels] = await Promise.all([
      this.call<{ filter?: { id: string; criteria?: GmailFilterCriteria; action?: { addLabelIds?: string[]; removeLabelIds?: string[]; forward?: string } }[] }>(
        "filters.list",
        { path: "/settings/filters" },
      ),
      this.call<{ labels?: { id: string; name: string; type?: string }[] }>("labels.list", { path: "/labels" }),
    ]);
    // A user label that exists gets its name; system labels and deleted ones keep only their ID.
    const names = new Map((labels.labels ?? []).filter((l) => l.type === "user").map((l) => [l.id, l.name]));
    return (listed.filter ?? []).map((f) => ({
      id: f.id,
      criteria: f.criteria ?? {},
      addLabels: (f.action?.addLabelIds ?? []).map((id) => withName(id, names)),
      removeLabels: (f.action?.removeLabelIds ?? []).map((id) => withName(id, names)),
      ...(f.action?.forward ? { forward: f.action.forward } : {}),
    }));
  }

  async listForwardingAddresses(): Promise<ForwardingAddress[]> {
    const listed = await this.call<{ forwardingAddresses?: { forwardingEmail: string; verificationStatus?: string }[] }>(
      "forwardingAddresses.list",
      { path: "/settings/forwardingAddresses" },
    );
    return (listed.forwardingAddresses ?? []).map((f) => ({ address: f.forwardingEmail.toLowerCase(), accepted: f.verificationStatus === "accepted" }));
  }

  async listSendAsAddresses(): Promise<string[]> {
    const listed = await this.call<{ sendAs?: { sendAsEmail: string; isPrimary?: boolean; verificationStatus?: string }[] }>("sendAs.list", { path: "/settings/sendAs" });
    // Gmail gives the primary address no verification status.
    return (listed.sendAs ?? []).filter((s) => s.isPrimary || s.verificationStatus === "accepted").map((s) => s.sendAsEmail.toLowerCase());
  }

  async canAddForwardingAddress(): Promise<boolean> {
    if (!this.sharingTokens) return false;
    try {
      await this.sharingTokens.getToken(this.account);
      return true;
    } catch (error) {
      if (error instanceof DelegationRefusedError) return false;
      throw error;
    }
  }

  async addForwardingAddress(address: string): Promise<ForwardingAddress> {
    if (!this.sharingTokens) throw new Error("Sifter isn't set up to add forwarding addresses.");
    // The schema's own check: one plain address, in lower case.
    const forwardingEmail = Actions.parse({ forwardTo: address }).forwardTo!;
    const listed = async () => (await this.listForwardingAddresses()).find((f) => f.address === forwardingEmail);
    const existing = await listed();
    if (existing) return existing;
    try {
      const added = await this.call<{ verificationStatus?: string }>("forwardingAddresses.create", {
        method: "POST",
        path: "/settings/forwardingAddresses",
        body: { forwardingEmail },
        tokens: this.sharingTokens,
        // It may have emailed the address before it failed; the list says whether it did.
        retryUnsure: false,
      });
      return { address: forwardingEmail, accepted: added.verificationStatus === "accepted" };
    } catch (error) {
      const found = await listed().catch(() => undefined);
      if (found) return found;
      throw error;
    }
  }

  async deleteFilter(id: string): Promise<void> {
    try {
      await this.call("filters.delete", { method: "DELETE", path: `/settings/filters/${encodeURIComponent(id)}` });
    } catch (error) {
      if (!(error instanceof GmailApiError && error.status === 404)) throw error;
    }
  }

  async send(message: OutgoingMessage): Promise<{ id: string; threadId: string }> {
    // Named, because Gmail would otherwise send from the mailbox's default send-as address, which can be another one.
    const raw = Buffer.from(`From: ${this.account}\r\n${buildMime(message)}`, "utf8").toString("base64url");
    return this.call<{ id: string; threadId: string }>("messages.send", {
      method: "POST",
      path: "/messages/send",
      body: message.threadId ? { raw, threadId: message.threadId } : { raw },
      // A send that failed on the server may still have gone out.
      retryUnsure: false,
    });
  }

  async watch(labelNames: readonly string[], topicName: string): Promise<{ historyId: string; expiration: number }> {
    if (!labelNames.length) throw new Error("Watch needs at least one label.");
    const known = await this.loadLabels();
    const labelIds = new Map<string, string>();
    for (const name of labelNames) {
      const id = known.get(name.toLowerCase());
      if (!id) throw new Error(`Can't watch label ${JSON.stringify(name)}: it doesn't exist.`);
      labelIds.set(name, id);
    }
    const result = await this.call<{ historyId: string; expiration: string }>("watch", {
      method: "POST",
      path: "/watch",
      body: { topicName, labelIds: labelNames.map((n) => labelIds.get(n)!), labelFilterBehavior: "INCLUDE" },
    });
    return { historyId: String(result.historyId), expiration: Number(result.expiration) };
  }

  /** Resolves label names to IDs, creating user labels that don't exist yet. */
  private async labelIdsFor(names: readonly string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (!names.length) return result;
    let known = await this.loadLabels();
    for (const name of names) {
      let id = known.get(name.toLowerCase());
      if (!id) {
        try {
          const created = await this.call<{ id: string }>("labels.create", {
            method: "POST",
            path: "/labels",
            body: { name, labelListVisibility: "labelShow", messageListVisibility: "show" },
          });
          id = created.id;
          known.set(name.toLowerCase(), id);
        } catch (error) {
          // Another instance created it first: read the labels again.
          if (!(error instanceof GmailApiError && error.status === 409)) throw error;
          this.labels = undefined;
          known = await this.loadLabels();
          id = known.get(name.toLowerCase());
          if (!id) throw error;
        }
      }
      result.set(name, id);
    }
    return result;
  }

  private loadLabels(): Promise<Map<string, string>> {
    if (this.labels) return this.labels;
    const pending = this.call<{ labels?: { id: string; name: string }[] }>("labels.list", { path: "/labels" }).then(
      (res) => new Map((res.labels ?? []).map((l) => [l.name.toLowerCase(), l.id])),
    );
    this.labels = pending;
    pending.catch(() => {
      if (this.labels === pending) this.labels = undefined;
    });
    return pending;
  }

  private async call<T = unknown>(operation: string, request: Request): Promise<T> {
    const url = new URL(`${BASE}${request.path}`);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, v);
      else url.searchParams.set(key, String(value));
    }
    const retryUnsure = request.retryUnsure ?? true;
    const tokens = request.tokens ?? this.tokens;
    let refreshedToken = false;
    for (let attempt = 1; ; attempt++) {
      const token = await tokens.getToken(this.account);
      let res: Response;
      try {
        res = await this.fetch(url, {
          method: request.method ?? "GET",
          headers: {
            authorization: `Bearer ${token}`,
            ...(request.body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        // A network failure or timeout: the request may or may not have arrived.
        if (retryUnsure && attempt < MAX_ATTEMPTS) {
          await this.sleep(backoff(attempt));
          continue;
        }
        throw error;
      }
      if (res.ok) {
        const text = await res.text();
        return (text ? JSON.parse(text) : {}) as T;
      }
      const body = await res.text().catch(() => "");
      if (res.status === 401 && !refreshedToken) {
        refreshedToken = true;
        tokens.invalidate(this.account);
        attempt--;
        continue;
      }
      // 429 and a 403 rate limit mean Gmail did nothing; a 5xx may have done something.
      const rateLimited = isRateLimit(res.status, body);
      const retryable = rateLimited || (res.status >= 500 && retryUnsure);
      if (retryable && attempt < MAX_ATTEMPTS) {
        await this.sleep(backoff(attempt));
        continue;
      }
      throw new GmailApiError(res.status, operation, errorDetail(body), rateLimited);
    }
  }
}

function backoff(attempt: number): number {
  return 1000 * 2 ** (attempt - 1);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Normalises a filter for comparison: key order, label order and false or absent flags don't matter. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined && v !== false && !(Array.isArray(v) && v.length === 0))
        .sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

/** Gmail allows one user-defined label per filter; refuse more before any call. */
function withName(id: string, names: Map<string, string>): { id: string; name?: string } {
  const name = names.get(id);
  return name === undefined ? { id } : { id, name };
}

export function assertFilterLabels(actions: Actions): void {
  if ((actions.addLabels?.length ?? 0) > MAX_FILTER_USER_LABELS) {
    throw new Error("A Gmail filter can add only one label; make one filter per label.");
  }
}

interface HistoryPage {
  history?: {
    messagesAdded?: { message?: { id?: string } }[];
    labelsRemoved?: { message?: { id?: string; threadId?: string }; labelIds?: string[] }[];
  }[];
  historyId?: string;
  nextPageToken?: string;
}

interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: MessageHeader[];
  body?: { data?: string; size?: number };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

function toMailMessage(message: GmailMessage, withBody: boolean): MailMessage {
  const result: MailMessage = {
    id: message.id,
    threadId: message.threadId,
    labelIds: message.labelIds ?? [],
    headers: (message.payload?.headers ?? []).map((h) => ({ name: h.name, value: h.value })),
    snippet: message.snippet ?? "",
    internalDate: Number(message.internalDate ?? 0),
  };
  if (withBody) {
    result.text = bodyText(message.payload);
    const plain = findParts(message.payload, "text/plain");
    const markup = findParts(message.payload, "text/html");
    result.htmlParts = markup.map(decode);
    result.texts = [...plain.map(decode), ...result.htmlParts.flatMap(htmlTexts)];
    if ([...plain, ...markup].some((part) => !asciiCharset(partCharset(part)))) result.unreadable = true;
    const html = findPart(message.payload, "text/html");
    result.links = html ? linksIn(decode(html)) : [];
  }
  return result;
}

/** Read no more of an HTML body than this, and keep no more links, so a huge email can't slow Sifter. */
const MAX_LINK_HTML = 500_000;
const MAX_LINKS = 200;
const MAX_TAG = 4000;
/** One attribute of a tag: a name, then a quoted or bare value. A match starts only where a name does, so a long name is read once. */
const ATTRIBUTE = /(?<![^\s"'>\/=])([^\s"'>\/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/** A link's opening tag, and its closing tag (not </abbr> or </address>). */
const LINK_OPEN = /<a(?=[\s>\/])/gi;
const LINK_CLOSE = /<\/a(?=[\s>])/gi;
/** No more of a link's inner HTML is read for its text than this: link text is short. */
const MAX_LINK_INNER = 1000;

/**
 * The links in an HTML body: each `<a>` tag's href (character references
 * decoded) and the text up to its `</a>`. It scans forward tag by tag, and
 * each step reads a bounded piece, so its time grows with the body's length.
 */
export function linksIn(html: string): MailLink[] {
  const body = html.slice(0, MAX_LINK_HTML).replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const links: MailLink[] = [];
  const open = new RegExp(LINK_OPEN.source, "gi");
  const close = new RegExp(LINK_CLOSE.source, "gi");
  let at = 0;
  while (links.length < MAX_LINKS) {
    open.lastIndex = at;
    const start = open.exec(body)?.index;
    if (start === undefined) break;
    const end = tagEnd(body, start);
    if (end < 0) break;
    at = end + 1;
    const tag = body.slice(start + 2, end);
    // A real link tag is short; a huge one is skipped rather than parsed.
    if (tag.length > MAX_TAG) continue;
    let href: string | undefined;
    for (const m of tag.matchAll(ATTRIBUTE)) {
      if (m[1]!.toLowerCase() === "href") {
        href = m[2] ?? m[3] ?? m[4];
        break;
      }
    }
    // A tag without an address is skipped on its own, so an unclosed one can't hide the link after it.
    if (href === undefined) continue;
    // The link ends at its </a>, or where the next link starts if that comes first, as in a browser.
    close.lastIndex = end;
    open.lastIndex = end;
    const stop = Math.min(close.exec(body)?.index ?? body.length, open.exec(body)?.index ?? body.length);
    at = stop;
    const inner = body.slice(end + 1, Math.min(stop, end + 1 + MAX_LINK_INNER));
    links.push({ url: decodeEntities(href, { attribute: true }).trim(), text: htmlToText(inner).replace(/\s+/g, " ").trim() });
  }
  return links;
}

/**
 * Where the tag that starts at `start` ends (its ">"), skipping quoted values;
 * -1 when it never does. Scans of one text, from left to right, can share
 * `seen`: it marks each "<" and quote that a scan passed outside a quoted
 * value. A later scan only meets a mark of one that failed, and then fails the
 * same way, so many unclosed tags don't each read on to the end.
 */
function tagEnd(html: string, start: number, seen?: Uint8Array): number {
  const mark = /[<>"']/g;
  mark.lastIndex = start;
  for (let m = mark.exec(html); m && !seen?.[m.index]; m = mark.exec(html)) {
    if (m[0] === ">") return m.index;
    if (seen) seen[m.index] = 1;
    if (m[0] === "<") continue;
    const closing = html.indexOf(m[0], m.index + 1);
    if (closing < 0) break;
    mark.lastIndex = closing + 1;
  }
  return -1;
}

/** The first text/plain part, or the first text/html part converted to text. */
function bodyText(payload: GmailPart | undefined): string {
  const plain = findPart(payload, "text/plain");
  if (plain?.body?.data) return decode(plain);
  const html = findPart(payload, "text/html");
  return html?.body?.data ? htmlToText(decode(html)) : "";
}

function findParts(part: GmailPart | undefined, mimeType: string): GmailPart[] {
  if (!part) return [];
  const own = part.mimeType?.toLowerCase() === mimeType && part.body?.data ? [part] : [];
  return [...own, ...(part.parts ?? []).flatMap((child) => findParts(child, mimeType))];
}

/**
 * The first part of a type that is the message's own body: never one inside
 * an attached message, nor a file attachment, which are someone else's text.
 */
function findPart(part: GmailPart | undefined, mimeType: string): GmailPart | undefined {
  if (!part) return undefined;
  if (part.mimeType?.toLowerCase() === "message/rfc822" || part.filename) return undefined;
  if (part.mimeType?.toLowerCase() === mimeType && part.body?.data) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) return found;
  }
  return undefined;
}

/** Decodes a part's body in the charset its Content-Type declares (UTF-8 when none or unknown). */
function decode(part: GmailPart): string {
  const bytes = Buffer.from(part.body?.data ?? "", "base64url");
  return new TextDecoder(charsetName(partCharset(part)) ?? "utf-8").decode(bytes);
}

/** One parameter of a header value: its name, then a quoted or bare value. */
const PARAMETER = /;\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/g;

/**
 * The charset a part's Content-Type declares, UTF-8 when none, and "" when it
 * declares several or one in pieces (`charset*0=`), which mail clients read
 * differently. The form `charset*=` names a charset and language before the value.
 */
function partCharset(part: GmailPart): string {
  const contentType = part.headers?.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
  const declared = [...contentType.matchAll(PARAMETER)].filter((m) => /^charset(\*|$)/i.test(m[1]!));
  if (!declared.length) return "utf-8";
  const [, name, quoted, bare] = declared[0]!;
  if (declared.length > 1 || /\d/.test(name!)) return "";
  const value = quoted ?? bare!;
  return (name!.endsWith("*") ? value.split("'").at(-1)! : value.replace(/'/g, "").trim()) || "utf-8";
}

/** The texts a mail client may make of an HTML body: as shown, and with a break at every tag and each image's text in its place. */
export function htmlTexts(html: string): string[] {
  return [htmlToText(html), htmlToText(html, { everyTagBreaks: true })];
}

/** The alt text of an image's tag on a line of its own, still as HTML text. */
function imageText(tag: string): string {
  const alt = [...tag.matchAll(ATTRIBUTE)].find((m) => m[1]!.toLowerCase() === "alt");
  return `\n${(alt?.[2] ?? alt?.[3] ?? alt?.[4] ?? "").replace(/</g, "&lt;")}\n`;
}

/** The start of an image's tag. */
const IMAGE_TAG = /<img\b/gi;
/** The start of a line break's tag, of a block's opening or closing tag, and of any tag ("<" and a letter, "/", "!" or "?", as in a browser). */
const BREAK_TAG = /<br\b/gi;
const BLOCK_TAG = /<\/?(?:p|div|li|tr|td|th|h[1-6]|blockquote|table|section|article|header|footer|pre|ul|ol|dl|dt|dd|hr)\b/gi;
const ANY_TAG = /<[a-z\/!?]/gi;

/**
 * Converts an HTML body to plain text, keeping line breaks at block ends. The
 * sender writes the HTML, so each step must take time in proportion to its
 * length, also when tags, quotes or elements are never closed.
 */
export function htmlToText(html: string, options: { everyTagBreaks?: boolean } = {}): string {
  // Raw-text elements first: a "<!--" inside one starts no comment.
  let text = withoutRawText(html).replace(/<!--(?:-?>|[\s\S]*?(?:--!?>|$))/g, "");
  if (options.everyTagBreaks) text = replaceTags(text, IMAGE_TAG, imageText);
  text = replaceTags(text, BREAK_TAG, "\n");
  text = replaceTags(text, BLOCK_TAG, "\n");
  text = replaceTags(text, ANY_TAG, options.everyTagBreaks ? "\n" : "");
  return decodeEntities(text)
    .replace(INVISIBLE, "")
    // A match starts only where a run of spaces does, so a long run is read once.
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Drops each script and style element with its content; one that is never closed stays. */
function withoutRawText(html: string): string {
  const open = /<(script|style)\b/gi;
  const unclosed = new Set<string>();
  const kept: string[] = [];
  let from = 0;
  for (let start = open.exec(html); start; start = open.exec(html)) {
    const name = start[1]!.toLowerCase();
    // Nothing closes this name further on, so don't search the rest again.
    if (unclosed.has(name)) continue;
    const tagEnds = html.indexOf(">", open.lastIndex);
    if (tagEnds < 0) break;
    const close = name === "script" ? /<\/script\s*>/gi : /<\/style\s*>/gi;
    close.lastIndex = tagEnds + 1;
    if (!close.exec(html)) {
      unclosed.add(name);
      continue;
    }
    kept.push(html.slice(from, start.index));
    from = open.lastIndex = close.lastIndex;
  }
  return kept.join("") + html.slice(from);
}

/** Replaces each whole tag whose start matches `opening`; one that never ends stays as written. */
function replaceTags(html: string, opening: RegExp, replacement: string | ((tag: string) => string)): string {
  const open = new RegExp(opening.source, opening.flags);
  const seen = new Uint8Array(html.length);
  const kept: string[] = [];
  let from = 0;
  for (let start = open.exec(html); start; start = open.exec(html)) {
    const end = tagEnd(html, start.index, seen);
    if (end < 0) continue;
    kept.push(html.slice(from, start.index), typeof replacement === "string" ? replacement : replacement(html.slice(start.index, end + 1)));
    from = open.lastIndex = end + 1;
  }
  return kept.join("") + html.slice(from);
}

/** Zero-width, soft-hyphen and similar characters a client renders as nothing. */
export const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff]/g;

/** Common references read in any case and without their ";", and invisible ones read as nothing. Every other standard one is read as a browser does. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  shy: "",
  zwj: "",
  zwnj: "",
  lrm: "",
  rlm: "",
  hellip: "\u2026",
  excl: "!",
  period: ".",
  quest: "?",
  semi: ";",
  colon: ":",
  comma: ",",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
};

/** Decodes character references (decimal, hex and the standard named ones) in one pass, so none is decoded twice. */
export function decodeEntities(text: string, options: { attribute?: boolean } = {}): string {
  if (!options.attribute) return text.replace(/&#(\d+);?|&#x([0-9a-f]+);?|&([a-z][a-z0-9]*;|[a-z]+)/gi, entityDecoder(decodeHTML));
  // In an attribute, as in a browser, a named reference without ";" before "=" or a letter or digit stays as written.
  return text.replace(/&#(\d+);?|&#x([0-9a-f]+);?|&([a-z][a-z0-9]*;|[a-z]+(?![=a-z0-9]))/gi, entityDecoder(decodeHTMLAttribute));
}

/** Decodes one matched character reference, with `standard` for a name that isn't in Sifter's own short list. */
function entityDecoder(standard: (entity: string) => string) {
  return (entity: string, dec?: string, hex?: string, name?: string): string => {
    if (dec !== undefined) return codePoint(Number(dec));
    if (hex !== undefined) return codePoint(parseInt(hex, 16));
    return NAMED_ENTITIES[name!.replace(";", "").toLowerCase()] ?? standard(entity);
  };
}

function codePoint(n: number): string {
  return Number.isSafeInteger(n) && n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : "\ufffd";
}

const HEADER_NAME = /^X-[A-Za-z0-9-]+$/;

/** Builds an RFC 2822 message, refusing anything that could inject a header. */
export function buildMime(message: OutgoingMessage): string {
  const singleLine = (label: string, value: string): string => {
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`The ${label} header can't contain a line break or control character.`);
    return value;
  };
  const address = (value: string): string => {
    singleLine("To", value);
    if (!/^[^\s@,;<>()"]+@[^\s@,;<>()"]+$/.test(value)) throw new Error(`Recipient ${JSON.stringify(value)} isn't a single address.`);
    return value;
  };
  if (!message.to.length) throw new Error("A message needs a recipient.");
  const lines = [
    `To: ${message.to.map(address).join(", ")}`,
    `Subject: ${encodeHeader(singleLine("Subject", message.subject))}`,
  ];
  if (message.inReplyTo) lines.push(`In-Reply-To: ${singleLine("In-Reply-To", message.inReplyTo)}`);
  if (message.references?.length) {
    lines.push(`References: ${message.references.map((r) => singleLine("References", r)).join(" ")}`);
  }
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    if (!HEADER_NAME.test(name)) throw new Error(`Extra header ${JSON.stringify(name)} must be an X- header name.`);
    lines.push(`${name}: ${encodeHeader(singleLine(name, value))}`);
  }
  const encode = (text: string) =>
    Buffer.from(text.replace(/\r?\n/g, "\r\n"), "utf8")
      .toString("base64")
      .replace(/.{76}/g, "$&\r\n");
  lines.push("MIME-Version: 1.0");
  if (message.html === undefined) {
    lines.push('Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64");
    return `${lines.join("\r\n")}\r\n\r\n${encode(message.text)}`;
  }
  // Base64 bodies hold no "-", so a boundary of "=_" and hex can't occur in them.
  const boundary = `=_sifter_${randomBytes(12).toString("hex")}`;
  lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  const part = (type: string, text: string) =>
    `--${boundary}\r\nContent-Type: ${type}; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encode(text)}\r\n`;
  return `${lines.join("\r\n")}\r\n\r\n${part("text/plain", message.text)}${part("text/html", message.html)}--${boundary}--\r\n`;
}

function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/**
 * Gmail's 403 reasons that mean a limit that clears with time; anything else in a 403 (permissions, storage) lasts.
 * Compared exactly, case included: a looser match took `storageQuotaExceeded`, which lasts, for a limit.
 */
const LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded", "RATE_LIMIT_EXCEEDED"]);

/** Whether a Google API (Gmail, Drive, Sheets) refused a request for a limit that clears with time, so that it did nothing and a later try may pass. */
export function isRateLimit(status: number, body: string): boolean {
  return status === 429 || (status === 403 && isLimitReason(body));
}

/** True when a 403 body names a limit as one of its reasons, read whole (the legacy errors list or an ErrorInfo detail), never from its message. */
function isLimitReason(text: string): boolean {
  try {
    const error = (JSON.parse(text) as { error?: { errors?: unknown; details?: unknown } }).error;
    const entries = [error?.errors, error?.details].flatMap((list) => (Array.isArray(list) ? list : []));
    return entries.some((entry) => typeof entry === "object" && entry !== null && LIMIT_REASONS.has(String((entry as { reason?: unknown }).reason)));
  } catch {
    return false;
  }
}

function errorDetail(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: { message?: string } };
    return body.error?.message?.slice(0, 200) ?? "";
  } catch {
    return "";
  }
}
