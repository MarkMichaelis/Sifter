import { describe, expect, it } from "vitest";
import { checkPushoverKeys, createPushoverNotifier, PUSHOVER_URL, PUSHOVER_VALIDATE_URL, pushForReply } from "../src/pushover.js";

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
    await expect(t.notifier.notify({ title: "Sifter", message: "Preview ready.", url: "https://mail.google.com/mail/?authuser=user%40example.com#inbox", urlTitle: "Open Gmail" })).resolves.toBe(true);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.url).toBe(PUSHOVER_URL);
    expect(Object.fromEntries(t.calls[0]!.body)).toEqual({
      token: KEYS.appToken,
      user: KEYS.userKey,
      title: "Sifter",
      message: "Preview ready.",
      url: "https://mail.google.com/mail/?authuser=user%40example.com#inbox",
      url_title: "Open Gmail",
    });
  });

  it("passes a time to live, so a pushed code leaves the devices", async () => {
    const t = setup([200]);
    await t.notifier.notify({ title: "Code from acme.example", message: "482913", ttl: 900 });
    expect(t.calls[0]!.body.get("ttl")).toBe("900");
  });

  it("doesn't retry a refusal (4xx), as Pushover asks, and never throws", async () => {
    const t = setup([400]);
    await expect(t.notifier.notify({ title: "Sifter", message: "x" })).resolves.toBe(false);
    expect(t.calls).toHaveLength(1);
    expect(t.waits).toEqual([]);
    expect(t.logs[0]?.severity).toBe("WARNING");
  });

  it("retries a server error or no answer once, after at least 5 seconds, then gives up quietly", async () => {
    const t = setup([500, new TypeError("fetch failed")]);
    await expect(t.notifier.notify({ title: "Sifter", message: "x" })).resolves.toBe(false);
    expect(t.calls).toHaveLength(2);
    expect(t.waits).toEqual([5000]);
    const ok = setup([503, 200]);
    await expect(ok.notifier.notify({ title: "Sifter", message: "x" })).resolves.toBe(true);
    expect(ok.calls).toHaveLength(2);
    expect(ok.logs).toEqual([]);
  });

  it("gives each call a time limit, so a hung Pushover can't hold up the account's mail", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const notifier = createPushoverNotifier({ ...KEYS, fetch: (async (_url: string, init: RequestInit) => (signals.push(init.signal), new Response("{}"))) as unknown as typeof fetch });
    await notifier.notify({ title: "Sifter", message: "x" });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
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

  it("logs Pushover's own reasons for a refusal, without the keys or the notification's text", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const refuse = async (body: string) => {
      logs.length = 0;
      const notifier = createPushoverNotifier({
        ...KEYS,
        fetch: (async () => new Response(body, { status: 400 })) as unknown as typeof fetch,
        log: (_severity, _message, fields = {}) => void logs.push(fields),
      });
      expect(await notifier.notify({ title: "Code from acme.example", message: "482913", url: "https://mail.example/#m1", urlTitle: "Open it" })).toBe(false);
      return logs;
    };
    expect(await refuse(JSON.stringify({ user: "invalid", errors: ["user identifier is not a valid user"], status: 0 }))).toEqual([{ status: 400, errors: ["user identifier is not a valid user"] }]);
    const echoed = await refuse(JSON.stringify({ errors: [`bad ${KEYS.appToken} ${KEYS.userKey} 482913 Code from acme.example https://mail.example/#m1 Open it ${"x".repeat(1000)}`, 7, ...Array(20).fill("more")] }));
    expect(JSON.stringify(echoed)).not.toMatch(new RegExp(`${KEYS.appToken}|${KEYS.userKey}|482913|acme|mail\\.example|Open it`));
    const errors = echoed[0]!.errors as string[];
    expect(errors).toHaveLength(5);
    expect(Math.max(...errors.map((e) => e.length))).toBe(200);
    // An answer that isn't Pushover's JSON still logs the status.
    for (const body of ["<html>", "null", "[]", '{"errors":"text"}']) expect(await refuse(body)).toEqual([{ status: 400, errors: [] }]);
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

describe("why Pushover didn't take a notification", () => {
  const reasons = async (answer: () => Response) => {
    const told: string[] = [];
    const notifier = createPushoverNotifier({ ...KEYS, fetch: (async () => answer()) as unknown as typeof fetch, sleep: async () => undefined, log: () => undefined });
    await notifier.notify({ title: "Code from acme.example", message: "482913" }, (reason) => void told.push(reason));
    return told;
  };

  it("is told to the caller once, and not when Pushover took it", async () => {
    expect(await reasons(() => new Response("{}"))).toEqual([]);
    expect(await reasons(() => new Response(JSON.stringify({ errors: ["user key is invalid", "bad 482913"] }), { status: 400 }))).toEqual(["user key is invalid; bad [hidden]"]);
    expect(await reasons(() => new Response("", { status: 429 }))).toEqual(["status 429"]);
    expect(await reasons(() => new Response("", { status: 503 }))).toEqual(["status 503"]);
  });
});

describe("checking the keys at start", () => {
  const check = async (answer: () => Response) => {
    const logs: unknown[] = [];
    const calls: Array<{ url: string; body: Record<string, string> }> = [];
    await checkPushoverKeys("user@example.com", {
      ...KEYS,
      fetch: (async (url: string, init: RequestInit) => (calls.push({ url, body: Object.fromEntries(new URLSearchParams(init.body as string)) }), answer())) as unknown as typeof fetch,
      log: (severity, message, fields = {}) => void logs.push([severity, message, fields]),
    });
    return { logs, calls };
  };

  it("asks Pushover whether it knows the keys, and sends no notification", async () => {
    const t = await check(() => new Response(JSON.stringify({ status: 1, devices: ["phone"] })));
    expect(t.calls).toEqual([{ url: PUSHOVER_VALIDATE_URL, body: { token: KEYS.appToken, user: KEYS.userKey } }]);
    expect(t.logs).toEqual([["INFO", "Pushover accepts the account's keys.", { account: "user@example.com" }]]);
  });

  it("logs an error with Pushover's reasons when it refuses the keys", async () => {
    const t = await check(() => new Response(JSON.stringify({ status: 0, errors: ["application token is invalid"] }), { status: 400 }));
    expect(t.logs).toEqual([["ERROR", "Pushover refused the check of the account's keys; notifications may not arrive.", { account: "user@example.com", status: 400, errors: ["application token is invalid"] }]]);
  });

  it("never throws, and doesn't blame the keys, when Pushover fails or doesn't answer", async () => {
    for (const answer of [() => new Response("", { status: 503 }), () => { throw new TypeError("fetch failed"); }]) {
      const t = await check(answer as () => Response);
      expect(t.logs).toEqual([["WARNING", "Couldn't check the account's Pushover keys.", { account: "user@example.com", outcome: expect.stringMatching(/^(status 503|TypeError)$/) }]]);
    }
  });
});

describe("pushForReply", () => {
  const account = "user@example.com";

  it("says what Sifter sent in its own fixed words and links to the account's inbox, where the email is", () => {
    const push = pushForReply(account, "previewed");
    expect(push).toEqual({
      title: "Sifter: user@example.com",
      message: 'Your preview is ready. Reply "yes" in Gmail to apply it.',
      url: "https://mail.google.com/mail/?authuser=user%40example.com#inbox",
      urlTitle: "Open Gmail",
    });
  });

  it("has a message for every kind of email", () => {
    for (const kind of ["previewed", "applied", "undone", "listed", "rephrase", "refused", "asked", "not-available", "not-pending", "too-late", "failed", "import-plan", "import-refused"] as const) {
      expect(pushForReply(account, kind).message.length).toBeGreaterThan(10);
    }
  });
});
