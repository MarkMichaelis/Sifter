import { describe, expect, it } from "vitest";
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

  it("stops before Sifter's rules when the time budget ran out, and lets a failure through for a retry", async () => {
    const calls: string[] = [];
    const aborted = new AbortController();
    const handle = createMessageHandler(
      async () => void aborted.abort(),
      async () => void calls.push("rules"),
    );
    await expect(handle("user@example.com", "m1", aborted.signal)).rejects.toThrow();
    expect(calls).toEqual([]);
    const failing = createMessageHandler(async () => {}, async () => { throw new Error("Gmail is down"); });
    await expect(failing("user@example.com", "m1", new AbortController().signal)).rejects.toThrow("Gmail is down");
  });
});
