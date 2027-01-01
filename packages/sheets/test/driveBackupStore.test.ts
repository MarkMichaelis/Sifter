import { describe, expect, it } from "vitest";
import { DriveBackupStore } from "../src/index.js";

describe("saving backups to the account's Drive", () => {
  it("uploads the file in one multipart request, as the account, and returns its ID", async () => {
    const requests: Array<{ url: URL; method: string; contentType: string | null; auth: string | null; body: string }> = [];
    const store = new DriveBackupStore({
      tokens: { getToken: async (account) => `token-for-${account}`, invalidate: () => {} },
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        requests.push({ url: new URL(String(input)), method: init?.method ?? "GET", contentType: headers.get("content-type"), auth: headers.get("authorization"), body: String(init?.body) });
        return new Response(JSON.stringify({ id: "drive-1" }), { status: 200 });
      },
      sleep: async () => {},
    });
    const id = await store.save("user@example.com", "Sifter filter backup.json", "application/json", '{"filters":[]}');
    expect(id).toBe("drive-1");
    const [req] = requests;
    expect(req!.method).toBe("POST");
    expect(`${req!.url.origin}${req!.url.pathname}`).toBe("https://www.googleapis.com/upload/drive/v3/files");
    expect(req!.url.searchParams.get("uploadType")).toBe("multipart");
    expect(req!.auth).toBe("Bearer token-for-user@example.com");
    const boundary = /boundary=([^;]+)/.exec(req!.contentType ?? "")?.[1];
    expect(req!.contentType).toMatch(/^multipart\/related; boundary=/);
    expect(req!.body).toContain(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"name":"Sifter filter backup.json","mimeType":"application/json"}`);
    expect(req!.body).toContain(`--${boundary}\r\nContent-Type: application/json\r\n\r\n{"filters":[]}\r\n--${boundary}--`);
  });

  it("doesn't retry an upload whose answer was lost, so a backup is never saved twice unseen", async () => {
    let calls = 0;
    const store = new DriveBackupStore({
      tokens: { getToken: async () => "t", invalidate: () => {} },
      fetch: async () => {
        calls++;
        return new Response("{}", { status: 503 });
      },
      sleep: async () => {},
    });
    await expect(store.save("user@example.com", "x.json", "application/json", "{}")).rejects.toThrow(/503/);
    expect(calls).toBe(1);
  });

  it("waits and tries again when Drive's 403 is a rate limit, since nothing was saved, and says so if it lasts", async () => {
    const limited = () => new Response(JSON.stringify({ error: { message: "Rate limit", errors: [{ reason: "userRateLimitExceeded" }] } }), { status: 403 });
    const answers = [limited(), new Response(JSON.stringify({ id: "drive-1" }), { status: 200 })];
    const waits: number[] = [];
    const options = { tokens: { getToken: async () => "t", invalidate: () => {} }, sleep: async (ms: number) => void waits.push(ms) };
    expect(await new DriveBackupStore({ ...options, fetch: async () => answers.shift()! }).save("user@example.com", "x.json", "application/json", "{}")).toBe("drive-1");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(5000);
    await expect(new DriveBackupStore({ ...options, fetch: async () => limited() }).save("user@example.com", "x.json", "application/json", "{}")).rejects.toMatchObject({ status: 403, rateLimited: true });
  });

  it("fails at once on any other 403", async () => {
    let calls = 0;
    const store = new DriveBackupStore({
      tokens: { getToken: async () => "t", invalidate: () => {} },
      fetch: async () => (calls++, new Response(JSON.stringify({ error: { message: "Full", errors: [{ reason: "storageQuotaExceeded" }] } }), { status: 403 })),
      sleep: async () => {},
    });
    await expect(store.save("user@example.com", "x.json", "application/json", "{}")).rejects.toMatchObject({ status: 403, rateLimited: false });
    expect(calls).toBe(1);
  });

  it("fails when Drive answers without a file ID", async () => {
    const store = new DriveBackupStore({
      tokens: { getToken: async () => "t", invalidate: () => {} },
      fetch: async () => new Response("{}", { status: 200 }),
      sleep: async () => {},
    });
    await expect(store.save("user@example.com", "x.json", "application/json", "{}")).rejects.toThrow(/file ID/);
  });
});

