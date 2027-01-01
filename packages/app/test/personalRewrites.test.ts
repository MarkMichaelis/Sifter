import { beforeEach, describe, expect, it } from "vitest";
import { DraftError, rewriterNamed, type RewriteDraft, type RewriteParts } from "@sifter/core";
import { FakeMailProvider, readMimeParts } from "@sifter/gmail";
import { HOST, items, marked, once, stories } from "../../core/test/rewriters/customEmail.js";
import { homes, recommended } from "../../core/test/rewriters/zillowEmail.js";
import { rawEmail, type RawEmail } from "../../gmail/test/rawEmail.js";
import { createRewrites, InMemoryRewriteStore, InMemoryRuleStore, isPersonalRewrite, type RewriteSample } from "../src/index.js";

const ACCOUNT = "owner@example.com";
const DAY = 24 * 60 * 60 * 1000;
const ctx = { account: ACCOUNT, ownerAddresses: [ACCOUNT], channel: "email" as const };
const draftOf = ({ markers, blocks, operation }: RewriteDraft): RewriteDraft => ({ markers, blocks, operation });
const ONCE = draftOf(once());
const MARKED = draftOf(marked());
const SHOP: Partial<RawEmail> = { from: "Shop <offers@mail.shop.example>", signer: "shop.example" };
const NEWS: Partial<RawEmail> = { from: "News <daily@news.example>", signer: "news.example" };

let mail: FakeMailProvider;
let store: InMemoryRewriteStore;
let rules: InMemoryRuleStore;
let now: number;
let code: string;

const rewrites = () => createRewrites({ mail, store, rules, key: "k".repeat(43), passing: () => false, now: () => now, sleep: async () => {}, rewriters: { named: rewriterNamed, version: (name) => (name === "custom" ? code : "v1") } });
function receive(parts: RewriteParts, email: Partial<RawEmail>, labelIds = ["INBOX", "UNREAD"]): string {
  now += 1000;
  return mail.addRawMessage(rawEmail({ parts, date: new Date(now).toUTCString().replace("GMT", "+0000"), ...email }), { internalDate: now, labelIds });
}
async function sampleOf(id: string): Promise<RewriteSample> {
  const sample = await rewrites().readSample(ctx, id);
  if ("refused" in sample) throw new Error(sample.refused);
  return sample;
}
async function planned(draft: RewriteDraft, sampleId: string, changeId = "cmd-1", replaces?: string) {
  return rewrites().planPersonal(ctx, draft, await sampleOf(sampleId), { changeId, sampleId, asked: ["wish"], ...(replaces ? { replaces } : {}) });
}
const yes = (changeId = "cmd-1") => {
  now += 1000;
  return rewrites().apply(ctx, changeId, mail.addMessage({ headers: { Subject: "yes" }, internalDate: now }));
};
async function turnOn(draft: RewriteDraft, sampleId: string, changeId?: string) {
  await planned(draft, sampleId, changeId);
  const change = await yes(changeId);
  await rewrites().backfill(ctx, Infinity);
  return change;
}
const labels = async (id: string) => (await mail.getMessage(id)).labelIds;
const copyHtml = async () => readMimeParts((await mail.getRawMessage(mail.inserted.at(-1)!)).raw).html;

beforeEach(() => {
  mail = new FakeMailProvider(ACCOUNT);
  store = new InMemoryRewriteStore();
  rules = new InMemoryRuleStore();
  now = Date.parse("2027-01-01T12:00:00Z");
  code = "code-1";
});

describe("a personal rewrite rule", () => {
  it("shows each item once, from the yes on, and learns from the 30 days before it", async () => {
    const sample = receive(items(["a100", "a200"]), SHOP);
    const change = await turnOn(ONCE, sample);
    expect(isPersonalRewrite(change.rewriter)).toBe(true);
    const next = receive(items(["a200", "a300"]), SHOP);
    expect(await rewrites().run(ctx, next)).toEqual({ outcome: "replaced" });
    expect(await labels(next)).toContain("TRASH");
    expect(await copyHtml()).toContain("Chair a300");
    expect(await copyHtml()).not.toContain("Chair a200");
    // Nothing new: it stays, because a personal rule never trashes one without a copy.
    const same = receive(items(["a100", "a200"]), SHOP);
    expect(await rewrites().run(ctx, same)).toEqual({ outcome: "kept" });
    expect(await labels(same)).toContain("INBOX");
    const again = receive(items(["a300", "a400"]), SHOP);
    expect(await rewrites().run(ctx, again)).toEqual({ outcome: "replaced" });
    expect(await copyHtml()).toContain("Chair a400");
  });

  it("forgets an item after its own number of days", async () => {
    await turnOn({ ...ONCE, operation: { kind: "once", days: 5 } }, receive(items(["a100", "a200"]), SHOP));
    now += 4 * DAY;
    expect(await rewrites().run(ctx, receive(items(["a100", "a300"]), SHOP))).toEqual({ outcome: "replaced" });
    now += 6 * DAY;
    expect(await rewrites().run(ctx, receive(items(["a100", "a300"]), SHOP))).toEqual({ outcome: "kept" });
  });

  it("acts only on mail its sender's domain signed, and not on another's", async () => {
    await turnOn(MARKED, receive(stories([{ title: "One" }, { title: "Two (Sponsor)" }, { title: "Last" }]), NEWS));
    const email = stories([{ title: "Three" }, { title: "Four (Sponsor)" }, { title: "Five" }]);
    expect(await rewrites().run(ctx, receive(email, { ...NEWS, signer: "other.example" }))).toEqual({ outcome: "left", why: "signature" });
    // A subdomain's signature on a From of the domain itself: someone else may hold it.
    expect(await rewrites().run(ctx, receive(email, { ...NEWS, signer: "user.news.example" }))).toEqual({ outcome: "left", why: "signature" });
    expect(await rewrites().run(ctx, receive(email, SHOP))).toEqual({ outcome: "none" });
    expect(await rewrites().run(ctx, receive(email, NEWS))).toEqual({ outcome: "replaced" });
    expect(await copyHtml()).not.toContain("Four");
  });

  it("tells two lists on a shared domain apart", async () => {
    const list = (name: string): Partial<RawEmail> => ({ from: `News <${name}@substack.com>`, signer: "substack.com", covers: "To:Date:Subject:From:List-ID", extra: [`List-ID: <${name}.substack.com>`] });
    await turnOn(MARKED, receive(stories([{ title: "One" }, { title: "Two (Sponsor)" }, { title: "Last" }]), list("first")), "cmd-1");
    await turnOn(MARKED, receive(stories([{ title: "One" }, { title: "Two (Sponsor)" }, { title: "Last" }]), list("second")), "cmd-2");
    const email = () => stories([{ title: "Three" }, { title: "Four (Sponsor)" }, { title: "Five" }]);
    expect(await rewrites().run(ctx, receive(email(), list("third")))).toEqual({ outcome: "none" });
    expect(await rewrites().run(ctx, receive(email(), list("second")))).toEqual({ outcome: "replaced" });
    expect(await rewrites().list(ctx)).toMatchObject([{ sender: "first.substack.com", state: "on" }, { sender: "second.substack.com", state: "on" }]);
  });

  it("stops when its row or definition in the Sheet isn't what the owner approved", async () => {
    const sample = receive(items(["a100", "a200"]), SHOP);
    await turnOn(ONCE, sample);
    const [row] = await rules.listRewrites(ACCOUNT);
    for (const edited of [
      { ...row!, definition: { ...row!.definition!, operation: { kind: "once" as const, days: 1 } } },
      { ...row!, definition: { ...row!.definition!, domain: "example.net" } },
      (({ definition: _gone, ...rest }) => rest)(row!),
    ]) {
      await rules.putRewrite(ACCOUNT, edited);
      expect(await rewrites().run(ctx, receive(items(["a100", "a300"]), SHOP))).toEqual({ outcome: "left", why: "not-approved" });
      expect(await rewrites().list(ctx)).toMatchObject([{ state: "changed" }]);
      // An edit is no reason to ask for a new yes, also after the code changed.
      code = "code-2";
      expect(await rewrites().owed(ctx)).toEqual([]);
      code = "code-1";
    }
    await rules.putRewrite(ACCOUNT, row!);
    expect(await rewrites().run(ctx, receive(items(["a100", "a300"]), SHOP))).toEqual({ outcome: "replaced" });
  });

  it("is off when its code changes, until a new yes, which is asked for once", async () => {
    await turnOn(ONCE, receive(items(["a100", "a200"]), SHOP));
    code = "code-2";
    expect(await rewrites().run(ctx, receive(items(["a100", "a300"]), SHOP))).toEqual({ outcome: "left", why: "not-approved" });
    const [due] = await rewrites().owed(ctx);
    expect(due!.notice.kind).toBe("reapprove");
    await rewrites().told(ctx, due!.rewriter.name, due!.notice);
    expect(await rewrites().owed(ctx)).toEqual([]);
    await yes((due!.notice as { changeId: string }).changeId);
    await rewrites().backfill(ctx, Infinity);
    expect(await rewrites().run(ctx, receive(items(["a100", "a300", "a400"]), SHOP))).toEqual({ outcome: "replaced" });
  });

  it("is refused beside another rule for the same mail, also at the yes", async () => {
    await rewrites().planOn(ctx, "zillow-listings", "z");
    const alerts = { from: "Zillow <alerts@mail.zillow.com>", signer: "zillow.com" };
    const sample = receive(stories([{ title: "One" }, { title: "Two (Sponsor)" }, { title: "Last" }]), alerts);
    await planned(MARKED, sample);
    await yes("z");
    await expect(yes()).rejects.toThrow(/already changes mail from that sender/);
    await expect(planned(MARKED, sample, "cmd-2")).rejects.toThrow(/already changes mail from that sender/);
    expect(await rewrites().blockedFor(ctx, (await sampleOf(sample)).sender)).toMatch(/Show each Zillow home once/);
    expect(await rules.listRewrites(ACCOUNT)).toHaveLength(1);
    // And the other way round.
    await rewrites().undoChange(ctx, "z");
    await yes();
    await expect(rewrites().planOn(ctx, "zillow-listings", "z2")).rejects.toThrow(/Remove marked parts from zillow.com/);
    expect(await rewrites().run(ctx, receive(recommended(homes(1, 2)), { signer: "zillow.com" }))).toEqual({ outcome: "left", why: "template" });
  });

  it("still runs beside a rule whose row was deleted by hand", async () => {
    await rewrites().planOn(ctx, "zillow-listings", "z");
    await yes("z");
    await rules.deleteRewrite(ACCOUNT, "rewrite-zillow-listings");
    const alerts = { from: "Zillow <alerts@mail.zillow.com>", signer: "zillow.com" };
    await turnOn(MARKED, receive(stories([{ title: "One" }, { title: "Two (Sponsor)" }, { title: "Last" }]), alerts));
    const email = stories([{ title: "Three" }, { title: "Four (Sponsor)" }, { title: "Five" }]);
    expect(await rewrites().run(ctx, receive(email, alerts))).toEqual({ outcome: "replaced" });
    expect(await rewrites().run(ctx, receive(email, { ...alerts, signer: "other.example" }))).toEqual({ outcome: "left", why: "signature" });
  });

  it("is replaced only after it was turned off", async () => {
    const sample = receive(items(["a100", "a200"]), SHOP);
    const other: RewriteDraft = { ...ONCE, operation: { kind: "once", days: 7 } };
    await planned(other, sample, "cmd-2");
    await turnOn(ONCE, sample);
    expect(await rewrites().blockedFor(ctx, { domain: "shop.example" })).toMatch(/is on already/);
    await expect(yes("cmd-2")).rejects.toThrow(/does something else now/);
    const [rule] = await rules.listRewrites(ACCOUNT);
    await rewrites().planOff(ctx, rule!.rewriter, "off");
    await yes("off");
    expect(await rules.listRewrites(ACCOUNT)).toEqual([]);
    await yes("cmd-2");
    // The first one's undo must not take the second away.
    await expect(rewrites().undoChange(ctx, "cmd-1")).rejects.toThrow(/was changed since/);
    expect(await rules.listRewrites(ACCOUNT)).toMatchObject([{ definition: { operation: { days: 7 } } }]);
  });

  it("comes back as it was when its turning off is undone", async () => {
    await turnOn(ONCE, receive(items(["a100", "a200"]), SHOP));
    const before = await rules.listRewrites(ACCOUNT);
    await rewrites().planOff(ctx, before[0]!.rewriter, "off");
    await yes("off");
    expect(await rewrites().run(ctx, receive(items(["a100", "a300"]), SHOP))).toEqual({ outcome: "none" });
    await rewrites().undoChange(ctx, "off");
    expect(await rules.listRewrites(ACCOUNT)).toMatchObject([{ definition: before[0]!.definition }]);
    expect(await rewrites().run(ctx, receive(items(["a100", "a400"]), SHOP))).toEqual({ outcome: "replaced" });
  });

  it("finishes a stopped rewrite whose rule is gone by now, and leaves the email", async () => {
    await turnOn(ONCE, receive(items(["a100", "a200"]), SHOP));
    const insert = mail.insertMessage.bind(mail);
    const controller = new AbortController();
    mail.insertMessage = async () => {
      controller.abort();
      throw new Error("stopped");
    };
    const id = receive(items(["a100", "a300"]), SHOP);
    await expect(rewrites().run(ctx, id, controller.signal)).rejects.toThrow("stopped");
    mail.insertMessage = insert;
    await rules.deleteRewrite(ACCOUNT, (await rules.listRewrites(ACCOUNT))[0]!.id);
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "failed", why: "rewriter-changed" });
    expect(await labels(id)).toContain("INBOX");
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "none" });
  });

  it("gives an old preview no yes once a new one took its place", async () => {
    const sample = receive(items(["a100", "a200"]), SHOP);
    await planned(ONCE, sample);
    await planned({ ...ONCE, operation: { kind: "once", days: 7 } }, sample, "cmd-2", "cmd-1");
    await expect(yes("cmd-1")).rejects.toThrow(/no longer waiting/);
    await expect(rewrites().undoChange(ctx, "cmd-1")).rejects.toThrow(/nothing to undo/);
    await yes("cmd-2");
    expect(await rules.listRewrites(ACCOUNT)).toMatchObject([{ definition: { operation: { days: 7 } } }]);
  });
});

describe("the sample and the dry run", () => {
  it("refuses an email that can't be a sample, each for its own reason", async () => {
    const refusal = async (id: string) => rewrites().readSample(ctx, id);
    const parts = items(["a100", "a200"]);
    expect(await refusal("gone")).toEqual({ refused: "gone" });
    expect(await refusal(receive(parts, SHOP, ["SPAM"]))).toEqual({ refused: "place" });
    expect(await refusal(receive(parts, { ...SHOP, signer: "other.example" }))).toEqual({ refused: "signature" });
    expect(await refusal(receive(parts, { ...SHOP, to: "someone@example.net" }))).toEqual({ refused: "recipient" });
    expect(await refusal(receive(parts, { from: "Colleague <c@example.com>", signer: "example.com" }))).toEqual({ refused: "own" });
    expect(await refusal(receive(parts, { from: "N <n@substack.com>", signer: "substack.com" }))).toEqual({ refused: "shared" });
    // The list's own name is the sender's to choose, and would be the rule's.
    expect(await refusal(receive(parts, { from: "N <n@substack.com>", signer: "substack.com", covers: "To:Date:Subject:From:List-ID", extra: ["List-ID: <locked.sign-in-at-https://evil.example/login?x=1>"] }))).toEqual({ refused: "shared" });
    expect(await refusal(receive({ ...parts, html: `${parts.html}<!--${"x".repeat(2_000_001)}-->` }, SHOP))).toEqual({ refused: "size" });
    expect(await refusal(receive(parts, { ...SHOP, messageId: `<${"a".repeat(40)}@rewrite.sifter.invalid>` }))).toEqual({ refused: "sifter" });
    // One the owner just deleted is fine.
    expect(await refusal(receive(parts, SHOP, ["TRASH"]))).toMatchObject({ sender: { domain: "shop.example" }, from: "mail.shop.example" });
  });

  it("refuses a draft that doesn't fit its sample, and keeps nothing of it", async () => {
    const sample = receive(items(["a100", "a200"]), SHOP);
    await expect(planned({ ...ONCE, markers: ["Not in the email"] }, sample)).rejects.toThrow(DraftError);
    await expect(planned({ ...ONCE, markers: Array(5).fill("\u{1F600}".repeat(100)) as string[], blocks: { kind: "links", pattern: `${HOST}/${"p".repeat(180)}/{id}/` } }, sample)).rejects.toThrow(DraftError);
    expect(await rewrites().getChange(ctx, "cmd-1")).toBeUndefined();
  });

  it("shows what would have become of the sample and the last five emails, oldest first, and changes nothing", async () => {
    const old = receive(items(["a000", "a100"]), SHOP);
    for (const ids of [["a100", "a200"], ["a200", "a300"], ["a300", "a400"], ["a400", "a500"]]) receive(items(ids), { ...SHOP, subject: ids.join(" ") });
    receive(items(["a500", "a600"]), { ...SHOP, signer: "other.example" });
    receive(stories([{ title: "Receipt" }]), { ...SHOP, subject: "Receipt" });
    receive(items(["a500", "a900"]), { ...SHOP, subject: "Deleted" }, ["TRASH"]);
    const { change } = await planned(ONCE, old);
    const before = JSON.stringify(await Promise.all((await mail.listAddedMessages("0")).messageIds.map(labels)));
    const tried = await rewrites().tryOut(ctx, change);
    expect(tried.map((t) => [t.subject, t.outcome, t.kept, t.removed.map((r) => r.title)])).toEqual([
      ["Homes for you", "kept", ["Chair a000", "Chair a100"], []],
      ["a200 a300", "kept", ["Chair a200", "Chair a300"], []],
      ["a300 a400", "replaced", ["Chair a400"], ["Chair a300"]],
      ["a400 a500", "replaced", ["Chair a500"], ["Chair a400"]],
      ["Receipt", "left", [], []],
      ["Deleted", "replaced", ["Chair a900"], ["Chair a500"]],
    ]);
    expect(tried[0]).toMatchObject({ isSample: true, from: "mail.shop.example" });
    expect(tried[2]!.removed[0]!.words).toContain("Price a300");
    expect(JSON.stringify(await Promise.all((await mail.listAddedMessages("0")).messageIds.map(labels)))).toBe(before);
    expect(mail.inserted).toEqual([]);
    expect(JSON.stringify(change)).not.toContain("Chair");
  });
});

describe("a personal rule that may move emails to Trash", () => {
  const LABEL = "_sift/would-trash";
  const labelled = async (id: string) => (await labels(id)).includes(mail.labelId(LABEL));
  const shop = (...ids: string[]) => receive(items(ids), SHOP);
  const state = async () => (await store.listRules(ACCOUNT))[0]!;
  const due = async (kind: string) => (await rewrites().owed(ctx)).find((o) => o.notice.kind === kind);
  async function trial() {
    const sampleId = shop("a100", "a200");
    await rewrites().planPersonal(ctx, ONCE, await sampleOf(sampleId), { changeId: "cmd-1", sampleId, asked: ["trash them"], trash: true });
    await yes();
    await rewrites().backfill(ctx, Infinity);
  }
  /** Ends the trial with its question, and says yes. */
  async function trashing() {
    await trial();
    const would = [];
    for (let i = 0; i < 3; i++) {
      would.push(shop("a100", "a200"));
      await rewrites().run(ctx, would.at(-1)!);
    }
    now += 14 * DAY;
    const asked = (await due("trial"))!;
    await rewrites().told(ctx, asked.name, asked.notice);
    await yes((asked.notice as { changeId: string }).changeId);
    return would;
  }

  it("only labels them in its trial, and remembers what they showed", async () => {
    await trial();
    const id = shop("a200", "a100");
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "would-trash" });
    expect(await labelled(id)).toBe(true);
    expect(await labels(id)).toContain("INBOX");
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "none" });
    // One with something new becomes a copy, as without a trial; one with a single part is left alone.
    expect(await rewrites().run(ctx, shop("a100", "a300"))).toEqual({ outcome: "replaced" });
    expect(await rewrites().run(ctx, shop("a100"))).toMatchObject({ outcome: "kept" });
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "on", trash: "trial" }]);
  });

  it("asks once, after 14 days and 3 emails, and takes the label off at the yes without trashing those", async () => {
    await trial();
    const would = [shop("a100", "a200"), shop("a100", "a200")];
    for (const id of would) await rewrites().run(ctx, id);
    now += 14 * DAY;
    expect(await rewrites().owed(ctx)).toEqual([]);
    would.push(shop("a100", "a200"));
    await rewrites().run(ctx, would[2]!);
    const asked = (await due("trial"))!;
    await rewrites().told(ctx, asked.name, asked.notice);
    expect(await rewrites().owed(ctx)).toEqual([]);
    const { changeId } = asked.notice as { changeId: string };
    expect((await rewrites().emailsIn(ctx, changeId)).map((e) => e.subject)).toEqual(["Homes for you", "Homes for you", "Homes for you"]);
    // No answer: the trial goes on.
    expect(await rewrites().run(ctx, shop("a100", "a200"))).toEqual({ outcome: "would-trash" });
    await yes(changeId);
    for (const id of would) {
      expect(await labelled(id)).toBe(false);
      expect(await labels(id)).toContain("INBOX");
    }
    const gone = shop("a100", "a200");
    expect(await rewrites().run(ctx, gone)).toEqual({ outcome: "trashed" });
    expect(await labels(gone)).toContain("TRASH");
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "on", trash: "on" }]);
  });

  it("asks sooner than 14 days never, and an edit, a pause or a rule turned off stops the question", async () => {
    await trial();
    for (let i = 0; i < 3; i++) await rewrites().run(ctx, shop("a100", "a200"));
    now += 13 * DAY;
    expect(await rewrites().owed(ctx)).toEqual([]);
    now += 2 * DAY;
    const [row] = await rules.listRewrites(ACCOUNT);
    await rules.putRewrite(ACCOUNT, { ...row!, definition: { ...row!.definition!, operation: { kind: "once", days: 9 } } });
    expect(await rewrites().owed(ctx)).toEqual([]);
    await rules.putRewrite(ACCOUNT, row!);
    const asked = (await due("trial"))!;
    const { rewriter } = row!;
    await rewrites().planOff(ctx, rewriter, "off");
    await yes("off");
    expect((await state()).trash).toBeUndefined();
    expect(await Promise.all((await mail.listAddedMessages("0")).messageIds.map(labelled))).not.toContain(true);
    await expect(yes((asked.notice as { changeId: string }).changeId)).rejects.toThrow(/turned off or changed since/);
  });

  it("lists what went to Trash a week later, and puts back what the owner names", async () => {
    await trashing();
    const gone = [shop("a100", "a200"), shop("a200", "a100"), shop("a100", "a200")];
    for (const id of gone) expect(await rewrites().run(ctx, id)).toEqual({ outcome: "trashed" });
    now += 6 * DAY;
    expect(await rewrites().owed(ctx)).toEqual([]);
    now += 2 * DAY;
    // The owner took one back already, so it isn't listed.
    await mail.restore(gone[1]!);
    const list = (await due("trashed"))!;
    expect(list.title).toBe("Show each item from shop.example once");
    const { changeId } = list.notice as { changeId: string };
    expect(await rewrites().emailsIn(ctx, changeId)).toHaveLength(2);
    await rewrites().told(ctx, list.name, list.notice);
    expect(await rewrites().owed(ctx)).toEqual([]);
    expect(await rewrites().restoreListed(ctx, changeId, [2, 2, 7])).toEqual({ restored: [2], gone: [], unknown: [7] });
    expect(await labels(gone[2]!)).toContain("INBOX");
    expect(await labels(gone[0]!)).toContain("TRASH");
    mail.deleteForever(gone[0]!);
    expect(await rewrites().restoreListed(ctx, changeId, "all")).toEqual({ restored: [2], gone: [1], unknown: [] });
    // What it showed stays seen, and the emails put back aren't handled again.
    expect(await rewrites().run(ctx, gone[2]!)).toEqual({ outcome: "none" });
    expect(await rewrites().run(ctx, shop("a100", "a200"))).toEqual({ outcome: "trashed" });
    await expect(yes(changeId)).rejects.toThrow(/no longer waiting/);
    await expect(rewrites().undoChange(ctx, changeId)).rejects.toThrow(/nothing to undo/);
  });

  it("sends its last list when it is turned off", async () => {
    await trashing();
    await rewrites().run(ctx, shop("a100", "a200"));
    await rewrites().planOff(ctx, (await state()).rewriter, "off");
    await yes("off");
    const list = (await due("trashed"))!;
    expect(list.title).toBe("Show each item from shop.example once");
    await rewrites().told(ctx, list.name, list.notice);
    expect(await rewrites().owed(ctx)).toEqual([]);
    // Undo brings it back as it was, without a new trial.
    await rewrites().undoChange(ctx, "off");
    expect(await rewrites().run(ctx, shop("a100", "a200"))).toEqual({ outcome: "trashed" });
  });

  it("pauses before it trashes more than five in a day and twice the trial's most, until a yes", async () => {
    await trashing();
    const run = async () => (await rewrites().run(ctx, shop("a100", "a200"))).outcome;
    // The trial had 3 in a day, so 7 may go, and the eighth not.
    for (let i = 0; i < 7; i++) expect(await run()).toBe("trashed");
    const kept = shop("a100", "a200");
    expect(await rewrites().run(ctx, kept)).toEqual({ outcome: "left", why: "may-not-trash" });
    expect(await labels(kept)).toContain("INBOX");
    expect(await rewrites().run(ctx, kept)).toEqual({ outcome: "none" });
    expect(await run()).toBe("none");
    const told = (await due("paused"))!;
    expect(told.notice).toEqual({ kind: "paused", why: "volume" });
    await rewrites().told(ctx, told.name, told.notice);
    await yes(told.resumeId);
    expect(await run()).toBe("trashed");
    expect(await rewrites().list(ctx)).toMatchObject([{ state: "on", trash: "on" }]);
  });

  it("goes on with its trial, or with Trash, when its new code is approved", async () => {
    await trial();
    for (let i = 0; i < 3; i++) await rewrites().run(ctx, shop("a100", "a200"));
    code = "code-2";
    const again = async () => {
      const asked = (await due("reapprove"))!;
      await rewrites().told(ctx, asked.name, asked.notice);
      await yes((asked.notice as { changeId: string }).changeId);
      await rewrites().backfill(ctx, Infinity);
    };
    await again();
    now += 14 * DAY;
    const asked = (await due("trial"))!;
    await yes((asked.notice as { changeId: string }).changeId);
    code = "code-3";
    expect(await rewrites().run(ctx, shop("a100", "a200"))).toEqual({ outcome: "left", why: "not-approved" });
    await again();
    expect(await rewrites().run(ctx, shop("a100", "a200"))).toEqual({ outcome: "trashed" });
  });

  it("doesn't come back by the undo of an old turning off once another rule was approved, running or paused", async () => {
    await trashing();
    await rewrites().planOff(ctx, (await state()).rewriter, "off");
    await yes("off");
    await planned({ ...ONCE, operation: { kind: "once", days: 7 } }, shop("a100", "a200"), "cmd-9");
    await yes("cmd-9");
    await expect(rewrites().undoChange(ctx, "off")).rejects.toThrow(/does something else now/);
    await store.updateRule(ACCOUNT, (await state()).rewriter, (s) => ({ ...s, paused: "layout" }));
    await expect(rewrites().undoChange(ctx, "off")).rejects.toThrow(/does something else now/);
    expect(await rules.listRewrites(ACCOUNT)).toMatchObject([{ definition: { operation: { days: 7 } } }]);
    expect((await state()).trash).toBeUndefined();
  });

  it("takes a yes only to the question of the trial that runs, and not while it is paused", async () => {
    await trial();
    const ask = async () => {
      for (let i = 0; i < 3; i++) await rewrites().run(ctx, shop("a100", "a200"));
      now += 14 * DAY;
      const asked = (await due("trial"))!;
      await rewrites().told(ctx, asked.name, asked.notice);
      return (asked.notice as { changeId: string }).changeId;
    };
    const old = await ask();
    await rewrites().planOff(ctx, (await state()).rewriter, "off");
    await yes("off");
    await rewrites().undoChange(ctx, "off");
    await rewrites().backfill(ctx, Infinity);
    await expect(yes(old)).rejects.toThrow(/turned off or changed since/);
    const fresh = await ask();
    await store.updateRule(ACCOUNT, (await state()).rewriter, (s) => ({ ...s, paused: "layout", owed: [{ kind: "paused", why: "layout" }] }));
    await expect(yes(fresh)).rejects.toThrow(/is paused/);
    await yes((await due("paused"))!.resumeId);
    // Asked again, since the approval is new.
    await yes((((await due("trial"))!).notice as { changeId: string }).changeId);
    expect((await state()).trash).toMatchObject({ mode: "on" });
  });

  it("lists an email that reached Trash only after a list was made, and keeps nothing once all were listed", async () => {
    await trashing();
    await rewrites().run(ctx, shop("a100", "a200"));
    now += 8 * DAY;
    const trash = mail.trash.bind(mail);
    const controller = new AbortController();
    mail.trash = async () => {
      controller.abort();
      throw new Error("stopped");
    };
    const late = shop("a100", "a200");
    await expect(rewrites().run(ctx, late, controller.signal)).rejects.toThrow("stopped");
    mail.trash = trash;
    const first = (await due("trashed"))!;
    await rewrites().told(ctx, first.name, first.notice);
    expect(await rewrites().run(ctx, late)).toEqual({ outcome: "trashed" });
    now += 8 * DAY;
    const next = (await due("trashed"))!;
    expect(next.notice).not.toEqual(first.notice);
    expect(await rewrites().restoreListed(ctx, (next.notice as { changeId: string }).changeId, "all")).toMatchObject({ restored: [1] });
    expect(await labels(late)).toContain("INBOX");
    expect((await state()).trashed!.emails).toEqual([]);
  });

  it("pauses when 200 wait for one list, and lists them at once", async () => {
    await trashing();
    const { rewriter } = await state();
    const ids = Array.from({ length: 200 }, () => shop("a100", "a200"));
    await mail.trash(ids);
    await store.updateRule(ACCOUNT, rewriter, (s) => ({ ...s, trash: { ...s.trash!, peak: 500 }, trashed: { title: "T", from: now, emails: ids.map((id) => ({ id, at: now })) } }));
    expect(await rewrites().run(ctx, shop("a100", "a200"))).toEqual({ outcome: "left", why: "may-not-trash" });
    const list = (await due("trashed"))!;
    expect(await rewrites().emailsIn(ctx, (list.notice as { changeId: string }).changeId)).toHaveLength(200);
  });

  it("notes an email once when the move to Trash stopped halfway", async () => {
    await trashing();
    const trash = mail.trash.bind(mail);
    mail.trash = async () => { throw new Error("stopped"); };
    const controller = new AbortController();
    const applyOnce = mail.trash;
    mail.trash = async (ids) => { controller.abort(); return applyOnce(ids); };
    const id = shop("a100", "a200");
    await expect(rewrites().run(ctx, id, controller.signal)).rejects.toThrow("stopped");
    mail.trash = trash;
    expect(await rewrites().run(ctx, id)).toEqual({ outcome: "trashed" });
    expect((await state()).trashed!.emails.map((e) => e.id)).toEqual([id]);
  });

  it("can't be told to start by an edit of the Sheet, and keeps no subject or title", async () => {
    await trashing();
    await rewrites().run(ctx, shop("a100", "a200"));
    now += 8 * DAY;
    await rewrites().owed(ctx);
    const kept = JSON.stringify([await state(), [...(store as unknown as { changes: Map<string, unknown> }).changes]]);
    expect(kept).not.toMatch(/Homes for you|Chair/);
    expect(JSON.stringify(await rules.listRewrites(ACCOUNT))).not.toMatch(/trash/i);
  });
});
