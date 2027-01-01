import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createServer, parsePushNotification, RetryLaterError, type GmailNotification } from "../src/server.js";

function pushBody(payload: unknown): string {
  return JSON.stringify({
    message: { data: Buffer.from(JSON.stringify(payload)).toString("base64"), messageId: "1" },
    subscription: "projects/p/subscriptions/s",
  });
}

describe("parsePushNotification", () => {
  it("decodes Gmail's notification", () => {
    expect(parsePushNotification(pushBody({ emailAddress: "user@example.com", historyId: 12345 }))).toEqual({
      emailAddress: "user@example.com",
      historyId: "12345",
    });
  });

  it("rejects malformed bodies", () => {
    expect(parsePushNotification("not json")).toBeUndefined();
    expect(parsePushNotification(JSON.stringify({ message: {} }))).toBeUndefined();
    expect(parsePushNotification(pushBody({ historyId: 1 }))).toBeUndefined();
  });

  it("rejects a history ID that isn't a decimal number, so it is acknowledged rather than retried forever", () => {
    for (const historyId of ["abc", "", "0x10", 1.5, 1e21, -3]) {
      expect(parsePushNotification(pushBody({ emailAddress: "user@example.com", historyId }))).toBeUndefined();
    }
  });
});

describe("service endpoints", () => {
  let server: Server;
  let base: string;
  const received: GmailNotification[] = [];
  const daily = vi.fn(async () => {});

  beforeEach(async () => {
    received.length = 0;
    daily.mockClear();
    server = createServer(
      { accounts: ["user@example.com"], version: "test" },
      { onGmailNotification: async (n) => void received.push(n), onDailyJob: daily },
    );
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("asks whether Sifter manages a mailbox now, when that can change", async () => {
    const taken: string[] = [];
    const managed = new Set(["new@example.com"]);
    const changing = createServer(
      { accounts: ["user@example.com"], manages: async (account) => managed.has(account), version: "test" },
      { onGmailNotification: async (n) => void taken.push(n.emailAddress), onDailyJob: daily },
    );
    await new Promise<void>((resolve) => changing.listen(0, resolve));
    const url = `http://127.0.0.1:${(changing.address() as AddressInfo).port}/pubsub/gmail`;
    for (const emailAddress of ["New@Example.com", "user@example.com"]) {
      expect((await fetch(url, { method: "POST", body: pushBody({ emailAddress, historyId: 1 }) })).status).toBe(204);
    }
    await new Promise((resolve) => changing.close(resolve));
    expect(taken).toEqual(["new@example.com"]);
  });

  it("reports health", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: "test", accounts: 1 });
  });

  it("passes notifications for configured accounts to the handler", async () => {
    const res = await fetch(`${base}/pubsub/gmail`, {
      method: "POST",
      body: pushBody({ emailAddress: "User@Example.com", historyId: "99" }),
    });
    expect(res.status).toBe(204);
    expect(received).toEqual([{ emailAddress: "user@example.com", historyId: "99" }]);
  });

  it("acknowledges but ignores unknown accounts and malformed messages", async () => {
    for (const body of [pushBody({ emailAddress: "other@example.org", historyId: 1 }), "garbage"]) {
      const res = await fetch(`${base}/pubsub/gmail`, { method: "POST", body });
      expect(res.status).toBe(204);
    }
    expect(received).toEqual([]);
  });

  it("runs the daily job", async () => {
    const res = await fetch(`${base}/jobs/daily`, { method: "POST" });
    expect(res.status).toBe(204);
    expect(daily).toHaveBeenCalledOnce();
  });

  it("returns 500 so Pub/Sub retries when the handler fails", async () => {
    const failing = createServer(
      { accounts: ["user@example.com"], version: "test" },
      {
        onGmailNotification: async () => {
          throw new Error("boom");
        },
        onDailyJob: async () => {},
      },
    );
    await new Promise<void>((resolve) => failing.listen(0, resolve));
    const url = `http://127.0.0.1:${(failing.address() as AddressInfo).port}/pubsub/gmail`;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const res = await fetch(url, { method: "POST", body: pushBody({ emailAddress: "user@example.com", historyId: 1 }) });
    stdout.mockRestore();
    expect(res.status).toBe(500);
    await new Promise((resolve) => failing.close(resolve));
  });

  it("returns 503 with a warning, not an error, when the handler asks for a retry later", async () => {
    const busy = createServer(
      { accounts: ["user@example.com"], version: "test" },
      {
        onGmailNotification: async () => {
          throw new RetryLaterError("still being handled");
        },
        onDailyJob: async () => {},
      },
    );
    await new Promise<void>((resolve) => busy.listen(0, resolve));
    const url = `http://127.0.0.1:${(busy.address() as AddressInfo).port}/pubsub/gmail`;
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((line) => (lines.push(String(line)), true));
    const res = await fetch(url, { method: "POST", body: pushBody({ emailAddress: "user@example.com", historyId: 1 }) });
    stdout.mockRestore();
    expect(res.status).toBe(503);
    expect(lines.map((l) => JSON.parse(l).severity)).toEqual(["WARNING"]);
    await new Promise((resolve) => busy.close(resolve));
  });

  it("acknowledges an oversized body instead of making Pub/Sub retry it forever", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const res = await fetch(`${base}/pubsub/gmail`, { method: "POST", body: "x".repeat(70 * 1024) });
    stdout.mockRestore();
    expect(res.status).toBe(204);
    expect(received).toEqual([]);
  });

  it("returns 404 for anything else, including the old /healthz path", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(404);
    expect((await fetch(`${base}/`)).status).toBe(404);
  });
});
