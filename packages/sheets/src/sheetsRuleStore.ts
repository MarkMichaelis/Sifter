import { z } from "zod";
import { Actions, canonicalDefinition, GroupActions, Criteria, Enforcement, GroupMember, RewriteDefinition } from "@sifter/core";
import { isPersonalRewrite, NOTIFICATION_TAKEN, type LogEntry, type RuleStore, type StatusRow, type StoredGroup, type StoredRewrite, type StoredRule, type UnmanagedFilter } from "@sifter/app";
import { isRateLimit, type TokenSource } from "@sifter/gmail";

const BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;
/** The most characters a Google Sheets cell holds. */
const MAX_CELL_CHARS = 50_000;
/** The longest wait for a rate limit: Sheets' quotas are per minute. */
const MAX_RATE_LIMIT_WAIT_MS = 30_000;

/**
 * The OAuth scope the rule spreadsheet needs, authorized for domain-wide
 * delegation: per-file Drive access, which covers spreadsheets Sifter itself
 * created and nothing else in the account's Drive.
 */
export const SHEETS_SCOPE = "https://www.googleapis.com/auth/drive.file";

/** The spreadsheet's tabs and their header rows. Column A is each row's key. */
export const SHEET_TABS = {
  Rules: ["ID", "Name", "Enforcement", "Group", "Criteria", "Actions", "Filter IDs", "Adopted filter IDs", "Change ID"],
  Groups: ["Name", "Actions", "Members", "Filter IDs", "Adopted filter IDs", "Stale filter IDs"],
  Log: ["Change ID", "Action", "Time", "Rule ID", "Name", "Group", "Criteria", "Actions", "Filter IDs"],
  Unmanaged: ["Filter ID", "Reason", "Filter"],
  Rewrites: ["ID", "Name", "Rewriter", "Sender domains", "Change ID"],
  Rewriters: ["ID", "Definition"],
  Status: ["ID", "Received (UTC)", "From", "What", "Rule", "Status", "Email"],
} as const;
type Tab = keyof typeof SHEET_TABS;
/**
 * Tabs added after spreadsheets were first created. One missing from an older
 * spreadsheet is added, with its header row, when first used. The first tabs
 * are never re-added: a missing Rules tab is an error, not an empty list.
 */
const ADDED_LATER: ReadonlySet<Tab> = new Set<Tab>(["Unmanaged", "Rewrites", "Rewriters", "Status"]);

/** A Sheets API call failed. */
export class SheetsApiError extends Error {
  constructor(
    readonly status: number,
    readonly operation: string,
    detail: string,
    /** Refused for a limit that clears with time (a 429, or Drive's 403 with a limit as its reason): a later try may pass. */
    readonly rateLimited = false,
  ) {
    super(`Sheets ${operation} failed (${status})${detail ? `: ${detail}` : ""}.`);
    this.name = "SheetsApiError";
  }
}

/** A row of the spreadsheet isn't valid, as after a hand edit: it fails the same way until someone corrects it. */
export class SheetRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SheetRowError";
  }
}

export interface ClientOptions {
  tokens: TokenSource;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** The signal of the work a call belongs to, read when a call has to wait: once it aborts, the call fails instead of waiting to try again. */
  signal?: () => AbortSignal | undefined;
}

export interface SheetsRuleStoreOptions extends ClientOptions {
  /** The rule spreadsheet's ID for an account, from the account's configuration; undefined when it has none. */
  spreadsheetFor(account: string): string | undefined;
}

/**
 * Creates a rule spreadsheet in the account's own Drive, with a header row on
 * each tab, and returns its ID for the account's configuration.
 */
export async function createRuleSpreadsheet(options: ClientOptions & { account: string; title: string }): Promise<string> {
  const client = new SheetsClient(options);
  const created = await client.call<{ spreadsheetId: string }>(options.account, "spreadsheets.create", {
    method: "POST",
    url: BASE,
    // The header rows go in the same call, so a spreadsheet never exists without them.
    body: {
      properties: { title: options.title },
      sheets: Object.entries(SHEET_TABS).map(([title, header]) => ({
        properties: { title },
        data: [{ startRow: 0, startColumn: 0, rowData: [{ values: header.map((h) => ({ userEnteredValue: { stringValue: h } })) }] }],
      })),
    },
    // A lost response may still have created it; a second spreadsheet is worse than an error.
    retryUnsure: false,
  });
  return created.spreadsheetId;
}

/**
 * Rules, groups and the log in one Google Sheet per account (spec: Rule model,
 * Hosting). Every value is written as plain text (RAW), so nothing in a rule
 * becomes a formula, and every row read back is checked against `core`'s
 * schemas, so a hand-edited row can't add an action Sifter doesn't allow.
 * Rows are found by the key in column A. Writes for one account are expected
 * to come one at a time (an account's commands are handled in order).
 */
export class SheetsRuleStore implements RuleStore {
  /**
   * A group's members are one JSON cell, and a Sheets cell holds at most
   * 50,000 characters: this leaves a margin (roughly 900 addresses fit).
   */
  readonly maxGroupMembersLength = MAX_CELL_CHARS - 1_000;
  private readonly client: SheetsClient;

  constructor(private readonly options: SheetsRuleStoreOptions) {
    this.client = new SheetsClient(options);
  }

  async getRule(account: string, id: string): Promise<StoredRule | undefined> {
    const found = await this.find(account, "Rules", (key) => key === id);
    return found && parseRow("Rules", found.row, found.values, ruleFromRow);
  }

  async putRule(account: string, rule: StoredRule): Promise<void> {
    await this.putRules(account, [rule]);
  }

  async putRules(account: string, rules: readonly StoredRule[]): Promise<void> {
    await this.upsertAll(account, "Rules", rules.map((rule) => [
      rule.id,
      rule.name,
      rule.enforcement,
      rule.group ?? "",
      JSON.stringify(rule.criteria),
      JSON.stringify(rule.actions),
      rule.filterIds.join(","),
      rule.adoptedFilterIds.join(","),
      rule.changeId,
    ]));
  }

  async listRules(account: string): Promise<StoredRule[]> {
    return this.parseAll(account, "Rules", ruleFromRow);
  }

  async listGroups(account: string): Promise<StoredGroup[]> {
    return this.parseAll(account, "Groups", groupFromRow);
  }

  /** Every data row of a tab, skipping blank ones (a deleted rule, or a row cleared by hand). */
  private async parseAll<T>(account: string, tab: Tab, parse: (r: string[]) => T): Promise<T[]> {
    const rows = await this.rows(account, tab);
    return rows
      .map((values, i) => ({ values, row: i + 1 }))
      .slice(1)
      .filter(({ values }) => values.some((c) => c.trim() !== ""))
      .map(({ values, row }) => parseRow(tab, row, values, parse));
  }

  /** Clears the rule's row; blank rows are skipped when reading, and an append may fill one later. */
  async deleteRule(account: string, id: string): Promise<void> {
    await this.clearRow(account, "Rules", id);
  }

  private async clearRow(account: string, tab: Tab, id: string): Promise<void> {
    const found = await this.find(account, tab, (key) => key === id);
    if (!found) return;
    const blank = SHEET_TABS[tab].map(() => "");
    await this.client.update(account, this.spreadsheet(account), `${tab}!A${found.row}:${column(blank.length)}${found.row}`, blank);
  }

  async listRewrites(account: string): Promise<StoredRewrite[]> {
    const rules = await this.parseAll(account, "Rewrites", rewriteFromRow);
    if (!rules.some((r) => isPersonalRewrite(r.rewriter))) return rules;
    const definitions = new Map((await this.rows(account, "Rewriters")).slice(1).map((r) => [r[0], definitionFrom(r[1])]));
    return rules.map((rule) => {
      const definition = definitions.get(rule.id);
      return definition && isPersonalRewrite(rule.rewriter) ? { ...rule, definition } : rule;
    });
  }

  async putRewrite(account: string, rule: StoredRewrite): Promise<void> {
    // First what it does: a rule without it doesn't run.
    if (rule.definition) await this.upsertAll(account, "Rewriters", [[rule.id, canonicalDefinition(rule.definition)]]);
    await this.upsertAll(account, "Rewrites", [[rule.id, rule.name, rule.rewriter, rule.senderDomains.join(","), rule.changeId]]);
  }

  async deleteRewrite(account: string, id: string): Promise<void> {
    if (isPersonalRewrite(id.replace(/^rewrite-/, ""))) await this.clearRow(account, "Rewriters", id);
    await this.clearRow(account, "Rewrites", id);
  }

  async getGroup(account: string, name: string): Promise<StoredGroup | undefined> {
    const found = await this.find(account, "Groups", (key) => key.toLowerCase() === name.toLowerCase());
    return found && parseRow("Groups", found.row, found.values, groupFromRow);
  }

  async putGroup(account: string, group: StoredGroup): Promise<void> {
    await this.upsertAll(account, "Groups", [[
      group.name,
      JSON.stringify(group.actions),
      JSON.stringify(group.members),
      group.filterIds.join(","),
      group.adoptedFilterIds.join(","),
      group.staleFilterIds.join(","),
    ]], (key) => key.toLowerCase());
  }

  /** Clears the group's row, as deleteRule does. */
  async deleteGroup(account: string, name: string): Promise<void> {
    const found = await this.find(account, "Groups", (key) => key.toLowerCase() === name.toLowerCase());
    if (!found) return;
    const blank = SHEET_TABS.Groups.map(() => "");
    await this.client.update(account, this.spreadsheet(account), `Groups!A${found.row}:${column(blank.length)}${found.row}`, blank);
  }

  async logChange(account: string, entry: LogEntry): Promise<void> {
    await this.logChanges(account, [entry]);
  }

  async logChanges(account: string, entries: readonly LogEntry[]): Promise<void> {
    if (!entries.length) return;
    const keyOf = (changeId: string | undefined, action: string | undefined) => JSON.stringify([changeId, action]);
    const logged = new Set((await this.rows(account, "Log")).map((r) => keyOf(r[0], r[1])));
    const added: string[][] = [];
    for (const entry of entries) {
      const key = keyOf(entry.changeId, entry.action);
      if (logged.has(key)) continue;
      logged.add(key);
      added.push([
        entry.changeId,
        entry.action,
        new Date(entry.time).toISOString(),
        entry.ruleId,
        entry.name,
        entry.group ?? "",
        JSON.stringify(entry.criteria),
        JSON.stringify(entry.actions),
        entry.filterIds.join(","),
      ]);
    }
    if (added.length) await this.client.append(account, this.spreadsheet(account), "Log!A1", added);
  }

  async readLog(account: string): Promise<LogEntry[]> {
    const rows = await this.rows(account, "Log");
    // A row someone cleared by hand is skipped; numbering stays that of the sheet.
    return rows
      .map((values, i) => ({ values, row: i + 1 }))
      .slice(1)
      .filter(({ values }) => values.some((c) => c.trim() !== ""))
      .map(({ values, row }) => parseRow("Log", row, values, logFromRow));
  }

  async putUnmanaged(account: string, entry: UnmanagedFilter): Promise<void> {
    await this.putAllUnmanaged(account, [entry]);
  }

  async putAllUnmanaged(account: string, entries: readonly UnmanagedFilter[]): Promise<void> {
    await this.upsertAll(account, "Unmanaged", entries.map((entry) => [entry.filterId, entry.reason, JSON.stringify(entry.filter)]));
  }

  async listUnmanaged(account: string): Promise<UnmanagedFilter[]> {
    return this.parseAll(account, "Unmanaged", unmanagedFromRow);
  }

  async putStatus(account: string, row: StatusRow): Promise<void> {
    const received = new Date(row.received).toISOString().slice(0, 19).replace("T", " ");
    const values = [row.id, received, row.from, row.what, row.rule, row.status, row.link ?? ""];
    const id = this.spreadsheet(account);
    // The tab only grows, so only its keys are read, then the one row that matters.
    const at = (await this.rows(account, "Status", 1)).findIndex((r, i) => i > 0 && r[0] === row.id) + 1;
    if (!at) return this.client.append(account, id, "Status!A1", [values]);
    const range = `Status!A${at}:${column(values.length)}${at}`;
    if ((await this.client.get(account, id, range))[0]?.[5] === NOTIFICATION_TAKEN) return;
    await this.client.update(account, id, range, values);
  }

  private spreadsheet(account: string): string {
    const id = this.options.spreadsheetFor(account);
    if (!id) throw new Error(`There is no rule spreadsheet configured for ${account}.`);
    return id;
  }

  private async rows(account: string, tab: Tab, columns: number = SHEET_TABS[tab].length): Promise<string[][]> {
    const id = this.spreadsheet(account);
    const range = `${tab}!A:${column(columns)}`;
    try {
      return await this.client.get(account, id, range);
    } catch (error) {
      if (!(ADDED_LATER.has(tab) && error instanceof SheetsApiError && error.status === 400 && /Unable to parse range/i.test(error.message))) throw error;
      await this.addTab(account, id, tab);
      return this.client.get(account, id, range);
    }
  }

  /** Adds a tab an older spreadsheet lacks, with its header row; another writer adding it first is fine. */
  private async addTab(account: string, id: string, tab: Tab): Promise<void> {
    try {
      await this.client.call(account, "spreadsheets.batchUpdate", {
        method: "POST",
        url: `${BASE}/${encodeURIComponent(id)}:batchUpdate`,
        body: { requests: [{ addSheet: { properties: { title: tab } } }] },
      });
    } catch (error) {
      if (!(error instanceof SheetsApiError && error.status === 400 && /already exists/i.test(error.message))) throw error;
    }
    await this.client.update(account, id, `${tab}!A1:${column(SHEET_TABS[tab].length)}1`, [...SHEET_TABS[tab]]);
  }

  /** The first data row (below the header) whose key matches, with its 1-based row number. */
  private async find(account: string, tab: Tab, matches: (key: string) => boolean) {
    const rows = await this.rows(account, tab);
    const index = rows.findIndex((r, i) => i > 0 && matches(r[0] ?? ""));
    return index < 0 ? undefined : { row: index + 1, values: rows[index]! };
  }

  /**
   * Replaces the first row with each row's key (column A) and appends the new
   * rows together, so many new rows take one read and one write. A row someone
   * moves by hand between the read and the write could be overwritten; writes
   * are one at a time and the window is short.
   */
  private async upsertAll(account: string, tab: Tab, rows: readonly string[][], normal: (key: string) => string = (key) => key): Promise<void> {
    if (!rows.length) return;
    const at = new Map<string, number>();
    (await this.rows(account, tab)).forEach((r, i) => {
      const key = normal(r[0] ?? "");
      if (i > 0 && !at.has(key)) at.set(key, i + 1);
    });
    const id = this.spreadsheet(account);
    const added: string[][] = [];
    for (const values of rows) {
      const row = at.get(normal(values[0]!));
      if (row === undefined) added.push(values);
      else await this.client.update(account, id, `${tab}!A${row}:${column(values.length)}${row}`, values);
    }
    if (added.length) await this.client.append(account, id, `${tab}!A1`, added);
  }
}

function column(count: number): string {
  return String.fromCharCode("A".charCodeAt(0) + count - 1);
}

const ids = (cell: string | undefined) => (cell ? cell.split(",").map((id) => id.trim()).filter(Boolean) : []);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const json = (cell: string | undefined) => JSON.parse(cell || "null") as unknown;

const StoredRuleRow = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    criteria: Criteria,
    actions: Actions,
    enforcement: Enforcement,
    group: z.string().min(1).optional(),
    filterIds: z.array(z.string()),
    adoptedFilterIds: z.array(z.string()),
    changeId: z.string().min(1),
  })
  .strict();

function ruleFromRow(r: string[]): StoredRule {
  return StoredRuleRow.parse({
    id: r[0],
    name: r[1],
    enforcement: r[2],
    ...(r[3] ? { group: r[3] } : {}),
    criteria: json(r[4]),
    actions: json(r[5]),
    filterIds: ids(r[6]),
    adoptedFilterIds: ids(r[7]),
    changeId: r[8],
  });
}

const StoredGroupRow = z
  .object({
    name: z.string().min(1),
    actions: GroupActions,
    members: z.array(GroupMember),
    filterIds: z.array(z.string()),
    adoptedFilterIds: z.array(z.string()),
    staleFilterIds: z.array(z.string()),
  })
  .strict();

function groupFromRow(r: string[]): StoredGroup {
  return StoredGroupRow.parse({
    name: r[0],
    actions: json(r[1]),
    members: json(r[2]),
    filterIds: ids(r[3]),
    adoptedFilterIds: ids(r[4]),
    staleFilterIds: ids(r[5]),
  });
}

/** The filter is kept as read, for the person to see; only its shape is checked, as Sifter never acts on it. */
const UnmanagedRow = z
  .object({
    filterId: z.string().min(1),
    reason: z.string(),
    filter: z
      .object({
        id: z.string().min(1),
        criteria: z.record(z.string(), z.unknown()),
        addLabels: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()),
        removeLabels: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()),
        forward: z.string().optional(),
      })
      .strict(),
  })
  .strict();

function unmanagedFromRow(r: string[]): UnmanagedFilter {
  return UnmanagedRow.parse({ filterId: r[0], reason: r[1] ?? "", filter: json(r[2]) }) as UnmanagedFilter;
}

const RewriteRow = z
  .object({ id: z.string().min(1), name: z.string().min(1), rewriter: z.string().min(1), senderDomains: z.array(z.string()).min(1), changeId: z.string().min(1) })
  .strict();

/** A personal rule's definition; undefined for a cell that holds none, so the rule is off and the others still run. */
function definitionFrom(cell: string | undefined): RewriteDefinition | undefined {
  try {
    return RewriteDefinition.safeParse(JSON.parse(cell ?? "")).data;
  } catch {
    return undefined;
  }
}

function rewriteFromRow(r: string[]): StoredRewrite {
  return RewriteRow.parse({ id: r[0], name: r[1], rewriter: r[2], senderDomains: ids(r[3]), changeId: r[4] });
}

const LogRow = z
  .object({
    changeId: z.string().min(1),
    action: z.enum(["created", "changed", "removed"]),
    time: z.number().finite(),
    ruleId: z.string().min(1),
    name: z.string(),
    group: z.string().min(1).optional(),
    criteria: Criteria,
    actions: Actions,
    filterIds: z.array(z.string()),
  })
  .strict();

function logFromRow(r: string[]): LogEntry {
  return LogRow.parse({
    changeId: r[0],
    action: r[1],
    time: ISO_TIME.test(r[2] ?? "") ? Date.parse(r[2]!) : Number.NaN,
    ruleId: r[3],
    name: r[4] ?? "",
    ...(r[5] ? { group: r[5] } : {}),
    criteria: json(r[6]),
    actions: json(r[7]),
    filterIds: ids(r[8]),
  });
}

function parseRow<T>(tab: Tab, row: number, values: string[], parse: (r: string[]) => T): T {
  try {
    return parse(values);
  } catch (error) {
    const reason = error instanceof z.ZodError ? error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : String(error);
    throw new SheetRowError(`${tab} row ${row} of the rule spreadsheet isn't valid (${reason}).`);
  }
}

export interface CallRequest {
  method?: "GET" | "POST" | "PUT";
  url: string;
  query?: Record<string, string>;
  body?: unknown;
  /** A body sent as it is, with its own content type, instead of JSON. */
  raw?: { contentType: string; body: string };
  /** Whether a failure that may have taken effect can be retried; false for appends and creates. */
  retryUnsure?: boolean;
}

/** Google REST calls (Sheets, and Drive for backups) with plain fetch, delegated per account, retrying rate limits and server errors. */
export class SheetsClient {
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: ClientOptions) {
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async get(account: string, spreadsheetId: string, range: string): Promise<string[][]> {
    const result = await this.call<{ values?: unknown[][] }>(account, "values.get", {
      url: valuesUrl(spreadsheetId, range),
      query: { valueRenderOption: "UNFORMATTED_VALUE" },
    });
    return (result.values ?? []).map((r) => r.map((c) => (c === null || c === undefined ? "" : String(c))));
  }

  async update(account: string, spreadsheetId: string, range: string, row: string[]): Promise<void> {
    await this.call(account, "values.update", {
      method: "PUT",
      url: valuesUrl(spreadsheetId, range),
      query: { valueInputOption: "RAW" },
      body: { values: [row] },
    });
  }

  async append(account: string, spreadsheetId: string, range: string, rows: string[][]): Promise<void> {
    await this.call(account, "values.append", {
      method: "POST",
      url: `${valuesUrl(spreadsheetId, range)}:append`,
      query: { valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" },
      body: { values: rows },
      retryUnsure: false,
    });
  }

  async call<T = unknown>(account: string, operation: string, request: CallRequest): Promise<T> {
    const url = new URL(request.url);
    for (const [key, value] of Object.entries(request.query ?? {})) url.searchParams.set(key, value);
    const retryUnsure = request.retryUnsure ?? true;
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      const token = await this.options.tokens.getToken(account);
      let res: Response;
      try {
        res = await this.fetch(url, {
          method: request.method ?? "GET",
          headers: {
            authorization: `Bearer ${token}`,
            ...(request.raw ? { "content-type": request.raw.contentType } : request.body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: request.raw ? request.raw.body : request.body === undefined ? undefined : JSON.stringify(request.body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (retryUnsure && attempt < MAX_ATTEMPTS && (await this.wait(backoff(attempt)))) continue;
        throw error;
      }
      if (res.ok) {
        const text = await res.text();
        return (text ? JSON.parse(text) : {}) as T;
      }
      const body = await res.text().catch(() => "");
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        this.options.tokens.invalidate(account);
        attempt--;
        continue;
      }
      // A rate limit means nothing happened; a server error may have, so only retry it when that is safe.
      const rateLimited = isRateLimit(res.status, body);
      const retryable = rateLimited || (res.status >= 500 && retryUnsure);
      if (retryable && attempt < MAX_ATTEMPTS && (await this.wait(rateLimited ? rateLimitWait(attempt, res.headers.get("retry-after")) : backoff(attempt)))) continue;
      throw new SheetsApiError(res.status, operation, errorMessage(body), rateLimited);
    }
  }

  /** Waits before another try; false as soon as the work the call belongs to is told to stop. */
  private async wait(ms: number): Promise<boolean> {
    const signal = this.options.signal?.();
    if (!signal) {
      await this.sleep(ms);
      return true;
    }
    if (signal.aborted) return false;
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    signal.addEventListener("abort", stop, { once: true });
    await Promise.race([this.sleep(ms), stopped]);
    signal.removeEventListener("abort", stop);
    return !signal.aborted;
  }
}

function valuesUrl(spreadsheetId: string, range: string): string {
  return `${BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
}

/**
 * How long to wait after a rate limit: Retry-After when Sheets gives it,
 * otherwise 5, 10 then 20 seconds, since its quotas refill per minute.
 */
function rateLimitWait(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : undefined;
  const ms = seconds !== undefined ? seconds * 1000 : 5_000 * 2 ** (attempt - 1);
  // At least a second, so a "Retry-After: 0" doesn't spend every attempt at once; jitter spreads retries out.
  return Math.min(Math.max(ms, 1_000), MAX_RATE_LIMIT_WAIT_MS) + Math.floor(Math.random() * 1_000);
}

function backoff(attempt: number): number {
  return Math.min(8000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
}

function errorMessage(body: string): string {
  try {
    return String((JSON.parse(body) as { error?: { message?: string } }).error?.message ?? "");
  } catch {
    return body.slice(0, 200);
  }
}
