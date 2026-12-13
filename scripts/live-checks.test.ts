import { describe, expect, it } from "vitest";
import { parseInterpretation, type AiClient, type Interpretation } from "@sifter/ai";
import { AI_CASES, describeHeaderCheck, runCases, runHeaderFilterCheck, scoreCase, summarize } from "./live-checks.ts";

const ACCOUNT = "sifter-test@test-domain.example";

describe("AI cases", () => {
  it("has about 30 anonymized cases covering every intent", () => {
    expect(AI_CASES.length).toBeGreaterThanOrEqual(28);
    expect(new Set(AI_CASES.map((c) => c.id)).size).toBe(AI_CASES.length);
    expect(new Set(AI_CASES.map((c) => c.intent))).toEqual(new Set(["create", "add_to_group", "remove_from_group", "list", "delete", "undo", "revise", "unclear"]));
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
    expect(lines[2]).toContain("miss undo: expected undo, got error (model not enabled)");
  });
});

/** A fake Gmail that applies filters on delivery the way the test needs. */
function fakeGmail(options: { headerFilterWorks: boolean; refuseHeaderFilter?: boolean; controlWorks?: boolean }) {
  const labels = new Map<string, string>();
  const filters = new Map<string, { criteria: { subject?: string; query?: string }; label: string }>();
  const messages = new Map<string, { labelIds: string[]; trashed: boolean }>();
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
      if (body.criteria.query && options.refuseHeaderFilter) return json({ error: "Invalid filter" }, 400);
      const id = `F${++n}`;
      filters.set(id, { criteria: body.criteria, label: body.action.addLabelIds[0] });
      return json({ id });
    }
    if (method === "POST" && path === "/messages/send") {
      const raw = Buffer.from(body.raw, "base64url").toString("utf8");
      const applied: string[] = ["INBOX", "SENT"];
      for (const f of filters.values()) {
        if (f.criteria.subject && options.controlWorks !== false && raw.includes(f.criteria.subject)) applied.push(f.label);
        if (f.criteria.query && options.headerFilterWorks) applied.push(f.label);
      }
      messages.set(`M${++n}`, { labelIds: applied, trashed: false });
      return json({ id: "sent" });
    }
    if (method === "GET" && path === "/messages") {
      const q = url.searchParams.get("q") ?? "";
      if (q.startsWith("header:")) return json(options.headerFilterWorks ? { messages: [...messages.keys()].map((id) => ({ id })) } : {});
      return json({ messages: [...messages.keys()].map((id) => ({ id })) });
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
});
