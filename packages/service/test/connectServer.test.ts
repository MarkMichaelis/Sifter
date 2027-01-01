import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAILBOX_SCOPES } from "../src/config.js";
import { createConnectServer } from "../src/connectServer.js";
import { PAGE_HEADERS } from "../src/connectPages.js";
import { FirestoreMailboxStore, SIGN_IN_DATABASE } from "../src/mailboxStore.js";
import { parseSignInConfig } from "../src/signInConfig.js";
import { SIGN_IN_LIFETIME_MS } from "../src/signInCookie.js";
import { FakeFirestore } from "./fakeFirestore.js";

const BASE = "https://sifter.example.com";
const CLIENT_ID = "1234567890-abc.apps.googleusercontent.com";
const CLIENT_SECRET = "the-client-secret-value";
const PERSON = "ann@first.example";
const config = parseSignInConfig(JSON.stringify({ projectId: "my-sifter", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, baseUrl: BASE, allow: { addresses: ["Ann@First.example"], domains: ["second.example"] } }));

let server: Server;
let local: string;
let now: number;
let firestore: FakeFirestore;
let store: FirestoreMailboxStore;
/** What Google answers; a test changes it. */
let google: { email: string; verified: boolean; scopes: string[]; refreshToken?: string; mailbox: string; claims: Record<string, unknown>; fail: string[] };
let calls: { url: string; init: RequestInit }[];
let logged: string[];

beforeEach(async () => {
  now = Date.UTC(2027, 0, 1);
  firestore = new FakeFirestore(`projects/my-sifter/databases/${SIGN_IN_DATABASE}`);
  google = { email: PERSON, verified: true, scopes: ["openid", "https://www.googleapis.com/auth/userinfo.email", ...MAILBOX_SCOPES], refreshToken: "refresh-secret", mailbox: PERSON, claims: {}, fail: [] };
  calls = [];
  logged = [];
  vi.spyOn(process.stdout, "write").mockImplementation((line) => (logged.push(String(line)), true));
  store = new FirestoreMailboxStore({ projectId: "my-sifter", getToken: async () => "test-token", fetch: firestore.fetch, now: () => now });
  server = createConnectServer(config, {
    mailboxes: store,
    key: { encrypt: async (account, token) => `cipher(${account},${token.length})` },
    version: "test",
    now: () => now,
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, init: init! });
      const step = url.slice(url.lastIndexOf("/") + 1);
      if (google.fail.includes(step)) return Response.json({ error: "no" }, { status: 400 });
      if (step === "token") {
        const claims = { iss: "https://accounts.google.com", aud: CLIENT_ID, exp: now / 1000 + 3600, nonce: lastNonce, email: google.email, email_verified: google.verified, ...google.claims };
        return Response.json({ access_token: "access-secret", refresh_token: google.refreshToken, scope: google.scopes.join(" "), id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s` });
      }
      if (step === "profile") return Response.json({ emailAddress: google.mailbox });
      return Response.json({});
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => server.close(resolve));
});

let lastNonce = "";
/** Presses the page's button, and returns where the browser is sent and the cookie it got. */
async function press(path: "/connect" | "/disconnect") {
  const res = await fetch(`${local}${path}`, { method: "POST", headers: { origin: BASE }, redirect: "manual" });
  expect(res.status).toBe(303);
  const params = Object.fromEntries(new URL(res.headers.get("location")!).searchParams);
  lastNonce = params.nonce!;
  const setCookie = res.headers.get("set-cookie")!;
  return { params, setCookie, cookie: setCookie.split(";")[0]!, location: res.headers.get("location")! };
}
async function back(started: { params: Record<string, string>; cookie: string }, change: { state?: string; cookie?: string; query?: string } = {}) {
  const res = await fetch(`${local}/oauth/callback?state=${change.state ?? started.params.state}${change.query ?? "&code=the-code"}`, { headers: { cookie: change.cookie ?? started.cookie } });
  return { status: res.status, html: await res.text(), cleared: /Max-Age=0/.test(res.headers.get("set-cookie") ?? "") };
}
const urls = () => calls.map((c) => c.url);

describe("connecting a mailbox", () => {
  it("signs the person in at Google, stores the sign-in encrypted, and starts Gmail's notifications", async () => {
    const started = await press("/connect");
    expect(started.location).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
    expect(started.params).toMatchObject({ client_id: CLIENT_ID, redirect_uri: `${BASE}/oauth/callback`, response_type: "code", access_type: "offline", prompt: "consent select_account", code_challenge_method: "S256" });
    expect(started.params.scope!.split(" ")).toEqual(["openid", "email", ...MAILBOX_SCOPES]);
    expect(started.setCookie).toMatch(/^__Host-[^;]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/);

    const done = await back(started);
    expect(done).toMatchObject({ status: 200, cleared: true });
    expect(done.html).toContain("ann@first.example");

    const form = Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body)));
    expect(form).toMatchObject({ code: "the-code", client_secret: CLIENT_SECRET, redirect_uri: `${BASE}/oauth/callback` });
    expect(createHash("sha256").update(form.code_verifier!).digest("base64url")).toBe(started.params.code_challenge);
    expect(await store.list()).toEqual([{ address: PERSON, status: "connected", refreshToken: `cipher(${PERSON},14)`, connectedAt: now }]);
    expect(JSON.parse(String(calls.at(-1)!.init.body))).toMatchObject({ topicName: "projects/my-sifter/topics/sifter-gmail", labelIds: ["INBOX"] });
  });

  it("writes no token, code or secret to the log, the page or the database", async () => {
    const started = await press("/connect");
    const done = await back(started);
    google.fail = ["token"];
    const failed = await back(await press("/connect"));
    expect(failed.status).toBe(502);
    const seen = [...logged, done.html, failed.html, JSON.stringify([...firestore.docs])].join("\n");
    expect(seen).not.toMatch(/refresh-secret|access-secret|the-code|the-client-secret/);
  });

  it("refuses an account that isn't invited, and hands its access back", async () => {
    for (const email of ["eve@other.example", "eve@sub.second.example", "eve@second.example.evil.example"]) {
      calls = [];
      google.email = google.mailbox = email;
      const done = await back(await press("/connect"));
      expect(done.status).toBe(403);
      expect(urls()).toEqual(["https://oauth2.googleapis.com/token", "https://oauth2.googleapis.com/revoke"]);
    }
    expect(firestore.docs.size).toBe(0);
    google.email = google.mailbox = "bob@second.example";
    expect((await back(await press("/connect"))).status).toBe(200);
  });

  it("refuses an address Google didn't verify, and an ID token for another app, sign-in or time", async () => {
    google.verified = false;
    expect((await back(await press("/connect"))).status).toBe(502);
    google.verified = true;
    for (const claims of [{ aud: "other" }, { iss: "https://evil.example" }, { nonce: "other" }, { exp: now / 1000 - 1 }]) {
      google.claims = claims;
      expect((await back(await press("/connect"))).status).toBe(502);
    }
    expect(firestore.docs.size).toBe(0);
  });

  it("stores nothing unless every permission was given and the mailbox is the invited one", async () => {
    google.scopes = google.scopes.filter((s) => !s.endsWith("drive.file"));
    expect((await back(await press("/connect"))).html).toContain("every permission");
    google.scopes.push(...MAILBOX_SCOPES);
    google.mailbox = "someone@else.example";
    expect((await back(await press("/connect"))).status).toBe(403);
    // Ending the access here would also end that of an earlier, whole sign-in.
    expect(urls().some((u) => u.endsWith("/revoke"))).toBe(false);
    expect(firestore.docs.size).toBe(0);
  });

  it("is connected even when Gmail's notifications don't start, and says it takes longer", async () => {
    google.fail = ["watch"];
    const done = await back(await press("/connect"));
    expect(done).toMatchObject({ status: 200 });
    expect(done.html).toContain("within a day");
    expect((await store.list())[0]?.status).toBe("connected");
  });
});

describe("who may finish a sign-in", () => {
  it("only the browser that started it, with the state it was given, within 10 minutes", async () => {
    const started = await press("/connect");
    const other = await press("/connect");
    for (const change of [{ state: "x" }, { state: other.params.state! }, { cookie: "" }, { cookie: other.cookie }, { cookie: `${started.cookie}x` }, { cookie: started.cookie.replace("=", "=x") }]) {
      expect((await back(started, change)).status).toBe(400);
    }
    expect(calls).toEqual([]);
    now += SIGN_IN_LIFETIME_MS;
    expect((await back(started)).html).toContain("expired");
    expect(calls).toEqual([]);
  });

  it("can't be started by another site", async () => {
    for (const origin of ["https://evil.example", "null", `${BASE}.evil.example`, undefined]) {
      for (const path of ["/connect", "/disconnect"]) {
        const res = await fetch(`${local}${path}`, { method: "POST", headers: origin === undefined ? {} : { origin }, redirect: "manual" });
        expect(res.status).toBe(403);
        expect(res.headers.get("set-cookie")).toBeNull();
      }
    }
  });

  it("says so when the person declines at Google", async () => {
    const done = await back(await press("/connect"), { query: "&error=access_denied" });
    expect(done).toMatchObject({ status: 400, cleared: true });
    expect(done.html).toContain("didn't allow");
    expect(calls).toEqual([]);
  });
});

describe("disconnecting", () => {
  it("asks who the person is, forgets the sign-in, stops the notifications and ends the access", async () => {
    await store.connect(PERSON, "cipher", MAILBOX_SCOPES);
    const started = await press("/disconnect");
    expect(started.params).toMatchObject({ scope: "openid email", include_granted_scopes: "true", prompt: "select_account" });
    const done = await back(started);
    expect(done.html).toContain("is disconnected");
    expect(urls().map((u) => u.slice(u.lastIndexOf("/")))).toEqual(["/token", "/stop", "/revoke"]);
    expect(await store.list()).toEqual([{ address: PERSON, status: "disconnected" }]);
    expect(JSON.stringify([...firestore.docs])).not.toContain("cipher");
  });

  it("forgets the sign-in even when Google answers nothing else, and then says how to end the access", async () => {
    await store.connect(PERSON, "cipher", MAILBOX_SCOPES);
    google.fail = ["stop", "revoke"];
    expect((await back(await press("/disconnect"))).html).toContain("myaccount.google.com/permissions");
    expect((await store.list())[0]?.status).toBe("disconnected");
  });

  it("touches only the mailbox of the person who signed in, and marks it even if it never signed in", async () => {
    await store.connect(PERSON, "cipher", MAILBOX_SCOPES);
    // A mailbox reached through delegation has no record until its owner says stop.
    google.email = "eve@other.example";
    expect((await back(await press("/disconnect"))).html).toContain("is disconnected");
    expect(urls().some((u) => u.endsWith("/stop"))).toBe(false);
    expect((await store.get(PERSON))?.status).toBe("connected");
    expect((await store.get("eve@other.example"))?.status).toBe("disconnected");
  });
});

describe("the pages", () => {
  it("serves only the sign-in's pages, each with the headers that keep other sites and scripts out", async () => {
    for (const path of ["/", "/privacy", "/connect", "/disconnect"]) {
      const res = await fetch(`${local}${path}`);
      expect(res.status).toBe(200);
      for (const [name, value] of Object.entries(PAGE_HEADERS)) expect(res.headers.get(name)).toBe(value);
      expect(await res.text()).not.toMatch(/<script|src=/);
    }
    for (const path of ["/pubsub/gmail", "/jobs/daily", "/nothing"]) {
      expect((await fetch(`${local}${path}`, { method: "POST" })).status).toBe(404);
    }
    expect(await (await fetch(`${local}/health`)).json()).toEqual({ status: "ok", version: "test" });
  });

  it("allows its own style and no other", async () => {
    const html = await (await fetch(local)).text();
    const style = /<style>([^<]*)<\/style>/.exec(html)![1]!;
    expect(PAGE_HEADERS["content-security-policy"]).toContain(`'sha256-${createHash("sha256").update(style).digest("base64")}'`);
  });
});
