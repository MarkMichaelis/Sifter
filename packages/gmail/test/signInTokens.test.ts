import { describe, expect, it, vi } from "vitest";
import { MailboxDisconnectedError, SignInTokenSource } from "../src/index.js";

const ACCOUNT = "user@example.com";

function harness(answers: (() => Response)[], signIn: { token: string; stored: string } | undefined = { token: "refresh-secret", stored: "cipher" }) {
  let now = 1_700_000_000_000;
  const calls: { url: string; form: Record<string, string> }[] = [];
  const onRefused = vi.fn(async (_account: string, _stored: string) => {});
  const source = new SignInTokenSource({
    clientId: "client",
    clientSecret: "client-secret",
    refreshTokenFor: async () => signIn,
    onRefused,
    now: () => now,
    fetch: async (input, init) => {
      calls.push({ url: String(input), form: Object.fromEntries(new URLSearchParams(String(init?.body))) });
      return answers[Math.min(calls.length, answers.length) - 1]!();
    },
  });
  return { source, calls, onRefused, advance: (ms: number) => void (now += ms) };
}
const token = (access_token: string) => () => Response.json({ access_token, expires_in: 3600 });

describe("SignInTokenSource", () => {
  it("trades the stored sign-in for an access token, and uses it until a minute before it ends", async () => {
    const t = harness([token("one"), token("two")]);
    expect(await Promise.all([t.source.getToken(ACCOUNT), t.source.getToken("User@Example.com")])).toEqual(["one", "one"]);
    expect(t.calls).toEqual([
      { url: "https://oauth2.googleapis.com/token", form: { grant_type: "refresh_token", refresh_token: "refresh-secret", client_id: "client", client_secret: "client-secret" } },
    ]);
    t.advance(3_539_000);
    expect(await t.source.getToken(ACCOUNT)).toBe("one");
    t.advance(2_000);
    expect(await t.source.getToken(ACCOUNT)).toBe("two");
  });

  it("gets a new token after Gmail rejected the last one", async () => {
    const t = harness([token("one"), token("two")]);
    await t.source.getToken(ACCOUNT);
    t.source.invalidate("User@example.com");
    expect(await t.source.getToken(ACCOUNT)).toBe("two");
  });

  it("reports a sign-in that Google ended, by its stored form", async () => {
    const t = harness([() => Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 })]);
    await expect(t.source.getToken(ACCOUNT)).rejects.toThrow(MailboxDisconnectedError);
    expect(t.onRefused).toHaveBeenCalledExactlyOnceWith(ACCOUNT, "cipher");
  });

  it("keeps the sign-in when the fault is the set-up's or passes, and names it without a secret", async () => {
    for (const answer of [
      () => Response.json({ error: "invalid_client", error_description: "client-secret" }, { status: 401 }),
      () => Response.json({ error: "refresh-secret!" }, { status: 400 }),
      () => new Response("refresh-secret", { status: 503 }),
    ]) {
      const t = harness([answer, token("later")]);
      const error = await t.source.getToken(ACCOUNT).catch((e: unknown) => e as Error);
      expect(error).not.toBeInstanceOf(MailboxDisconnectedError);
      expect(String(error)).toMatch(/gave no access token/);
      expect(String(error)).not.toContain("secret");
      expect(t.onRefused).not.toHaveBeenCalled();
      // A failure isn't remembered.
      expect(await t.source.getToken(ACCOUNT)).toBe("later");
    }
  });

  it("asks Google nothing for a mailbox without a sign-in", async () => {
    const t = harness([token("one")], undefined);
    const none = new SignInTokenSource({ clientId: "c", clientSecret: "s", refreshTokenFor: async () => undefined, onRefused: t.onRefused, fetch: async () => { throw new Error("called"); } });
    await expect(none.getToken(ACCOUNT)).rejects.toThrow(MailboxDisconnectedError);
  });
});
