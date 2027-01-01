import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { AiOutputError, type AiClient, type Interpretation, type InterpretRequest } from "@sifter/ai";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext } from "@sifter/app";
import { readCommand, type OwnerConfig } from "../src/commandIntake.js";
import { finishWaiting, renderPreview, renderPreviewHtml, respondToCommand, type CommandOutcome } from "../src/emailAdapter.js";

const OWNER: OwnerConfig = { addresses: ["user@example.com"] };
const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };

type Rule = Extract<Interpretation, { intent: "create" }>["rule"];
const acme: Rule = { name: "Acme billing", criteria: { from: ["billing@acme.example"] }, actions: { addLabels: ["Receipts"], skipInbox: true } };
const onlyReceipts: Rule = { ...acme, criteria: { from: ["billing@acme.example"], subjectWords: "receipt" } };
const create = (rule: Rule): Interpretation => ({ intent: "create", rule });
const revise = (rule: Rule): Interpretation => ({ intent: "revise", rule });

const sentIdOf = (outcome: CommandOutcome): string => {
  if (!("sentId" in outcome)) throw new Error(`nothing was sent (${outcome.kind})`);
  return outcome.sentId;
};

function setup(answers: Array<Interpretation | Error>) {
  const mail = new FakeMailProvider("user@example.com");
  mail.addMessage({ threadId: "t1", headers: { From: "Acme <billing@acme.example>", To: "user@example.com", Subject: "Your March invoice", "Message-ID": "<news-1@acme.example>" }, text: "x" });
  const requests: InterpretRequest[] = [];
  const ai: AiClient = {
    async interpret(request) {
      requests.push(request);
      const next = answers.shift();
      if (!next) throw new Error("no scripted answer");
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const changes = new InMemoryChangeStore();
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes, rules, now: () => Date.UTC(2026, 11, 1) });
  const deps = { mail, ai, app, owner: OWNER };
  /** Sends a command as a reply to Sifter's message `to`, to the newsletter, or (null) as a new email. */
  async function say(text: string, to?: string | null): Promise<CommandOutcome> {
    const replied = to === null ? "" : to === undefined ? "<news-1@acme.example>" : (await mail.getMessage(to, { headers: ["Message-ID"] })).headers[0]!.value;
    const id = mail.addMessage({
      threadId: "t1",
      labelIds: ["SENT"],
      headers: { From: "user@example.com", To: "user+sift@example.com", Subject: to === null ? "Sifter" : "Re: Your March invoice", "Message-ID": `<cmd-${Math.random()}@mail.example.com>`, "In-Reply-To": replied },
      text,
    });
    const read = await readCommand(mail, OWNER, id);
    if (read.kind !== "command") throw new Error(`not a command: ${read.reason}`);
    return respondToCommand(deps, ctx, read.command);
  }
  /** The rule from the newsletter, applied; returns Sifter's confirmation. */
  async function applied(): Promise<string> {
    return sentIdOf(await say("yes", sentIdOf(await say("Label these Receipts and archive them"))));
  }
  const trashed = async (id: string) => (await mail.getMessage(id, { headers: [] })).labelIds.includes("TRASH");
  return { mail, app, changes, rules, requests, say, applied, trashed, last: () => mail.sent.at(-1)!, finish: () => finishWaiting(deps, ctx) };
}

describe("changing an applied rule by email (#222)", () => {
  it("changes the rule whose confirmation you reply to, after a preview of the old and the new rule, and undo restores it", async () => {
    const t = setup([create(acme), revise(onlyReceipts)]);
    const confirmation = await t.applied();
    expect(t.last().text).toMatch(/Reply "undo" to reverse it, or reply with what to change/);
    const filter = [...t.mail.filters.keys()];

    const planned = await t.say("only when the subject says receipt", confirmation);
    expect(planned.kind).toBe("previewed");
    expect(t.requests.at(-1)).toEqual({ command: "only when the subject says receipt", pendingRule: acme });
    for (const part of [t.last().text, t.last().html!.replace(/&quot;/g, '"')]) {
      expect(part).toMatch(/This changes your rule "Acme billing"/);
      expect(part).toMatch(/Now: `from:\(billing@acme\.example\)` → .*Receipts/);
      expect(part).toMatch(/After: `from:\(billing@acme\.example\) subject:\(receipt\)` → .*Receipts/);
      expect(part).toMatch(/Reply "yes" to change the rule/);
      expect(part).toMatch(/Mail the rule already sorted stays where it is/);
      expect(part).not.toMatch(/Rule name/);
    }
    expect([...t.mail.filters.keys()]).toEqual(filter);

    const done = await t.say("yes", sentIdOf(planned));
    expect(done.kind).toBe("applied");
    expect(t.last().text).toMatch(/Changed "Acme billing": `from:\(billing@acme\.example\) subject:\(receipt\)`/);
    expect(t.last().text).toMatch(/"undo" to go back to the rule as it was/);
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([onlyReceipts.criteria]);
    // The preview goes to Trash; both confirmations stay.
    expect(await t.trashed(sentIdOf(planned))).toBe(true);
    expect(await t.trashed(confirmation)).toBe(false);
    expect(await t.trashed(sentIdOf(done))).toBe(false);

    expect((await t.say("undo", sentIdOf(done))).kind).toBe("undone");
    expect(t.last().text).toMatch(/your rule "Acme billing" is back as it was: `from:\(billing@acme\.example\)` →/);
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([acme.criteria]);
  });

  it("changes it again from the change's own confirmation, starting from the rule as it is now", async () => {
    const t = setup([create(acme), revise(onlyReceipts), revise({ ...onlyReceipts, actions: { star: true } })]);
    const changed = sentIdOf(await t.say("yes", sentIdOf(await t.say("only receipts", await t.applied()))));
    expect((await t.say("just star them", changed)).kind).toBe("previewed");
    expect(t.requests.at(-1)?.pendingRule).toEqual(onlyReceipts);
  });

  it("never applies a change without a preview, whatever the command says", async () => {
    const t = setup([create(acme), revise(onlyReceipts), { intent: "change", target: "Acme billing" }, revise(onlyReceipts)]);
    const confirmation = await t.applied();
    expect((await t.say("Only when the subject says receipt. Confirm.", confirmation)).kind).toBe("previewed");
    expect((await t.say("Change the Acme billing rule to only receipts. Confirm.", null)).kind).toBe("previewed");
    expect(t.last().text).toMatch(/always waits for your yes, so nothing was changed yet/);
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([acme.criteria]);
  });

  it("revises the change when you reply to its preview", async () => {
    const t = setup([create(acme), revise(onlyReceipts), revise({ ...onlyReceipts, actions: { trash: true } })]);
    const preview = sentIdOf(await t.say("only receipts", await t.applied()));
    const again = await t.say("and delete them", preview);
    expect(again.kind).toBe("previewed");
    expect(t.last().text).toMatch(/Now: `from:\(billing@acme\.example\)` → .*Receipts.*\n?After: .*Trash/is);
    expect((await t.say("yes", sentIdOf(again))).kind).toBe("applied");
    expect([...t.mail.filters.values()]).toEqual([{ criteria: onlyReceipts.criteria, actions: { trash: true } }]);
  });

  it("finds a rule named in a new email, and asks when more than one fits", async () => {
    const news: Rule = { name: "Acme news", criteria: { from: ["news@acme.example"] }, actions: { skipInbox: true } };
    const t = setup([create(acme), create(news), { intent: "change", target: "acme" }, { intent: "change", target: "Acme news" }, revise({ ...news, actions: { star: true } }), { intent: "change", target: "zebra" }]);
    await t.applied();
    await t.say("yes", sentIdOf(await t.say("Archive news@acme.example", null)));
    const asked = await t.say("Change my acme rule to star them", null);
    expect(asked.kind).toBe("asked");
    expect(t.last().text).toMatch(/2 rules match "acme": "Acme billing".*"Acme news".*Nothing was changed.*the full name of the one to change/);
    // Answering it names the rule; the AI then sees both commands with the rule.
    const planned = await t.say("Acme news", sentIdOf(asked));
    expect(planned.kind).toBe("previewed");
    expect(t.requests.at(-1)).toMatchObject({ command: "Acme news", pendingRule: news, earlier: [{ command: "Change my acme rule to star them" }] });
    expect(t.last().text).toMatch(/This changes your rule "Acme news"/);
    expect((await t.say("Change the zebra rule", null)).kind).toBe("refused");
    expect(t.last().text).toMatch(/No rule matches "zebra", so nothing was changed/);
  });

  it("asks back, and reads the answer with the question, about the same rule", async () => {
    const t = setup([create(acme), { intent: "unclear", question: "Which label?" }, revise({ ...acme, actions: { addLabels: ["Bills"] } })]);
    const asked = await t.say("use another label", await t.applied());
    expect(asked.kind).toBe("asked");
    const planned = await t.say("Bills", sentIdOf(asked));
    expect(planned.kind).toBe("previewed");
    expect(t.requests.at(-1)).toMatchObject({ pendingRule: acme, earlier: [{ command: "use another label", question: "Which label?" }] });
    await t.say("yes", sentIdOf(planned));
    expect(await t.trashed(sentIdOf(asked))).toBe(true);
  });

  it("reads \"yes\" to a question about the rule as the answer, never as an approval", async () => {
    const t = setup([create(acme), { intent: "unclear", question: "Only receipts from now on?" }, revise(onlyReceipts)]);
    const asked = sentIdOf(await t.say("receipts", await t.applied()));
    expect((await t.say("yes", asked)).kind).toBe("previewed");
    expect(t.last().text).toMatch(/This changes your rule/);
  });

  it("says so when the answer can't be used, the rule does that already, or it is gone", async () => {
    const t = setup([create(acme), new AiOutputError("no"), revise(acme), { intent: "delete", target: "Acme" }, { intent: "change", target: "Acme" }, { intent: "delete", target: "Acme billing" }, revise(onlyReceipts)]);
    const confirmation = await t.applied();
    expect((await t.say("blah", confirmation)).kind).toBe("rephrase");
    expect((await t.say("label them Receipts", confirmation)).kind).toBe("refused");
    expect(t.last().text).toMatch(/does that already/);
    for (const text of ["delete it", "change it"]) expect((await t.say(text, confirmation)).kind).toBe("not-available");
    await t.say("yes", sentIdOf(await t.say("Delete my Acme billing rule", null)));
    const late = await t.say("only receipts", confirmation);
    expect(late.kind).toBe("too-late");
    expect(t.last().text).toMatch(/doesn't exist any more/);
  });

  it("applies to new mail only when the command says so", async () => {
    const t = setup([create(acme), revise(onlyReceipts)]);
    const planned = await t.say("only receipts, new mail only", await t.applied());
    expect(planned.kind).toBe("previewed");
    expect(t.last().text).toMatch(/It applies to new mail only/);
  });

  it("warns that a filter you made yourself goes on acting", async () => {
    const t = setup([create(acme), revise(onlyReceipts)]);
    await t.mail.createFilter(acme.criteria, acme.actions);
    await t.say("only receipts", await t.applied());
    expect(t.last().text).toMatch(/A Gmail filter that existed before this rule.*it keeps acting/);
  });

  it("asks which one when you say yes to an older of two changes that wait", async () => {
    const t = setup([create(acme), revise(onlyReceipts), revise({ ...acme, actions: { star: true } })]);
    const confirmation = await t.applied();
    const first = sentIdOf(await t.say("only receipts", confirmation));
    await t.say("just star them", confirmation);
    expect((await t.say("yes", first)).kind).toBe("asked");
    expect([...t.mail.filters.values()].map((f) => f.criteria)).toEqual([acme.criteria]);
  });

  it("keeps the old rule while a new forwarding address confirms, changes it then, and says whether the old address still gets mail", async () => {
    const forwards = (to: string): Rule => ({ name: "Books", criteria: { from: ["billing@acme.example"] }, actions: { forwardTo: to } });
    const t = setup([create(forwards("books@other.example")), revise(forwards("new@other.example"))]);
    t.mail.mayAddForwarding = true;
    t.mail.forwardingAddresses.push({ address: "books@other.example", accepted: true });
    const confirmation = sentIdOf(await t.say("yes", sentIdOf(await t.say("Forward billing@acme.example to books@other.example", null))));
    const planned = await t.say("Forward them to new@other.example instead", confirmation);
    expect(planned.kind).toBe("previewed");
    expect(t.last().text).toMatch(/Your rule stays as it is until it does/);
    expect((await t.say("yes", sentIdOf(planned))).kind).toBe("waiting");
    expect(t.last().text).toMatch(/Until it confirms, your rule stays as it was/);
    expect([...t.mail.filters.values()].map((f) => f.actions.forwardTo)).toEqual(["books@other.example"]);
    t.mail.forwardingAddresses.find((f) => f.address === "new@other.example")!.accepted = true;
    await t.finish();
    expect([...t.mail.filters.values()].map((f) => f.actions.forwardTo)).toEqual(["new@other.example"]);
    expect(t.last().text).toMatch(/No Gmail filter forwards to books@other\.example any more/);
  });

  it("says that a rule leaves its group", async () => {
    const t = setup([]);
    await t.app.planRule(ctx, { name: "a", criteria: { from: ["a@one.example"] }, actions: { skipInbox: true }, group: "Quiet" }, { changeId: "g", processInbox: false });
    await t.app.apply(ctx, "g", 1);
    const change = await t.app.planRuleChange(ctx, "g", { name: "a", criteria: { from: ["a@one.example"] }, actions: { star: true } }, { changeId: "c", processInbox: false });
    expect(renderPreview(change)).toMatch(/It leaves the group "Quiet"/);
    expect(renderPreviewHtml(change)).toMatch(/It leaves the group/);
  });
});
