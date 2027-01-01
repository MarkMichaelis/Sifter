import { describe, expect, it } from "vitest";
import { buildMime, GmailApiError, GmailProvider, type OutgoingMessage } from "../src/index.js";

// Edge cases that mutation testing found no test for: responses that Gmail
// leaves parts out of, failures that must not be hidden, and page limits.

const BASE_PATH = "/gmail/v1/users/me";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  headers: Headers;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** A provider whose calls are answered by `METHOD /path`; a list of answers is used in order, the last one repeated. */
function provider(routes: Record<string, ((req: Recorded) => Response) | ((req: Recorded) => Response)[]>) {
  const requests: Recorded[] = [];
  const sleeps: number[] = [];
  const used = new Map<string, number>();
  const gmail = new GmailProvider({
    account: "user@example.com",
    tokens: { getToken: async () => "token-1", invalidate: () => {} },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const req: Recorded = {
        method: init?.method ?? "GET",
        path: url.pathname.slice(BASE_PATH.length),
        query: url.searchParams,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        headers: new Headers(init?.headers),
      };
      requests.push(req);
      const key = `${req.method} ${req.path}`;
      const route = routes[key];
      if (!route) return json({ error: { message: `no route for ${key}` } }, 418);
      if (!Array.isArray(route)) return route(req);
      const n = used.get(key) ?? 0;
      used.set(key, n + 1);
      return route[Math.min(n, route.length - 1)]!(req);
    },
    sleep: async (ms) => void sleeps.push(ms),
  });
  const sent = (key: string) => requests.filter((r) => `${r.method} ${r.path}` === key);
  return { gmail, requests, sleeps, sent };
}

const failure = async (work: Promise<unknown>): Promise<unknown> => work.then(() => undefined, (e: unknown) => e);

describe("history records that leave parts out", () => {
  it("lists a message once, and skips records without a message, an ID, a thread or labels", async () => {
    const { gmail } = provider({
      "GET /history": () =>
        json({
          historyId: "9",
          history: [
            {},
            { messagesAdded: [{}, { message: {} }, { message: { id: "m1" } }] },
            { messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] },
            { labelsRemoved: [{}, { labelIds: ["INBOX"] }, { message: { threadId: "t0" } }, { message: { threadId: "t1" }, labelIds: ["INBOX"] }] },
          ],
        }),
    });
    expect(await gmail.listAddedMessages("1")).toEqual({ messageIds: ["m1", "m2"], archivedThreadIds: ["t1"], historyId: "9" });
  });

  it("reports nothing added or archived for a mailbox without history", async () => {
    const { gmail } = provider({ "GET /history": () => json({ historyId: "9" }) });
    expect(await gmail.listAddedMessages("1")).toEqual({ messageIds: [], archivedThreadIds: [], historyId: "9" });
  });

  it("fails rather than lose the place when Gmail gives no history ID", async () => {
    const { gmail } = provider({ "GET /history": () => json({}) });
    await expect(gmail.listAddedMessages("1")).rejects.toThrow(/history\.list failed .*no historyId/);
  });
});

describe("empty threads", () => {
  it("returns no messages", async () => {
    const { gmail } = provider({ "GET /threads/t1": () => json({}) });
    expect(await gmail.getThread("t1", ["From"])).toEqual([]);
  });
});

describe("search limits", () => {
  const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${from + i}` }));

  it("asks each page only for what is still missing, stops when it has enough, and cuts off any excess", async () => {
    const { gmail, requests } = provider({
      "GET /messages": [
        () => json({ messages: many(0, 500), nextPageToken: "p2", resultSizeEstimate: 9000 }),
        () => json({ messages: many(500, 300), nextPageToken: "p3", resultSizeEstimate: 1 }),
      ],
    });
    const found = await gmail.search({ from: ["news@example.com"] }, { max: 600 });
    expect(requests.map((r) => r.query.get("maxResults"))).toEqual(["500", "100"]);
    expect(requests.map((r) => r.query.get("pageToken"))).toEqual([null, "p2"]);
    expect(found.ids).toHaveLength(600);
    expect(found.ids.at(-1)).toBe("m599");
    expect(found.estimatedTotal).toBe(9000);
  });

  it("does not ask for another page when the first one has exactly enough", async () => {
    const { gmail, requests } = provider({ "GET /messages": () => json({ messages: many(0, 2), nextPageToken: "p2" }) });
    expect((await gmail.search({ from: ["news@example.com"] }, { max: 2 })).ids).toEqual(["m0", "m1"]);
    expect(requests).toHaveLength(1);
  });
});

describe("batches", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`);

  it("sends no empty batch after exactly 1,000 messages", async () => {
    const { gmail, sent } = provider({ "POST /messages/batchModify": () => new Response("") });
    await gmail.applyActions(ids(1000), { markRead: true });
    await gmail.showInInbox(ids(1000));
    expect(sent("POST /messages/batchModify").map((r) => r.body.ids.length)).toEqual([1000, 1000]);
  });

  it("puts every message in the inbox when there are more than one batch holds", async () => {
    const { gmail, sent } = provider({ "POST /messages/batchModify": () => new Response("") });
    await gmail.showInInbox(ids(1001));
    expect(sent("POST /messages/batchModify").map((r) => r.body.ids)).toEqual([ids(1000), ["m1000"]]);
  });

  it("changes nothing for actions that are switched off or are Sifter's own", async () => {
    const { gmail, requests } = provider({});
    await gmail.applyActions(["m1"], { markRead: false, notify: true });
    expect(requests).toEqual([]);
  });
});

describe("a filter Gmail says exists already", () => {
  const criteria = { from: ["news@example.com"] };
  const refused = () => json({ error: { message: "Filter already exists" } }, 400);

  it("takes the one with the same criteria and the same action, not one that shares only half", async () => {
    const { gmail, sent } = provider({
      "POST /settings/filters": refused,
      "GET /settings/filters": () => {
        const wanted = sent("POST /settings/filters")[0]!.body;
        return json({
          filter: [
            { id: "f1", criteria: wanted.criteria, action: { addLabelIds: ["STARRED"] } },
            { id: "f2", criteria: { from: "other@example.com" }, action: wanted.action },
            { id: "f3", criteria: { ...wanted.criteria, hasAttachment: false }, action: { ...wanted.action, addLabelIds: [] } },
          ],
        });
      },
    });
    expect(await gmail.createFilter(criteria, { skipInbox: true })).toEqual({ id: "f3", existed: true });
  });

  it.each([{ filter: [] }, {}])("reports Gmail's refusal when no filter matches (%j)", async (listed) => {
    const { gmail } = provider({ "POST /settings/filters": refused, "GET /settings/filters": () => json(listed) });
    await expect(gmail.createFilter(criteria, { skipInbox: true })).rejects.toThrow(/filters\.create failed \(400\): Filter already exists/);
  });

  it("reports any other refusal without looking for a filter", async () => {
    const { gmail, sent } = provider({ "POST /settings/filters": () => json({ error: { message: "Invalid criteria" } }, 400) });
    await expect(gmail.createFilter(criteria, { skipInbox: true })).rejects.toThrow("Invalid criteria");
    expect(sent("GET /settings/filters")).toEqual([]);
  });
});

describe("filters without an action or criteria", () => {
  it("are listed with empty ones, and only a user label gets a name", async () => {
    const { gmail } = provider({
      "GET /settings/filters": () => json({ filter: [{ id: "f1" }, { id: "f2", action: { addLabelIds: ["L1", "INBOX", "gone"] } }] }),
      "GET /labels": () => json({ labels: [{ id: "L1", name: "News", type: "user" }, { id: "INBOX", name: "INBOX", type: "system" }] }),
    });
    expect(await gmail.listFilters()).toEqual([
      { id: "f1", criteria: {}, addLabels: [], removeLabels: [] },
      { id: "f2", criteria: {}, addLabels: [{ id: "L1", name: "News" }, { id: "INBOX" }, { id: "gone" }], removeLabels: [] },
    ]);
  });
});

describe("failures that must reach the caller", () => {
  it("deleting a filter reports every failure except that it is already gone", async () => {
    const { gmail } = provider({
      "DELETE /settings/filters/f1": () => json({ error: { message: "Not allowed" } }, 403),
      "DELETE /settings/filters/f2": () => json({}, 404),
    });
    await expect(gmail.deleteFilter("f1")).rejects.toThrow("Not allowed");
    await expect(gmail.deleteFilter("f2")).resolves.toBeUndefined();
  });

  it("takes a label off messages, one that another instance made included, and does nothing for one that isn't there", async () => {
    const { gmail, sent } = provider({
      "GET /labels": [() => json({}), () => json({ labels: [{ id: "L1", name: "_sift/would-trash" }] })],
      "POST /messages/batchModify": () => json({}),
    });
    await gmail.removeLabel(["m1", "m2"], "_sift/Would-Trash");
    expect(sent("POST /messages/batchModify").map((r) => r.body)).toEqual([{ ids: ["m1", "m2"], removeLabelIds: ["L1"] }]);
    const none = provider({ "GET /labels": () => json({}) });
    await none.gmail.removeLabel(["m1"], "_sift/would-trash");
    await none.gmail.removeLabel([], "_sift/would-trash");
    expect(none.requests).toHaveLength(2);
  });

  it("creating a label reports a refusal, and one that another instance did not make after all", async () => {
    const refused = provider({ "GET /labels": () => json({}), "POST /labels": () => json({ error: { message: "Invalid label name" } }, 400) });
    await expect(refused.gmail.applyActions(["m1"], { addLabels: ["News"] })).rejects.toThrow("Invalid label name");
    expect(refused.sent("GET /labels")).toHaveLength(1);
    const conflict = provider({ "GET /labels": () => json({}), "POST /labels": () => json({ error: { message: "Label name exists or conflicts" } }, 409) });
    await expect(conflict.gmail.applyActions(["m1"], { addLabels: ["News"] })).rejects.toThrow("exists or conflicts");
    expect(conflict.sent("GET /labels")).toHaveLength(2);
    expect(conflict.sent("POST /messages/batchModify")).toEqual([]);
  });

  it("watching without a label, or adding a forwarding address without permission, says why and asks Gmail for nothing", async () => {
    const { gmail, requests } = provider({});
    await expect(gmail.watch([], "topic")).rejects.toThrow("at least one label");
    await expect(gmail.addForwardingAddress("a@example.com")).rejects.toThrow("isn't set up to add forwarding addresses");
    expect(requests).toEqual([]);
  });
});

describe("the label list", () => {
  it("is read once while it works, and again after a failure", async () => {
    const { gmail, sent } = provider({
      "GET /labels": [() => json({ error: { message: "Not now" } }, 400), () => json({ labels: [{ id: "L1", name: "News" }] })],
      "POST /messages/batchModify": () => new Response(""),
    });
    await expect(gmail.applyActions(["m1"], { addLabels: ["News"] })).rejects.toThrow("Not now");
    await gmail.applyActions(["m1"], { addLabels: ["news"] });
    await gmail.applyActions(["m2"], { addLabels: ["NEWS"] });
    expect(sent("GET /labels")).toHaveLength(2);
    expect(sent("POST /messages/batchModify").map((r) => r.body.addLabelIds)).toEqual([["L1"], ["L1"]]);
  });
});

describe("calls and retries", () => {
  it("names a content type only for a call with a body", async () => {
    const { gmail, requests } = provider({ "GET /labels": () => json({}), "GET /settings/filters": () => json({}), "POST /messages/batchModify": () => new Response("") });
    await gmail.listFilters();
    await gmail.showInInbox(["m1"]);
    expect(requests.map((r) => [r.method, r.headers.get("content-type")])).toEqual([["GET", null], ["GET", null], ["POST", "application/json"]]);
  });

  it("makes three attempts with a growing wait, and retries a plain 500", async () => {
    const { gmail, requests, sleeps } = provider({ "GET /threads/t1": () => json({}, 500) });
    const error = await failure(gmail.getThread("t1", []));
    expect(error).toBeInstanceOf(GmailApiError);
    expect(error).toMatchObject({ status: 500, rateLimited: false });
    expect(requests).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("does not wait after a refusal that will last", async () => {
    const { gmail, requests, sleeps } = provider({ "GET /threads/t1": () => json({}, 400) });
    await failure(gmail.getThread("t1", []));
    expect([requests.length, sleeps]).toEqual([1, []]);
  });

  it("gives an expired token its new one without using up an attempt", async () => {
    const { gmail, requests } = provider({ "GET /threads/t1": [() => json({}, 401), () => json({}, 500), () => json({}, 500), () => json({})] });
    expect(await gmail.getThread("t1", [])).toEqual([]);
    expect(requests).toHaveLength(4);
  });

  it.each([
    ["a list with entries that aren't objects", { error: { errors: [null, "quotaExceeded", 3] } }, false],
    ["an entry without a reason", { error: { details: [{}] } }, false],
    ["no error at all", {}, false],
    ["a limit after other entries", { error: { errors: [null, { reason: "rateLimitExceeded" }] } }, true],
  ])("reads a 403 with %s", async (_what, body, limited) => {
    const { gmail } = provider({ "GET /threads/t1": () => json(body, 403) });
    expect(await failure(gmail.getThread("t1", []))).toMatchObject({ status: 403, rateLimited: limited });
  });

  it("keeps the first 200 characters of Gmail's message, and none when the answer isn't JSON", async () => {
    const long = provider({ "GET /threads/t1": () => json({ error: { message: "x".repeat(300) } }, 400) });
    expect(((await failure(long.gmail.getThread("t1", []))) as Error).message).toBe(`Gmail threads.get failed (400): ${"x".repeat(200)}.`);
    const page = provider({ "GET /threads/t1": () => new Response("<html>", { status: 400 }) });
    expect(((await failure(page.gmail.getThread("t1", []))) as Error).message).toBe("Gmail threads.get failed (400).");
  });
});

describe("buildMime", () => {
  const mail = (over: Partial<OutgoingMessage> = {}): OutgoingMessage => ({ to: ["a@example.com"], subject: "Hi", text: "Hello", ...over });

  it("refuses a message without a recipient", () => {
    expect(() => buildMime(mail({ to: [] }))).toThrow("needs a recipient");
  });

  it("leaves out the reply headers of a message that answers none", () => {
    const head = buildMime(mail({ references: [] })).split("\r\n\r\n")[0]!;
    expect(head.split("\r\n")).toEqual([
      "To: a@example.com",
      "Subject: Hi",
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
    ]);
  });

  it("joins recipients and references as mail programs expect", () => {
    const text = buildMime(mail({ to: ["a@example.com", "b@example.com"], references: ["<1@x>", "<2@x>"] }));
    expect(text).toContain("To: a@example.com, b@example.com\r\n");
    expect(text).toContain("References: <1@x> <2@x>\r\n");
  });

  it("breaks a long body into lines of at most 76 characters that decode to the whole text with mail line ends", () => {
    const text = `${"long line ".repeat(30)}\nsecond\r\nthird`;
    const body = buildMime(mail({ text })).split("\r\n\r\n")[1]!;
    const lines = body.split("\r\n");
    expect(lines.length).toBeGreaterThan(4);
    expect(Math.max(...lines.map((l) => l.length))).toBe(76);
    expect(Buffer.from(lines.join(""), "base64").toString("utf8")).toBe(`${"long line ".repeat(30)}\r\nsecond\r\nthird`);
  });

  it.each(["Subject: x", "X-", "x-lower", "Bcc", "X-A b"])("refuses the extra header %j", (name) => {
    expect(() => buildMime(mail({ headers: { [name]: "v" } }))).toThrow("must be an X- header name");
  });
});
