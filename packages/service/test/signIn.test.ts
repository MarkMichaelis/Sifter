import { describe, expect, it, vi } from "vitest";
import { FakeMailProvider, MailboxDisconnectedError } from "@sifter/gmail";
import { InMemoryChangeStore, InMemoryRuleStore } from "@sifter/app";
import { COMMAND_LABEL } from "../src/cleanup.js";
import { parseConfig } from "../src/config.js";
import { FirestoreMailboxStore, SIGN_IN_DATABASE } from "../src/mailboxStore.js";
import { Mailboxes } from "../src/mailboxes.js";
import { InMemoryProcessingStateStore } from "../src/notifications.js";
import { loadSignInConfig, mayConnect, parseSignInConfig, SIGN_IN_CONFIG_PATH } from "../src/signInConfig.js";
import { createHandlers, productionDependencies } from "../src/wiring.js";
import { FakeFirestore } from "./fakeFirestore.js";

const LISTED = "user@example.com";
const ANN = "ann@first.example";
const NOW = Date.UTC(2027, 0, 1);
const config = parseConfig(JSON.stringify({ projectId: "my-sifter", ai: { provider: "gemini", model: "m", location: "global" }, accounts: [{ address: LISTED }] }));
const file = {
  projectId: "my-sifter",
  clientId: "1234567890-abc.apps.googleusercontent.com",
  clientSecret: "the-client-secret-value",
  baseUrl: "https://sifter.example.com",
  allow: { addresses: [LISTED], domains: ["First.example"] },
};
const signIn = parseSignInConfig(JSON.stringify(file));
const database = `projects/my-sifter/databases/${SIGN_IN_DATABASE}`;

function storeOver(firestore: FakeFirestore) {
  return new FirestoreMailboxStore({ projectId: "my-sifter", getToken: async () => "test-token", fetch: firestore.fetch, now: () => NOW });
}

describe("the sign-in settings", () => {
  it("are read from a fixed path, and without them no one can sign in", async () => {
    const paths: string[] = [];
    await loadSignInConfig(async (path) => (paths.push(path), JSON.stringify(file)));
    expect(paths).toEqual([SIGN_IN_CONFIG_PATH]);
    expect(await loadSignInConfig(async () => { throw Object.assign(new Error("no file"), { code: "ENOENT" }); })).toBeUndefined();
    await expect(loadSignInConfig(async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); })).rejects.toThrow("denied");
  });

  it("are refused, without being quoted, when a field doesn't fit", async () => {
    for (const [change, field] of [
      [{ baseUrl: "http://sifter.example.com" }, "baseUrl"],
      [{ baseUrl: "https://sifter.example.com/" }, "baseUrl"],
      [{ clientSecret: "too-secret" }, "clientSecret"],
      [{ clientId: "private-id" }, "clientId"],
      [{ allow: { domains: ["@private.example"] } }, "allow.domains.0"],
      [{ allow: undefined }, "allow"],
    ] as const) {
      const error = await loadSignInConfig(async () => JSON.stringify({ ...file, ...change })).catch((e: unknown) => e as Error);
      expect(String(error)).toContain(`${field}: `);
      expect(String(error)).toContain("sign-in settings");
      expect(String(error)).not.toMatch(/private|too-secret/);
    }
  });

  it("let in the listed addresses and the listed domains' own addresses, and no one by default", () => {
    expect([LISTED, "User@Example.com", ANN].map((a) => mayConnect(signIn, a))).toEqual([true, true, true]);
    expect(["other@example.com", "a@sub.first.example", "first.example@evil.example"].map((a) => mayConnect(signIn, a))).toEqual([false, false, false]);
    expect(mayConnect(parseSignInConfig(JSON.stringify({ ...file, allow: {} })), ANN)).toBe(false);
  });
});

describe("the worker with connected mailboxes", () => {
  function setup() {
    const firestore = new FakeFirestore(database);
    const store = storeOver(firestore);
    const mails = new Map<string, FakeMailProvider>();
    const watched: { account: string; labels: readonly string[] }[] = [];
    const handlers = createHandlers(config, {
      mailFor: (account) => {
        const mail = new FakeMailProvider(account);
        const watch = mail.watch.bind(mail);
        mail.watch = async (labels) => (watched.push({ account, labels }), watch(labels));
        mails.set(account, mail);
        return mail;
      },
      ai: { interpret: async () => { throw new Error("not used"); } },
      changes: new InMemoryChangeStore(),
      rules: new InMemoryRuleStore(),
      processing: new InMemoryProcessingStateStore(),
      mailboxes: new Mailboxes(store, signIn),
      now: () => NOW,
    });
    return { firestore, store, watched, handlers, mails };
  }

  it("keeps an account of the settings file that never signed in, as before", async () => {
    const t = setup();
    expect(await t.handlers.manages(LISTED)).toBe(true);
    expect(await t.handlers.manages(ANN)).toBe(false);
    await t.handlers.onDailyJob();
    expect(t.watched.map((w) => w.account)).toEqual([LISTED]);
    expect(t.firestore.docs.size).toBe(0);
  });

  it("takes on a mailbox as soon as it is connected, sets it up at its first notification, and only then", async () => {
    const t = setup();
    await t.handlers.manages(ANN);
    await t.store.connect(ANN, "cipher", []);
    for (let i = 0; i < 2; i++) {
      expect(await t.handlers.manages("Ann@First.example")).toBe(true);
      await t.handlers.onGmailNotification({ emailAddress: ANN, historyId: "1" });
      expect(t.watched).toEqual([{ account: ANN, labels: ["INBOX", COMMAND_LABEL] }]);
    }
    expect((await t.store.get(ANN))?.watchUntil).toBeGreaterThan(0);
    await t.handlers.onDailyJob();
    expect(t.watched.slice(1).map((w) => w.account).sort()).toEqual([ANN, LISTED]);
  });

  it("stops for a mailbox that was disconnected, also one the settings file lists", async () => {
    const t = setup();
    for (const account of [ANN, LISTED]) {
      await t.store.connect(account, "cipher", []);
      expect(await t.handlers.manages(account)).toBe(true);
      await t.store.disconnect(account);
      expect(await t.handlers.manages(account)).toBe(false);
    }
    await t.handlers.onDailyJob();
    expect(t.watched).toEqual([]);
  });

  it("stops for an account of the settings file whose owner disconnected it without ever signing in", async () => {
    const t = setup();
    expect(await t.store.disconnect(LISTED)).toBe(false);
    expect(await t.handlers.manages(LISTED)).toBe(false);
  });

  it("stops for a mailbox whose owner is no longer invited, and deletes its sign-in in the daily job", async () => {
    const t = setup();
    await t.store.connect("bob@gone.example", "cipher", []);
    await t.store.connect(ANN, "cipher", []);
    expect(await t.handlers.manages("bob@gone.example")).toBe(false);
    await t.handlers.onDailyJob();
    expect(await t.store.get("bob@gone.example")).toEqual({ address: "bob@gone.example", status: "disconnected" });
    expect((await t.store.get(ANN))?.status).toBe("connected");
  });

  it("reads only the notified account's record for a notification", async () => {
    const t = setup();
    await t.handlers.manages(ANN);
    await t.handlers.manages(ANN);
    expect(t.firestore.requests).toEqual(["runQuery", "batchGet"]);
  });

  it("leaves out a mailbox that turns out to be disconnected, without failing the daily job", async () => {
    const t = setup();
    await t.store.connect(ANN, "cipher", []);
    await t.handlers.manages(ANN);
    await t.handlers.onGmailNotification({ emailAddress: ANN, historyId: "1" });
    t.mails.get(ANN)!.watch = async () => { throw new MailboxDisconnectedError(); };
    await t.handlers.onDailyJob();
    expect(t.watched.map((w) => w.account)).toEqual([ANN, LISTED]);
  });

  it("never guesses: without an answer from Firestore, the notification fails and is sent again", async () => {
    const mailboxes = new Mailboxes({ ...storeOver(new FakeFirestore(database)), list: async () => { throw new Error("down"); } } as never, signIn);
    await expect(mailboxes.refresh(LISTED)).rejects.toThrow("down");
    expect(() => mailboxes.access(LISTED)).toThrow(/haven't been read/);
  });
});

describe("the stored sign-in", () => {
  it("isn't undone by the end of an earlier one", async () => {
    const store = storeOver(new FakeFirestore(database));
    await store.connect(ANN, "new", []);
    expect(await store.disconnect(ANN, "old")).toBe(false);
    await store.setWatchUntil(ANN, NOW);
    expect(await store.get(ANN)).toMatchObject({ address: ANN, status: "connected", refreshToken: "new", watchUntil: NOW });
    expect(await store.disconnect(ANN, "new")).toBe(true);
    await store.setWatchUntil(ANN, NOW);
    expect(await store.get(ANN)).toEqual({ address: ANN, status: "disconnected" });
  });

  it("counts a disconnect whose answer was lost", async () => {
    const firestore = new FakeFirestore(database);
    const store = storeOver(firestore);
    await store.connect(ANN, "cipher", []);
    firestore.loseNextCommitReply = true;
    expect(await store.disconnect(ANN)).toBe(true);
    expect(await store.disconnect(ANN)).toBe(false);
  });
});

describe("how the worker reaches each mailbox", () => {
  /** The real dependencies over fakes of Google's endpoints. */
  async function production(refresh: () => Response | Promise<Response> = () => Response.json({ access_token: "signed-in", expires_in: 3600 })) {
    const firestore = new FakeFirestore(database);
    const requests: { url: string; auth: string | null; body: string }[] = [];
    const deps = productionDependencies(config, {
      signIn,
      fetch: async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization");
        const body = String(init?.body ?? "");
        if (url.includes("firestore")) return firestore.fetch(url, init);
        requests.push({ url, auth, body });
        if (url.endsWith("/email")) return new Response("runtime@my-sifter.iam.gserviceaccount.com");
        if (url.startsWith("http://metadata")) return Response.json({ access_token: "test-token", expires_in: 3600 });
        if (url.endsWith(":signJwt")) return Response.json({ signedJwt: "jwt" });
        if (url.includes("cloudkms")) return Response.json({ plaintext: Buffer.from("refresh-secret").toString("base64") });
        if (url.startsWith("https://oauth2")) return body.includes("refresh_token") ? refresh() : Response.json({ access_token: "delegated", expires_in: 3600 });
        return Response.json({});
      },
    });
    const store = storeOver(firestore);
    const gmailAuth = () => requests.filter((r) => r.url.includes("gmail.googleapis")).map((r) => r.auth);
    return { deps, store, requests, gmailAuth };
  }

  it("uses the owner's sign-in for a connected mailbox, and delegation for one that never signed in", async () => {
    const t = await production();
    await t.store.connect(ANN, "cipher", []);
    await t.deps.mailboxes!.refreshAll();
    await t.deps.mailFor(ANN).listForwardingAddresses();
    await t.deps.mailFor(LISTED).listForwardingAddresses();
    expect(t.gmailAuth()).toEqual(["Bearer signed-in", "Bearer delegated"]);
    const kms = t.requests.find((r) => r.url.includes("cloudkms"))!;
    expect(kms.url).toBe("https://cloudkms.googleapis.com/v1/projects/my-sifter/locations/global/keyRings/sifter/cryptoKeys/mailbox-tokens:decrypt");
    expect(JSON.parse(kms.body)).toEqual({ ciphertext: "cipher", additionalAuthenticatedData: Buffer.from(ANN).toString("base64") });
  });

  it("never falls back to delegation for a mailbox that signed in or disconnected", async () => {
    const t = await production();
    await t.store.connect(LISTED, "cipher", []);
    await t.deps.mailboxes!.refreshAll();
    // Google lets only delegation add a forwarding address, so the owner is asked to add it.
    expect(await t.deps.mailFor(LISTED).canAddForwardingAddress()).toBe(false);
    await t.store.disconnect(LISTED);
    await t.deps.mailboxes!.refreshAll();
    await expect(t.deps.mailFor(LISTED).listForwardingAddresses()).rejects.toThrow(MailboxDisconnectedError);
    expect(t.requests.some((r) => r.url.endsWith(":signJwt"))).toBe(false);
  });

  it("disconnects a mailbox whose sign-in Google ended, and logs it without the token", async () => {
    const t = await production(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    await t.store.connect(ANN, "cipher", []);
    await t.deps.mailboxes!.refreshAll();
    const logged: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((line) => (logged.push(String(line)), true));
    await expect(t.deps.mailFor(ANN).listForwardingAddresses()).rejects.toThrow(MailboxDisconnectedError);
    write.mockRestore();
    expect(await t.store.get(ANN)).toEqual({ address: ANN, status: "disconnected" });
    expect(logged.join("")).toContain("no longer accepts");
    expect(logged.join("")).not.toMatch(/refresh-secret|cipher/);
  });

  it("keeps a new sign-in when Google's refusal was of the earlier one", async () => {
    let reconnect = async () => {};
    const t = await production(async () => (await reconnect(), Response.json({ error: "invalid_grant" }, { status: 400 })));
    reconnect = () => t.store.connect(ANN, "new", []);
    await t.store.connect(ANN, "old", []);
    await t.deps.mailboxes!.refreshAll();
    await expect(t.deps.mailFor(ANN).listForwardingAddresses()).rejects.toThrow();
    expect(await t.store.get(ANN)).toMatchObject({ status: "connected", refreshToken: "new" });
  });
});
