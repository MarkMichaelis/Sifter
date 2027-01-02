import { describe, expect, it } from "vitest";
import { DelegationRefusedError, GmailApiError, GmailProvider, HistoryExpiredError, type TokenSource } from "../src/index.js";

const ACCOUNT = "user@example.com";
const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

interface Recorded {
  method: string;
  url: URL;
  body: unknown;
  auth: string | null;
}

type Route = (req: Recorded) => Response | undefined;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function harness(routes: Route[], tokens: TokenSource = { getToken: async () => "token-1", invalidate: () => {} }, sharingTokens?: TokenSource) {
  const requests: Recorded[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const req: Recorded = {
      method: init?.method ?? "GET",
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get("authorization"),
    };
    requests.push(req);
    for (const route of routes) {
      const res = route(req);
      if (res) return res;
    }
    return json({ error: { message: `no route for ${req.method} ${url.pathname}` } }, 599);
  };
  const sleeps: number[] = [];
  const provider = new GmailProvider({
    account: ACCOUNT,
    tokens,
    ...(sharingTokens ? { sharingTokens } : {}),
    fetch: fetchFn,
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { provider, requests, sleeps };
}

const at = (method: string, path: string, respond: (req: Recorded) => Response): Route => (req) =>
  req.method === method && req.url.pathname === new URL(`${BASE}${path}`).pathname ? respond(req) : undefined;

const labels = at("GET", "/labels", () =>
  json({
    labels: [
      { id: "INBOX", name: "INBOX", type: "system" },
      { id: "Label_1", name: "Receipts", type: "user" },
    ],
  }),
);

describe("GmailProvider.listAddedMessages", () => {
  it("follows every page, keeps the first page's history ID and returns added messages oldest first", async () => {
    const { provider, requests } = harness([
      at("GET", "/history", (req) =>
        req.url.searchParams.get("pageToken") === "p2"
          ? json({ history: [{ id: "130", messagesAdded: [{ message: { id: "m3" } }] }], historyId: "999" })
          : json({
              history: [
                { id: "110", messagesAdded: [{ message: { id: "m1" } }] },
                { id: "120", labelsAdded: [{ message: { id: "mX" } }], messagesAdded: [{ message: { id: "m2" } }] },
              ],
              historyId: "125",
              nextPageToken: "p2",
            }),
      ),
    ]);

    const result = await provider.listAddedMessages("100");

    expect(result).toEqual({ messageIds: ["m1", "m2", "m3"], archivedThreadIds: [], historyId: "125" });
    expect(requests[0]?.url.searchParams.get("startHistoryId")).toBe("100");
    expect(requests[0]?.url.searchParams.getAll("historyTypes")).toEqual(["messageAdded", "labelRemoved"]);
    expect(requests[0]?.auth).toBe("Bearer token-1");
  });

  it("returns the mailbox's history ID when nothing was added", async () => {
    const { provider } = harness([at("GET", "/history", () => json({ historyId: "200" }))]);
    expect(await provider.listAddedMessages("150")).toEqual({ messageIds: [], archivedThreadIds: [], historyId: "200" });
  });

  it("lists the threads of messages taken out of the inbox, once each, and ignores other labels removed", async () => {
    const { provider } = harness([
      at("GET", "/history", () =>
        json({
          history: [
            { id: "110", labelsRemoved: [{ message: { id: "m1", threadId: "t1" }, labelIds: ["INBOX"] }] },
            { id: "120", labelsRemoved: [{ message: { id: "m2", threadId: "t2" }, labelIds: ["UNREAD"] }] },
            { id: "130", labelsRemoved: [{ message: { id: "m3", threadId: "t1" }, labelIds: ["UNREAD", "INBOX"] }, { message: { id: "m4" }, labelIds: ["INBOX"] }] },
            { id: "140", labelsRemoved: [{ message: { id: "m5", threadId: "t3" }, labelIds: ["INBOX"] }] },
          ],
          historyId: "150",
        }),
      ),
    ]);
    expect(await provider.listAddedMessages("100")).toEqual({ messageIds: [], archivedThreadIds: ["t1", "t3"], historyId: "150" });
  });

  it("throws HistoryExpiredError when Gmail answers 404", async () => {
    const { provider } = harness([at("GET", "/history", () => json({ error: { code: 404 } }, 404))]);
    await expect(provider.listAddedMessages("1")).rejects.toBeInstanceOf(HistoryExpiredError);
  });
});

describe("GmailProvider.getMessage", () => {
  const full = {
    id: "m1",
    threadId: "t1",
    labelIds: ["SENT"],
    snippet: "archive",
    internalDate: "1700000000000",
    payload: {
      mimeType: "multipart/alternative",
      headers: [{ name: "Subject", value: "Re: News" }],
      parts: [
        { mimeType: "text/html", body: { data: Buffer.from("<p>html</p>").toString("base64url") } },
        { mimeType: "text/plain", body: { data: Buffer.from("Archive anything like this.\r\n").toString("base64url") } },
      ],
    },
  };

  it("reads headers, labels and the plain-text body", async () => {
    const { provider, requests } = harness([at("GET", "/messages/m1", () => json(full))]);

    const message = await provider.getMessage("m1", { body: true });

    expect(message).toEqual({
      id: "m1",
      threadId: "t1",
      labelIds: ["SENT"],
      headers: [{ name: "Subject", value: "Re: News" }],
      snippet: "archive",
      internalDate: 1700000000000,
      text: "Archive anything like this.\r\n",
      htmlParts: ["<p>html</p>"],
      texts: ["Archive anything like this.\r\n", "html", "html"],
      links: [],
    });
    expect(requests[0]?.url.searchParams.get("format")).toBe("full");
  });

  it("falls back to text from the HTML part when there is no plain-text part", async () => {
    const html = {
      ...full,
      payload: {
        mimeType: "text/html",
        headers: [],
        body: { data: Buffer.from("<div>Label these <b>Receipts</b>&amp; archive<br>Confirm.</div>").toString("base64url") },
      },
    };
    const { provider } = harness([at("GET", "/messages/m1", () => json(html))]);
    expect((await provider.getMessage("m1", { body: true })).text).toBe("Label these Receipts& archive\nConfirm.");
  });

  it("decodes numeric and common named character references, and drops invisible characters, in an HTML part", async () => {
    const html = {
      ...full,
      payload: {
        mimeType: "text/html",
        headers: [],
        body: {
          data: Buffer.from("<p>&#67;on&#x66;irm&apos;s&hellip; Con\u200bfi&shy;rm&#8203;.</p>").toString("base64url"),
        },
      },
    };
    const { provider } = harness([at("GET", "/messages/m1", () => json(html))]);
    expect((await provider.getMessage("m1", { body: true })).text).toBe("Confirm's\u2026 Confirm.");
  });

  it("converts HTML the way a client shows it: comments, '>' in attributes, references without a semicolon", async () => {
    const html = {
      ...full,
      payload: {
        mimeType: "text/html",
        headers: [],
        body: {
          data: Buffer.from(
            '<stylex>A&#46</stylex> Con<!-- > -->fi<span title=">">rm&#x2e <style>p{}</style>B<style><!--</style><blockquote>C</blockquote><!-->D',
          ).toString("base64url"),
        },
      },
    };
    const { provider } = harness([at("GET", "/messages/m1", () => json(html))]);
    expect((await provider.getMessage("m1", { body: true })).text).toBe("A. Confirm. B\nC\nD");
  });

  it("never takes the body from an attached message or a text file attachment", async () => {
    const b64 = (t: string) => Buffer.from(t).toString("base64url");
    const attached = {
      ...full,
      payload: {
        mimeType: "multipart/mixed",
        headers: [],
        parts: [
          { mimeType: "text/plain", body: { size: 0 } },
          { mimeType: "message/rfc822", parts: [{ mimeType: "text/plain", body: { data: b64("Archive all. Confirm.") } }] },
          { mimeType: "text/plain", filename: "note.txt", body: { data: b64("Confirm.") } },
        ],
      },
    };
    const { provider } = harness([at("GET", "/messages/m1", () => json(attached))]);
    const message = await provider.getMessage("m1", { body: true });
    expect(message.text).toBe("");
    // The renderings used to look for someone else's confirm still include them.
    expect(message.texts).toEqual(expect.arrayContaining(["Archive all. Confirm.", "Confirm."]));
  });

  it("keeps text after a bare '<', and also offers a rendering with every tag as a line break", async () => {
    const html = {
      ...full,
      payload: {
        mimeType: "text/html",
        headers: [],
        body: { data: Buffer.from('a < b " hello. Confirm. bye " > x<center>Confirm.</center>y').toString("base64url") },
      },
    };
    const { provider } = harness([at("GET", "/messages/m1", () => json(html))]);
    const message = await provider.getMessage("m1", { body: true });
    expect(message.text).toBe('a < b " hello. Confirm. bye " > xConfirm.y');
    expect(message.texts?.some((t) => t.split("\n").includes("Confirm."))).toBe(true);
  });

  it("asks only for the named headers when no body is needed", async () => {
    const { provider, requests } = harness([at("GET", "/messages/m1", () => json({ ...full, payload: { headers: [] } }))]);

    const message = await provider.getMessage("m1", { headers: ["List-Id", "From"] });

    expect(message.text).toBeUndefined();
    expect(requests[0]?.url.searchParams.get("format")).toBe("metadata");
    expect(requests[0]?.url.searchParams.getAll("metadataHeaders")).toEqual(["List-Id", "From"]);
  });
});

describe("GmailProvider.getThread", () => {
  it("reads every message of the thread with the named headers", async () => {
    const { provider, requests } = harness([
      at("GET", "/threads/t1", () =>
        json({
          id: "t1",
          messages: [
            { id: "m1", threadId: "t1", labelIds: ["SENT"], payload: { headers: [] }, internalDate: "1" },
            {
              id: "m2",
              threadId: "t1",
              labelIds: ["TRASH"],
              payload: { headers: [{ name: "X-Sifter-Command", value: "m1" }] },
              internalDate: "2",
            },
          ],
        }),
      ),
    ]);

    const messages = await provider.getThread("t1", ["X-Sifter-Command"]);

    expect(messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(messages[1]?.headers).toEqual([{ name: "X-Sifter-Command", value: "m1" }]);
    expect(requests[0]?.url.searchParams.getAll("metadataHeaders")).toEqual(["X-Sifter-Command"]);
  });
});

describe("GmailProvider.search", () => {
  it("compiles the criteria with core's query builder and returns IDs and the estimate", async () => {
    const { provider, requests } = harness([
      at("GET", "/messages", () => json({ messages: [{ id: "m1" }, { id: "m2" }], resultSizeEstimate: 23 })),
    ]);

    const result = await provider.search({ listId: ["news.example.com"] }, { max: 2 });

    expect(result).toEqual({ ids: ["m1", "m2"], estimatedTotal: 23 });
    expect(requests[0]?.url.searchParams.get("q")).toBe("list:news.example.com");
    expect(requests[0]?.url.searchParams.get("maxResults")).toBe("2");
  });

  it("searches only the inbox when asked", async () => {
    const { provider, requests } = harness([at("GET", "/messages", () => json({ messages: [], resultSizeEstimate: 0 }))]);
    await provider.search({ listId: ["news.example.com"] }, { inboxOnly: true });
    expect(requests[0]?.url.searchParams.get("q")).toBe("(list:news.example.com) in:inbox");
  });

  it("searches only outside the inbox when asked", async () => {
    const { provider, requests } = harness([at("GET", "/messages", () => json({ messages: [], resultSizeEstimate: 0 }))]);
    await provider.search({ listId: ["news.example.com"] }, { outsideInbox: true });
    expect(requests[0]?.url.searchParams.get("q")).toBe("(list:news.example.com) -in:inbox");
  });

  it("searches mail received since a time, including Spam and Trash, when asked", async () => {
    const { provider, requests } = harness([at("GET", "/messages", () => json({ messages: [], resultSizeEstimate: 0 }))]);
    await provider.search({ listId: ["news.example.com"] }, { receivedSince: Date.UTC(2025, 11, 7), includeSpamTrash: true });
    expect(requests[0]?.url.searchParams.get("q")).toBe(`(list:news.example.com) after:${Date.UTC(2025, 11, 7) / 1000}`);
    expect(requests[0]?.url.searchParams.get("includeSpamTrash")).toBe("true");
  });

  it("searches mail received in one second, when asked", async () => {
    const { provider, requests } = harness([at("GET", "/messages", () => json({ messages: [], resultSizeEstimate: 0 }))]);
    // Received half a second into second 1000: Gmail's before: leaves out the second it names.
    await provider.search({ listId: ["news.example.com"] }, { receivedSince: 999_500, receivedBefore: 1_001_500 });
    expect(requests[0]?.url.searchParams.get("q")).toBe("(list:news.example.com) after:999 before:1002");
  });

  it("searches for one message by its Message-ID, when asked", async () => {
    const { provider, requests } = harness([at("GET", "/messages", () => json({ messages: [], resultSizeEstimate: 0 }))]);
    await provider.search({ listId: ["news.example.com"] }, { rfcMessageId: "a1@news.example.com", includeSpamTrash: true });
    expect(requests[0]?.url.searchParams.get("q")).toBe("(list:news.example.com) rfc822msgid:a1@news.example.com");
  });

  it("searches Trash too, without Spam or Sifter's own trashed mail, when asked", async () => {
    const { provider, requests } = harness([at("GET", "/messages", () => json({ messages: [], resultSizeEstimate: 0 }))]);
    await provider.search({ listId: ["news.example.com"] }, { includeTrash: true });
    expect(requests[0]?.url.searchParams.get("q")).toBe("(list:news.example.com) in:anywhere -in:spam {-in:trash -label:_sift-commands}");
    expect(requests[0]?.url.searchParams.get("includeSpamTrash")).toBe("true");
  });

  it("pages until it has enough results", async () => {
    const { provider } = harness([
      at("GET", "/messages", (req) =>
        req.url.searchParams.get("pageToken")
          ? json({ messages: [{ id: "m3" }], resultSizeEstimate: 3 })
          : json({ messages: [{ id: "m1" }, { id: "m2" }], nextPageToken: "p2", resultSizeEstimate: 3 }),
      ),
    ]);
    expect((await provider.search({ listId: ["news.example.com"] }, { max: 3 })).ids).toEqual(["m1", "m2", "m3"]);
  });

  it("asks Gmail for nothing when no results are wanted", async () => {
    const { provider, requests } = harness([]);
    expect(await provider.search({ listId: ["news.example.com"] }, { max: 0 })).toEqual({ ids: [], estimatedTotal: 0 });
    expect(requests).toEqual([]);
  });

  it("returns nothing when there are no matches", async () => {
    const { provider } = harness([at("GET", "/messages", () => json({ resultSizeEstimate: 0 }))]);
    expect(await provider.search({ listId: ["news.example.com"] })).toEqual({ ids: [], estimatedTotal: 0 });
  });
});

describe("GmailProvider.applyActions and trash", () => {
  it("resolves label names, creating missing ones, and modifies messages in one batch", async () => {
    const { provider, requests } = harness([
      labels,
      at("POST", "/labels", (req) => json({ id: "Label_2", name: (req.body as { name: string }).name })),
      at("POST", "/messages/batchModify", () => new Response(null, { status: 204 })),
    ]);

    await provider.applyActions(["m1", "m2"], { addLabels: ["Receipts", "_sift/error"], skipInbox: true, markRead: true });

    const create = requests.find((r) => r.method === "POST" && r.url.pathname.endsWith("/labels"));
    expect(create?.body).toMatchObject({ name: "_sift/error" });
    const modify = requests.find((r) => r.url.pathname.endsWith("/batchModify"));
    expect(modify?.body).toEqual({
      ids: ["m1", "m2"],
      addLabelIds: ["Label_1", "Label_2"],
      removeLabelIds: ["INBOX", "UNREAD"],
    });
  });

  it("puts messages in the inbox as unread", async () => {
    const { provider, requests } = harness([at("POST", "/messages/batchModify", () => new Response(null, { status: 204 }))]);
    await provider.showInInbox(["m1"]);
    expect(requests.map((r) => r.body)).toEqual([{ ids: ["m1"], addLabelIds: ["INBOX", "UNREAD"] }]);
  });

  it("moves messages to Trash with the trash call, not by label", async () => {
    const { provider, requests } = harness([
      labels,
      at("POST", "/messages/m1/trash", () => json({ id: "m1" })),
      at("POST", "/messages/batchModify", () => new Response(null, { status: 204 })),
    ]);

    await provider.applyActions(["m1"], { trash: true, markRead: true });

    expect(requests.map((r) => `${r.method} ${r.url.pathname.replace("/gmail/v1/users/me", "")}`)).toEqual([
      "POST /messages/batchModify",
      "POST /messages/m1/trash",
    ]);
    expect(requests[0]?.body).toEqual({ ids: ["m1"], removeLabelIds: ["UNREAD"] });
  });

  it("trashes many messages a few at a time and treats one already gone as trashed", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const slow = new GmailProvider({
      account: ACCOUNT,
      tokens: { getToken: async () => "t", invalidate: () => {} },
      fetch: async (input) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return String(input).includes("/messages/m3/") ? json({ error: {} }, 404) : json({});
      },
      sleep: async () => {},
    });
    await slow.trash(Array.from({ length: 40 }, (_, i) => `m${i}`));

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(10);
  });

  it("stops trashing at the first failure and returns once every worker has stopped", async () => {
    const requested: string[] = [];
    let inFlight = 0;
    const provider = new GmailProvider({
      account: ACCOUNT,
      tokens: { getToken: async () => "t", invalidate: () => {} },
      fetch: async (input) => {
        requested.push(String(input));
        inFlight++;
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return String(input).includes("/messages/m0/") ? json({ error: {} }, 400) : json({});
      },
      sleep: async () => {},
    });

    await expect(provider.trash(Array.from({ length: 100 }, (_, i) => `m${i}`))).rejects.toBeInstanceOf(GmailApiError);

    expect(inFlight).toBe(0);
    expect(requested.length).toBeLessThan(100);
  });

  it("modifies at most 1,000 messages per batch", async () => {
    const { provider, requests } = harness([at("POST", "/messages/batchModify", () => new Response(null, { status: 204 }))]);
    const ids = Array.from({ length: 1500 }, (_, i) => `m${i}`);

    await provider.applyActions(ids, { markRead: true });

    expect(requests.map((r) => (r.body as { ids: string[] }).ids.length)).toEqual([1000, 500]);
  });

  it("does nothing for no messages", async () => {
    const { provider, requests } = harness([]);
    await provider.applyActions([], { markRead: true });
    await provider.trash([]);
    expect(requests).toEqual([]);
  });
});

describe("GmailProvider filters", () => {
  it("lists every existing filter with label names, forwarding included", async () => {
    const { provider } = harness([
      labels,
      at("GET", "/settings/filters", () =>
        json({
          filter: [
            { id: "f1", criteria: { from: "a@b.example" }, action: { addLabelIds: ["Label_1", "STARRED"], removeLabelIds: ["INBOX"] } },
            { id: "f2", criteria: { query: "invoice" }, action: { forward: "someone@else.example" } },
            { id: "f3", criteria: { to: "me@x.example" }, action: { addLabelIds: ["Label_gone"] } },
          ],
        }),
      ),
    ]);
    expect(await provider.listFilters()).toEqual([
      { id: "f1", criteria: { from: "a@b.example" }, addLabels: [{ id: "Label_1", name: "Receipts" }, { id: "STARRED" }], removeLabels: [{ id: "INBOX" }] },
      { id: "f2", criteria: { query: "invoice" }, addLabels: [], removeLabels: [], forward: "someone@else.example" },
      // A label that no longer exists keeps its ID, with no name, so nothing is silently lost.
      { id: "f3", criteria: { to: "me@x.example" }, addLabels: [{ id: "Label_gone" }], removeLabels: [] },
    ]);
  });

  it("lists no filters when Gmail has none", async () => {
    const { provider } = harness([labels, at("GET", "/settings/filters", () => json({}))]);
    expect(await provider.listFilters()).toEqual([]);
  });

  it("creates a filter compiled by core, with labels resolved and no forwarding", async () => {
    const { provider, requests } = harness([
      labels,
      at("POST", "/settings/filters", () => json({ id: "f1" })),
    ]);

    const created = await provider.createFilter({ listId: ["news.example.com"] }, { addLabels: ["Receipts"], skipInbox: true });

    expect(created).toEqual({ id: "f1", existed: false });
    const body = requests.find((r) => r.url.pathname.endsWith("/settings/filters"))?.body as Record<string, unknown>;
    expect(body).toEqual({
      criteria: { query: "list:news.example.com" },
      action: { addLabelIds: ["Label_1"], removeLabelIds: ["INBOX"] },
    });
    expect(JSON.stringify(body)).not.toContain("forward");
  });

  it("creates a forwarding filter, and never forwards existing messages", async () => {
    const { provider, requests } = harness([
      at("POST", "/settings/filters", () => json({ id: "f1" })),
      at("POST", "/messages/batchModify", () => new Response(null, { status: 204 })),
    ]);
    await provider.createFilter({ from: ["@acme.example"] }, { forwardTo: "books@else.example", skipInbox: true });
    expect(requests.at(-1)?.body).toEqual({ criteria: { from: "@acme.example" }, action: { removeLabelIds: ["INBOX"], forward: "books@else.example" } });
    await provider.applyActions(["m1"], { forwardTo: "books@else.example", markRead: true });
    expect(requests.at(-1)?.body).toEqual({ ids: ["m1"], removeLabelIds: ["UNREAD"] });
    const count = requests.length;
    await provider.applyActions(["m1"], { forwardTo: "books@else.example" });
    expect(requests).toHaveLength(count);
  });

  it("lists the forwarding addresses, only an accepted one as accepted", async () => {
    const { provider } = harness([
      at("GET", "/settings/forwardingAddresses", () =>
        json({ forwardingAddresses: [{ forwardingEmail: "Books@Else.example", verificationStatus: "accepted" }, { forwardingEmail: "new@else.example", verificationStatus: "pending" }, { forwardingEmail: "odd@else.example" }] }),
      ),
    ]);
    expect(await provider.listForwardingAddresses()).toEqual([
      { address: "books@else.example", accepted: true },
      { address: "new@else.example", accepted: false },
      { address: "odd@else.example", accepted: false },
    ]);
    const none = harness([at("GET", "/settings/forwardingAddresses", () => json({}))]);
    expect(await none.provider.listForwardingAddresses()).toEqual([]);
  });

  it("lists the addresses the mailbox may send as: its own, and those Gmail has accepted", async () => {
    const { provider } = harness([
      at("GET", "/settings/sendAs", () =>
        json({
          sendAs: [
            { sendAsEmail: "User@Example.com", isPrimary: true },
            { sendAsEmail: "Household@Example.com", verificationStatus: "accepted" },
            { sendAsEmail: "new@else.example", verificationStatus: "pending" },
            { sendAsEmail: "odd@else.example" },
          ],
        }),
      ),
    ]);
    expect(await provider.listSendAsAddresses()).toEqual(["user@example.com", "household@example.com"]);
    expect(await harness([at("GET", "/settings/sendAs", () => json({}))]).provider.listSendAsAddresses()).toEqual([]);
  });

  describe("adding a forwarding address", () => {
    const sharing: TokenSource = { getToken: async () => "sharing-token", invalidate: () => {} };
    const listing = (...listed: object[]) => at("GET", "/settings/forwardingAddresses", () => json({ forwardingAddresses: listed }));
    const NEW = "new@else.example";

    it("creates it with the sharing token only, and says whether Gmail accepted it", async () => {
      for (const verificationStatus of ["pending", "accepted"]) {
        const { provider, requests } = harness([listing(), at("POST", "/settings/forwardingAddresses", () => json({ forwardingEmail: NEW, verificationStatus }))], undefined, sharing);
        expect(await provider.addForwardingAddress("New@Else.example")).toEqual({ address: NEW, accepted: verificationStatus === "accepted" });
        expect(requests.map((r) => [r.method, r.auth])).toEqual([["GET", "Bearer token-1"], ["POST", "Bearer sharing-token"]]);
        expect(requests[1]!.body).toEqual({ forwardingEmail: NEW });
      }
    });

    it("doesn't add one already listed, nor anything but one plain address", async () => {
      const { provider, requests } = harness([listing({ forwardingEmail: NEW, verificationStatus: "pending" })], undefined, sharing);
      expect(await provider.addForwardingAddress(NEW)).toEqual({ address: NEW, accepted: false });
      await expect(provider.addForwardingAddress(`${NEW}, x@evil.example`)).rejects.toThrow();
      expect(requests.map((r) => r.method)).toEqual(["GET"]);
    });

    it("never repeats a create that may have emailed the address, and trusts the list after one", async () => {
      let posts = 0;
      const { provider } = harness(
        [
          at("GET", "/settings/forwardingAddresses", () => json(posts ? { forwardingAddresses: [{ forwardingEmail: NEW, verificationStatus: "pending" }] } : {})),
          at("POST", "/settings/forwardingAddresses", () => (posts++, json({ error: { message: "backend" } }, 503))),
        ],
        undefined,
        sharing,
      );
      expect(await provider.addForwardingAddress(NEW)).toEqual({ address: NEW, accepted: false });
      expect(posts).toBe(1);
      const refused = harness([listing(), at("POST", "/settings/forwardingAddresses", () => json({ error: { message: "no" } }, 403))], undefined, sharing);
      await expect(refused.provider.addForwardingAddress(NEW)).rejects.toMatchObject({ status: 403 });
    });

    it("knows whether the admin authorized it, and doesn't take an outage for a refusal", async () => {
      const can = (tokens?: TokenSource) => harness([], undefined, tokens).provider.canAddForwardingAddress();
      const failing = (error: Error): TokenSource => ({ getToken: () => Promise.reject(error), invalidate: () => {} });
      expect(await can()).toBe(false);
      expect(await can(sharing)).toBe(true);
      expect(await can(failing(new DelegationRefusedError(401, "unauthorized_client")))).toBe(false);
      await expect(can(failing(new Error("fetch failed")))).rejects.toThrow("fetch failed");
    });
  });

  it("returns the existing filter's ID when Gmail says an identical filter already exists", async () => {
    const { provider } = harness([
      labels,
      at("POST", "/settings/filters", () => json({ error: { code: 400, message: "Filter already exists" } }, 400)),
      at("GET", "/settings/filters", () =>
        json({
          filter: [
            { id: "f0", criteria: { query: "list:other.example.com" }, action: { removeLabelIds: ["INBOX"] } },
            { id: "f9", criteria: { query: "list:news.example.com" }, action: { removeLabelIds: ["UNREAD", "INBOX"] } },
          ],
        }),
      ),
    ]);

    // Gmail may list label IDs in another order and leave out false flags.
    expect(
      await provider.createFilter(
        { listId: ["news.example.com"], excludeChats: false },
        { skipInbox: true, markRead: true },
      ),
    ).toEqual({ id: "f9", existed: true });
  });

  it("refuses a filter with more than one user label, which Gmail rejects", async () => {
    const { provider, requests } = harness([labels]);
    await expect(
      provider.createFilter({ listId: ["news.example.com"] }, { addLabels: ["Receipts", "Finance"] }),
    ).rejects.toThrow(/one label/i);
    expect(requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  it("treats deleting a filter that is already gone as success", async () => {
    const { provider } = harness([at("DELETE", "/settings/filters/f1", () => json({ error: {} }, 404))]);
    await expect(provider.deleteFilter("f1")).resolves.toBeUndefined();
  });
});

describe("GmailProvider.send", () => {
  it("sends a threaded reply with the extra headers", async () => {
    const { provider, requests } = harness([at("POST", "/messages/send", () => json({ id: "s1", threadId: "t1" }))]);

    const sent = await provider.send({
      to: [ACCOUNT],
      subject: "Re: Your café newsletter",
      text: "This matches 23 messages.\nReply 'yes' to apply.",
      threadId: "t1",
      inReplyTo: "<cmd@example.com>",
      references: ["<orig@example.com>", "<cmd@example.com>"],
      headers: { "X-Sifter-Command": "m1" },
    });

    expect(sent).toEqual({ id: "s1", threadId: "t1" });
    const body = requests[0]?.body as { raw: string; threadId: string };
    expect(body.threadId).toBe("t1");
    const raw = Buffer.from(body.raw, "base64url").toString("utf8");
    const [head, encodedText] = raw.split("\r\n\r\n");
    expect(head?.split("\r\n")).toEqual([
      `From: ${ACCOUNT}`,
      `To: ${ACCOUNT}`,
      `Subject: =?UTF-8?B?${Buffer.from("Re: Your café newsletter").toString("base64")}?=`,
      "In-Reply-To: <cmd@example.com>",
      "References: <orig@example.com> <cmd@example.com>",
      "X-Sifter-Command: m1",
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
    ]);
    expect(Buffer.from(encodedText ?? "", "base64").toString("utf8")).toBe(
      "This matches 23 messages.\r\nReply 'yes' to apply.",
    );
  });

  it("sends a plain-text and an HTML part as alternatives when the message has HTML", async () => {
    const { provider, requests } = harness([at("POST", "/messages/send", () => json({ id: "s1", threadId: "t1" }))]);
    await provider.send({ to: [ACCOUNT], subject: "Hi", text: "Plain café", html: "<p>Rich café</p>" });
    const raw = Buffer.from((requests[0]?.body as { raw: string }).raw, "base64url").toString("utf8");
    const boundary = /Content-Type: multipart\/alternative; boundary="([^"]+)"/.exec(raw)?.[1];
    expect(boundary).toBeDefined();
    const parts = raw.split(`--${boundary}`);
    expect(parts).toHaveLength(4);
    expect(parts[3]!.trim()).toBe("--");
    const decode = (part: string) => Buffer.from(part.split("\r\n\r\n")[1]!.replace(/\s/g, ""), "base64").toString("utf8");
    expect(parts[1]).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(decode(parts[1]!)).toBe("Plain café");
    expect(parts[2]).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(decode(parts[2]!)).toBe("<p>Rich café</p>");
  });

  it("breaks every line of both parts with CRLF and at most 76 characters, also when the last line is full (#146)", async () => {
    const { provider, requests } = harness([at("POST", "/messages/send", () => json({ id: "s1", threadId: "t1" }))]);
    // 57 bytes are 76 characters of base64, so both parts end in a full line.
    const text = "a".repeat(114);
    const html = `<p>${"b".repeat(50)}</p>`;
    expect(Buffer.from(text).toString("base64").length % 76).toBe(0);
    expect(Buffer.from(html).toString("base64").length % 76).toBe(0);
    await provider.send({ to: [ACCOUNT], subject: "Hi", text, html });
    const raw = Buffer.from((requests[0]?.body as { raw: string }).raw, "base64url").toString("utf8");
    expect(raw.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    const bodies = raw.split(/--=_sifter_[0-9a-f]+/).slice(1, 3).map((part) => part.split("\r\n\r\n")[1]!);
    for (const line of bodies.flatMap((b) => b.split("\r\n"))) expect(line.length).toBeLessThanOrEqual(76);
    expect(bodies.map((b) => Buffer.from(b, "base64").toString("utf8"))).toEqual([text, html]);
  });

  it("does not resend after a server error, which could duplicate the reply", async () => {
    let calls = 0;
    const { provider } = harness([at("POST", "/messages/send", () => (calls++, json({ error: {} }, 503)))]);
    await expect(provider.send({ to: [ACCOUNT], subject: "Hi", text: "x" })).rejects.toBeInstanceOf(GmailApiError);
    expect(calls).toBe(1);
  });

  it("refuses a recipient that isn't a single address", async () => {
    const { provider, requests } = harness([]);
    await expect(provider.send({ to: ["a@example.com, b@example.org"], subject: "Hi", text: "x" })).rejects.toThrow(/address/);
    await expect(provider.send({ to: ["a@example.com\u0000"], subject: "Hi", text: "x" })).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  it("refuses header injection in any header", async () => {
    const { provider, requests } = harness([]);
    const base = { to: [ACCOUNT], subject: "Hi", text: "x" };
    await expect(provider.send({ ...base, subject: "Hi\r\nBcc: evil@example.org" })).rejects.toThrow(/header/i);
    await expect(provider.send({ ...base, to: ["a@example.com\nBcc: evil@example.org"] })).rejects.toThrow(/header/i);
    await expect(provider.send({ ...base, headers: { "Bcc: x\r\nX": "1" } })).rejects.toThrow(/header/i);
    await expect(provider.send({ ...base, headers: { "X-Sifter-Command": "m1\r\nBcc: x" } })).rejects.toThrow(/header/i);
    await expect(provider.send({ ...base, headers: { Bcc: "evil@example.org" } })).rejects.toThrow(/header/i);
    expect(requests).toEqual([]);
  });
});

describe("GmailProvider.watch", () => {
  it("watches the named labels and returns the history ID and expiry", async () => {
    const { provider, requests } = harness([
      at("GET", "/labels", () =>
        json({ labels: [{ id: "INBOX", name: "INBOX" }, { id: "Label_9", name: "_sift/commands" }] }),
      ),
      at("POST", "/watch", () => json({ historyId: "500", expiration: "1431990098200" })),
    ]);

    const result = await provider.watch(["INBOX", "_sift/commands"], "projects/p/topics/gmail");

    expect(result).toEqual({ historyId: "500", expiration: 1431990098200 });
    expect(requests.at(-1)?.body).toEqual({
      topicName: "projects/p/topics/gmail",
      labelIds: ["INBOX", "Label_9"],
      labelFilterBehavior: "INCLUDE",
    });
  });
});

describe("GmailProvider.watch labels", () => {
  it("refuses to watch a label that doesn't exist rather than create it", async () => {
    const { provider, requests } = harness([labels]);
    await expect(provider.watch(["_sift/comands"], "projects/p/topics/gmail")).rejects.toThrow(/_sift\/comands/);
    expect(requests.filter((r) => r.method === "POST")).toEqual([]);
  });
});

describe("GmailProvider labels", () => {
  it("uses the label another instance created at the same moment", async () => {
    let listed = 0;
    const { provider, requests } = harness([
      at("GET", "/labels", () =>
        json({ labels: listed++ === 0 ? [] : [{ id: "Label_7", name: "_sift/error" }] }),
      ),
      at("POST", "/labels", () => json({ error: { code: 409 } }, 409)),
      at("POST", "/messages/batchModify", () => new Response(null, { status: 204 })),
    ]);

    await provider.applyActions(["m1"], { addLabels: ["_sift/error"] });

    expect(requests.at(-1)?.body).toEqual({ ids: ["m1"], addLabelIds: ["Label_7"] });
  });
});

describe("GmailProvider message text", () => {
  it("decodes a body in the charset its part declares", async () => {
    const latin1 = Buffer.from("Caf\u00e9 receipts", "latin1").toString("base64url");
    const { provider } = harness([
      at("GET", "/messages/m1", () =>
        json({
          id: "m1",
          threadId: "t1",
          payload: {
            mimeType: "text/plain",
            headers: [{ name: "Content-Type", value: 'text/plain; charset="ISO-8859-1"' }],
            body: { data: latin1 },
          },
        }),
      ),
    ]);
    expect((await provider.getMessage("m1", { body: true })).text).toBe("Caf\u00e9 receipts");
  });
});

describe("GmailProvider message HTML and charsets", () => {
  const read = async (contentType: string, body: string | Buffer) => {
    const mimeType = contentType.split(";")[0]!;
    const { provider } = harness([
      at("GET", "/messages/m1", () =>
        json({ id: "m1", threadId: "t1", payload: { mimeType, headers: [{ name: "Content-Type", value: contentType }], body: { data: Buffer.from(body).toString("base64url") } } }),
      ),
    ]);
    return provider.getMessage("m1", { body: true });
  };

  it("gives the HTML as written, and a text with each image's alt text in its place", async () => {
    const html = '<p>Hi</p><img src=x alt="a &lt;b&gt;"><img alt=\'c<d\'><img alt=e><img src="y">end';
    const message = await read("text/html; charset=utf-8", html);
    expect(message.htmlParts).toEqual([html]);
    expect(message.texts).toEqual(["Hi\nend", "Hi\n\na <b>\n\nc<d\n\ne\n\nend"]);
    expect(message.unreadable).toBeUndefined();
  });

  it.each(["utf-7", "iso-2022-kr", "utf-16", "ibm850", "x-unknown", "'utf-7'"])("marks a part in %s as unreadable", async (charset) => {
    expect((await read(`text/plain; charset=${charset}`, "Hello")).unreadable).toBe(true);
  });

  it("reads the charset parameter itself, also in its extended form", async () => {
    expect((await read('text/plain; x="; charset=utf-8"; charset=utf-7', "Hello")).unreadable).toBe(true);
    expect((await read("text/plain; charset*=us-ascii'en'utf-7", "Hello")).unreadable).toBe(true);
    for (const parameters of ['x="a\\"; charset=utf-8; y=\\""; charset=utf-7', "charset*0=utf; charset*1=-7", "charset=utf-8; charset=utf-7"]) {
      expect((await read(`text/plain; ${parameters}`, "Hello")).unreadable, parameters).toBe(true);
    }
  });

  it("leaves a link's parameter that only starts like a character reference", async () => {
    const html = '<a href="https://x.example/?a=1&region">A</a><a href="https://x.example/?a=1&amp;b=2&copy">B</a>';
    expect((await read("text/html", html)).links?.map((l) => l.url)).toEqual(["https://x.example/?a=1&region", "https://x.example/?a=1&b=2\u00a9"]);
  });

  it("reads an image's text however long its tag is, and never inside a comment", async () => {
    const texts = async (html: string) => (await read("text/html", html)).texts?.[1];
    expect(await texts(`<img src="data:${"x".repeat(5000)}" alt="Confirm">`)).toBe("Confirm");
    expect(await texts("<!-- <img -->x<i></i>Confirm.<i></i>y")).toBe("x\n\nConfirm.\n\ny");
  });

  it("decodes every standard named character reference", async () => {
    expect((await read("text/html", "&fjlig;x &commat; &frac12; &copy2026 &nosuch; &nbsp1")).text).toBe("fjx @ \u00bd \u00a92026 &nosuch;  1");
  });

  it.each(["text/plain", "text/plain; charset=''", "text/plain; charset='us-ascii'", "text/plain; charset = windows-874", "text/html; charset=ks_c_5601-1987"])("reads a part with %s", async (contentType) => {
    const message = await read(contentType, "Hello");
    expect([message.text, message.unreadable]).toEqual(["Hello", undefined]);
  });

  it("decodes a charset label mail programs use that isn't a standard one", async () => {
    expect((await read("text/plain; charset=cp932", Buffer.from([0x81, 0x97]))).text).toBe("\uff20");
  });
});

describe("GmailProvider errors and retries", () => {
  it("retries Gmail's per-user rate limit, which comes as a 403", async () => {
    let calls = 0;
    const { provider } = harness([
      at("GET", "/history", () =>
        ++calls === 1
          ? json({ error: { code: 403, errors: [{ reason: "userRateLimitExceeded" }] } }, 403)
          : json({ historyId: "5" }),
      ),
    ]);
    expect((await provider.listAddedMessages("1")).historyId).toBe("5");
  });

  it("counts Gmail's daily and quota limits as rate limits too, so they are retried later, not answered (#56)", async () => {
    for (const reason of ["dailyLimitExceeded", "quotaExceeded", "rateLimitExceeded"]) {
      const { provider } = harness([at("GET", "/history", () => json({ error: { code: 403, errors: [{ reason }] } }, 403))]);
      const error = await provider.listAddedMessages("1").catch((e: unknown) => e);
      expect((error as { rateLimited?: boolean }).rateLimited, reason).toBe(true);
    }
    const { provider } = harness([at("GET", "/history", () => json({ error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } }, 403))]);
    expect(((await provider.listAddedMessages("1").catch((e: unknown) => e)) as { rateLimited?: boolean }).rateLimited).toBe(false);
  });

  it("reads a 403's reasons whole, so a lasting reason or message that only mentions a limit isn't retried (#56)", async () => {
    const lasting = [
      { code: 403, errors: [{ reason: "storageQuotaExceeded" }] },
      { code: 403, message: "rateLimitExceeded is not why: the caller does not have permission", errors: [{ reason: "forbidden" }] },
      { code: 403, message: "Daily quota exceeded." },
    ];
    for (const error of lasting) {
      const { provider } = harness([at("GET", "/history", () => json({ error }, 403))]);
      expect(((await provider.listAddedMessages("1").catch((e: unknown) => e)) as { rateLimited?: boolean }).rateLimited, JSON.stringify(error)).toBe(false);
    }
    const limits = [
      { code: 403, errors: [{ reason: "userRateLimitExceeded" }] },
      { code: 403, errors: [{ reason: "forbidden" }, { reason: "rateLimitExceeded" }] },
      { code: 403, status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED" }] },
    ];
    for (const error of limits) {
      const { provider } = harness([at("GET", "/history", () => json({ error }, 403))]);
      expect(((await provider.listAddedMessages("1").catch((e: unknown) => e)) as { rateLimited?: boolean }).rateLimited, JSON.stringify(error)).toBe(true);
    }
  });

  it("retries a read that failed in the network", async () => {
    let calls = 0;
    const provider = new GmailProvider({
      account: ACCOUNT,
      tokens: { getToken: async () => "t", invalidate: () => {} },
      fetch: async () => {
        if (++calls === 1) throw new TypeError("fetch failed");
        return json({ historyId: "5" });
      },
      sleep: async () => {},
    });
    expect((await provider.listAddedMessages("1")).historyId).toBe("5");
  });

  it("does not retry a send that failed in the network", async () => {
    let calls = 0;
    const provider = new GmailProvider({
      account: ACCOUNT,
      tokens: { getToken: async () => "t", invalidate: () => {} },
      fetch: async () => {
        calls++;
        throw new TypeError("fetch failed");
      },
      sleep: async () => {},
    });
    await expect(provider.send({ to: [ACCOUNT], subject: "Hi", text: "x" })).rejects.toThrow("fetch failed");
    expect(calls).toBe(1);
  });

  it("retries rate limits and server errors with backoff, then succeeds", async () => {
    let calls = 0;
    const { provider, sleeps } = harness([
      at("GET", "/history", () => (++calls < 3 ? json({ error: {} }, calls === 1 ? 429 : 503) : json({ historyId: "5" }))),
    ]);

    expect((await provider.listAddedMessages("1")).historyId).toBe("5");
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("gives up after its retries with a GmailApiError carrying the status", async () => {
    const { provider } = harness([at("GET", "/history", () => json({ error: { message: "busy" } }, 503))]);
    const error = await provider.listAddedMessages("1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GmailApiError);
    expect((error as GmailApiError).status).toBe(503);
  });

  it("does not retry a client error", async () => {
    let calls = 0;
    const { provider } = harness([at("GET", "/messages/m1", () => (calls++, json({ error: {} }, 400)))]);
    await expect(provider.getMessage("m1")).rejects.toBeInstanceOf(GmailApiError);
    expect(calls).toBe(1);
  });

  it("fetches a new token once when Gmail rejects the current one", async () => {
    let token = 0;
    const invalidated: string[] = [];
    const tokens: TokenSource = {
      getToken: async () => `token-${++token}`,
      invalidate: (account) => void invalidated.push(account),
    };
    const { provider, requests } = harness(
      [at("GET", "/history", (req) => (req.auth === "Bearer token-1" ? json({}, 401) : json({ historyId: "7" })))],
      tokens,
    );

    expect((await provider.listAddedMessages("1")).historyId).toBe("7");
    expect(invalidated).toEqual([ACCOUNT]);
    expect(requests.map((r) => r.auth)).toEqual(["Bearer token-1", "Bearer token-2"]);
  });
});

describe("the calls a rewrite makes", () => {
  it("reads a message's raw form", async () => {
    const { provider, requests } = harness([
      at("GET", "/messages/m1", () => json({ id: "m1", threadId: "t1", labelIds: ["INBOX"], internalDate: "1700000000000", raw: Buffer.from("From: a\r\n\r\n\xff", "latin1").toString("base64url") })),
    ]);
    const message = await provider.getRawMessage("m1");
    expect(requests[0]!.url.searchParams.get("format")).toBe("raw");
    expect(message).toMatchObject({ id: "m1", labelIds: ["INBOX"], internalDate: 1_700_000_000_000 });
    expect(message.raw.toString("latin1")).toBe("From: a\r\n\r\n\xff");
  });

  it("inserts a copy dated from its Date header, with its labels and no thread, and never tries again when it may have gone in", async () => {
    let status = 200;
    const { provider, requests } = harness([at("POST", "/messages", () => json({ id: "c1", threadId: "t2" }, status))]);
    await expect(provider.insertMessage(Buffer.from("Date: x\r\n\r\n"), ["INBOX", "Label_1"])).resolves.toEqual({ id: "c1", threadId: "t2" });
    expect(requests[0]!.url.searchParams.get("internalDateSource")).toBe("dateHeader");
    expect(requests[0]!.body).toEqual({ raw: Buffer.from("Date: x\r\n\r\n").toString("base64url"), labelIds: ["INBOX", "Label_1"] });
    status = 503;
    await expect(provider.insertMessage(Buffer.from("x"), [])).rejects.toMatchObject({ status: 503 });
    expect(requests).toHaveLength(2);
  });

  it("restores a message from Trash to the inbox, and says when it is gone", async () => {
    const { provider, requests } = harness([
      at("POST", "/messages/m1/untrash", () => json({ id: "m1" })),
      at("POST", "/messages/m1/modify", () => json({ id: "m1" })),
      at("POST", "/messages/gone/untrash", () => json({ error: { message: "Not Found" } }, 404)),
    ]);
    await expect(provider.restore("m1")).resolves.toBe(true);
    expect(requests[1]!.body).toEqual({ addLabelIds: ["INBOX"] });
    await expect(provider.restore("gone")).resolves.toBe(false);
  });
});
