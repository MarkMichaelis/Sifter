import { describe, expect, it } from "vitest";
import { FakeMailProvider } from "@sifter/gmail";
import { unusedQuotes } from "../src/commandCheck.js";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext, type PlanOptions } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const AIR = "news@air.example";
const COMMAND = `Move emails from ${AIR} to Trash when the subject contains "Your New Seat" and the email has the words "Extra Comfort" in the body (not in the subject).`;

function setup() {
  const mail = new FakeMailProvider("user@example.com");
  const id = mail.addMessage({ headers: { From: AIR, To: "user@example.com", Subject: "Your New Seat" }, text: "You were moved to Extra Comfort." });
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules: new InMemoryRuleStore() });
  const plan = (criteria: object, options: Partial<PlanOptions> = {}) =>
    app.planRule(ctx, { name: "Extra Comfort upgrades", criteria, actions: { trash: true } }, { changeId: "cmd-1", processInbox: true, commandWords: [COMMAND], ...options });
  return { app, plan, id };
}

describe("a rule checked against the command's own words (#205)", () => {
  it("drops a recipient that only repeats the sender, and names the quoted words the rule leaves out", async () => {
    const change = await setup().plan({ from: [AIR], to: [AIR], subjectWords: "Your New Seat" });
    expect(change.rule.criteria).toEqual({ from: [AIR], subjectWords: "Your New Seat" });
    expect(change.droppedTo).toEqual([AIR]);
    expect(change.unusedWords).toEqual(["Extra Comfort"]);
    expect(change.preview.total).toBe(1);
  });

  it("says nothing about a rule that holds everything the command says", async () => {
    const change = await setup().plan({ from: [AIR], subjectWords: "Your New Seat", hasWords: '"extra comfort"' });
    expect(change).not.toHaveProperty("droppedTo");
    expect(change).not.toHaveProperty("unusedWords");
  });

  it("keeps the other recipients, and a repeated address the command names twice", async () => {
    const t = setup();
    const other = await t.plan({ from: [AIR], to: [AIR, "user@example.com"] });
    expect(other.rule.criteria.to).toEqual(["user@example.com"]);
    const twice = await setup().plan({ from: [AIR], to: [AIR] }, { commandWords: [`Archive mail from ${AIR} addressed to ${AIR}.`] });
    expect(twice.rule.criteria.to).toEqual([AIR]);
    expect(twice).not.toHaveProperty("droppedTo");
  });

  it("keeps your own address as both, since mail to yourself is ordinary", async () => {
    const self = { from: ["user@example.com"], to: ["user@example.com"], subjectWords: "note" };
    const change = await setup().plan(self, { commandWords: ["Trash mail from user@example.com to myself about a note."] });
    expect(change.rule.criteria).toEqual(self);
    expect(change).not.toHaveProperty("droppedTo");
  });

  it("changes nothing in a reply, where the email itself is checked, or without the command's words", async () => {
    const t = setup();
    const reply = await t.plan({ from: [AIR], to: [AIR] }, { messageId: t.id });
    expect(reply.rule.criteria.to).toEqual([AIR]);
    expect(reply.missesRepliedTo).toEqual(["to"]);
    const mcp = await setup().plan({ from: [AIR], to: [AIR] }, { commandWords: undefined });
    expect(mcp.rule.criteria.to).toEqual([AIR]);
    expect(mcp).not.toHaveProperty("unusedWords");
  });

  it("drops both notes when the rule is revised", async () => {
    const t = setup();
    const first = await t.plan({ from: [AIR], to: [AIR] });
    const revised = await t.app.revise(ctx, first.id, { name: "x", criteria: { from: [AIR] }, actions: { trash: true } });
    expect(revised).not.toHaveProperty("droppedTo");
    expect(revised).not.toHaveProperty("unusedWords");
  });
});

describe("unusedQuotes", () => {
  const rule = { name: "Bills", criteria: { from: [AIR] }, actions: { addLabels: ["Money/Bills"], markRead: true } };
  it("counts words in labels, senders, groups and an asked-for name as used", () => {
    expect(unusedQuotes(rule, ['Label "news@air.example" as "money/bills", in a rule called “Bills”.'])).toEqual([]);
    expect(unusedQuotes({ ...rule, group: "Monthly" }, ['Put them in "Monthly".'])).toEqual([]);
  });
  it("doesn't count the AI's own name for the rule as using the words, and names each once", () => {
    expect(unusedQuotes({ ...rule, name: "Overdue bills" }, ['With "overdue".', "Yes, “Overdue”."])).toEqual(["overdue"]);
  });
  it("reads a quoted phrase across a line wrap, but not across a blank line", () => {
    const wrapped = 'When the subject has "Your New\nSeat" and the email has the words "Extra Comfort".';
    expect(unusedQuotes({ ...rule, criteria: { subjectWords: "Your New Seat" } }, [wrapped])).toEqual(["Extra Comfort"]);
    expect(unusedQuotes(rule, ['A stray " mark\n\nand " another'])).toEqual([]);
  });
  it("isn't thrown off by an inch mark, or by a phrase split over the subject and the email", () => {
    expect(unusedQuotes(rule, ['The 15" laptop with "Extra Comfort".'])).toEqual(["Extra Comfort"]);
    expect(unusedQuotes({ ...rule, criteria: { subjectWords: "seat", hasWords: "upgrade" } }, ['About a "seat upgrade".'])).toEqual([]);
  });
  it("ignores a quoted action, and quotes without words", () => {
    expect(unusedQuotes(rule, ['Mark them as "read" and "archive" them. Confirm. "..."'])).toEqual([]);
  });
});
