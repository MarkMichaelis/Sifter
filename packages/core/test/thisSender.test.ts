import { describe, expect, it } from "vitest";
import { exactSender, namesThisSender, suggestMatch } from "../src/matchSelection.js";
import type { SenderIdentity } from "../src/senderIdentity.js";

const automated: SenderIdentity = { address: "no-reply@shop.example", domain: "shop.example", appearsFromOwner: false, signingDomains: ["shop.example"] };
const exact = { from: ["no-reply@shop.example"] };

describe('a command that says "this sender" (#208)', () => {
  it.each([
    'Archive from this sender with "weekly report" in the subject',
    "Delete this sender's emails",
    "Archive mail from This\nSender.",
    "Label the same sender Receipts",
    "Archive this sender (no-reply@shop.example)",
    "Archive this sender (alerts@shop.example)",
    "Archive this sender, alerts@shop.example.",
    "Archive this sender, I don't want the whole domain",
    "Archive this sender only, don't touch the rest of shop.example",
    "Archive anything from this sender",
    "Archive everything from this sender except receipts",
    "Only this sender, not the whole domain",
    "Archive this sender, never the domain",
    "Archive this exact sender",
    "Archive this sender, don't use the domain",
    "Archive this sender, don\u2019t use\nthe domain.",
    "Archive this sender, no domain",
    "Archive this sender, not @shop.example",
    "Archive this sender, not all of shop.example",
    "Archive this sender, not everyone at shop.example",
    "Archive this sender, not the whole company",
    "Archive this sender only, not the other senders",
    "Archive only this sender, not other addresses there",
    "Archive this sender. See https://shop.example/unsubscribe",
    "Label this sender myshop.example",
    "Archive this sender at shop.example",
    "Label this sender Company News",
    "Label this sender Domains",
    "Add this sender to Everyone",
    "Add this sender to Others",
  ])("is recognised in %j", (text) => {
    expect(namesThisSender([text], automated)).toBe(true);
  });

  it.each([
    "Archive these",
    "Archive this domain",
    "Archive this sender's whole domain",
    "Archive this sender and anything else from shop.example",
    "Archive this sender and everyone else there",
    "Archive this sender and everyone at the company",
    "Archive this sender and the others",
    "Never send mail from this sender's domain to spam",
    "I never want to see mail from this sender's domain again",
    "Don't show me anything from this sender or anyone else at the company",
    "Never let this sender or its domain into my inbox",
    "I don't want mail from this sender or the whole domain",
    "Archive this sender and don't forget the whole domain",
    "Archive this sender (no-reply@shop.example) and everyone else at shop.example",
    "Archive this sender and *@shop.example",
    "Archive not just this sender but the whole domain",
    "Archive this sender and shop.example's other mail",
    "Archive this sender, the whole mailing list",
    "Archive this sender and everything else they send from other addresses",
    "Archive Shop's mail, not from this sender",
    "Archive this company, not just this sender",
    "Archive all their mail except from this sender",
    'Archive mail with "this sender" in the subject',
    "Archive these senders",
  ])("leaves the choice alone in %j", (text) => {
    expect(namesThisSender([text], automated)).toBe(false);
  });

  it("reads several commands as one request", () => {
    expect(namesThisSender(["Receipts", "Label this sender."], automated)).toBe(true);
    expect(namesThisSender(["The whole domain", "Label this sender."], automated)).toBe(false);
  });

  it("reads each command's quotes on their own", () => {
    expect(namesThisSender(['Label it 5" wide', 'This sender 5" too'], automated)).toBe(true);
  });

  it("stays fast on a long unbroken word", () => {
    const started = Date.now();
    namesThisSender([`Archive this sender ${"a".repeat(200_000)}`, "not ".repeat(50_000)], automated);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("knows the sender's parent domain by its name", () => {
    const sub = { ...automated, address: "no-reply@mail.shop.example", domain: "mail.shop.example" };
    expect(namesThisSender(["Archive this sender and all of shop.example"], sub)).toBe(false);
    expect(namesThisSender(["Archive this sender"], sub)).toBe(true);
  });

  it("suggests the exact address for an automated sender and for a mailing list", () => {
    expect(suggestMatch(automated).criteria).toEqual({ from: ["@shop.example"] });
    expect(suggestMatch(automated, { thisSender: true })).toMatchObject({ criteria: exact, basis: "sender-address" });
    expect(suggestMatch({ ...automated, listId: "news.shop.example" }, { thisSender: true }).criteria).toEqual(exact);
  });

  it("still never matches the original sender alone for mail through your own group", () => {
    const grouped: SenderIdentity = { ...automated, appearsFromOwner: true, via: { address: "group@example.com" }, displayName: "Shop" };
    expect(suggestMatch(grouped, { thisSender: true })).toEqual(suggestMatch(grouped));
    expect(suggestMatch({ ...grouped, listId: "news.shop.example" }, { thisSender: true }).criteria).toEqual({ listId: ["news.shop.example"] });
    expect(exactSender({ listId: ["news.shop.example"] }, { ...grouped, listId: "news.shop.example" })).toEqual({ listId: ["news.shop.example"] });
  });

  it("puts the exact address in place of the sender's domain or List-ID, and keeps the rest", () => {
    const listed = { ...automated, listId: "news.shop.example" };
    expect(exactSender({ from: ["@Shop.example"], subjectWords: "weekly report" }, automated)).toEqual({ ...exact, subjectWords: "weekly report" });
    expect(exactSender({ from: ["shop.example", "No-Reply@shop.example", "a@b.example"] }, automated)).toEqual({ from: ["no-reply@shop.example", "a@b.example"] });
    expect(exactSender({ listId: ["News.shop.example"], hasWords: "x" }, listed)).toEqual({ ...exact, hasWords: "x" });
    const sub = { ...automated, address: "no-reply@mail.shop.example", domain: "mail.shop.example" };
    expect(exactSender({ from: ["@shop.example"] }, sub)).toEqual({ from: ["no-reply@mail.shop.example"] });
    // A platform's whole domain could never be a rule, so the address in its place is what makes one.
    const hosted = { ...automated, address: "no-reply@shop.myshopify.com", domain: "shop.myshopify.com" };
    expect(exactSender({ from: ["@myshopify.com"] }, hosted)).toEqual({ from: ["no-reply@shop.myshopify.com"] });
  });

  it("never widens a rule or touches another sender's", () => {
    const listed = { ...automated, listId: "news.shop.example" };
    for (const criteria of [{ from: ["@other.example"] }, { from: ["@op.example"] }, { from: ["a@shop.example"] }, { listId: ["x.other.example"] }, { listId: ["news.shop.example", "x.other.example"] }, { subjectWords: "sale" }]) {
      expect(exactSender(criteria, listed)).toEqual(criteria);
    }
    // Both conditions must hold, so taking the list out would match more.
    expect(exactSender({ from: ["@shop.example"], listId: ["news.shop.example"] }, listed)).toEqual({ ...exact, listId: ["news.shop.example"] });
  });
});
