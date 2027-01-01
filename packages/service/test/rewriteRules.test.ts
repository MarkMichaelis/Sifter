import { beforeEach, describe, expect, it } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import { AiOutputError, type AiClient, type Interpretation, type InterpretRequest, type DraftedRewrite, type RewriteDraftRequest } from "@sifter/ai";
import type { RewriteDraft, RewriteParts } from "@sifter/core";
import { InMemoryChangeStore, InMemoryRewriteStore, InMemoryRuleStore, type RewriteStore } from "@sifter/app";
import { items, marked, once, stories } from "../../core/test/rewriters/customEmail.js";
import { issue } from "../../core/test/rewriters/tldrEmail.js";
import { alert, homes, recommended } from "../../core/test/rewriters/zillowEmail.js";
import { rawEmail } from "../../gmail/test/rawEmail.js";
import { parseConfig } from "../src/config.js";
import { FirestoreRewriteStore } from "../src/firestoreRewriteStore.js";
import { InMemoryProcessingStateStore } from "../src/notifications.js";
import type { PushNote } from "../src/pushover.js";
import { createHandlers } from "../src/wiring.js";
import { FakeFirestore } from "./fakeFirestore.js";

const ACCOUNT = "user@example.com";
const DAY = 24 * 60 * 60 * 1000;
const ON: Interpretation = { intent: "rewrite", rewriter: "zillow-listings" };
const NEW: Interpretation = { intent: "create", rule: { name: "Zillow", criteria: { from: ["@mail.zillow.com"] }, actions: { star: true } } };

let now: number;
beforeEach(() => void (now = Date.UTC(2027, 0, 1, 12)));

function setup(options: { key?: boolean; store?: RewriteStore } = {}) {
  const config = parseConfig(JSON.stringify({
    projectId: "my-sifter",
    ai: { provider: "gemini", model: "gemini-model", location: "us-central1" },
    ...(options.key === false ? {} : { rewriteKey: "k".repeat(44) }),
    accounts: [{ address: ACCOUNT, pushover: { userKey: "u".repeat(30), appToken: "a".repeat(30) } }],
  }));
  const mail = new FakeMailProvider(ACCOUNT);
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const pushed: PushNote[] = [];
  const asked: InterpretRequest[] = [];
  const drafts: RewriteDraftRequest[] = [];
  /** What the AI drafts, one for each call; the last one stays. */
  const script = { interpretation: ON as Interpretation, draft: [] as (RewriteDraft | DraftedRewrite | "unreadable" | undefined)[] };
  const ai: AiClient = {
    interpret: async (request) => (asked.push(request), script.interpretation),
    draftRewrite: async (request) => {
      drafts.push(request);
      const next = script.draft.length > 1 ? script.draft.shift() : script.draft[0];
      if (next === "unreadable") throw new AiOutputError("no JSON", []);
      return next && !("draft" in next) ? { draft: next, trash: false } : next;
    },
  };
  const store = options.store ?? new InMemoryRewriteStore();
  const handlers = createHandlers(config, {
    mailFor: () => mail, ai, changes, rules, rewrites: store, processing: new InMemoryProcessingStateStore(), now: () => now,
    notifierFor: () => ({ notify: async (note) => (pushed.push(note), true) }),
  });
  const idOf = async (id: string) => (await mail.getMessage(id)).headers.find((h) => h.name.toLowerCase() === "message-id")!.value;
  const notify = async () => {
    now += 1000;
    await handlers.onGmailNotification({ emailAddress: ACCOUNT, historyId: mail.historyId });
  };
  /** Sends a command, or a reply to a message, and returns Sifter's answer. */
  async function say(text: string, to?: string) {
    now += 1000;
    const thread = to ? (await mail.getMessage(to)).threadId : undefined;
    mail.addMessage({
      ...(thread ? { threadId: thread } : {}),
      labelIds: ["SENT"],
      headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "Sifter", "Message-ID": `<cmd-${now}@mail.example.com>`, ...(to ? { "In-Reply-To": await idOf(to) } : {}) },
      text,
      internalDate: now,
    });
    const before = mail.sent.length;
    await notify();
    expect(mail.sent).toHaveLength(before + 1);
    return { text: mail.sent.at(-1)!.text, id: (await mail.search({ to: ["user+sift@example.com"] }, { includeTrash: true })).ids.find((i) => i) ?? "", sent: mail.sent.at(-1)! };
  }
  /** The stored message of the last email Sifter sent. */
  async function last(): Promise<string> {
    const wanted = mail.sent.at(-1)!;
    const { messageIds } = await mail.listAddedMessages("0");
    for (const id of messageIds.reverse()) if ((await mail.getMessage(id, { body: true })).text === wanted.text && (await mail.getMessage(id)).labelIds.includes("SENT")) return id;
    throw new Error("Sifter sent nothing.");
  }
  async function arrive(parts = recommended(homes(1, 2))) {
    now += 1000;
    const id = mail.addRawMessage(rawEmail({ parts, to: ACCOUNT, date: new Date(now).toUTCString().replace("GMT", "+0000") }), { internalDate: now });
    await notify();
    return id;
  }
  async function turnOn() {
    script.interpretation = ON;
    await say("Show each Zillow home only once");
    await say("yes", await last());
  }
  const labels = async (id: string) => (await mail.getMessage(id)).labelIds;
  return Object.assign(script, { mail, rules, changes, pushed, asked, drafts, store, handlers, say, last, arrive, turnOn, labels, notify });
}

describe.each([
  ["in memory", (): RewriteStore => new InMemoryRewriteStore()],
  ["Firestore", (): RewriteStore => new FirestoreRewriteStore({ projectId: "p", getToken: async () => "test-token", fetch: new FakeFirestore().fetch, now: () => now, sleep: async () => {} })],
])("a rewrite rule by email, with its state %s", (_name, store) => {
  it("is previewed in fixed words, also with a confirm, and changes mail only after a yes", async () => {
    const t = setup({ store: store() });
    await t.handlers.onDailyJob();
    const preview = await t.say("Show each Zillow home only once. Confirm.");
    expect(preview.text).toContain('"Show each Zillow home once" changes new emails from Zillow in user@example.com:');
    expect(preview.text).toContain("Originals go to Trash, where Gmail keeps them for 30 days.");
    expect(preview.text).toContain("Nothing has changed yet.");
    await t.arrive();
    await t.arrive();
    expect(t.mail.inserted).toEqual([]);

    const yes = await t.say("yes", await t.last());
    expect(yes.text).toContain("is on for new mail");
    // The two emails from before the yes filled the seen list.
    const next = await t.arrive(recommended(homes(2, 3)));
    expect(t.mail.inserted).toHaveLength(1);
    expect(await t.labels(next)).toContain("TRASH");
  });

  it("gives an original back on undo, and the copy still counts as verified mail of its sender", async () => {
    const t = setup({ store: store() });
    await t.handlers.onDailyJob();
    await t.turnOn();
    await t.arrive();
    const original = await t.arrive(recommended(homes(2, 3)));
    const [copy] = t.mail.inserted;

    t.interpretation = NEW;
    await t.say("Star everything from this domain", copy);
    const [change] = await Promise.all([t.changes.get(ACCOUNT, (await t.mail.getThread((await t.mail.getMessage(copy!)).threadId, [])).at(-2)!.id)]);
    expect(change?.rule.criteria).toEqual({ from: ["@mail.zillow.com"] });

    const undone = await t.say("undo", copy);
    expect(undone.text).toContain("The original email is back in your inbox");
    expect(await t.labels(original)).toContain("INBOX");
    expect(await t.labels(copy!)).toContain("TRASH");
  });

  it("takes the sponsored stories out of TLDR's issues, and leaves the other rewrite rule's mail alone", async () => {
    const t = setup({ store: store() });
    await t.handlers.onDailyJob();
    t.interpretation = { intent: "rewrite", rewriter: "tldr-sponsors" };
    const preview = await t.say("Remove the sponsored stories from TLDR");
    expect(preview.text).toContain(`"Remove TLDR's sponsored stories" changes new emails from TLDR in user@example.com:`);
    expect(preview.text).toContain("An issue that would have no story left stays as it is.");
    expect(preview.text).not.toContain("last 30 days to learn");
    await t.say("yes", await t.last());

    const news = [{ title: "A chip that sips power (4 minute read)" }];
    const ad = { title: "Ship faster with Sample Corp (Sponsor)" };
    const arrive = async (parts: ReturnType<typeof issue>) => {
      now += 1000;
      const raw = rawEmail({ parts, to: ACCOUNT, from: "TLDR <news@tldrnewsletter.com>", signer: "tldrnewsletter.com", date: new Date(now).toUTCString().replace("GMT", "+0000") });
      const id = t.mail.addRawMessage(raw, { internalDate: now });
      await t.notify();
      return id;
    };
    const original = await arrive(issue(ad, news, news));
    expect(await t.labels(original)).toContain("TRASH");
    const copy = await t.mail.getMessage(t.mail.inserted[0]!, { body: true });
    expect(copy.labelIds).toContain("INBOX");
    expect(copy.text).toContain("SIPS POWER");
    expect(copy.text).toContain("Sifter removed 2 sponsored parts.");
    expect(copy.text).not.toMatch(/sample corp/i);
    // No sponsor, or nothing but sponsors: the issue stays as it came. Zillow's rule isn't on.
    expect(await t.labels(await arrive(issue(undefined, news, news, { banner: false })))).toContain("INBOX");
    expect(await t.labels(await arrive(issue(ad, [ad], [ad])))).toContain("INBOX");
    await t.arrive();
    expect(await t.labels(await t.arrive())).toContain("INBOX");
    expect(t.mail.inserted).toHaveLength(1);
  });

  it("is listed, turned off by name with a preview, and turned on again by undo", async () => {
    const t = setup({ store: store() });
    await t.handlers.onDailyJob();
    await t.turnOn();
    t.interpretation = { intent: "list" };
    const listed = await t.say("List my rules");
    expect(listed.text).toContain("- Show each Zillow home once: changes new Zillow emails (on)");
    expect(listed.sent.html).toContain("Show each Zillow home once");

    t.interpretation = { intent: "delete", target: "Zillow homes" };
    expect((await t.say("Turn off the Zillow homes rule")).text).toContain('This turns off "Show each Zillow home once".');
    const { deleteRewrite, listRewrites } = t.rules;
    t.rules.deleteRewrite = async (account, id) => {
      await deleteRewrite.call(t.rules, account, id);
      // From here on, the tab can't be read: the answer still says what happened.
      t.rules.listRewrites = async () => { throw Object.assign(new Error("Rewrites row 3"), { name: "SheetRowError" }); };
    };
    expect((await t.say("yes", await t.last())).text).toContain("is off");
    Object.assign(t.rules, { deleteRewrite, listRewrites });
    await t.arrive();
    await t.arrive();
    expect(t.mail.inserted).toEqual([]);
    expect((await t.say("undo", await t.last())).text).toContain("is on again");
    // It learned the homes of the mail it left alone.
    expect(await t.labels(await t.arrive())).toContain("TRASH");
  });
});

describe("a rewrite rule by email", () => {
  it("is refused while the settings have no rewrite key, and no mail changes", async () => {
    const t = setup({ key: false });
    await t.handlers.onDailyJob();
    expect((await t.say("Show each Zillow home only once")).text).toContain("no rewrite key");
    await t.arrive();
    await t.arrive();
    expect(t.mail.inserted).toEqual([]);
  });

  it("asks for one of the sender's emails when it has no rewriter for it", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    t.interpretation = { intent: "rewrite", rewriter: "none" };
    expect((await t.say("Take the ads out of the Example digest")).text).toContain("Reply to one of that sender's emails");
  });

  it("says so when it is on already, and how to answer when a reply says something else", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    await t.say("Show each Zillow home only once");
    const preview = await t.last();
    const asked = t.asked.length;
    expect((await t.say("yes, but keep price cuts", preview)).text).toContain('Reply "yes" to apply it.');
    expect(t.asked).toHaveLength(asked);
    expect(await t.rules.listRewrites(ACCOUNT)).toEqual([]);
    await t.say("yes", preview);
    expect((await t.say("Show each Zillow home only once")).text).toContain("already on");
  });

  it("isn't planned in a reply to another rule's preview", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    t.interpretation = { intent: "create", rule: { name: "Zillow", criteria: { from: ["alerts@mail.zillow.com"] }, actions: { star: true } } };
    await t.say("Star mail from alerts@mail.zillow.com");
    t.interpretation = ON;
    expect((await t.say("Show each home only once instead", await t.last())).text).toContain("Send that as a new email");
  });

  it("leaves a copy alone in every other step", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    await t.turnOn();
    await t.rules.putRule(ACCOUNT, { id: "r1", name: "Star", criteria: { from: ["@mail.zillow.com"] }, actions: { addLabels: ["Homes"], notify: true }, enforcement: "sifter", filterIds: [], changeId: "r1" } as never);
    await t.arrive();
    await t.arrive(recommended(homes(2, 3)));
    expect(t.mail.inserted).toHaveLength(1);
    t.pushed.length = 0;
    await t.notify();
    expect(t.pushed).toEqual([]);
    expect(t.mail.inserted).toHaveLength(1);
  });

  it("is paused after three failures, with one email and one push, and a new yes turns it on", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    await t.say("Show each Zillow home only once");
    const preview = await t.last();
    await t.say("yes", preview);
    const sent = t.mail.sent.length;
    const broken = () => {
      const email = recommended(homes(1));
      return { ...email, html: email.html.replace("<h2>", '<a href="https://www.zillow.com/homedetails/99_zpid/"></a><h2>') };
    };
    for (let i = 0; i < 5; i++) expect(await t.labels(await t.arrive(broken()))).toContain("INBOX");
    expect(t.mail.sent).toHaveLength(sent + 1);
    expect(t.mail.sent.at(-1)!.text).toContain("may have changed how its emails are built");
    expect(await t.labels(await t.last())).toContain("INBOX");
    expect(t.pushed.map((p) => p.message)).toEqual(["Sifter paused a rule that changes emails. The reason is in Gmail."]);
    await t.handlers.onDailyJob();
    expect(t.mail.sent).toHaveLength(sent + 1);
    // A "yes" to the preview that was applied already doesn't claim it is on.
    expect((await t.say("yes", preview)).text).toContain("is paused now");
    await t.turnOn();
    await t.arrive();
    expect(await t.labels(await t.arrive())).toContain("TRASH");
  });

  it("is off after its code changed, with one email whose yes turns it on again", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    await t.turnOn();
    await t.arrive();
    // As if the owner had approved other code.
    await t.store.updateRule(ACCOUNT, "zillow-listings", (s) => ({ ...s, approval: "0".repeat(64) }));
    const sent = t.mail.sent.length;
    expect(await t.labels(await t.arrive())).toContain("INBOX");
    await t.handlers.onDailyJob();
    expect(t.mail.sent).toHaveLength(sent + 1);
    expect(t.mail.sent.at(-1)!.text).toContain("the rule is off until you approve it again");
    expect((await t.say("yes", await t.last())).text).toContain("is on for new mail");
    expect(await t.labels(await t.arrive(alert(homes(1)[0]!, homes(2))))).toContain("TRASH");
  });

  it("finishes an email another try left half done, when Gmail failed for a moment", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    await t.turnOn();
    await t.arrive();
    const trash = t.mail.trash.bind(t.mail);
    let failed = false;
    t.mail.trash = async (ids) => {
      if (failed) return trash(ids);
      failed = true;
      throw new GmailApiError(503, "messages.trash", "down");
    };
    await expect(t.arrive(recommended(homes(2, 3)))).rejects.toThrow();
    await t.notify();
    expect(t.mail.inserted).toHaveLength(1);
    expect((await t.mail.search({ from: ["@mail.zillow.com"] }, { inboxOnly: true })).ids).toContain(t.mail.inserted[0]);
  });

  it("looks 30 days back from the yes, and no further", async () => {
    const t = setup();
    await t.handlers.onDailyJob();
    const old = (ids: number[], days: number) => t.mail.addRawMessage(rawEmail({ parts: recommended(homes(...ids)), to: ACCOUNT, date: new Date(now - days * DAY).toUTCString().replace("GMT", "+0000") }), { internalDate: now - days * DAY, labelIds: [] });
    old([1], 40);
    old([2], 20);
    await t.turnOn();
    await t.arrive(recommended(homes(1, 2)));
    expect(t.mail.inserted).toHaveLength(1);
  });
});

describe.each([
  ["in memory", (): RewriteStore => new InMemoryRewriteStore()],
  ["Firestore", (): RewriteStore => new FirestoreRewriteStore({ projectId: "p", getToken: async () => "test-token", fetch: new FakeFirestore().fetch, now: () => now, sleep: async () => {} })],
])("a personal rewrite rule by email, with its state %s", (_name, store) => {
  const NONE: Interpretation = { intent: "rewrite", rewriter: "none" };
  const { markers, blocks, operation } = marked();
  const DRAFT: RewriteDraft = { markers, blocks, operation };
  const three = (...titles: string[]) => stories(titles.map((title) => ({ title, says: `All about ${title.replace(" (Sponsor)", "")}, in a few more words than a preview shows of it.` })));
  const FIRST = three("Big news", "Buy this (Sponsor)", "Small news");

  async function start(...draft: (RewriteDraft | "unreadable" | undefined)[]) {
    const t = setup({ store: store() });
    await t.handlers.onDailyJob();
    t.interpretation = NONE;
    t.draft = draft;
    const arrive = async (parts: RewriteParts, signer = "news.example") => {
      now += 1000;
      const id = t.mail.addRawMessage(rawEmail({ parts, to: ACCOUNT, subject: "Daily", from: "News <daily@news.example>", signer, messageId: `<n-${now}@news.example>`, date: new Date(now).toUTCString().replace("GMT", "+0000") }), { internalDate: now });
      await t.notify();
      return id;
    };
    return Object.assign(t, { news: arrive });
  }

  it("is drafted from the email replied to, previewed with what it would have done, and runs only after a yes", async () => {
    const t = await start(DRAFT);
    const sample = await t.news(FIRST);
    const preview = await t.say("Take the sponsored parts out of these. Confirm.", sample);
    expect(t.drafts).toEqual([{ commands: ["Take the sponsored parts out of these. Confirm."], sample: expect.stringContaining("Big news") }]);
    for (const words of [
      '"Remove marked parts from news.example" changes new emails from news.example in user@example.com:',
      "- It only handles emails signed by news.example.",
      'whose title ends with "(Sponsor)"',
      ", the one you replied to): replaced by a copy.",
      '- "Buy this (Sponsor)", then: All about Buy this, in a few more words than...',
      'Kept: "Big news", "Small news"',
      "reply with what should be different",
      "Nothing has changed yet.",
    ]) expect(preview.text).toContain(words);
    const more = three("More news", "Ad (Sponsor)", "Last news");
    expect(await t.labels(await t.news(more))).toContain("INBOX");

    expect((await t.say("yes", await t.last())).text).toContain('"Remove marked parts from news.example" is on for new mail.');
    const original = await t.news(more);
    expect(await t.labels(original)).toContain("TRASH");
    const copy = await t.mail.getMessage(t.mail.inserted[0]!, { body: true });
    expect(copy.text).toContain("More news");
    expect(copy.text).not.toContain("Ad (Sponsor)");
    expect(t.drafts).toHaveLength(1);

    t.interpretation = { intent: "list" };
    expect((await t.say("List my rules")).text).toContain("- Remove marked parts from news.example: changes new news.example emails (on)");
    t.interpretation = { intent: "delete", target: "news.example" };
    expect((await t.say("Turn off the news.example rule")).text).toContain('This turns off "Remove marked parts from news.example".');
    expect((await t.say("yes", await t.last())).text).toContain("is off");
    expect(await t.labels(await t.news(more))).toContain("INBOX");
    expect((await t.say("undo", await t.last())).text).toContain("is on again");
    expect(await t.labels(await t.news(more))).toContain("TRASH");
  });

  it("is drafted again when a reply to the preview asks for something else, and the old preview takes no yes", async () => {
    const t = await start(DRAFT, { ...DRAFT, operation: { kind: "marked", marker: "(Advert)" } });
    await t.say("Take the ads out", await t.news(three("Big news", "Buy this (Sponsor)", "Get that (Advert)", "Small news")));
    const first = await t.last();
    expect((await t.say("No, thanks!", first)).text).toContain("Nothing was changed.");
    expect(t.drafts).toHaveLength(1);
    const second = await t.say("Only the ones that say advert", first);
    expect(t.drafts[1]).toMatchObject({ commands: ["Take the ads out", "Only the ones that say advert"], previous: { draft: { draft: DRAFT, trash: false } } });
    expect(second.text).toContain('"(Advert)"');
    const newer = await t.last();
    expect((await t.say("yes", first)).text).toContain("no longer waiting");
    expect(await t.rules.listRewrites(ACCOUNT)).toEqual([]);
    await t.say("yes", newer);
    expect(await t.rules.listRewrites(ACCOUNT)).toMatchObject([{ definition: { domain: "news.example", operation: { marker: "(Advert)" } } }]);
  });

  it("gives the AI one more try, with the reason, and then says why in Sifter's words", async () => {
    const wrong: RewriteDraft = { ...DRAFT, operation: { kind: "marked", marker: "(Nowhere)" } };
    const t = await start(wrong, DRAFT);
    const sample = await t.news(FIRST);
    expect((await t.say("Take the ads out", sample)).text).toContain('"(Sponsor)"');
    expect(t.drafts[1]!.previous).toEqual({ draft: { draft: wrong, trash: false }, problem: "no part's title ends with the mark." });
    t.draft = ["unreadable", wrong];
    const refused = await t.say("Take the ads out, please", sample);
    expect(refused.text).toContain("couldn't make a rule from that email that is safe to run: no part's title ends with the mark.");
    expect(t.drafts).toHaveLength(4);
    t.draft = [undefined];
    expect((await t.say("Translate these", sample)).text).toContain("It found no way to do what you asked");
    expect(await t.rules.listRewrites(ACCOUNT)).toEqual([]);
  });

  it("asks the AI nothing when the email can't be a sample or a rule for its sender is on", async () => {
    const t = await start(DRAFT);
    expect((await t.say("Take the ads out", await t.news(FIRST, "other.example"))).text).toContain("no valid signature of its sender's domain");
    expect(t.drafts).toEqual([]);
    const sample = await t.news(FIRST);
    await t.say("Take the ads out", sample);
    await t.say("yes", await t.last());
    expect((await t.say("Take the ads out", sample)).text).toContain("is on already");
    expect(t.drafts).toHaveLength(1);
  });

  it("previews a stopped try's rule again as it was, without the AI", async () => {
    const t = await start(DRAFT);
    const sample = await t.news(FIRST);
    const send = t.mail.send.bind(t.mail);
    let failed = false;
    t.mail.send = async (message) => {
      if (failed) return send(message);
      failed = true;
      throw new GmailApiError(503, "messages.send", "down");
    };
    await t.say("Take the ads out", sample).catch(() => undefined);
    await t.notify();
    expect(t.mail.sent.at(-1)!.text).toContain("Nothing has changed yet.");
    expect(t.drafts).toHaveLength(1);
  });

  it.each(["before", "after"])("finishes a stopped revision: the try ended %s the old preview was set aside", async (when) => {
    const t = await start(DRAFT, { ...DRAFT, operation: { kind: "marked", marker: "(Advert)" } });
    await t.say("Take the ads out", await t.news(three("Big news", "Buy this (Sponsor)", "Get that (Advert)", "Small news")));
    const first = await t.last();
    const putChangeStatus = t.store.putChangeStatus.bind(t.store);
    let failed = false;
    t.store.putChangeStatus = async (...args) => {
      if (failed || when === "after") await putChangeStatus(...args);
      if (failed) return;
      failed = true;
      throw new GmailApiError(503, "x", "down");
    };
    await t.say("Only the ones that say advert", first).catch(() => undefined);
    await t.notify();
    expect(failed).toBe(true);
    expect(t.mail.sent.at(-1)!.text).toContain('"(Advert)"');
    expect(t.drafts).toHaveLength(2);
    expect((await t.say("yes", first)).text).toContain("no longer waiting");
  });

  it("moves emails to Trash only when the owner asked, after a trial and a yes, and lists them for undo", async () => {
    const wish = once({ domain: "news.example" });
    const ONCE: RewriteDraft = { markers: wish.markers, blocks: wish.blocks, operation: wish.operation };
    const t = await start({ draft: ONCE, trash: true });
    const same = () => t.news(items(["a100", "a200"]));
    const sample = await same();
    await same();
    // The AI says so, but the owner's words don't.
    expect((await t.say("Show me each chair only once", sample)).text).toContain("with only parts you have seen, stays as it is");
    const preview = await t.say("And delete the emails that have nothing new", await t.last());
    for (const words of ["Moving emails to Trash starts with a trial", "stays in your inbox with the label _sift/would-trash", "would go to Trash after the trial."]) expect(preview.text).toContain(words);
    await t.say("yes", await t.last());
    const label = t.mail.labelId("_sift/would-trash");
    const would = [await same(), await same(), await same()];
    for (const id of would) expect(await t.labels(id)).toEqual(expect.arrayContaining(["INBOX", label]));
    t.interpretation = { intent: "list" };
    expect((await t.say("List my rules")).text).toContain("(on, trying out moving emails to Trash)");

    now += 15 * DAY;
    t.pushed.length = 0;
    await t.handlers.onDailyJob();
    const asked = t.mail.sent.at(-1)!;
    expect(asked.subject).toBe('Should "Show each item from news.example once" start moving emails to Trash?');
    expect(asked.text).toContain('3. "Daily" (2027-01-01)');
    expect(t.pushed.map((p) => p.message)).toEqual(["The trial of a rule that moves emails to Trash is over. Sifter's question is in Gmail."]);
    const question = await t.last();
    expect(await t.labels(question)).toContain("INBOX");
    expect((await t.say("yes please, but not the last one", question)).text).toContain('Reply "yes" to apply it.');
    expect((await t.say("yes", question)).text).toContain("From now on, an email with nothing new in it goes to Trash");
    for (const id of would) {
      expect(await t.labels(id)).toContain("INBOX");
      expect(await t.labels(id)).not.toContain(label);
    }

    const gone = [await same(), await same(), await same()];
    for (const id of gone) expect(await t.labels(id)).toContain("TRASH");
    now += 8 * DAY;
    await t.handlers.onDailyJob();
    const list = t.mail.sent.at(-1)!;
    expect(list.subject).toBe('What "Show each item from news.example once" moved to Trash');
    expect(list.text).toContain('1. "Daily"');
    const listId = await t.last();
    const sent = t.mail.sent.length;
    await t.handlers.onDailyJob();
    expect(t.mail.sent).toHaveLength(sent);
    for (const unclear of ["undo", "yes", "undo 2 but not 3", "undo everything after 1"]) expect((await t.say(unclear, listId)).text).toContain("Nothing was changed.");
    for (const id of gone) expect(await t.labels(id)).toContain("TRASH");
    expect((await t.say("Undo 2, 9", listId)).text).toBe("Email 2 is out of Trash. The rule stays as it is. The list has no number 9.");
    expect(await t.labels(gone[1]!)).toContain("INBOX");
    expect(await t.labels(gone[0]!)).toContain("TRASH");
    expect((await t.say("undo all", await t.last())).text).toContain("Emails 1, 2, 3 are out of Trash.");
    expect(t.drafts).toHaveLength(2);
  });

  it("says why a personal rule paused, and turns it on again by a yes to that email", async () => {
    const t = await start(DRAFT);
    await t.say("Take the ads out", await t.news(FIRST));
    await t.say("yes", await t.last());
    const broken = () => ({ ...FIRST, text: `${FIRST.text}${"More than this.\n".repeat(60)}`.replace("Buy this", "Something else") });
    for (let i = 0; i < 3; i++) expect(await t.labels(await t.news(broken()))).toContain("INBOX");
    const told = t.mail.sent.at(-1)!.text;
    expect(told).toContain("couldn't change 3 emails from news.example today");
    expect(told).toContain('reply "yes". This is what it does:');
    expect(await t.labels(await t.news(FIRST))).toContain("INBOX");
    expect((await t.say("yes", await t.last())).text).toContain("is on for new mail");
    expect(await t.labels(await t.news(FIRST))).toContain("TRASH");
  });

  it("asks again after its code changed, with a fresh dry run", async () => {
    const t = await start(DRAFT);
    await t.say("Take the ads out", await t.news(FIRST));
    await t.say("yes", await t.last());
    const [rule] = await t.rules.listRewrites(ACCOUNT);
    // As if the owner had approved it under other code.
    const { approvalOf } = await import("../../app/src/rewriteRunners.js");
    await t.store.updateRule(ACCOUNT, rule!.rewriter, (s) => ({ ...s, code: "old", approval: approvalOf(rule!, "old") }));
    expect(await t.labels(await t.news(FIRST))).toContain("INBOX");
    await t.handlers.onDailyJob();
    const asked = t.mail.sent.at(-1)!.text;
    expect(asked).toContain("the rule is off until you approve it again");
    expect(asked).toContain('"Buy this (Sponsor)"');
    expect(asked).not.toContain("reply with what should be different");
    expect((await t.say("yes", await t.last())).text).toContain("is on for new mail");
    expect(await t.labels(await t.news(FIRST))).toContain("TRASH");
  });
});
