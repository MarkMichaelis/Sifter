import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseInterpretation, type AiClient, type Interpretation } from "@sifter/ai";
import { AI_CASES, describeHeaderCheck, HeaderCheckError, redact, runCases, runHeaderFilterCheck, scoreCase, summarize } from "./live-checks.ts";

const ACCOUNT = "sifter-test@test-domain.example";

describe("AI cases", () => {
  it("has about 30 anonymized cases covering every intent", () => {
    expect(AI_CASES.length).toBeGreaterThanOrEqual(28);
    expect(new Set(AI_CASES.map((c) => c.id)).size).toBe(AI_CASES.length);
    expect(new Set(AI_CASES.map((c) => c.intent))).toEqual(new Set(["create", "add_to_group", "remove_from_group", "list", "change", "delete", "undo", "revise", "unclear"]));
    const text = JSON.stringify(AI_CASES.map((c) => c.request));
    for (const domain of text.match(/@?[a-z0-9-]+(\.[a-z0-9-]+)+/gi) ?? []) expect(domain.toLowerCase()).toMatch(/\.example$/);
  });

  it("passes a correct answer and fails a wrong intent or a failed check", () => {
    const archive = AI_CASES.find((c) => c.id === "archive-newsletter")!;
    const good = parseInterpretation({ intent: "create", rule: { name: "Acme", criteria: { listId: ["news.acme.example"] }, actions: { skipInbox: true } } });
    const noArchive = parseInterpretation({ intent: "create", rule: { name: "Acme", criteria: { listId: ["news.acme.example"] }, actions: { star: true } } });
    expect(scoreCase(archive, good, 5).pass).toBe(true);
    expect(scoreCase(archive, noArchive, 5)).toMatchObject({ pass: false, note: "missing skipInbox" });
    expect(scoreCase(archive, parseInterpretation({ intent: "list" }), 5)).toMatchObject({ pass: false, got: "list" });
    expect(scoreCase(archive, new Error("boom"), 5)).toMatchObject({ pass: false, got: "error", note: "boom" });
  });

  it("runs every case, counts an error as a miss and summarizes by intent", async () => {
    const cases = AI_CASES.filter((c) => c.id === "list-all" || c.id === "undo");
    const client: AiClient = {
      async interpret(request) {
        if (request.command === "undo") throw new Error("model not enabled");
        return { intent: "list" } as Interpretation;
      },
    };
    let t = 0;
    const results = await runCases(client, cases, () => (t += 10));
    expect(results.map((r) => [r.id, r.pass, r.got])).toEqual([
      ["list-all", true, "list"],
      ["undo", false, "error"],
    ]);
    const lines = summarize("gemini test", results);
    expect(lines[0]).toBe("gemini test: 1/2 correct, 1 errors, median 10 ms");
    expect(lines[1]).toContain("list 1/1");
    expect(lines[1]).toContain("undo 0/1");
    expect(lines[2]).toBe("  error x1: model not enabled");
  });
});

/** A fake Gmail that applies filters on delivery the way the test needs. */
function fakeGmail(options: { headerFilterWorks: boolean; refuseHeaderFilter?: boolean; controlWorks?: boolean; controlOnlyOnHeader?: boolean; headerMatchesEverything?: boolean; searchLags?: boolean; searchFindsBoth?: boolean; refuseStatus?: number; failSecondSend?: boolean; failLabelDelete?: boolean }) {
  const labels = new Map<string, string>();
  const filters = new Map<string, { criteria: { subject?: string; query?: string }; label: string }>();
  const messages = new Map<string, { labelIds: string[]; trashed: boolean; hasHeader: boolean }>();
  const calls: string[] = [];
  let n = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/gmail/v1/users/me", "");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method === "POST" && path === "/labels") {
      const id = `L${++n}`;
      labels.set(id, body.name);
      return json({ id });
    }
    if (method === "POST" && path === "/settings/filters") {
      if (body.criteria.query && options.refuseHeaderFilter) return json({ error: "Invalid filter" }, options.refuseStatus ?? 400);
      const id = `F${++n}`;
      filters.set(id, { criteria: body.criteria, label: body.action.addLabelIds[0] });
      return json({ id });
    }
    if (method === "POST" && path === "/messages/send") {
      if (options.failSecondSend && messages.size === 1) return json({ error: "backend" }, 500);
      const raw = Buffer.from(body.raw, "base64url").toString("utf8");
      const headerValue = /^X-Sifter-Check: (\S+)/m.exec(raw)?.[1];
      const applied: string[] = ["INBOX", "SENT"];
      for (const f of filters.values()) {
        if (f.criteria.subject && options.controlWorks !== false && raw.includes(f.criteria.subject) && (!options.controlOnlyOnHeader || headerValue !== undefined)) applied.push(f.label);
        const queryValue = f.criteria.query?.split(":").pop();
        if (f.criteria.query && (options.headerMatchesEverything || (options.headerFilterWorks && headerValue === queryValue))) applied.push(f.label);
      }
      const id = `M${++n}`;
      messages.set(id, { labelIds: applied, trashed: false, hasHeader: headerValue !== undefined });
      return json({ id });
    }
    if (method === "GET" && path === "/messages") {
      const q = url.searchParams.get("q") ?? "";
      if (options.searchLags) return json({});
      const all = [...messages.entries()];
      if (q.startsWith("header:")) {
        const hits = options.headerMatchesEverything || options.searchFindsBoth ? all : options.headerFilterWorks ? all.filter(([, m]) => m.hasHeader) : [];
        return json({ messages: hits.map(([id]) => ({ id })) });
      }
      return json({ messages: all.map(([id]) => ({ id })) });
    }
    if (method === "GET" && path.startsWith("/messages/")) return json({ labelIds: messages.get(path.split("/")[2]!)!.labelIds });
    if (method === "POST" && path.endsWith("/trash")) {
      messages.get(path.split("/")[2]!)!.trashed = true;
      return json({});
    }
    if (method === "DELETE" && path.startsWith("/settings/filters/")) {
      filters.delete(path.split("/")[3]!);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && path.startsWith("/labels/") && options.failLabelDelete) return json({ error: "nope" }, 500);
    if (method === "DELETE" && path.startsWith("/labels/")) {
      labels.delete(path.split("/")[2]!);
      return new Response(null, { status: 204 });
    }
    return json({ error: `unexpected ${method} ${path}` }, 500);
  }) as typeof fetch;
  return { fetchFn, labels, filters, messages, calls };
}

const fast = { sleep: async () => {}, waitMs: 60_000, token: "siftercheckabc", getToken: async () => "t", account: ACCOUNT };

describe("header: filter check", () => {
  it("reports that a header: filter works, and removes everything it made", async () => {
    const gmail = fakeGmail({ headerFilterWorks: true });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(result).toMatchObject({ controlApplied: true, headerFilterApplied: true, headerSearchFound: true, leftovers: [] });
    expect(describeHeaderCheck(result)).toBe("header: in a filter WORKS; header: in search works");
    expect(gmail.filters.size).toBe(0);
    expect(gmail.labels.size).toBe(0);
    expect([...gmail.messages.values()].every((m) => m.trashed)).toBe(true);
  });

  it("reports that a header: filter does not work when only the control applied", async () => {
    const gmail = fakeGmail({ headerFilterWorks: false });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(describeHeaderCheck(result)).toBe("header: in a filter does NOT work; header: in search does not work");
    expect(gmail.filters.size).toBe(0);
  });

  it("calls it inconclusive when even the control filter didn't run", async () => {
    const gmail = fakeGmail({ headerFilterWorks: false, controlWorks: false });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn, waitMs: 1 });
    expect(describeHeaderCheck(result)).toMatch(/^inconclusive/);
  });

  it("reports Gmail refusing the filter, sends nothing and still cleans up", async () => {
    const gmail = fakeGmail({ headerFilterWorks: false, refuseHeaderFilter: true });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(describeHeaderCheck(result)).toMatch(/^header: filter refused by Gmail/);
    expect(gmail.calls).not.toContain("POST /messages/send");
    expect(gmail.filters.size).toBe(0);
    expect(gmail.labels.size).toBe(0);
  });
  it("doesn't call it working when the header: filter also labels a message without the header", async () => {
    const gmail = fakeGmail({ headerFilterWorks: false, headerMatchesEverything: true });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(result.headerFilterApplied).toBe(false);
    expect(result.headerFilterTooBroad).toBe(true);
    expect(describeHeaderCheck(result)).toMatch(/^header: in a filter does NOT work \(it also matched the message without the header\)/);
  });

  it("keeps the header value out of the subject and sends a second message without the header", async () => {
    const gmail = fakeGmail({ headerFilterWorks: true });
    const sent: string[] = [];
    const spy = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/messages/send")) sent.push(Buffer.from(JSON.parse(String(init!.body)).raw, "base64url").toString("utf8"));
      return gmail.fetchFn(input, init);
    }) as typeof fetch;
    await runHeaderFilterCheck({ ...fast, fetch: spy });
    expect(sent).toHaveLength(2);
    const withHeader = sent.find((m) => /^X-Sifter-Check:/m.test(m))!;
    const value = /^X-Sifter-Check: (\S+)/m.exec(withHeader)![1]!;
    expect(sent.join("\n").split(value).length - 1).toBe(1);
    expect(sent.filter((m) => /^X-Sifter-Check:/m.test(m))).toHaveLength(1);
  });

  it("trashes the sent messages by their IDs even when search never finds them", async () => {
    const gmail = fakeGmail({ headerFilterWorks: true, searchLags: true });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(gmail.messages.size).toBe(2);
    expect([...gmail.messages.values()].every((m) => m.trashed)).toBe(true);
    expect(result.headerFilterApplied).toBe(true);
  });

  it("reports a failure other than a 400 as a failure, not as Gmail refusing the filter", async () => {
    const gmail = fakeGmail({ headerFilterWorks: false, refuseHeaderFilter: true, refuseStatus: 503 });
    await expect(runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn })).rejects.toThrow(/503/);
    expect(gmail.filters.size).toBe(0);
    expect(gmail.labels.size).toBe(0);
  });
  it("is inconclusive when the control filter labelled only one of the two messages", async () => {
    const gmail = fakeGmail({ headerFilterWorks: true, controlOnlyOnHeader: true });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(describeHeaderCheck(result)).toMatch(/^inconclusive/);
  });

  it("doesn't call search working when it also finds the message without the header", async () => {
    const gmail = fakeGmail({ headerFilterWorks: true, searchFindsBoth: true });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(result.headerSearchFound).toBe(false);
  });

  it("calls search inconclusive when even the subject word isn't searchable yet", async () => {
    const gmail = fakeGmail({ headerFilterWorks: true, searchLags: true });
    const result = await runHeaderFilterCheck({ ...fast, fetch: gmail.fetchFn });
    expect(result.searchIndexed).toBe(false);
    expect(describeHeaderCheck(result)).toMatch(/header: in search: inconclusive/);
  });

  it("reports what clean-up left behind, on success and when the check fails", async () => {
    const ok = await runHeaderFilterCheck({ ...fast, fetch: fakeGmail({ headerFilterWorks: true, failLabelDelete: true }).fetchFn });
    expect(ok.leftovers).toHaveLength(2);
    const failing = fakeGmail({ headerFilterWorks: true, failSecondSend: true, failLabelDelete: true });
    const error = await runHeaderFilterCheck({ ...fast, fetch: failing.fetchFn }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HeaderCheckError);
    expect((error as HeaderCheckError).leftovers).toHaveLength(2);
    expect([...failing.messages.values()].every((m) => m.trashed)).toBe(true);
  });
});

describe("the script itself", () => {
  it("starts under plain Node and prints its usage without arguments", () => {
    const script = fileURLToPath(new URL("./live-checks.ts", import.meta.url));
    const run = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(run.stderr.trim()).toBe("Usage: node scripts/live-checks.ts <project-id> <mailbox>");
    expect(run.status).toBe(1);
  });

  it("keeps the mailbox and project out of report lines", () => {
    expect(redact("Signing as sifter-runtime@my-proj.iam.gserviceaccount.com for owner@corp.example in my-proj failed", "my-proj", "owner@corp.example")).toBe(
      "Signing as sifter-runtime@<project>.iam.gserviceaccount.com for <mailbox> in <project> failed",
    );
  });
});
