import { beforeEach, describe, expect, it } from "vitest";
import { rewriterNamed, rewriterVersion, type RewriteParts } from "@sifter/core";
import { FakeMailProvider, GmailApiError, readMimeParts } from "@sifter/gmail";
import { alert, homes, recommended } from "../../core/test/rewriters/zillowEmail.js";
import { rawEmail, type RawEmail } from "../../gmail/test/rawEmail.js";
import { createRewrites, InMemoryRewriteStore, InMemoryRuleStore, type StatusRow } from "../src/index.js";

const ACCOUNT = "owner@example.com";
const KEY = "k".repeat(43);
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2027-01-01T12:00:00Z");
const ctx = { account: ACCOUNT, ownerAddresses: [ACCOUNT], channel: "email" as const };
const passing = (e: unknown) => e instanceof GmailApiError && e.status >= 500;

let mail: FakeMailProvider;
let store: InMemoryRewriteStore;
let rules: InMemoryRuleStore;
let now: number;
let version: string;
let statuses: StatusRow[];
let waits: number[];

const rewrites = (sleep: (ms: number) => Promise<void> = async (ms) => void waits.push(ms)) =>
  createRewrites({
    mail, store, rules, key: KEY, passing, sleep, now: () => now,
    status: (work) => void work(async (row) => void statuses.push(row)),
    rewriters: { named: rewriterNamed, version: () => version },
  });
const receive = (parts: RewriteParts, at = now, email: Partial<RawEmail> = {}, labelIds = ["INBOX", "UNREAD", "IMPORTANT"]) =>
  mail.addRawMessage(rawEmail({ parts, date: new Date(at).toUTCString().replace("GMT", "+0000"), ...email }), { internalDate: at, labelIds });
const labels = async (id: string) => (await mail.getMessage(id)).labelIds;
const copyOf = () => mail.inserted.at(-1)!;
const shown = async (id: string) => [...readMimeParts((await mail.getRawMessage(id)).raw).html.matchAll(/(\d+) Example Street/g)].map((m) => Number(m[1]));
async function turnOn(r = rewrites()): Promise<void> {
  const approving = mail.addMessage({ headers: { Subject: "yes" }, internalDate: now });
  await r.planOn(ctx, "zillow-listings", "cmd-1");
  await r.apply(ctx, "cmd-1", approving);
  await r.backfill(ctx, Infinity);
  now += 1000;
}

beforeEach(() => {
  mail = new FakeMailProvider(ACCOUNT);
  store = new InMemoryRewriteStore();
  rules = new InMemoryRuleStore();
  now = START;
  version = rewriterVersion("zillow-listings")!;
  statuses = [];
  waits = [];
});

describe("rewriting an email", () => {
  it("does nothing while no rule is on, a preview that waits included", async () => {
    const r = rewrites();
    const id = receive(recommended(homes(1, 2)));
    await r.planOn(ctx, "zillow-listings", "cmd-1");
    expect(await r.run(ctx, id)).toEqual({ outcome: "none" });
    expect(await labels(id)).toContain("INBOX");
  });

  it("leaves the first email as it is, and replaces the next by a copy without the homes it showed", async () => {
    await turnOn();
    const first = receive(recommended(homes(1, 2)));
    expect(await rewrites().run(ctx, first)).toEqual({ outcome: "kept" });
    const second = receive(recommended(homes(2, 3)));
    expect(await rewrites().run(ctx, second)).toEqual({ outcome: "replaced" });
    expect(await labels(first)).toContain("INBOX");
    expect(await labels(second)).toContain("TRASH");
    expect(await shown(copyOf())).toEqual([3]);
    expect((await labels(copyOf())).sort()).toEqual(["IMPORTANT", "INBOX", "UNREAD"]);
    expect((await mail.getMessage(copyOf())).internalDate).toBe(now);
    expect(statuses).toMatchObject([{ what: "Rewrite", rule: "Show each Zillow home once", status: "Replaced by a copy: 1 part removed, 1 kept. The original is in Trash." }]);
  });

  it("moves an email to Trash when every home in it was shown, and runs each email once", async () => {
    await turnOn();
    await rewrites().run(ctx, receive(recommended(homes(1, 2))));
    const again = receive(alert(homes(2)[0]!, homes(1)));
    expect(await rewrites().run(ctx, again)).toEqual({ outcome: "trashed" });
    expect(mail.inserted).toEqual([]);
    await mail.restore(again);
    expect(await rewrites().run(ctx, again)).toEqual({ outcome: "none" });
    expect(await labels(again)).toContain("INBOX");
  });

  it("shows a home again after 365 days", async () => {
    await turnOn();
    await rewrites().run(ctx, receive(recommended(homes(1))));
    now += 366 * DAY;
    expect(await rewrites().run(ctx, receive(recommended(homes(1))))).toEqual({ outcome: "kept" });
  });

  it("leaves alone mail that isn't the sender's, isn't in the inbox or came before the approval", async () => {
    const before = receive(recommended(homes(7)));
    now += 1000;
    await turnOn();
    await rewrites().run(ctx, receive(recommended(homes(1))));
    expect(await rewrites().run(ctx, receive(recommended(homes(1)), now, { signer: "example.net" }))).toMatchObject({ outcome: "left" });
    expect(await rewrites().run(ctx, receive(recommended(homes(1)), now, { from: "Other <a@example.net>", signer: "example.net" }))).toEqual({ outcome: "none" });
    expect(await rewrites().run(ctx, receive(recommended(homes(1)), now, {}, ["UNREAD"]))).toEqual({ outcome: "none" });
    expect(await rewrites().run(ctx, receive(recommended(homes(1)), now, {}, ["INBOX", "SENT"]))).toEqual({ outcome: "none" });
    expect(await rewrites().run(ctx, before)).toEqual({ outcome: "left", why: "before-approval" });
    expect(await rewrites().run(ctx, "gone")).toEqual({ outcome: "none" });
    expect(mail.inserted).toEqual([]);
  });

  it("stops when the rule's row in the Sheet isn't what the owner approved", async () => {
    await turnOn();
    await rewrites().run(ctx, receive(recommended(homes(1))));
    const [row] = await rules.listRewrites(ACCOUNT);
    await rules.putRewrite(ACCOUNT, { ...row!, senderDomains: ["example.net"] });
    expect(await rewrites().run(ctx, receive(recommended(homes(1))))).toEqual({ outcome: "left", why: "not-approved" });
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "changed" }]);
    await rules.deleteRewrite(ACCOUNT, row!.id);
    expect(await rewrites().run(ctx, receive(recommended(homes(1))))).toEqual({ outcome: "left", why: "not-approved" });
  });

  it("keeps no listing ID or address in what it stores", async () => {
    await turnOn();
    const id = receive(recommended(homes(123456)));
    await rewrites().run(ctx, id);
    expect(JSON.stringify([...(store as unknown as { seen: Map<string, number> }).seen, ...(store as unknown as { plans: Map<string, unknown> }).plans])).not.toMatch(/123456|Example Street/);
  });
});

describe("a stopped try", () => {
  const failOnce = (method: "insertMessage" | "trash" | "getRawMessage", after: boolean, error: Error = new GmailApiError(503, "x", "down")) => {
    const real = mail[method].bind(mail) as (...args: unknown[]) => Promise<unknown>;
    let failed = false;
    (mail as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      if (failed) return real(...args);
      failed = true;
      if (after) await real(...args);
      throw error;
    };
  };
  async function second() {
    await turnOn();
    await rewrites().run(ctx, receive(recommended(homes(1))));
    return receive(recommended(homes(1, 2)));
  }

  it("finds the copy it added when its answer was lost, rather than adding another", async () => {
    const id = await second();
    failOnce("insertMessage", true);
    await expect(rewrites().run(ctx, id)).rejects.toThrow("down");
    expect(await labels(id)).toContain("INBOX");
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "replaced" });
    expect(mail.inserted).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(await labels(id)).toContain("TRASH");
  });

  it("waits for a copy to show in search before it adds one", async () => {
    const id = await second();
    failOnce("insertMessage", false);
    await expect(rewrites().run(ctx, id)).rejects.toThrow("down");
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "replaced" });
    expect(waits).toEqual([30_000]);
    expect(mail.inserted).toHaveLength(1);
  });

  it("goes on with the same copy when moving the original failed", async () => {
    const id = await second();
    failOnce("trash", false);
    await expect(rewrites().run(ctx, id)).rejects.toThrow("down");
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "replaced" });
    expect(mail.inserted).toHaveLength(1);
  });

  it("adds no copy of an email the owner deleted meanwhile", async () => {
    const id = await second();
    failOnce("insertMessage", false);
    await expect(rewrites().run(ctx, id)).rejects.toThrow("down");
    await mail.trash([id]);
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "left", why: "deleted" });
    expect(mail.inserted).toEqual([]);
  });

  it("keeps the original, removes the copy and counts the failure when Gmail refuses for good", async () => {
    const id = await second();
    failOnce("trash", false, new GmailApiError(400, "x", "no"));
    expect(await rewrites().run(ctx, id)).toMatchObject({ outcome: "failed" });
    expect(await labels(id)).toContain("INBOX");
    expect(await labels(copyOf())).toContain("TRASH");
    expect((await store.listRules(ACCOUNT))[0]?.failures?.messageIds).toEqual([id]);
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "none" });
  });

  it("keeps the original when the copy it added is in Trash or gone by the retry", async () => {
    const id = await second();
    failOnce("trash", false);
    await expect(rewrites().run(ctx, id)).rejects.toThrow("down");
    await mail.trash([copyOf()]);
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "left", why: "copy-deleted" });
    expect(await labels(id)).toContain("INBOX");

    const next = receive(recommended(homes(1, 3)));
    failOnce("trash", false);
    await expect(rewrites().run(ctx, next)).rejects.toThrow("down");
    mail.deleteForever(copyOf());
    expect(await rewrites().run(ctx, next)).toEqual({ outcome: "left", why: "copy-deleted" });
    expect(await labels(next)).toContain("INBOX");
  });

  it("counts a lasting failure after the original moved", async () => {
    const id = await second();
    store.recordSeen = async () => { throw new Error("Firestore refuses"); };
    await expect(rewrites().run(ctx, id)).rejects.toThrow("Firestore refuses");
    expect(await labels(copyOf())).toContain("INBOX");
    expect((await store.listRules(ACCOUNT))[0]?.failures?.messageIds).toEqual([id]);
  });

  it("never leaves both in Trash when recording a lasting failure fails too", async () => {
    const id = await second();
    failOnce("trash", false, new GmailApiError(403, "x", "no"));
    const update = store.updatePlan.bind(store);
    let failed = false;
    store.updatePlan = async (account, key, change) => {
      if (change.status !== "failed" || failed) return update(account, key, change);
      failed = true;
      throw new GmailApiError(503, "x", "down");
    };
    await expect(rewrites().run(ctx, id)).rejects.toThrow("down");
    await rewrites().run(ctx, id);
    const inTrash = await Promise.all([id, copyOf()].map(async (m) => (await labels(m)).includes("TRASH")));
    expect(inTrash).not.toEqual([true, true]);
  });

  it("changes nothing once its time is over", async () => {
    const id = await second();
    await expect(rewrites().run(ctx, id, AbortSignal.abort())).rejects.toThrow();
    expect(mail.inserted).toEqual([]);
    expect(await labels(id)).toContain("INBOX");
  });
});

describe("pausing", () => {
  const broken = (): RewriteParts => {
    const email = recommended(homes(1, 2));
    return { ...email, html: email.html.replace('<a href="https://click.mail.zillow.com/f/a/invented~~/AAAA?target=https%3A%2F%2Fwww.zillow.com%2Fattr%2Femail%2Fhomes', '<a href="https://www.zillow.com/homedetails/99_zpid/"></a>$&') };
  };

  it("pauses after three emails of one day fail, tells the owner once, and a new yes starts it again", async () => {
    await turnOn();
    const ids = [broken(), broken(), broken(), broken()].map((p) => receive(p));
    for (const id of [ids[0]!, ids[0]!, ids[1]!]) expect(await rewrites().run(ctx, id)).toEqual({ outcome: "failed", why: "listing-outside-card" });
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "on" }]);
    await rewrites().run(ctx, ids[2]!);
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "paused" }]);
    expect(await rewrites().run(ctx, ids[3]!)).toEqual({ outcome: "none" });
    for (const id of ids) expect(await labels(id)).toContain("INBOX");

    const owed = await rewrites().owed(ctx);
    expect(owed.map((o) => o.notice)).toEqual([{ kind: "paused", why: "layout" }]);
    await rewrites().told(ctx, "zillow-listings", owed[0]!.notice);
    expect(await rewrites().owed(ctx)).toEqual([]);

    const planned = await rewrites().planOn(ctx, "zillow-listings", "cmd-2");
    expect(planned.already).toBe(false);
    await rewrites().apply(ctx, "cmd-2", "gone");
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "on" }]);
  });

  it("counts each day on its own", async () => {
    await turnOn();
    for (let i = 0; i < 4; i++) {
      await rewrites().run(ctx, receive(broken()));
      await rewrites().run(ctx, receive(broken()));
      now += DAY;
    }
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "on" }]);
  });
});

describe("a rewriter whose code changed", () => {
  it("runs on no email until the owner approves the new version, and asks once per version", async () => {
    await turnOn();
    await rewrites().run(ctx, receive(recommended(homes(1))));
    version = "2".repeat(64);
    expect(await rewrites().run(ctx, receive(recommended(homes(1))))).toEqual({ outcome: "left", why: "not-approved" });
    const [owed] = await rewrites().owed(ctx);
    expect(owed?.notice.kind).toBe("reapprove");
    await rewrites().told(ctx, "zillow-listings", owed!.notice);
    expect(await rewrites().owed(ctx)).toEqual([]);
    now += 30 * DAY;
    const id = owed!.notice.kind === "reapprove" ? owed!.notice.changeId : "";
    await rewrites().apply(ctx, id, "gone");
    now += 1;
    expect(await rewrites().run(ctx, receive(recommended(homes(1))))).toEqual({ outcome: "trashed" });
  });

  it("refuses a yes to a preview of other code", async () => {
    const r = rewrites();
    await r.planOn(ctx, "zillow-listings", "cmd-1");
    version = "2".repeat(64);
    await expect(rewrites().apply(ctx, "cmd-1", "gone")).rejects.toThrow("has changed since that preview");
    expect(await rules.listRewrites(ACCOUNT)).toEqual([]);
  });
});

describe("turning a rule on and off", () => {
  it("fills the seen list from the 30 days before the yes, Trash included, and changes none of that mail", async () => {
    const old = receive(recommended(homes(1)), now - 31 * DAY);
    const recent = receive(recommended(homes(2)), now - 5 * DAY, {}, ["TRASH"]);
    const fake = receive(recommended(homes(3)), now - 5 * DAY, { signer: "example.net" });
    const before = await Promise.all([old, recent, fake].map(labels));
    now += 1000;
    await turnOn();
    expect(await Promise.all([old, recent, fake].map(labels))).toEqual(before);
    expect(await rewrites().run(ctx, receive(recommended(homes(1, 2, 3))))).toEqual({ outcome: "replaced" });
    expect(await shown(copyOf())).toEqual([1, 3]);
    expect((await store.listRules(ACCOUNT))[0]?.backfill).toBeUndefined();
  });

  it("goes on with filling the list where it stopped", async () => {
    for (let i = 0; i < 25; i++) receive(recommended(homes(100 + i)), now - 10 * DAY + i * 1000);
    now += 1000;
    const r = rewrites();
    await r.planOn(ctx, "zillow-listings", "cmd-1");
    await r.apply(ctx, "cmd-1", "gone");
    expect(await r.backfill(ctx, now)).toBe(false);
    expect((await store.listRules(ACCOUNT))[0]?.backfill).toBeDefined();
    expect(await r.backfill(ctx, now + 1)).toBe(true);
    now += 1000;
    expect(await r.run(ctx, receive(recommended(homes(100, 124))))).toEqual({ outcome: "trashed" });
  });

  it("applies once, and undo of each change puts back what was", async () => {
    await turnOn();
    await rewrites().planOff(ctx, "zillow-listings", "cmd-off");
    await rewrites().apply(ctx, "cmd-off", "gone");
    expect(await rewrites().list(ctx)).toEqual([]);
    await rewrites().undoChange(ctx, "cmd-off");
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "on" }]);
    await rewrites().undoChange(ctx, "cmd-1");
    expect(await rewrites().list(ctx)).toEqual([]);
    await expect(rewrites().apply(ctx, "cmd-1", "gone")).rejects.toThrow("no longer waiting");
  });

  it("doesn't turn a paused rule on again by undoing its off", async () => {
    await turnOn();
    await store.updateRule(ACCOUNT, "zillow-listings", (s) => ({ ...s, paused: "layout" }));
    await rewrites().planOff(ctx, "zillow-listings", "cmd-off");
    await rewrites().apply(ctx, "cmd-off", "gone");
    expect(await rewrites().undoChange(ctx, "cmd-off")).toMatchObject({ wasOn: false });
    expect(await rewrites().list(ctx)).toEqual([]);
  });

  it("skips an earlier email whose homes can't be recorded", async () => {
    receive(recommended(homes(1)), now - DAY);
    const record = store.recordSeen.bind(store);
    store.recordSeen = async () => { throw new Error("no"); };
    now += 1000;
    await turnOn();
    store.recordSeen = record;
    expect((await store.listRules(ACCOUNT))[0]?.backfill).toBeUndefined();
  });

  it("skips an earlier email that fails for good while it fills the seen list", async () => {
    const [a, b] = [receive(recommended(homes(1)), now - 2 * DAY), receive(recommended(homes(2)), now - DAY)];
    const read = mail.getRawMessage.bind(mail);
    mail.getRawMessage = async (id) => { if (id === a) throw new GmailApiError(400, "x", "no"); return read(id); };
    now += 1000;
    await turnOn();
    expect((await store.listRules(ACCOUNT))[0]?.backfill).toBeUndefined();
    await rewrites().run(ctx, receive(recommended(homes(1, 2))));
    expect(await shown(copyOf())).toEqual([1]);
    expect(b).toBeTruthy();
  });

  it("ends a preview that isn't answered for 7 days", async () => {
    await rewrites().planOn(ctx, "zillow-listings", "cmd-1");
    now += 7 * DAY;
    await expect(rewrites().apply(ctx, "cmd-1", "gone")).rejects.toThrow("no longer waiting");
  });
});

describe("a copy", () => {
  async function copy() {
    await turnOn();
    await rewrites().run(ctx, receive(recommended(homes(1))));
    const original = receive(recommended(homes(1, 2)));
    await rewrites().run(ctx, original);
    return { original, copyId: copyOf() };
  }

  it("is known as Sifter's, also before its ID is recorded, and is never rewritten", async () => {
    const { original, copyId } = await copy();
    expect(await rewrites().isCopy(ctx, copyId)).toBe(true);
    expect(await rewrites().isCopy(ctx, original)).toBe(false);
    expect(await rewrites().run(ctx, copyId)).toMatchObject({ outcome: "left" });
  });

  it("isn't taken for Sifter's when someone else uses its Message-ID", async () => {
    const { copyId } = await copy();
    const messageId = (await mail.getMessage(copyId)).headers.find((h) => h.name.toLowerCase() === "message-id")!.value;
    const forged = receive(recommended(homes(1, 2)), now, { messageId });
    expect(await rewrites().isCopy(ctx, forged)).toBe(false);
    expect(await rewrites().copyEvidence(ctx, await mail.getMessage(forged))).toEqual([]);
  });

  it("gives the domain that was verified on its original as evidence", async () => {
    const { copyId } = await copy();
    expect(await rewrites().copyEvidence(ctx, await mail.getMessage(copyId))).toEqual([{ name: "Authentication-Results", value: "mx.google.com; dkim=pass header.d=mail.zillow.com" }]);
    // Until the copy's own ID is recorded, anything with its Message-ID could be someone else's.
    const key = /<([0-9a-f]+)@/.exec((await mail.getMessage(copyId)).headers.find((h) => h.name.toLowerCase() === "message-id")!.value)![1]!;
    await store.updatePlan(ACCOUNT, key, { copyId: undefined as never });
    expect(await rewrites().copyEvidence(ctx, await mail.getMessage(copyId))).toEqual([]);
  });

  it("is undone: the original comes back and the copy goes to Trash, once", async () => {
    const { original, copyId } = await copy();
    expect(await rewrites().undoCopy(ctx, copyId)).toBe("undone");
    expect(await labels(original)).toContain("INBOX");
    expect(await labels(copyId)).toContain("TRASH");
    expect(await rewrites().undoCopy(ctx, copyId)).toBe("already");
    expect(await rewrites().run(ctx, original)).toEqual({ outcome: "none" });
  });

  it("stays when its original no longer exists or the 90 days are over", async () => {
    const { original, copyId } = await copy();
    mail.deleteForever(original);
    await expect(rewrites().undoCopy(ctx, copyId)).rejects.toThrow("no longer exists");
    expect(await labels(copyId)).toContain("INBOX");
    now += 91 * DAY;
    await expect(rewrites().undoCopy(ctx, copyId)).rejects.toThrow("90 days");
  });
});
