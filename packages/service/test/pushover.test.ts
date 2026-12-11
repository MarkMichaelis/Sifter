import { describe, expect, it } from "vitest";
import { createPushoverNotifier, PUSHOVER_URL, pushForReply } from "../src/pushover.js";

const KEYS = { appToken: "a".repeat(30), userKey: "u".repeat(30) };

function fakeFetch(answers: Array<number | Error>) {
  const calls: Array<{ url: string; body: URLSearchParams }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: new URLSearchParams(init.body as string) });
    const next = answers.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify({ status: next === 200 ? 1 : 0, request: "r" }), { status: next });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function setup(answers: Array<number | Error>) {
  const f = fakeFetch(answers);
  const waits: number[] = [];
  const logs: Array<{ severity: string; message: string; fields: Record<string, unknown> }> = [];
  const notifier = createPushoverNotifier({
    ...KEYS,
    fetch: f.fn,
    sleep: async (ms) => void waits.push(ms),
    log: (severity, message, fields = {}) => void logs.push({ severity, message, fields }),
  });
  return { ...f, waits, logs, notifier };
}

describe("Pushover notifier", () => {
  it("posts the title, message and link to Pushover's messages API with the account's keys", async () => {
    const t = setup([200]);
    await t.notifier.notify({ title: "Sifter", message: "Preview ready.", url: "https://mail.google.com/mail/u/user@example.com/#inbox", urlTitle: "Open Gmail" });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.url).toBe(PUSHOVER_URL);
    expect(Object.fromEntries(t.calls[0]!.body)).toEqual({
      token: KEYS.appToken,
      user: KEYS.userKey,
      title: "Sifter",
      message: "Preview ready.",
      url: "https://mail.google.com/mail/u/user@example.com/#inbox",
      url_title: "Open Gmail",
    });
  });

  it("doesn't retry a refusal (4xx), as Pushover asks, and never throws", async () => {
    const t = setup([400]);
    await expect(t.notifier.notify({ title: "Sifter", message: "x" })).resolves.toBeUndefined();
    expect(t.calls).toHaveLength(1);
    expect(t.waits).toEqual([]);
    expect(t.logs[0]?.severity).toBe("WARNING");
  });

  it("retries a server error or no answer once, after at least 5 seconds, then gives up quietly", async () => {
    const t = setup([500, new TypeError("fetch failed")]);
    await expect(t.notifier.notify({ title: "Sifter", message: "x" })).resolves.toBeUndefined();
    expect(t.calls).toHaveLength(2);
    expect(t.waits).toEqual([5000]);
    const ok = setup([503, 200]);
    await ok.notifier.notify({ title: "Sifter", message: "x" });
    expect(ok.calls).toHaveLength(2);
    expect(ok.logs).toEqual([]);
  });

  it("never logs the keys or the message", async () => {
    const t = setup([401]);
    await t.notifier.notify({ title: "Sifter", message: "secret words" });
    const logged = JSON.stringify(t.logs);
    expect(logged).not.toContain(KEYS.appToken);
    expect(logged).not.toContain(KEYS.userKey);
    expect(logged).not.toContain("secret words");
    expect(logged).toContain("401");
  });

  it("keeps within Pushover's limits: leaves out a link over 512 characters and cuts long text", async () => {
    const t = setup([200]);
    await t.notifier.notify({ title: "T".repeat(300), message: "m".repeat(1100), url: `https://mail.google.com/${"x".repeat(600)}`, urlTitle: "Open" });
    const sent = Object.fromEntries(t.calls[0]!.body);
    expect(sent.title!.length).toBeLessThanOrEqual(250);
    expect(sent.message!.length).toBeLessThanOrEqual(1024);
    expect(sent.url).toBeUndefined();
    expect(sent.url_title).toBeUndefined();
  });
});

describe("pushForReply", () => {
  const account = "user@example.com";
  const link = "https://mail.google.com/mail/u/user@example.com/#search/list%3Abilling.acme.example";

  it("says what Sifter sent in its own fixed words, never the reply's text, and links to the matching mail", () => {
    const text = `This matches 3 messages, for example: 'Your secret invoice'.\nOpen these messages in Gmail: ${link}`;
    const push = pushForReply(account, "previewed", text);
    expect(push.title).toBe("Sifter: user@example.com");
    expect(push.message).toMatch(/preview/i);
    expect(JSON.stringify(push)).not.toContain("secret invoice");
    expect(push.url).toBe(link);
    expect(push.urlTitle).toBe("Open the matching mail");
  });

  it("links to the account's inbox, where the reply is, when the reply has no mail link", () => {
    const push = pushForReply(account, "asked", "Which sender did you mean? See https://evil.example/");
    expect(push.url).toBe("https://mail.google.com/mail/u/user@example.com/#inbox");
    expect(push.urlTitle).toBe("Open Gmail");
  });

  it("has a message for every kind of reply", () => {
    for (const kind of ["previewed", "applied", "undone", "listed", "rephrase", "refused", "asked", "not-available", "not-pending", "too-late", "failed", "import-plan", "import-refused"] as const) {
      expect(pushForReply(account, kind, "").message.length).toBeGreaterThan(10);
    }
  });
});
