import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { asBodyWords, missedConditions } from "../src/repliedTo.js";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext, type PlanOptions } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

function setup(message: { subject?: string; text?: string; labelIds?: string[] } = {}) {
  const mail = new FakeMailProvider("user@example.com");
  const headers = { From: "Example Air <news@air.example>", To: "user@example.com" };
  const repliedTo = mail.addMessage({
    headers: { ...headers, Subject: message.subject ?? "Your New Seat" },
    text: message.text ?? "You were moved to Extra Comfort on your next flight.",
    ...(message.labelIds ? { labelIds: message.labelIds } : {}),
    internalDate: 1_000_000,
  });
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore(), notifier: { notify: async () => true } });
  const plan = (criteria: object, options: Partial<PlanOptions> = {}, actions: object = { trash: true }) =>
    app.planRule(ctx, { name: "Upgrades", criteria, actions }, { changeId: "cmd-1", messageId: repliedTo, processInbox: true, ...options });
  return { mail, app, plan, headers, repliedTo };
}

const inSubject = { from: ["news@air.example"], subjectWords: "Extra Comfort" };

describe("a rule made from a replied-to email (#204)", () => {
  it("says nothing when the rule matches that email", async () => {
    const change = await setup().plan({ from: ["news@air.example"], subjectWords: "New Seat" }, { subjectIsGuess: true });
    expect(change).not.toHaveProperty("missesRepliedTo");
    expect(change).not.toHaveProperty("movedFromSubject");
  });

  it("moves guessed subject words to the whole email, as a phrase, when only they miss it", async () => {
    const change = await setup().plan(inSubject, { subjectIsGuess: true });
    expect(change.rule.criteria).toEqual({ from: ["news@air.example"], hasWords: '"Extra Comfort"' });
    expect(change.filters.map((f) => f.criteria)).toEqual([change.rule.criteria]);
    expect(change.preview.total).toBe(1);
    expect(change.movedFromSubject).toBe("Extra Comfort");
    expect(change).not.toHaveProperty("missesRepliedTo");
  });

  it("only warns when the subject isn't a guess", async () => {
    const change = await setup().plan(inSubject);
    expect(change.rule.criteria).toEqual(inSubject);
    expect(change.missesRepliedTo).toEqual(["subjectWords"]);
  });

  it("doesn't move words that aren't in the email as a phrase", async () => {
    const change = await setup({ text: "Extra legroom for your comfort." }).plan(inSubject, { subjectIsGuess: true });
    expect(change.rule.criteria).toEqual(inSubject);
    expect(change.missesRepliedTo).toEqual(["subjectWords"]);
  });

  it("names every condition the email misses, and moves nothing when another one misses too", async () => {
    const change = await setup().plan({ ...inSubject, to: ["news@air.example"] }, { subjectIsGuess: true });
    expect(change.rule.criteria).toEqual({ ...inSubject, to: ["news@air.example"] });
    expect(change.missesRepliedTo?.toSorted()).toEqual(["subjectWords", "to"]);
  });

  it("checks a rule Sifter enforces itself by its headers, and never gives it body words", async () => {
    const change = await setup().plan(inSubject, { subjectIsGuess: true }, { notify: true });
    expect(change.enforcement).toBe("sifter");
    expect(change.rule.criteria).toEqual(inSubject);
    expect(change.missesRepliedTo).toEqual(["subjectWords"]);
    const fits = await setup().plan({ from: ["news@air.example"], subjectWords: "New Seat" }, {}, { notify: true });
    expect(fits).not.toHaveProperty("missesRepliedTo");
  });

  it("lets Sifter enforce a header rule when only Sifter's own check finds that email, if it can (#33)", async () => {
    const t = setup();
    const repliedTo = t.mail.addMessage({ headers: { ...t.headers, "X-Kind": "offer", Subject: "Sale" } });
    const header = { name: "X-Kind", value: "offer" };
    const plan = (criteria: object, changeId: string) => t.plan(criteria, { messageId: repliedTo, changeId });
    expect((await plan({ from: ["news@air.example"], header }, "found")).enforcement).toBe("gmail");

    const search = t.mail.search.bind(t.mail);
    t.mail.search = async (c, o) => (c.header ? { ids: [], estimatedTotal: 0 } : search(c, o));
    const missed = await plan({ from: ["news@air.example"], header }, "missed");
    expect(missed).toMatchObject({ enforcement: "sifter", filters: [], preview: { total: 1 } });
    expect(missed).not.toHaveProperty("missesRepliedTo");
    // Sifter can't check words in the body, and a header that isn't there is missed by both.
    expect(await plan({ from: ["news@air.example"], hasWords: "seat", header }, "words")).toMatchObject({ enforcement: "gmail", missesRepliedTo: expect.arrayContaining(["header"]) });
    expect(await plan({ from: ["news@air.example"], header: { name: "X-Kind", value: "bill" } }, "absent")).toMatchObject({ enforcement: "gmail", missesRepliedTo: ["header"] });
  });

  it("finds the email however much newer mail matches, and in Trash or Spam", async () => {
    for (const labelIds of [["INBOX"], ["TRASH"], ["SPAM"]]) {
      const t = setup({ labelIds });
      for (let i = 0; i < 150; i++) t.mail.addMessage({ headers: { ...t.headers, Subject: "News" }, internalDate: 2_000_000 + i });
      expect(await t.plan({ from: ["news@air.example"] })).not.toHaveProperty("missesRepliedTo");
    }
  });

  it("finds an email that arrived later than its own date says, as through a group (#213)", async () => {
    for (const [messageId, late] of [["<a1@air.example>", 3_600_000], ["<not a plain id>", 2_000], [undefined, 2_000]] as const) {
      const t = setup();
      const viaGroup = t.mail.addMessage({
        headers: { ...t.headers, Subject: "Your New Seat", ...(messageId ? { "Message-ID": messageId } : {}) },
        internalDate: 5_000_000,
        arrivedAt: 5_000_000 + late,
      });
      const fits = await t.plan({ from: ["news@air.example"], subjectWords: "New Seat" }, { messageId: viaGroup });
      expect(fits).not.toHaveProperty("missesRepliedTo");
      const misses = await t.plan(inSubject, { messageId: viaGroup, changeId: "cmd-2" });
      expect(misses.missesRepliedTo).toEqual(["subjectWords"]);
    }
  });

  it("checks nothing when the email is gone, or when there is none", async () => {
    const t = setup();
    expect(await t.plan(inSubject, { messageId: "gone" })).not.toHaveProperty("missesRepliedTo");
    const { app } = setup();
    expect(await app.planRule(ctx, { name: "x", criteria: inSubject, actions: { trash: true } }, { changeId: "c", processInbox: true })).not.toHaveProperty("missesRepliedTo");
  });

  it("checks a revision afresh: the old warning or correction doesn't stay, and nothing is moved", async () => {
    const t = setup();
    const first = await t.plan(inSubject, { subjectIsGuess: true });
    const missed = await t.app.revise(ctx, first.id, { name: "Upgrades", criteria: inSubject, actions: { trash: true } });
    expect(missed.missesRepliedTo).toEqual(["subjectWords"]);
    expect(missed.rule.criteria).toEqual(inSubject);
    expect(missed).not.toHaveProperty("movedFromSubject");
    const fits = await t.app.revise(ctx, first.id, { name: "Upgrades", criteria: { from: ["news@air.example"] }, actions: { trash: true } });
    expect(fits).not.toHaveProperty("missesRepliedTo");
  });
});

describe("missedConditions", () => {
  /** A mailbox with one email, whose search answers as Gmail would for these conditions, all of them required. */
  function searching(meets: (key: string, value: unknown) => boolean) {
    const mail = new FakeMailProvider("user@example.com");
    const id = mail.addMessage({ headers: { From: "news@air.example" } });
    mail.search = async (criteria) => {
      const all = Object.entries(criteria).every(([k, v]) => (k === "doesNotHave" ? !meets("hasWords", v) : meets(k, v)));
      return { ids: all ? [id] : [], estimatedTotal: 0 };
    };
    return { mail, id };
  }

  it("names words to leave out that the email has", async () => {
    const { mail, id } = searching(() => true);
    expect(await missedConditions(mail, id, { from: ["news@air.example"], doesNotHave: "sale" }, "gmail")).toEqual(["doesNotHave"]);
  });

  it("still says the rule misses when the condition can't be checked alone", async () => {
    const { mail, id } = searching((key) => key !== "hasAttachment");
    expect(await missedConditions(mail, id, { from: ["news@air.example"], hasAttachment: false }, "gmail")).toEqual([]);
    expect(await missedConditions(mail, id, { from: ["news@air.example"], hasAttachment: true }, "gmail")).toEqual(["hasAttachment"]);
  });
});

describe("asBodyWords", () => {
  it("quotes plain words as one phrase, and keeps phrases joined by OR", () => {
    expect(asBodyWords("upgrade")).toBe("upgrade");
    expect(asBodyWords("Extra Comfort+")).toBe('"Extra Comfort+"');
    expect(asBodyWords('"Extra Comfort" OR "More Room"')).toBe('"Extra Comfort" OR "More Room"');
  });

  it("moves no search it can't keep as narrow", () => {
    for (const words of ["seat OR upgrade", '"Extra Comfort" OR seat', "(seat upgrade)", "seat AROUND 3 upgrade"]) expect(asBodyWords(words)).toBeUndefined();
  });
});
