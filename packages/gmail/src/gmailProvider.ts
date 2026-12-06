import { Actions, Criteria, toGmailFilterAction, toGmailFilterCriteria, toGmailSearchQuery } from "@sifter/core";
import type { TokenSource } from "./delegatedTokens.js";
import {
  HistoryExpiredError,
  type MailMessage,
  type MailProvider,
  type MessageHeader,
  type OutgoingMessage,
} from "./mailProvider.js";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const MAX_ATTEMPTS = 3;
const BATCH_MODIFY_LIMIT = 1000;
const LIST_PAGE_LIMIT = 500;

/** A Gmail API call failed. */
export class GmailApiError extends Error {
  constructor(
    readonly status: number,
    readonly operation: string,
    detail: string,
  ) {
    super(`Gmail ${operation} failed (${status})${detail ? `: ${detail}` : ""}.`);
    this.name = "GmailApiError";
  }
}

export interface GmailProviderOptions {
  account: string;
  tokens: TokenSource;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface Request {
  method?: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string | number | readonly string[] | undefined>;
  body?: unknown;
}

/**
 * MailProvider over the Gmail REST API, called with plain `fetch`. Every rule
 * passes through `core`'s schema and compilers here, so nothing reaches Gmail
 * that the schema can't express (no forwarding, no permanent deletion).
 */
export class GmailProvider implements MailProvider {
  readonly account: string;
  private readonly tokens: TokenSource;
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private labels: Promise<Map<string, string>> | undefined;

  constructor(options: GmailProviderOptions) {
    this.account = options.account;
    this.tokens = options.tokens;
    this.fetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async listAddedMessages(startHistoryId: string): Promise<{ messageIds: string[]; historyId: string }> {
    const messageIds: string[] = [];
    const seen = new Set<string>();
    let historyId: string | undefined;
    let pageToken: string | undefined;
    do {
      let page: HistoryPage;
      try {
        page = await this.call<HistoryPage>("history.list", {
          path: "/history",
          query: { startHistoryId, historyTypes: "messageAdded", maxResults: LIST_PAGE_LIMIT, pageToken },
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
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    if (!historyId) throw new GmailApiError(200, "history.list", "the response had no historyId");
    return { messageIds, historyId };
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

  async search(criteria: Criteria, options: { max?: number } = {}): Promise<{ ids: string[]; estimatedTotal: number }> {
    const q = toGmailSearchQuery(Criteria.parse(criteria));
    const max = options.max ?? 100;
    const ids: string[] = [];
    let estimatedTotal = 0;
    let pageToken: string | undefined;
    do {
      const page = await this.call<{ messages?: { id: string }[]; nextPageToken?: string; resultSizeEstimate?: number }>(
        "messages.list",
        { path: "/messages", query: { q, maxResults: Math.min(max - ids.length, LIST_PAGE_LIMIT), pageToken } },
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
    const { trash, ...rest } = parsed;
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

  async trash(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      await this.call("messages.trash", { method: "POST", path: `/messages/${encodeURIComponent(id)}/trash` });
    }
  }

  async createFilter(criteria: Criteria, actions: Actions): Promise<string> {
    const parsedCriteria = Criteria.parse(criteria);
    const parsedActions = Actions.parse(actions);
    const labelIds = await this.labelIdsFor(parsedActions.addLabels ?? []);
    const filter = await this.call<{ id: string }>("filters.create", {
      method: "POST",
      path: "/settings/filters",
      body: {
        criteria: toGmailFilterCriteria(parsedCriteria),
        action: toGmailFilterAction(parsedActions, (name) => labelIds.get(name)!),
      },
    });
    return filter.id;
  }

  async deleteFilter(id: string): Promise<void> {
    try {
      await this.call("filters.delete", { method: "DELETE", path: `/settings/filters/${encodeURIComponent(id)}` });
    } catch (error) {
      if (!(error instanceof GmailApiError && error.status === 404)) throw error;
    }
  }

  async send(message: OutgoingMessage): Promise<{ id: string; threadId: string }> {
    const raw = Buffer.from(buildMime(message), "utf8").toString("base64url");
    return this.call<{ id: string; threadId: string }>("messages.send", {
      method: "POST",
      path: "/messages/send",
      body: message.threadId ? { raw, threadId: message.threadId } : { raw },
    });
  }

  async watch(labelNames: readonly string[], topicName: string): Promise<{ historyId: string; expiration: number }> {
    const labelIds = await this.labelIdsFor(labelNames);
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
    this.labels ??= this.call<{ labels?: { id: string; name: string }[] }>("labels.list", { path: "/labels" }).then(
      (res) => new Map((res.labels ?? []).map((l) => [l.name.toLowerCase(), l.id])),
    );
    this.labels.catch(() => (this.labels = undefined));
    return this.labels;
  }

  private async call<T = unknown>(operation: string, request: Request): Promise<T> {
    const url = new URL(`${BASE}${request.path}`);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, v);
      else url.searchParams.set(key, String(value));
    }
    let refreshedToken = false;
    for (let attempt = 1; ; attempt++) {
      const token = await this.tokens.getToken(this.account);
      const res = await this.fetch(url, {
        method: request.method ?? "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
      });
      if (res.ok) {
        const text = await res.text();
        return (text ? JSON.parse(text) : {}) as T;
      }
      if (res.status === 401 && !refreshedToken) {
        refreshedToken = true;
        this.tokens.invalidate(this.account);
        continue;
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < MAX_ATTEMPTS) {
        await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      throw new GmailApiError(res.status, operation, await errorDetail(res));
    }
  }
}

interface HistoryPage {
  history?: { messagesAdded?: { message?: { id?: string } }[] }[];
  historyId?: string;
  nextPageToken?: string;
}

interface GmailPart {
  mimeType?: string;
  headers?: MessageHeader[];
  body?: { data?: string };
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
  if (withBody) result.text = bodyText(message.payload);
  return result;
}

/** The first text/plain part, or the first text/html part converted to text. */
function bodyText(payload: GmailPart | undefined): string {
  const plain = findPart(payload, "text/plain");
  if (plain?.body?.data) return decode(plain.body.data);
  const html = findPart(payload, "text/html");
  return html?.body?.data ? htmlToText(decode(html.body.data)) : "";
}

function findPart(part: GmailPart | undefined, mimeType: string): GmailPart | undefined {
  if (!part) return undefined;
  if (part.mimeType?.toLowerCase() === mimeType && part.body?.data) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) return found;
  }
  return undefined;
}

function decode(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const HEADER_NAME = /^X-[A-Za-z0-9-]+$/;

/** Builds an RFC 2822 message, refusing anything that could inject a header. */
export function buildMime(message: OutgoingMessage): string {
  const singleLine = (label: string, value: string): string => {
    if (/[\r\n]/.test(value)) throw new Error(`The ${label} header can't contain a line break.`);
    return value;
  };
  const lines = [
    `To: ${message.to.map((a) => singleLine("To", a)).join(", ")}`,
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
  lines.push("MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64");
  const body = Buffer.from(message.text.replace(/\r?\n/g, "\r\n"), "utf8")
    .toString("base64")
    .replace(/.{76}/g, "$&\r\n");
  return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    return body.error?.message?.slice(0, 200) ?? "";
  } catch {
    return "";
  }
}
