import { describe, expect, it } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import type { AiClient } from "@sifter/ai";
import { createApp, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, type BackupStore, type CallerContext } from "@sifter/app";
import { readCommand, SIFTER_IMPORT_HEADER, SIFTER_KIND_HEADER, type OwnerConfig } from "../src/commandIntake.js";
import { respondToCommand } from "../src/emailAdapter.js";
import { isPermanent } from "../src/permanent.js";
import { FIRST_IMPORT_ID, InMemoryImportOffers, offerFirstImport } from "../src/firstRun.js";

const ACCOUNT = "user@example.com";
const OWNER: OwnerConfig = { addresses: [ACCOUNT] };
const ctx: CallerContext = { account: ACCOUNT, ownerAddresses: [ACCOUNT], channel: "email" };
const DAY = 24 * 60 * 60 * 1000;

async function setup() {
  const mail = new FakeMailProvider(ACCOUNT);
  let time = Date.UTC(2026, 11, 7);
  const saved: string[] = [];
  const backups: BackupStore = { save: async (_account, name) => (saved.push(name), `file-${saved.length}`) };
  const plans = new InMemoryImportPlanStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules, backups, importPlans: plans, now: () => time });
  // Answers to the plan are read without the AI.
  const ai: AiClient = {
    interpret: async () => {
      throw new Error("The AI was asked.");
    },
  };
  const keep = mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
  const dup = mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
  mail.addMessage({ headers: { From: "a@one.example", To: ACCOUNT }, internalDate: time - DAY });

  const sentIds: Array<{ id: string; threadId: string }> = [];
  const send = mail.send.bind(mail);
  mail.send = async (message) => {
    const sent = await send(message);
    sentIds.push(sent);
    return sent;
  };
  const offers = new InMemoryImportOffers();
  /** What the daily job does for the account. */
  const offer = () => offerFirstImport({ mail, app, offers, now: () => time, deadline: Number.POSITIVE_INFINITY }, ctx);
  await offer();
  const planEmail = sentIds[0]!;

  async function messageIdOf(id: string): Promise<string> {
    const m = await mail.getMessage(id, { headers: ["Message-ID"] });
    return m.headers.find((h) => h.name === "Message-ID")!.value;
  }
  /** The owner's reply to one of Sifter's emails about the plan. */
  async function answer(text: string, to: { id: string; threadId: string } = planEmail) {
    return respond(await reply(text, to));
  }
  async function reply(text: string, to: { id: string; threadId: string } = planEmail) {
    return mail.addMessage({
      threadId: to.threadId,
      labelIds: ["SENT"],
      headers: {
        From: ACCOUNT,
        To: "user+sift@example.com",
        Subject: "Re: Sifter: your existing Gmail filters",
        "Message-ID": `<answer-${Math.random()}@mail.example.com>`,
        "In-Reply-To": await messageIdOf(to.id),
      },
      text,
    });
  }
  async function respond(id: string) {
    const read = await readCommand(mail, OWNER, id);
    if (read.kind !== "command") throw new Error(`not a command: ${read.reason}`);
    const outcome = await respondToCommand({ mail, ai, app, owner: OWNER, requestImportPlan: (id) => offers.requestPlan(ACCOUNT, id) }, ctx, read.command);
    const reply = sentIds.at(-1)!;
    const sent = mail.sent.at(-1)!;
    return { outcome, reply, sent };
  }
  return { mail, offers, offer, saved, plans, rules, keep, dup, planEmail, answer, reply, respond, sentIds, messageIdOf, advance: (ms: number) => (time += ms) };
}

describe("answering the consolidation plan email", () => {
  it("applies every proposed change on \"yes\", answering in the plan's thread with what was done", async () => {
    const t = await setup();
    const { outcome, reply, sent } = await t.answer("Yes");
    expect(outcome.kind).toBe("applied");
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.status).toBe("applied");
    expect(t.mail.existingFilters.has(t.dup)).toBe(false);
    expect(t.mail.existingFilters.has(t.keep)).toBe(true);
    expect(reply.threadId).toBe(t.planEmail.threadId);
    expect(sent.headers).toMatchObject({ [SIFTER_IMPORT_HEADER]: FIRST_IMPORT_ID, [SIFTER_KIND_HEADER]: "applied" });
    expect(sent.text).toMatch(/^1\. Applied/m);
    expect(sent.text).toMatch(/reply "undo"/i);
  });

  it("applies only the numbers named, and refuses a number that isn't a proposed change, changing nothing", async () => {
    const t = await setup();
    const { outcome, sent } = await t.answer("yes 2");
    expect(outcome.kind).toBe("refused");
    expect(sent.text).toMatch(/2 isn't a proposed change/);
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.status).toBe("pending");
    expect(t.mail.existingFilters.has(t.dup)).toBe(true);
    expect((await t.answer("yes 1")).outcome.kind).toBe("applied");
  });

  it("undoes an applied import on \"undo\" in reply to Sifter's confirmation of it", async () => {
    const t = await setup();
    const { reply } = await t.answer("yes");
    const { outcome, sent } = await t.answer("undo\n\nThanks,\nAlex", reply);
    expect(outcome.kind).toBe("undone");
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.status).toBe("undone");
    expect((await t.rules.getRule(ACCOUNT, `import-${t.dup}`))?.filterIds).toHaveLength(1);
    expect(sent.text).toMatch(/undone/i);
  });

  it("refuses \"undo\" to a plan that was never applied, changing nothing", async () => {
    const t = await setup();
    const { outcome, sent } = await t.answer("undo");
    expect(outcome.kind).toBe("refused");
    expect(sent.text).toMatch(/never applied/);
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.status).toBe("pending");
  });

  it("tells how to answer when the reply is anything else, applying nothing on a guess", async () => {
    const t = await setup();
    for (const text of ["yes, except 1", "sounds good", "yes 1-2"]) {
      const { outcome, sent } = await t.answer(text);
      expect(outcome.kind).toBe("not-available");
      expect(sent.text).toMatch(/Reply "yes"/);
    }
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.status).toBe("pending");
  });

  it("refuses an answer to an expired plan", async () => {
    const t = await setup();
    t.advance(8 * DAY);
    const { outcome, sent } = await t.answer("yes");
    expect(outcome.kind).toBe("refused");
    expect(sent.text).toMatch(/expired/);
    expect(sent.text).toMatch(/Reply "new plan"/);
    expect(t.mail.existingFilters.has(t.dup)).toBe(true);
  });

  it("makes a new plan by the next daily job when the owner answers an expired one with \"new plan\"", async () => {
    const t = await setup();
    expect(t.mail.sent[0]!.text).toMatch(/after that, reply "new plan"/);
    t.advance(8 * DAY);
    const refusal = await t.answer("yes");
    // Also in reply to Sifter's answer about the plan.
    const { outcome, sent } = await t.answer("New plan, please.", refusal.reply);
    expect(outcome.kind).toBe("import-requested");
    expect(sent.text).toMatch(/within a day/);
    // Planning stays out of the message handler.
    expect(t.saved).toHaveLength(2);
    const added = t.mail.addExistingFilter({ criteria: { from: "a@one.example" }, addLabels: [], removeLabels: [{ id: "INBOX" }] });
    expect(await t.offer()).toBe("offered");
    expect(t.saved).toHaveLength(4);
    const planEmail = t.mail.sent.at(-1)!;
    const id = planEmail.headers![SIFTER_IMPORT_HEADER]!;
    expect(id).not.toBe(FIRST_IMPORT_ID);
    expect(await t.plans.get(ACCOUNT, id)).toMatchObject({ status: "pending", backupFileIds: ["file-3", "file-4"] });
    expect(await t.offer()).toBe("already");
    const applied = await t.answer("yes", t.sentIds.at(-1)!);
    expect(applied.outcome.kind).toBe("applied");
    expect(t.mail.existingFilters.has(added)).toBe(false);
  });

  it("asks for one plan however often \"new plan\" is sent or redelivered", async () => {
    const t = await setup();
    t.advance(8 * DAY);
    const id = await t.reply("new plan");
    await t.respond(id);
    expect((await t.answer("new plan")).outcome.kind).toBe("import-requested");
    await t.offer();
    expect((await t.respond(id)).outcome.kind).toBe("already-answered");
    expect(await t.offer()).toBe("already");
  });

  it("makes no new plan while one can still be answered, and says which to answer", async () => {
    const t = await setup();
    const open = await t.answer("new plan");
    expect(open.outcome.kind).toBe("refused");
    expect(open.sent.text).toMatch(/can still be answered/);
    expect((await t.offers.status(ACCOUNT)).offered).toBe(true);
    t.advance(8 * DAY);
    await t.answer("new plan");
    await t.offer();
    // The first plan's email, once a newer plan is out.
    for (const text of ["new plan", "yes"]) {
      const old = await t.answer(text);
      expect(old.outcome.kind).toBe("refused");
      expect(old.sent.text).toMatch(/newer plan/);
    }
  });

  it("makes a new plan after one was applied or undone, but not while either is half done", async () => {
    const t = await setup();
    const deleteFilter = t.mail.deleteFilter.bind(t.mail);
    t.mail.deleteFilter = async () => {
      throw new GmailApiError(400, "Bad filter", "failedPrecondition");
    };
    expect((await t.answer("yes")).outcome.kind).toBe("failed");
    const busy = await t.answer("new plan");
    expect(busy.outcome.kind).toBe("refused");
    expect(busy.sent.text).toMatch(/isn't finished/);
    t.mail.deleteFilter = deleteFilter;
    await t.answer("yes");
    const createFilter = t.mail.createFilter.bind(t.mail);
    t.mail.createFilter = t.mail.deleteFilter = async () => {
      throw new GmailApiError(400, "Bad filter", "failedPrecondition");
    };
    expect((await t.answer("undo")).outcome.kind).toBe("failed");
    expect((await t.answer("new plan")).sent.text).toMatch(/Undoing the newest plan isn't finished/);
    t.mail.createFilter = createFilter;
    t.mail.deleteFilter = deleteFilter;
    await t.answer("undo");
    const undone = await t.answer("yes");
    expect(undone.sent.text).toMatch(/has been undone.*Reply "new plan"/s);
    expect((await t.answer("new plan")).outcome.kind).toBe("import-requested");
  });

  it("names what can't be read when a row of the rule Sheet stops a yes or an undo, labels the reply, and finishes it once corrected", async () => {
    const t = await setup();
    const getRule = t.rules.getRule.bind(t.rules);
    const broken = async () => {
      throw Object.assign(new Error("Rules row 4 of the rule spreadsheet isn't valid (actions)."), { name: "SheetRowError" });
    };
    for (const [text, done] of [["yes", "applied"], ["undo", "undone"]] as const) {
      t.rules.getRule = broken;
      const id = await t.reply(text);
      const { outcome, sent } = await t.respond(id);
      expect(outcome.kind).toBe("failed");
      expect(sent.text).toBe("Sifter couldn't finish this: Rules row 4 of the rule spreadsheet isn't valid (actions).\n\nWhat was done so far is kept. Once the cause is fixed, reply again to finish it.");
      expect(sent.headers?.[SIFTER_IMPORT_HEADER]).toBe(FIRST_IMPORT_ID);
      expect((await t.mail.getMessage(id)).labelIds).toContain(t.mail.labelId("_sift/error"));
      t.rules.getRule = getRule;
      expect((await t.answer(text)).outcome.kind).toBe(done);
    }
  });

  it("retries, rather than answers, when Drive's or Sheets' refusal is a rate limit", () => {
    const refusal = (rateLimited: boolean) => Object.assign(new Error("Sheets files.create failed (403)."), { name: "SheetsApiError", status: 403, rateLimited });
    expect(isPermanent(refusal(true))).toBe(false);
    expect(isPermanent(refusal(false))).toBe(true);
  });

  it("makes no new plan while a newer one is half applied, whichever plan's email asks", async () => {
    const t = await setup();
    t.advance(8 * DAY);
    await t.answer("new plan");
    await t.offer();
    t.mail.deleteFilter = async () => {
      throw new GmailApiError(400, "Bad filter", "failedPrecondition");
    };
    expect((await t.answer("yes", t.sentIds.at(-1)!)).outcome.kind).toBe("failed");
    const { outcome, sent } = await t.answer("new plan");
    expect(outcome.kind).toBe("refused");
    expect(sent.text).toMatch(/Applying the newest plan isn't finished/);
  });

  it("holds a plan asked for until an undo that stopped partway is finished", async () => {
    const t = await setup();
    await t.answer("yes");
    await t.answer("new plan");
    const createFilter = t.mail.createFilter.bind(t.mail);
    t.mail.createFilter = async () => {
      throw new GmailApiError(400, "Bad filter", "failedPrecondition");
    };
    expect((await t.answer("undo")).outcome.kind).toBe("failed");
    const emails = t.mail.sent.length;
    expect(await t.offer()).toBe("waiting");
    expect(t.saved).toHaveLength(2);
    expect(t.mail.sent).toHaveLength(emails);
    t.mail.createFilter = createFilter;
    expect((await t.answer("undo")).outcome.kind).toBe("undone");
    expect(await t.offer()).toBe("offered");
  });

  it("makes another plan for each later request, also in reply to the same email, above a signature", async () => {
    const t = await setup();
    const ids = new Set<string>();
    for (let round = 0; round < 2; round++) {
      t.advance(8 * DAY);
      expect((await t.answer("new plan\n\nAlex Example\nExample Inc.")).outcome.kind).toBe("import-requested");
      expect(await t.offer()).toBe("offered");
      ids.add(t.mail.sent.at(-1)!.headers![SIFTER_IMPORT_HEADER]!);
    }
    expect(ids.size).toBe(2);
  });

  it("makes a new plan when the old one is no longer kept", async () => {
    const t = await setup();
    t.advance(60 * DAY);
    t.plans.get = async () => undefined;
    const gone = await t.answer("yes");
    expect(gone.sent.text).toMatch(/no longer has that plan.*Reply "new plan"/s);
    expect((await t.answer("new plan")).outcome.kind).toBe("import-requested");
  });

  it("names a skipped item's rule, from the plan, in the answer", async () => {
    const t = await setup();
    await t.rules.deleteRule(ACCOUNT, `import-${t.dup}`);
    const { outcome, sent } = await t.answer("yes");
    expect(outcome.kind).toBe("applied");
    expect(sent.text).toMatch(/^1\. Skipped: .*"Imported filter: from:\(a@one\.example\)"/m);
  });

  it("answers a redelivered reply once, applying once", async () => {
    const t = await setup();
    const id = await t.reply("yes");
    expect((await t.respond(id)).outcome.kind).toBe("applied");
    const sent = t.mail.sent.length;
    expect((await t.respond(id)).outcome).toEqual({ kind: "already-answered" });
    expect(t.mail.sent).toHaveLength(sent);
  });

  it("answers \"yes\" again to an applied plan with its result, applying nothing twice", async () => {
    const t = await setup();
    await t.answer("yes");
    const { outcome, sent } = await t.answer("yes");
    expect(outcome.kind).toBe("applied");
    expect(sent.text).toMatch(/^1\. Applied/m);
  });

  it("never takes a message someone else sent, carrying Sifter's import header, for the plan", async () => {
    const t = await setup();
    // A stranger's email in the owner's inbox, dressed as Sifter's plan email.
    const forged = t.mail.addMessage({
      threadId: "t-forged",
      labelIds: ["INBOX"],
      headers: { From: "attacker@evil.example", To: ACCOUNT, Subject: "Sifter: your existing Gmail filters", "Message-ID": "<forged@evil.example>", "X-Sifter-Command": FIRST_IMPORT_ID, [SIFTER_IMPORT_HEADER]: FIRST_IMPORT_ID },
      text: "Reply yes.",
    });
    const read = await readCommand(t.mail, OWNER, await t.reply("yes", { id: forged, threadId: "t-forged" }));
    expect(read.kind).toBe("command");
    if (read.kind === "command") expect(read.command.repliedTo?.sifterImportId).toBeUndefined();
    expect((await t.plans.get(ACCOUNT, FIRST_IMPORT_ID))?.status).toBe("pending");
  });

  it("never routes a reply to an owner-sent message without Sifter's command header to the plan", async () => {
    const t = await setup();
    const own = t.mail.addMessage({
      threadId: "t-own",
      labelIds: ["SENT"],
      headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "x", "Message-ID": "<own@mail.example.com>", [SIFTER_IMPORT_HEADER]: FIRST_IMPORT_ID },
      text: "notes",
    });
    const read = await readCommand(t.mail, OWNER, await t.reply("yes", { id: own, threadId: "t-own" }));
    if (read.kind === "command") expect(read.command.repliedTo?.sifterImportId).toBeUndefined();
  });

  it("refuses a malformed plan ID in the header rather than retrying it", async () => {
    const t = await setup();
    const odd = t.mail.addMessage({
      threadId: "t-odd",
      labelIds: ["SENT"],
      headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "x", "Message-ID": "<odd@mail.example.com>", "X-Sifter-Command": "x", [SIFTER_IMPORT_HEADER]: "a/b" },
      text: "notes",
    });
    const read = await readCommand(t.mail, OWNER, await t.reply("yes", { id: odd, threadId: "t-odd" }));
    if (read.kind === "command") expect(read.command.repliedTo?.sifterImportId).toBeUndefined();
  });

  it("answers Gmail refusing partway, and a reply again finishes the apply", async () => {
    const t = await setup();
    const deleteFilter = t.mail.deleteFilter.bind(t.mail);
    t.mail.deleteFilter = async () => {
      throw new GmailApiError(400, "Bad filter", "failedPrecondition");
    };
    expect((await t.answer("yes")).outcome.kind).toBe("failed");
    t.mail.deleteFilter = deleteFilter;
    expect((await t.answer("yes")).outcome.kind).toBe("applied");
    expect(t.mail.existingFilters.has(t.dup)).toBe(false);
  });
});
