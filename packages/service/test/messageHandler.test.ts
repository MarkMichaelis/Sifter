import { describe, expect, it } from "vitest";
import { GmailApiError } from "@sifter/gmail";
import { FirestoreApiError } from "../src/firestoreStore.js";
import { createMessageHandler } from "../src/messageHandler.js";

describe("handling one new message", () => {
  it("passes it to the command handler and then to Sifter's own rules", async () => {
    const calls: string[] = [];
    const handle = createMessageHandler(
      async (account, id) => void calls.push(`command ${account} ${id}`),
      async (account, id) => void calls.push(`rules ${account} ${id}`),
    );
    await handle("user@example.com", "m1", new AbortController().signal);
    expect(calls).toEqual(["command user@example.com m1", "rules user@example.com m1"]);
  });

  it("checks for a verification code last, and not on a run the rules will retry, so a code is pushed once", async () => {
    const calls: string[] = [];
    const push = async (_account: string, id: string) => void calls.push(`code ${id}`);
    const handle = createMessageHandler(async () => void calls.push("command"), async () => void calls.push("rules"), push);
    await handle("user@example.com", "m1", new AbortController().signal);
    expect(calls).toEqual(["command", "rules", "code m1"]);
    calls.length = 0;
    const retried = createMessageHandler(async () => {}, async () => { throw Object.assign(new Error("Gmail is down"), { status: 503 }); }, push);
    await expect(retried("user@example.com", "m1", new AbortController().signal)).rejects.toThrow();
    expect(calls).toEqual([]);
    // A run whose time ran out during the rules stops before the code check; its retry does it.
    const late = new AbortController();
    const timedOut = createMessageHandler(async () => {}, async () => void late.abort(), push);
    await expect(timedOut("user@example.com", "m1", late.signal)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("rewrites an email after Sifter's rules and before the code check, retrying only what may pass", async () => {
    const calls: string[] = [];
    const handler = (rewrite: () => Promise<void>) => createMessageHandler(async () => void calls.push("command"), async () => void calls.push("rules"), async () => void calls.push("code"), rewrite);
    const run = (rewrite: () => Promise<void>) => handler(rewrite)("user@example.com", "m1", new AbortController().signal);
    await run(async () => void calls.push("rewrite"));
    expect(calls).toEqual(["command", "rules", "rewrite", "code"]);
    calls.length = 0;
    await run(async () => { throw new Error("Row 2 of the Rewrites sheet can't be read."); });
    expect(calls).toEqual(["command", "rules", "code"]);
    calls.length = 0;
    await expect(run(async () => { throw new FirestoreApiError(409, "commit", "aborted"); })).rejects.toThrow();
    expect(calls).toEqual(["command", "rules"]);
  });

  it("stops before Sifter's rules when the time budget ran out, and lets a failure through for a retry", async () => {
    const calls: string[] = [];
    const aborted = new AbortController();
    const handle = createMessageHandler(
      async () => void aborted.abort(),
      async () => void calls.push("rules"),
    );
    await expect(handle("user@example.com", "m1", aborted.signal)).rejects.toThrow();
    expect(calls).toEqual([]);
    const failing = createMessageHandler(async () => {}, async () => { throw Object.assign(new Error("Gmail is down"), { status: 503 }); });
    await expect(failing("user@example.com", "m1", new AbortController().signal)).rejects.toThrow("Gmail is down");
  });

  it("logs a lasting failure of Sifter's rules and goes on, so later mail isn't held up, but retries a passing one", async () => {
    const lasting = createMessageHandler(async () => {}, async () => { throw new Error("Row 4 of the Rules sheet isn't a valid rule."); });
    await expect(lasting("user@example.com", "m1", new AbortController().signal)).resolves.toBeUndefined();
    const busy = Object.assign(new Error("Gmail busy"), { status: 429 });
    const passing = createMessageHandler(async () => {}, async () => { throw busy; });
    await expect(passing("user@example.com", "m1", new AbortController().signal)).rejects.toThrow("Gmail busy");
  });

  it("retries Gmail's 403 rate limit and a network failure, but not a programming error", async () => {
    const handler = (error: unknown) => createMessageHandler(async () => {}, async () => { throw error; })("user@example.com", "m1", new AbortController().signal);
    await expect(handler(new GmailApiError(403, "messages.modify", "Quota exceeded for quota metric", true))).rejects.toThrow();
    // Several rules failed: retried when any of them may pass.
    await expect(handler(new AggregateError([new Error("bad row"), Object.assign(new Error("busy"), { status: 429 })]))).rejects.toThrow();
    await expect(handler(new AggregateError([new Error("bad row"), new Error("worse row")]))).resolves.toBeUndefined();
    await expect(handler(new TypeError("fetch failed"))).rejects.toThrow();
    await expect(handler(new TypeError("Cannot read properties of undefined (reading 'id')"))).resolves.toBeUndefined();
    await expect(handler(Object.assign(new Error("Forbidden"), { status: 403 }))).resolves.toBeUndefined();
  });
});

