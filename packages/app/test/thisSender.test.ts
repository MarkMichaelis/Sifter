import { describe, expect, it } from "vitest";
import type { GroupMember } from "@sifter/core";
import { FakeMailProvider } from "@sifter/gmail";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, PlanError, type CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "user@example.com", ownerAddresses: ["user@example.com"], channel: "email" };
const words = ['Archive from this sender with "weekly report" in the subject'];
const input = { name: "Reports", criteria: { from: ["@shop.example"], subjectWords: "weekly report" }, actions: { skipInbox: true } };

function setup(headers: Record<string, string> = {}) {
  const mail = new FakeMailProvider("user@example.com");
  const messageId = mail.addMessage({
    headers: { From: "Shop <no-reply@shop.example>", To: "user@example.com", Subject: "Your weekly report", "Authentication-Results": "mx.google.com; dkim=pass header.d=shop.example", ...headers },
  });
  const rules = new InMemoryRuleStore();
  const app = createApp({ mail, changes: new InMemoryChangeStore(), rules });
  return { mail, app, rules, messageId, options: { changeId: "c1", messageId, processInbox: false } };
}

describe('a rule for "this sender" (#208)', () => {
  it("matches the exact address, however the AI wrote the sender", async () => {
    const t = setup();
    const change = await t.app.planRule(ctx, input, { ...t.options, senderWords: words });
    expect(change.rule.criteria).toEqual({ from: ["no-reply@shop.example"], subjectWords: "weekly report" });
    expect(change.filters.map((f) => f.criteria)).toEqual([change.rule.criteria]);
  });

  it("keeps the domain when the owner's words don't say this sender, or ask for the domain", async () => {
    for (const senderWords of [undefined, ["Archive these"], ["Archive this domain"]]) {
      const t = setup();
      const change = await t.app.planRule(ctx, input, { ...t.options, ...(senderWords ? { senderWords } : {}) });
      expect(change.rule.criteria.from).toEqual(["@shop.example"]);
    }
  });

  it("narrows a pending rule when a revision says this sender, and not when it asks for the domain", async () => {
    const t = setup();
    await t.app.planRule(ctx, input, t.options);
    expect((await t.app.revise(ctx, "c1", input, { senderWords: ["Only this sender"] })).rule.criteria.from).toEqual(["no-reply@shop.example"]);
    expect((await t.app.revise(ctx, "c1", input, { senderWords: ["Use the whole domain"] })).rule.criteria.from).toEqual(["@shop.example"]);
  });

  it("keeps a domain the owner asked for when a revision only mentions this sender, until it says only this sender", async () => {
    const t = setup();
    const from = async (words: string) => (await t.app.revise(ctx, "c1", input, { senderWords: [words] })).rule.criteria.from;
    await t.app.planRule(ctx, input, { ...t.options, senderWords: ["Archive this domain"] });
    expect(await from("Also label this sender's mail Shop")).toEqual(["@shop.example"]);
    expect(await from("And mark this sender's mail read")).toEqual(["@shop.example"]);
    for (const words of ["Label this sender's mail Shop instead", "Just mark this sender's mail read too", "Only label this sender's mail, don't archive it", "Star this sender only if the subject says sale"]) {
      expect(await from(words), words).toEqual(["@shop.example"]);
    }
    expect(await from("No, only this sender")).toEqual(["no-reply@shop.example"]);
    expect(await from("Star this sender's mail")).toEqual(["no-reply@shop.example"]);
    expect(await from("Use all of shop.example")).toEqual(["@shop.example"]);
    expect(await from("Star this sender's mail")).toEqual(["@shop.example"]);
  });

  it.each(["Just mail from this sender", "This sender only, please", "Use this sender instead", "Use the exact address of this exact sender"])("narrows an asked-for domain on %j", async (words) => {
    const t = setup();
    await t.app.planRule(ctx, input, { ...t.options, senderWords: ["Archive this domain"] });
    expect((await t.app.revise(ctx, "c1", input, { senderWords: [words] })).rule.criteria.from).toEqual(["no-reply@shop.example"]);
  });

  it("leaves an invalid rule for validation to refuse", async () => {
    const t = setup();
    await expect(t.app.planRule(ctx, { nonsense: true }, { ...t.options, senderWords: words })).rejects.toThrow(PlanError);
  });

  it("reads the email for a removal only when the words say this sender", async () => {
    const t = setup();
    const member: GroupMember = { kind: "address", value: "a@b.example" };
    await t.rules.putGroup(ctx.account, { name: "Later", actions: { skipInbox: true }, members: [member], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
    t.mail.getMessage = async () => {
      throw new Error("read");
    };
    const plan = (changeId: string, words: string) => t.app.planRemoveMember(ctx, "Later", member, { changeId, messageId: t.messageId, senderWords: [words] });
    expect((await plan("r1", "Take a@b.example out of Later")).member).toEqual(member);
    await expect(plan("r2", "Take this sender out of Later")).rejects.toThrow("read");
  });

  it("takes this sender out of a group however an older command added it", async () => {
    const members: GroupMember[] = [
      { kind: "address", value: "no-reply@shop.example" },
      { kind: "listId", value: "news.shop.example" },
      { kind: "domain", value: "@shop.example" },
    ];
    const asked = members[0]!;
    for (const member of members) {
      const t = setup({ "List-Id": "<news.shop.example>" });
      const other: GroupMember = { kind: "address", value: "a@b.example" };
      await t.rules.putGroup(ctx.account, { name: "Later", actions: { skipInbox: true }, members: [other, member], filterIds: [], adoptedFilterIds: [], staleFilterIds: [] });
      const evidence = { messageId: t.messageId, senderWords: ["Take this sender out of Later"] };
      expect((await t.app.planRemoveMember(ctx, "Later", asked, { changeId: "r1", ...evidence })).member).toEqual(member);
      // A sender the command names itself is only ever that one.
      if (member !== asked) await expect(t.app.planRemoveMember(ctx, "Later", asked, { changeId: "r2", ...evidence, senderWords: ["Take it out"] })).rejects.toThrow(PlanError);
      await expect(t.app.planRemoveMember(ctx, "Later", { kind: "address", value: "z@z.example" }, { changeId: "r3", ...evidence })).rejects.toThrow(PlanError);
    }
  });
});
