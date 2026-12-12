import { describe, expect, it } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import type { AiClient } from "@sifter/ai";
import { createApp, InMemoryChangeStore, InMemoryImportPlanStore, InMemoryRuleStore, type BackupStore, type CallerContext } from "@sifter/app";
import { readCommand, SIFTER_IMPORT_HEADER, SIFTER_KIND_HEADER, type OwnerConfig } from "../src/commandIntake.js";
import { respondToCommand } from "../src/emailAdapter.js";
import { FIRST_IMPORT_ID, offerFirstImport } from "../src/firstRun.js";

const ACCOUNT = "user@example.com";
const OWNER: OwnerConfig = { addresses: [ACCOUNT] };
const ctx: CallerContext = { account: ACCOUNT, ownerAddresses: [ACCOUNT], channel: "email" };
const DAY = 24 * 60 * 60 * 1000;

async function setup() {
  const mail = new FakeMailProvider(ACCOUNT);
  let time = Date.UTC(2026, 11, 7);
  const backups: BackupStore = { save: async (_account, name) => `file-${name.length}` };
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
  const offers = { wasOffered: async () => false, markOffered: async () => {}, backupOf: async () => undefined, recordBackup: async () => {} };
  await offerFirstImport({ mail, app, offers, now: () => time }, ctx);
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
    const outcome = await respondToCommand({ mail, ai, app, owner: OWNER }, ctx, read.command);
    const reply = sentIds.at(-1)!;
    const sent = mail.sent.at(-1)!;
    return { outcome, reply, sent };
  }
  return { mail, plans, rules, keep, dup, planEmail, answer, reply, respond, sentIds, messageIdOf, advance: (ms: number) => (time += ms) };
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
    expect(t.mail.existingFilters.has(t.dup)).toBe(true);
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
