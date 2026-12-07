import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { buildSeedMessages, groupAddressFor, isMain, MAX_OTHER_MAIL, seedTestMail, type SeedMessage } from "./seed-test-mail.ts";

const ACCOUNT = "sifter-test@test-domain.example";

function decode(raw: string): string {
  return Buffer.from(raw, "base64url").toString("utf8");
}

describe("the seed messages", () => {
  const messages = buildSeedMessages(ACCOUNT);

  it("are every header fixture, each with its own Message-ID", () => {
    const index = JSON.parse(readFileSync(new URL("../tests/fixtures/newsletter-headers/index.json", import.meta.url), "utf8")) as unknown[];
    expect(messages).toHaveLength(index.length);
    expect(new Set(messages.map((m) => m.messageId)).size).toBe(messages.length);
  });

  it("put the test account and a group in its domain where the fixtures have the owner's addresses", () => {
    const all = messages.map((m) => decode(m.raw)).join("\n");
    expect(all).not.toMatch(/user@example\.com|group@example\.com|<group\.example\.com>/i);
    expect(all).toContain(`To: ${ACCOUNT}`);
    expect(all).toContain("via Test Group\" <sifter-test-group@test-domain.example>");
    expect(all).toContain("List-ID: <sifter-test-group.test-domain.example>");
  });

  it("keep the headers Sifter reads, and add a plain-text body", () => {
    const grouped = messages.map((m) => decode(m.raw)).find((r) => r.includes("X-Original-From:"))!;
    expect(grouped).toMatch(/\r\nX-Original-Sender: /);
    expect(grouped).toMatch(/^From: .+\r\n/);
    const signed = messages.map((m) => decode(m.raw)).find((r) => r.includes("dkim=pass"))!;
    expect(signed).toMatch(/\r\nContent-Type: text\/plain; charset=UTF-8\r\n\r\n.+/);
  });

  it("name the group after the account, in its domain", () => {
    expect(groupAddressFor("Me.Test@Domain.example")).toBe("me.test-group@domain.example");
  });

  it("take an address with a $ literally", () => {
    expect(decode(buildSeedMessages("a$&b@test-domain.example")[0]!.raw)).toContain("a$&b@test-domain.example");
  });
});

/** A fake of the Gmail calls the seed makes: profile, search by Message-ID and import. */
function fakeGmail(existingTotal: number, existingIds: string[] = []) {
  const imported: Array<{ raw: string; labelIds: string[]; query: string }> = [];
  const ids = new Set(existingIds);
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (new Headers(init?.headers).get("authorization") !== "Bearer mailbox-token") return new Response("{}", { status: 401 });
    if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: ACCOUNT, messagesTotal: existingTotal + imported.length });
    if (url.pathname.endsWith("/messages") && (init?.method ?? "GET") === "GET") {
      const id = /^rfc822msgid:(.+)$/.exec(url.searchParams.get("q") ?? "")?.[1];
      return Response.json(id && ids.has(id) ? { messages: [{ id: "x" }] } : {});
    }
    if (url.pathname.endsWith("/messages/import") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { raw: string; labelIds: string[] };
      imported.push({ ...body, query: url.search });
      const id = /Message-ID: <([^>]+)>/i.exec(decode(body.raw))?.[1];
      if (id) ids.add(id);
      return Response.json({ id: `m${imported.length}` });
    }
    // Anything that would send mail is a failure of the test.
    return new Response("{}", { status: 404 });
  };
  return { fetch, imported };
}

const sample: SeedMessage[] = [
  { messageId: "a@news.example", raw: Buffer.from("Message-ID: <a@news.example>\r\n\r\nx").toString("base64url") },
  { messageId: "b@news.example", raw: Buffer.from("Message-ID: <b@news.example>\r\n\r\nx").toString("base64url") },
];

describe("seeding the test mailbox", () => {
  it("imports each message into the inbox, unread, dated by its Date header, and never sends", async () => {
    const gmail = fakeGmail(3);
    const result = await seedTestMail({ account: ACCOUNT, getToken: async () => "mailbox-token", fetch: gmail.fetch, messages: sample, log: () => {} });
    expect(result).toEqual({ imported: 2, skipped: 0 });
    expect(gmail.imported.map((m) => m.labelIds)).toEqual([["INBOX", "UNREAD"], ["INBOX", "UNREAD"]]);
    expect(gmail.imported[0]?.query).toContain("internalDateSource=dateHeader");
    expect(gmail.imported[0]?.query).toContain("neverMarkSpam=true");
  });

  it("imports nothing twice", async () => {
    const gmail = fakeGmail(3, ["a@news.example"]);
    expect(await seedTestMail({ account: ACCOUNT, getToken: async () => "mailbox-token", fetch: gmail.fetch, messages: sample, log: () => {} })).toEqual({ imported: 1, skipped: 1 });
  });

  it("allows a test account's few other messages, and refuses one more", async () => {
    const run = (total: number) => seedTestMail({ account: ACCOUNT, getToken: async () => "mailbox-token", fetch: fakeGmail(total).fetch, messages: sample, log: () => {} });
    await expect(run(sample.length + MAX_OTHER_MAIL)).resolves.toBeTruthy();
    await expect(run(sample.length + MAX_OTHER_MAIL + 1)).rejects.toThrow(/doesn't look like a test account/);
  });

  it("refuses a mailbox whose size it can't read", async () => {
    const fetch = async (input: string | URL | Request) => (String(input).endsWith("/profile") ? Response.json({}) : new Response("{}", { status: 404 }));
    await expect(seedTestMail({ account: ACCOUNT, getToken: async () => "mailbox-token", fetch, messages: sample, log: () => {} })).rejects.toThrow(/doesn't look like a test account/);
  });

  it("runs when started through a symlink, and not when imported", () => {
    const dir = mkdtempSync(join(tmpdir(), "seed-"));
    const script = new URL("./seed-test-mail.ts", import.meta.url);
    symlinkSync(new URL(".", script).pathname, join(dir, "linked"));
    expect(isMain(script.href, join(dir, "linked", "seed-test-mail.ts"))).toBe(true);
    expect(isMain(script.href, new URL("./seed-test-mail.test.ts", import.meta.url).pathname)).toBe(false);
    expect(isMain(pathToFileURL(join(dir, "missing.ts")).href, undefined)).toBe(false);
  });

  it("refuses a mailbox with more mail than a test account would have", async () => {
    const gmail = fakeGmail(500);
    await expect(seedTestMail({ account: ACCOUNT, getToken: async () => "mailbox-token", fetch: gmail.fetch, messages: sample, log: () => {} })).rejects.toThrow(/doesn't look like a test account/);
    expect(gmail.imported).toHaveLength(0);
  });
});
