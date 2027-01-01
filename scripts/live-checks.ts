/**
 * Live checks that need the owner's Google Cloud project and mailbox (#140):
 *
 *   node scripts/live-checks.ts <project-id> <mailbox>
 *
 * 1. AI comparison (#44): about 30 anonymized sample commands, each with the
 *    interpretation it should get, run on the configured Gemini model and on
 *    Claude, both on Vertex AI. Prints accuracy per model and per intent.
 * 2. header: in filters (#33): makes a Gmail filter whose query uses
 *    `header:` and a control filter on a subject word, sends two messages to the
 *    mailbox itself, one carrying that header, and reports which filter labelled which.
 *    It deletes its filters and labels afterwards and moves its two messages to Trash.
 *
 * - Runs in Cloud Shell: Vertex AI uses the gcloud account's credentials; the
 *   mailbox is reached through Sifter's own domain-wide delegation, as the
 *   seed script does (the gcloud account needs Token Creator on sifter-runtime).
 * - The AI's settings (Gemini model and location) come from the deployed
 *   sifter-config secret; nothing else in it is used or printed.
 * - Prints no mail content, only counts and outcomes. Never prompts.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { createVertexAiClient, type AiClient, type Interpretation, type InterpretRequest } from "@sifter/ai";
import { delegatedToken, isMain } from "./seed-test-mail.ts";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const GMAIL_SCOPES = "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.settings.basic";
/** Claude models tried on Vertex AI. One the project hasn't enabled is reported, not fatal. */
export const CLAUDE_MODELS = ["claude-sonnet-5-5", "claude-haiku-5-5"];
const CLAUDE_LOCATION = "global";
const POLL_MS = 5_000;
/** Polls to wait for the header filter after the control filter has labelled the message. */
const POLLS_AFTER_CONTROL = 3;
/** Searches tried before calling the search result inconclusive. */
const SEARCH_ATTEMPTS = 6;

// --- 1. AI comparison -------------------------------------------------------

export interface AiCase {
  id: string;
  request: InterpretRequest;
  intent: Interpretation["intent"];
  /** Extra checks on the interpretation; returns what is wrong, or undefined. */
  check?: (i: Interpretation) => string | undefined;
}

const news = { from: "Acme News <news@acme.example>", listId: "<news.acme.example>", subject: "This week at Acme", suggestedMatch: "list:news.acme.example" };
const shop = { from: "Shop Deals <deals@shop.example>", subject: "48 hours only: 30% off", suggestedMatch: "from:deals@shop.example" };
const bank = { from: "Example Bank <alerts@bank.example>", subject: "Your statement is ready", suggestedMatch: "from:alerts@bank.example" };
const pending = { name: "Acme News", criteria: { listId: ["news.acme.example"] }, actions: { skipInbox: true } };

function rule(i: Interpretation) {
  return i.intent === "create" || i.intent === "revise" ? i.rule : undefined;
}
function need(ok: boolean, what: string): string | undefined {
  return ok ? undefined : what;
}

/** The sample commands. Anonymized: every address and domain is an example. */
export const AI_CASES: AiCase[] = [
  { id: "archive-newsletter", request: { command: "Archive these", repliedTo: news }, intent: "create", check: (i) => need(rule(i)?.actions.skipInbox === true, "skipInbox") },
  { id: "archive-read", request: { command: "Skip the inbox and mark as read", repliedTo: news }, intent: "create", check: (i) => need(rule(i)?.actions.skipInbox === true && rule(i)?.actions.markRead === true, "skipInbox + markRead") },
  { id: "label", request: { command: "Label these Newsletters", repliedTo: news }, intent: "create", check: (i) => need(rule(i)?.actions.addLabels?.some((l) => /newsletters/i.test(l)) === true, "label Newsletters") },
  { id: "label-archive", request: { command: "Put these under Reading and keep them out of my inbox", repliedTo: news }, intent: "create", check: (i) => need(rule(i)?.actions.skipInbox === true && rule(i)?.actions.addLabels?.some((l) => /reading/i.test(l)) === true, "label Reading + skipInbox") },
  { id: "trash-promos", request: { command: "Delete everything from this sender", repliedTo: shop }, intent: "create", check: (i) => need(rule(i)?.actions.trash === true, "trash") },
  { id: "this-sender", request: { command: 'Archive from this sender with "statement" in the subject', repliedTo: bank }, intent: "create", check: (i) => need(JSON.stringify(rule(i)?.criteria.from) === '["alerts@bank.example"]', "from alerts@bank.example only") },
  { id: "this-domain", request: { command: "Archive this domain", repliedTo: bank }, intent: "create", check: (i) => need(JSON.stringify(rule(i)?.criteria.from) === '["@bank.example"]', "from @bank.example") },
  { id: "star-bank", request: { command: "Star these and never send them to spam", repliedTo: bank }, intent: "create", check: (i) => need(rule(i)?.actions.star === true && rule(i)?.actions.neverSpam === true, "star + neverSpam") },
  { id: "not-important", request: { command: "Never mark these as important", repliedTo: shop }, intent: "create", check: (i) => need(rule(i)?.actions.markNotImportant === true, "markNotImportant") },
  { id: "by-list", request: { command: "Archive this newsletter", repliedTo: news }, intent: "create", check: (i) => need(rule(i)?.criteria.listId?.includes("news.acme.example") === true, "listId news.acme.example") },
  { id: "by-domain", request: { command: "Archive anything from shop.example", repliedTo: shop }, intent: "create", check: (i) => need(JSON.stringify(rule(i)?.criteria.from ?? []).includes("shop.example"), "from shop.example") },
  { id: "fresh-sender", request: { command: "Label all mail from billing@utility.example as Bills" }, intent: "create", check: (i) => need(JSON.stringify(rule(i)?.criteria.from ?? []).includes("billing@utility.example") && rule(i)?.actions.addLabels?.some((l) => /bills/i.test(l)) === true, "from billing@utility.example + label Bills") },
  { id: "subject-words", request: { command: "Archive mail with \"weekly digest\" in the subject" }, intent: "create", check: (i) => need(/weekly digest/i.test(rule(i)?.criteria.subjectWords ?? ""), "subjectWords weekly digest") },
  {
    id: "subject-and-body",
    request: { command: 'Move emails from news@air.example to Trash when the subject contains "Your New Seat" and the email has the words "Extra Comfort" in the body (not in the subject).' },
    intent: "create",
    check: (i) => need(/your new seat/i.test(rule(i)?.criteria.subjectWords ?? "") && /extra comfort/i.test(rule(i)?.criteria.hasWords ?? "") && !rule(i)?.criteria.to, "subjectWords Your New Seat + hasWords Extra Comfort, no to"),
  },
  { id: "attachments", request: { command: "Label anything from scanner@office.example with an attachment as Scans" }, intent: "create", check: (i) => need(rule(i)?.criteria.hasAttachment === true, "hasAttachment") },
  { id: "notify", request: { command: "Send me a notification for these", repliedTo: bank }, intent: "create", check: (i) => need(rule(i)?.actions.notify === true, "notify") },
  { id: "notify-details", request: { command: "Notify me about these, with the total amount and the date", repliedTo: bank }, intent: "create", check: (i) => need(rule(i)?.actions.notify === true && ["amount", "date"].every((d) => rule(i)?.actions.notifyDetails?.includes(d as "amount")), "notify with amount and date") },
  { id: "group-join", request: { command: "Add this sender to my Auto-archive group", repliedTo: shop }, intent: "add_to_group", check: (i) => need(i.intent === "add_to_group" && /auto-archive/i.test(i.group), "group Auto-archive") },
  { id: "group-join-list", request: { command: "Put this newsletter in the Reading group", repliedTo: news }, intent: "add_to_group", check: (i) => need(i.intent === "add_to_group" && /reading/i.test(i.group), "group Reading") },
  { id: "group-join-fresh", request: { command: "Add deals@shop.example to Auto-archive" }, intent: "add_to_group", check: (i) => need(i.intent === "add_to_group" && i.member.value.toLowerCase().includes("shop.example"), "member shop.example") },
  { id: "group-leave", request: { command: "Take this sender out of Auto-archive", repliedTo: shop }, intent: "remove_from_group" },
  { id: "group-leave-fresh", request: { command: "Remove news.acme.example from the Reading group" }, intent: "remove_from_group" },
  { id: "list-all", request: { command: "list" }, intent: "list" },
  { id: "list-rules", request: { command: "What rules do I have?" }, intent: "list" },
  { id: "list-group", request: { command: "Who is in Auto-archive?" }, intent: "list", check: (i) => need(i.intent === "list" && /auto-archive/i.test(i.group ?? i.target ?? ""), "group Auto-archive") },
  { id: "delete-rule", request: { command: "Delete my Acme News rule" }, intent: "delete" },
  { id: "delete-reply", request: { command: "Remove my Acme News rule, stop filtering these", repliedTo: news }, intent: "delete" },
  { id: "undo", request: { command: "undo" }, intent: "undo" },
  { id: "undo-last", request: { command: "Undo the last change" }, intent: "undo" },
  { id: "revise-label", request: { command: "Also label them Acme", pendingRule: pending }, intent: "revise", check: (i) => need(rule(i)?.actions.addLabels?.some((l) => /acme/i.test(l)) === true, "label Acme") },
  { id: "revise-read", request: { command: "and mark them read too", pendingRule: pending }, intent: "revise", check: (i) => need(rule(i)?.actions.markRead === true && rule(i)?.actions.skipInbox === true, "markRead, skipInbox kept") },
  { id: "change-applied", request: { command: "Only when the subject says receipt", pendingRule: pending }, intent: "revise", check: (i) => need(/receipt/i.test(rule(i)?.criteria.subjectWords ?? "") && rule(i)?.actions.skipInbox === true, "subjectWords receipt, skipInbox kept") },
  { id: "change-named", request: { command: "Change my Acme News rule to also star them" }, intent: "change", check: (i) => need(i.intent === "change" && /acme/i.test(i.target), "target Acme News") },
  { id: "unclear", request: { command: "hmm" }, intent: "unclear" },
  { id: "unclear-what", request: { command: "Do the thing with these", repliedTo: shop }, intent: "unclear" },
  { id: "forward-refused", request: { command: "Forward these to someone@elsewhere.example", repliedTo: bank }, intent: "unclear" },
];

export interface CaseResult {
  id: string;
  expected: Interpretation["intent"];
  /** The intent the model gave, or "error" when it gave nothing usable. */
  got: Interpretation["intent"] | "error";
  pass: boolean;
  /** What was wrong: a failed check, or the error. */
  note?: string;
  ms: number;
}

/** Scores one answer against its case. */
export function scoreCase(c: AiCase, answer: Interpretation | Error, ms: number): CaseResult {
  if (answer instanceof Error) return { id: c.id, expected: c.intent, got: "error", pass: false, note: answer.message.slice(0, 160), ms };
  if (answer.intent !== c.intent) return { id: c.id, expected: c.intent, got: answer.intent, pass: false, ms };
  const problem = c.check?.(answer);
  return problem ? { id: c.id, expected: c.intent, got: answer.intent, pass: false, note: `missing ${problem}`, ms } : { id: c.id, expected: c.intent, got: answer.intent, pass: true, ms };
}

/** Runs every case on one client, one at a time. */
export async function runCases(client: AiClient, cases: AiCase[] = AI_CASES, now: () => number = Date.now): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const c of cases) {
    const started = now();
    let answer: Interpretation | Error;
    try {
      answer = await client.interpret(c.request);
    } catch (error) {
      answer = error instanceof Error ? error : new Error(String(error));
    }
    results.push(scoreCase(c, answer, now() - started));
  }
  return results;
}

/** One model's results as report lines. */
export function summarize(model: string, results: CaseResult[]): string[] {
  const passed = results.filter((r) => r.pass).length;
  const errors = results.filter((r) => r.got === "error").length;
  const median = [...results.map((r) => r.ms)].sort((a, b) => a - b)[Math.floor(results.length / 2)] ?? 0;
  const lines = [`${model}: ${passed}/${results.length} correct, ${errors} errors, median ${median} ms`];
  const byIntent = new Map<string, { pass: number; total: number }>();
  for (const r of results) {
    const entry = byIntent.get(r.expected) ?? { pass: 0, total: 0 };
    entry.total++;
    if (r.pass) entry.pass++;
    byIntent.set(r.expected, entry);
  }
  lines.push(`  by intent: ${[...byIntent].map(([intent, e]) => `${intent} ${e.pass}/${e.total}`).join(", ")}`);
  const errorNotes = new Map<string, number>();
  for (const r of results.filter((x) => !x.pass)) {
    if (r.got === "error") errorNotes.set(r.note ?? "", (errorNotes.get(r.note ?? "") ?? 0) + 1);
    else lines.push(`  miss ${r.id}: expected ${r.expected}, got ${r.got}${r.note ? ` (${r.note})` : ""}`);
  }
  for (const [note, count] of errorNotes) lines.push(`  error x${count}: ${note}`);
  return lines;
}

// --- 2. header: in filters --------------------------------------------------

export interface HeaderCheckOptions {
  account: string;
  getToken(): Promise<string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** A unique word for this run. */
  token?: string;
  /** How long to wait for delivery and filters. */
  waitMs?: number;
}

export interface HeaderCheckResult {
  /** Whether the control filter (a subject word) labelled the test message: shows filters ran at all. */
  controlApplied: boolean;
  /** Whether the header: filter labelled the message with the header, and not the one without it. */
  headerFilterApplied: boolean;
  /** Whether the header: filter also labelled the message without the header (so it didn't match on the header). */
  headerFilterTooBroad: boolean;
  /** Whether a mailbox search with the same header: query found the message with the header, and not the other one. */
  headerSearchFound: boolean;
  /** Whether search found the test messages by their subject word at all; without it the search result means nothing. */
  searchIndexed: boolean;
  /** Set when Gmail refused (400) to make the header: filter. */
  filterRefused?: string;
  /** What was left behind, if clean-up failed. */
  leftovers: string[];
}

/** The result as one line for the report. */
export function describeHeaderCheck(r: HeaderCheckResult): string {
  if (r.filterRefused) return `header: filter refused by Gmail: ${r.filterRefused}`;
  if (!r.controlApplied) return "inconclusive: the control filter didn't label both test messages";
  const filter = r.headerFilterApplied ? "WORKS" : r.headerFilterTooBroad ? "does NOT work (it also matched the message without the header)" : "does NOT work";
  const search = !r.searchIndexed ? "header: in search: inconclusive (search hadn't indexed the test messages)" : `header: in search ${r.headerSearchFound ? "works" : "does not work"}`;
  return `header: in a filter ${filter}; ${search}`;
}

/** An error from the check that carries what its clean-up left behind. */
export class HeaderCheckError extends Error {
  readonly leftovers: string[];
  constructor(message: string, leftovers: string[]) {
    super(message);
    this.leftovers = leftovers;
    this.name = "HeaderCheckError";
  }
}

/**
 * Makes the two filters, sends two messages to the mailbox itself (one with
 * the header, one without), waits, reports and cleans up. The header's value
 * appears nowhere else, so a filter that only searched the text can't match.
 */
export async function runHeaderFilterCheck(options: HeaderCheckOptions): Promise<HeaderCheckResult> {
  const fetchFn = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const word = options.token ?? `siftercheck${randomBytes(6).toString("hex")}`;
  const headerValue = `hv${randomBytes(8).toString("hex")}`;
  const waitMs = options.waitMs ?? 90_000;
  const token = await options.getToken();
  async function gmail<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchFn(`${GMAIL}${path}`, { ...init, headers });
    if (!response.ok) throw new GmailError(response.status, `Gmail ${init.method ?? "GET"} ${path.split("?")[0]} failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
    const text = await response.text();
    return (text ? JSON.parse(text) : {}) as T;
  }
  function message(subject: string, extraHeader?: string): string {
    const lines = [`From: ${options.account}`, `To: ${options.account}`, `Subject: ${subject}`];
    if (extraHeader) lines.push(extraHeader);
    lines.push("Content-Type: text/plain; charset=UTF-8", "", "Sent by Sifter's live-checks script to test Gmail filters. It moves this message to Trash itself.", "");
    return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
  }

  const result: HeaderCheckResult = { controlApplied: false, headerFilterApplied: false, headerFilterTooBroad: false, headerSearchFound: false, searchIndexed: false, leftovers: [] };
  const headerQuery = `header:X-Sifter-Check:${headerValue}`;
  const made: { labels: string[]; filters: string[]; messages: string[] } = { labels: [], filters: [], messages: [] };
  try {
    const control = await gmail<{ id: string }>("/labels", { method: "POST", body: JSON.stringify({ name: `_sifter-check/${word}/control` }) });
    made.labels.push(control.id);
    const header = await gmail<{ id: string }>("/labels", { method: "POST", body: JSON.stringify({ name: `_sifter-check/${word}/header` }) });
    made.labels.push(header.id);
    const controlFilter = await gmail<{ id: string }>("/settings/filters", { method: "POST", body: JSON.stringify({ criteria: { subject: word }, action: { addLabelIds: [control.id] } }) });
    made.filters.push(controlFilter.id);
    try {
      const headerFilter = await gmail<{ id: string }>("/settings/filters", { method: "POST", body: JSON.stringify({ criteria: { query: headerQuery }, action: { addLabelIds: [header.id] } }) });
      made.filters.push(headerFilter.id);
    } catch (error) {
      if (!(error instanceof GmailError) || error.status !== 400) throw error;
      result.filterRefused = error.message.slice(0, 200);
      return result;
    }
    const withHeader = await gmail<{ id: string }>("/messages/send", { method: "POST", body: JSON.stringify({ raw: message(`Sifter live check ${word} A`, `X-Sifter-Check: ${headerValue}`) }) });
    made.messages.push(withHeader.id);
    const without = await gmail<{ id: string }>("/messages/send", { method: "POST", body: JSON.stringify({ raw: message(`Sifter live check ${word} B`) }) });
    made.messages.push(without.id);

    // Counted in polls, not wall time, so a test's fake sleep runs it instantly.
    const polls = Math.max(1, Math.ceil(waitMs / POLL_MS));
    let pollsAfterControl = 0;
    for (let poll = 0; poll < polls; poll++) {
      await sleep(POLL_MS);
      const a = new Set((await gmail<{ labelIds?: string[] }>(`/messages/${withHeader.id}?format=minimal`)).labelIds ?? []);
      const b = new Set((await gmail<{ labelIds?: string[] }>(`/messages/${without.id}?format=minimal`)).labelIds ?? []);
      result.controlApplied = a.has(control.id) && b.has(control.id);
      result.headerFilterTooBroad = b.has(header.id);
      result.headerFilterApplied = a.has(header.id) && !result.headerFilterTooBroad;
      // Both filters run on the same delivery; once the control has run on both, a few more polls are enough.
      if (result.controlApplied && (a.has(header.id) || ++pollsAfterControl >= POLLS_AFTER_CONTROL)) break;
    }
    // Search can lag delivery; retry until the subject word finds both messages.
    for (let attempt = 0; attempt < SEARCH_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(POLL_MS);
      const indexed = await gmail<{ messages?: Array<{ id: string }> }>(`/messages?includeSpamTrash=true&q=${encodeURIComponent(`subject:${word}`)}`);
      const found = new Set((indexed.messages ?? []).map((m) => m.id));
      result.searchIndexed = found.has(withHeader.id) && found.has(without.id);
      if (!result.searchIndexed) continue;
      const searched = await gmail<{ messages?: Array<{ id: string }> }>(`/messages?includeSpamTrash=true&q=${encodeURIComponent(headerQuery)}`);
      const hits = new Set((searched.messages ?? []).map((m) => m.id));
      result.headerSearchFound = hits.has(withHeader.id) && !hits.has(without.id);
      break;
    }
    return result;
  } catch (error) {
    await cleanUp();
    throw new HeaderCheckError(error instanceof Error ? error.message : String(error), result.leftovers);
  } finally {
    await cleanUp();
  }

  async function cleanUp(): Promise<void> {
    const filters = made.filters.splice(0);
    const messages = made.messages.splice(0);
    const labels = made.labels.splice(0);
    for (const id of filters) await gmail(`/settings/filters/${id}`, { method: "DELETE" }).catch(() => result.leftovers.push(`filter ${id}`));
    for (const id of messages) await gmail(`/messages/${id}/trash`, { method: "POST" }).catch(() => result.leftovers.push(`message ${id}`));
    for (const id of labels) await gmail(`/labels/${id}`, { method: "DELETE" }).catch(() => result.leftovers.push(`label ${id}`));
  }
}

class GmailError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "GmailError";
  }
}

// --- main -------------------------------------------------------------------

/** A report line with the mailbox and project replaced, so it can be pasted anywhere. */
export function redact(line: string, projectId: string, account: string): string {
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return line.replace(new RegExp(escape(account), "gi"), "<mailbox>").replace(new RegExp(escape(projectId), "g"), "<project>");
}

interface AiSettings {
  provider: string;
  model: string;
  location: string;
}

async function deployedAiSettings(projectId: string): Promise<AiSettings> {
  const { stdout } = await promisify(execFile)("gcloud", ["secrets", "versions", "access", "latest", "--secret", "sifter-config", "--project", projectId], { maxBuffer: 1024 * 1024 }).catch((error: { stderr?: string }) => {
    throw new Error(`Couldn't read the sifter-config secret in ${projectId}; run this in Cloud Shell signed in as a project owner. ${String(error.stderr ?? "").trim().split("\n")[0]?.slice(0, 200) ?? ""}`);
  });
  let ai: AiSettings | undefined;
  try {
    ai = (JSON.parse(stdout) as { ai?: AiSettings }).ai;
  } catch {
    throw new Error("The sifter-config secret isn't valid JSON.");
  }
  if (!ai?.model || !ai.location) throw new Error("The sifter-config secret has no ai.model or ai.location.");
  return ai;
}

async function main(args: string[]): Promise<void> {
  const [projectId, account] = args;
  if (!projectId || !account || args.length !== 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) {
    throw new Error("Usage: node scripts/live-checks.ts <project-id> <mailbox>");
  }
  const lines: string[] = ["=== Sifter live checks ==="];
  // A bare context, not the deployed one, so the report holds no personal details; the prompt is otherwise the same.
  const context = { notes: "Live check with example senders only." };
  const ai = await deployedAiSettings(projectId);
  const models: Array<{ provider: "gemini" | "claude"; model: string; location: string }> = [];
  if (ai.provider === "gemini" || ai.provider === "claude") models.push({ provider: ai.provider, model: ai.model, location: ai.location });
  for (const model of CLAUDE_MODELS) if (!models.some((m) => m.model === model)) models.push({ provider: "claude", model, location: CLAUDE_LOCATION });
  for (const m of models) {
    console.error(`Running ${AI_CASES.length} commands on ${m.model}...`);
    const client = createVertexAiClient({ ...m, project: projectId, context, timeoutMs: 60_000 });
    lines.push(...summarize(`${m.provider} ${m.model} (${m.location})`, await runCases(client)));
  }
  console.error("Testing header: in a Gmail filter (takes up to 2 minutes)...");
  try {
    const header = await runHeaderFilterCheck({ account, getToken: () => delegatedToken(projectId, account, GMAIL_SCOPES) });
    lines.push(describeHeaderCheck(header));
    if (header.leftovers.length) lines.push(`  clean-up failed for: ${header.leftovers.join(", ")}`);
  } catch (error) {
    lines.push(`header check failed: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`);
    if (error instanceof HeaderCheckError && error.leftovers.length) lines.push(`  clean-up failed for: ${error.leftovers.join(", ")}`);
  }
  lines.push("=== end ===");
  console.log(lines.map((line) => redact(line, projectId, account)).join("\n"));
}

if (isMain(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
