import { describe, expect, it } from "vitest";
import { DelegatedTokenSource, RuntimeTokenSource } from "../src/index.js";

const SA = "sifter-runtime@project.iam.gserviceaccount.com";
const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default";
const SCOPES = ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.settings.basic"];

function harness(options: { failExchange?: boolean } = {}) {
  let now = 1_700_000_000_000;
  const calls: { url: string; init?: RequestInit }[] = [];
  let issued = 0;
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    if (url === `${METADATA}/email`) return new Response(SA);
    if (url === `${METADATA}/token`) return Response.json({ access_token: "runtime-token", expires_in: 3599 });
    if (url === `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SA}:signJwt`) {
      return Response.json({ keyId: "k", signedJwt: `signed(${JSON.parse(String(init?.body)).payload})` });
    }
    if (url === "https://oauth2.googleapis.com/token") {
      if (options.failExchange) return Response.json({ error: "unauthorized_client" }, { status: 401 });
      return Response.json({ access_token: `mailbox-token-${++issued}`, expires_in: 3600 });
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
    const { source } = harness({ failExchange: true });
    const error = (await source.getToken("user@example.com").then(
      () => undefined,
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toMatch(/delegation/i);
    expect(error.message).toContain("401");
    expect(error.message).not.toContain("signed(");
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
