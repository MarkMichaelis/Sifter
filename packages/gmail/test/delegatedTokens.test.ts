import { describe, expect, it, vi } from "vitest";
import { DelegatedTokenSource, DelegationRefusedError, RuntimeTokenSource } from "../src/index.js";

const SA = "sifter-runtime@project.iam.gserviceaccount.com";
const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default";
const SCOPES = ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.settings.basic"];

/** Answers for Google's steps; one that gives nothing leaves the usual answer. */
type Steps = Partial<Record<"email" | "runtime" | "sign" | "exchange", () => Response | undefined>>;

function harness(steps: Steps = {}) {
  let now = 1_700_000_000_000;
  const calls: { url: string; init?: RequestInit }[] = [];
  let issued = 0;
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    if (url === `${METADATA}/email`) return steps.email?.() ?? new Response(SA);
    if (url === `${METADATA}/token`) return steps.runtime?.() ?? Response.json({ access_token: "runtime-token", expires_in: 3599 });
    if (url === `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SA}:signJwt`) {
      return steps.sign?.() ?? Response.json({ keyId: "k", signedJwt: `signed(${JSON.parse(String(init?.body)).payload})` });
    }
    if (url === "https://oauth2.googleapis.com/token") {
      return steps.exchange?.() ?? Response.json({ access_token: `mailbox-token-${++issued}`, expires_in: 3600 });
    }
    return new Response("not found", { status: 404 });
  };
  const source = new DelegatedTokenSource({ scopes: SCOPES, fetch: fetchFn, now: () => now });
  return {
    source,
    calls,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

describe("DelegatedTokenSource", () => {
  it("signs a delegation JWT for the mailbox with the runtime account's own identity, without a key", async () => {
    const { source, calls, now } = harness();

    expect(await source.getToken("user@example.com")).toBe("mailbox-token-1");

    expect(calls.map((c) => c.url)).toEqual([
      `${METADATA}/email`,
      `${METADATA}/token`,
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SA}:signJwt`,
      "https://oauth2.googleapis.com/token",
    ]);
    expect(new Headers(calls[0]?.init?.headers).get("metadata-flavor")).toBe("Google");
    const sign = calls[2]!;
    expect(new Headers(sign.init?.headers).get("authorization")).toBe("Bearer runtime-token");
    const iat = Math.floor(now() / 1000);
    expect(JSON.parse(JSON.parse(String(sign.init?.body)).payload)).toEqual({
      iss: SA,
      sub: "user@example.com",
      scope: SCOPES.join(" "),
      aud: "https://oauth2.googleapis.com/token",
      iat,
      exp: iat + 3600,
    });
    const exchange = new URLSearchParams(String(calls[3]?.init?.body));
    expect(exchange.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(exchange.get("assertion")).toMatch(/^signed\(/);
  });

  it("reuses a mailbox's token until a minute before it expires", async () => {
    const { source, advance } = harness();
    await source.getToken("user@example.com");
    advance(58 * 60_000);
    expect(await source.getToken("user@example.com")).toBe("mailbox-token-1");
    advance(60_000);
    expect(await source.getToken("user@example.com")).toBe("mailbox-token-2");
  });

  it("keeps tokens per mailbox and shares one request between concurrent callers", async () => {
    const { source, calls } = harness();
    const [a1, a2, b] = await Promise.all([
      source.getToken("a@example.com"),
      source.getToken("a@example.com"),
      source.getToken("b@example.org"),
    ]);
    expect(a1).toBe(a2);
    expect(b).not.toBe(a1);
    expect(calls.filter((c) => c.url.endsWith(":signJwt"))).toHaveLength(2);
  });

  it("fetches a new token after invalidate", async () => {
    const { source } = harness();
    await source.getToken("user@example.com");
    source.invalidate("user@example.com");
    expect(await source.getToken("user@example.com")).toBe("mailbox-token-2");
  });

  it("explains a refused delegation without leaking the assertion", async () => {
    const { source } = harness({ exchange: () => Response.json({ error: "unauthorized_client" }, { status: 401 }) });
    const error = (await source.getToken("user@example.com").then(
      () => undefined,
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toMatch(/delegation/i);
    expect(error.message).toContain("401");
    expect(error.message).not.toContain("signed(");
  });

  it("tells a refusal the admin must fix from a failure that may pass", async () => {
    const refused = await harness({ exchange: () => Response.json({ error: "unauthorized_client" }, { status: 401 }) }).source.getToken("user@example.com").catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(DelegationRefusedError);
    const passing = await harness({ exchange: () => new Response("backend error", { status: 503 }) }).source.getToken("user@example.com").catch((e: unknown) => e);
    expect(passing).toBeInstanceOf(Error);
    expect(passing).not.toBeInstanceOf(DelegationRefusedError);
    expect((passing as Error).message).toBe("Domain-wide delegation for a mailbox failed (503): backend error");
  });

  it("names the set-up fault when IAM won't sign, whatever the form of its answer", async () => {
    const denied = harness({ sign: () => Response.json({ error: { message: "Permission 'iam.serviceAccounts.signJwt' denied" } }, { status: 403 }) });
    await expect(denied.source.getToken("user@example.com")).rejects.toThrow("(403): Permission 'iam.serviceAccounts.signJwt' denied.");
    const html = harness({ sign: () => new Response("<html>", { status: 502 }) });
    await expect(html.source.getToken("user@example.com")).rejects.toThrow("(502).");
    await expect(harness({ sign: () => Response.json({}) }).source.getToken("user@example.com")).rejects.toThrow(/no JWT/);
  });

  it("refuses an answer with no token rather than sending mail requests with none", async () => {
    await expect(harness({ exchange: () => Response.json({}) }).source.getToken("user@example.com")).rejects.toThrow(/no access token/);
  });

  it("asks again after any step failed, rather than remembering the failure", async () => {
    for (const step of ["email", "runtime", "sign", "exchange"] as const) {
      let fail = true;
      const once = () => (fail ? new Response("", { status: 500 }) : undefined);
      const { source } = harness({ [step]: once });
      await expect(source.getToken("user@example.com")).rejects.toThrow(/500/);
      fail = false;
      expect(await source.getToken("user@example.com")).toBe("mailbox-token-1");
    }
  });

  it("shares one renewal between callers that find the token expired", async () => {
    const { source, calls, advance } = harness();
    await source.getToken("user@example.com");
    advance(3_600_000);
    expect(await Promise.all([source.getToken("user@example.com"), source.getToken("User@Example.com")])).toEqual(["mailbox-token-2", "mailbox-token-2"]);
    expect(calls.filter((c) => c.url.endsWith(":signJwt"))).toHaveLength(2);
  });
});

describe("RuntimeTokenSource", () => {
  it("returns the runtime account's own token from the metadata server, cached until shortly before it expires", async () => {
    let now = 1_700_000_000_000;
    let issued = 0;
    const urls: string[] = [];
    const source = new RuntimeTokenSource({
      now: () => now,
      fetch: async (input, init) => {
        urls.push(String(input));
        expect(new Headers(init?.headers).get("metadata-flavor")).toBe("Google");
        return Response.json({ access_token: `runtime-${++issued}`, expires_in: 3600 });
      },
    });
    expect(await source.getToken()).toBe("runtime-1");
    now += 3_500_000;
    expect(await source.getToken()).toBe("runtime-1");
    now += 60_000;
    expect(await source.getToken()).toBe("runtime-2");
    expect(urls).toEqual([`${METADATA}/token`, `${METADATA}/token`]);
  });

  it("gives up on a metadata server that doesn't answer, and asks again next time", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
    let calls = 0;
    const source = new RuntimeTokenSource({
      fetch: (_input, init) => {
        if (calls++ > 0) return Promise.resolve(Response.json({ access_token: "late", expires_in: 3600 }));
        // Never answers by itself; only the request's own time limit ends it.
        return new Promise((_, reject) => init?.signal?.aborted && reject(init.signal.reason as Error));
      },
    });
    try {
      const first = await Promise.race([source.getToken().catch((e: Error) => e.message), new Promise((r) => setTimeout(r, 50, "still waiting"))]);
      expect(first).toBe("timed out");
      expect(await source.getToken()).toBe("late");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("tries again after the metadata server fails", async () => {
    let fail = true;
    const source = new RuntimeTokenSource({
      fetch: async () => (fail ? new Response("", { status: 500 }) : Response.json({ access_token: "ok", expires_in: 3600 })),
    });
    await expect(source.getToken()).rejects.toThrow(/500/);
    fail = false;
    expect(await source.getToken()).toBe("ok");
  });
});
