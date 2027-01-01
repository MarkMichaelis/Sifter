import { describe, expect, it } from "vitest";
import { enforcementFor, headersFromList, matchesHeaders, SIFTER_CRITERIA, type Criteria } from "../src/index.js";

const headers = (h: Record<string, string>) => headersFromList(Object.entries(h).map(([name, value]) => ({ name, value })));
const viaGroup = headers({
  From: "Family via Group <family@example.org>",
  To: "family@example.org",
  Cc: "Other <other@example.net>",
  "Delivered-To": "me@example.com",
  "X-Original-From": "Newsletter <news@shop.example>",
  "List-Id": "<family.example.org>",
});

describe("deciding who enforces a rule", () => {
  it.each(["news@shop.example", "<news@shop.example>", "@shop.example", "news.shop.example", "spring-sale_2026", "a+b@shop.example", "7"])("leaves a header with the plain value %s to a Gmail filter (#33)", (value) => {
    expect(enforcementFor({ header: { name: "X-Original-From", value } })).toBe("gmail");
  });

  it.each(["a|b", "sale*", "a,b", "a:b", "<<a@b.example>>", "o'b@shop.example", "caf\u00e9", "OR", "AND", "NOT", "AROUND", "a/b", "a;b", "[a]", "-a", "a-", "\uff4f\uff52", "a\u200bb"])("leaves a header value Gmail might not read as text to Sifter: %j", (value) => {
    expect(enforcementFor({ from: ["family@example.org"], header: { name: "X-Original-From", value } })).toBe("sifter");
  });

  it("leaves everything else to Gmail", () => {
    expect(enforcementFor({ from: ["news@shop.example"] })).toBe("gmail");
  });

  it("lists the criteria Sifter can check from headers alone", () => {
    expect([...SIFTER_CRITERIA].sort()).toEqual(["cc", "deliveredTo", "from", "header", "listId", "subjectWords", "to"]);
  });

  it("leaves a rule that sends a notification to Sifter, since a Gmail filter can't send one", () => {
    expect(enforcementFor({ from: ["news@shop.example"] }, { notify: true, trash: true })).toBe("sifter");
    expect(enforcementFor({ from: ["news@shop.example"] }, { trash: true })).toBe("gmail");
  });
});

describe("matching subject words from the Subject header", () => {
  const withSubject = (subject: string) => headers({ From: "no-reply@accounts.example", Subject: subject });
  const rule: Criteria = { from: ["no-reply@accounts.example"], subjectWords: "security alert" };

  it("matches every word as a whole word, in any case and order", () => {
    expect(matchesHeaders(rule, withSubject("Security alert"))).toBe(true);
    expect(matchesHeaders(rule, withSubject("ALERT: new security sign-in"))).toBe(true);
    expect(matchesHeaders(rule, withSubject("Security alerts digest"))).toBe(false);
    expect(matchesHeaders(rule, withSubject("Security notice"))).toBe(false);
    expect(matchesHeaders(rule, headers({ From: "no-reply@accounts.example" }))).toBe(false);
  });

  it("matches nothing for words it can't read as plain words", () => {
    expect(matchesHeaders({ ...rule, subjectWords: '"security alert"' }, withSubject("security alert"))).toBe(false);
    expect(matchesHeaders({ ...rule, subjectWords: "security OR alert" }, withSubject("security OR alert"))).toBe(false);
    expect(matchesHeaders({ ...rule, subjectWords: "security-OR-alert" }, withSubject("security OR alert"))).toBe(false);
    expect(matchesHeaders({ ...rule, subjectWords: "security AND alert" }, withSubject("security AND alert"))).toBe(false);
  });

  it("compares in one Unicode form, and doesn't match a word that a combining mark continues", () => {
    expect(matchesHeaders({ ...rule, subjectWords: "caf\u00e9" }, withSubject("Caf\u0065\u0301 alert"))).toBe(true);
    expect(matchesHeaders({ ...rule, subjectWords: "cafe" }, withSubject("cafe\u0301 alert"))).toBe(false);
  });
});

describe("matching a message's headers", () => {
  const match = (c: Criteria) => matchesHeaders(c, viaGroup);

  it("matches the group address together with the original sender, and not either alone with something else", () => {
    expect(match({ from: ["family@example.org"], header: { name: "X-Original-From", value: "news@shop.example" } })).toBe(true);
    expect(match({ from: ["family@example.org"], header: { name: "X-Original-From", value: "other@shop.example" } })).toBe(false);
    expect(match({ from: ["someone@example.org"], header: { name: "X-Original-From", value: "news@shop.example" } })).toBe(false);
  });

  it("matches a domain, case and the header name's case aside", () => {
    expect(match({ from: ["@EXAMPLE.org"], header: { name: "x-original-from", value: "@shop.example" } })).toBe(true);
    expect(match({ from: ["@ample.org"] })).toBe(false);
    expect(match({ from: ["@sub.example.org"] })).toBe(false);
  });

  it("matches To including Cc, the delivered-to address and the list ID", () => {
    expect(match({ to: ["other@example.net"] })).toBe(true);
    expect(match({ to: ["nobody@example.net"] })).toBe(false);
    expect(match({ deliveredTo: ["me@example.com"] })).toBe(true);
    // Delivered-To only, as Gmail's deliveredto: search reads it; a sender can write X-Original-To.
    const forged = headers({ From: "a@b.example", "Delivered-To": "me@example.com", "X-Original-To": "alias@example.com" });
    expect(matchesHeaders({ deliveredTo: ["alias@example.com"] }, forged)).toBe(false);
    // Only the topmost Delivered-To, the one Gmail adds; a sender can write more below it.
    const below = headersFromList([
      { name: "Delivered-To", value: "me@example.com" },
      { name: "Delivered-To", value: "alias@example.com" },
    ]);
    expect(matchesHeaders({ deliveredTo: ["alias@example.com"] }, below)).toBe(false);
    expect(match({ cc: ["family@example.org"] })).toBe(false);
    expect(match({ listId: ["family.example.org"] })).toBe(true);
    expect(match({ listId: ["example.org"] })).toBe(false);
  });

  it("matches a header that isn't an address by its whole value", () => {
    const h = headers({ From: "a@b.example", "X-Campaign": "Spring-Sale" });
    expect(matchesHeaders({ header: { name: "X-Campaign", value: "spring-sale" } }, h)).toBe(true);
    expect(matchesHeaders({ header: { name: "X-Campaign", value: "spring" } }, h)).toBe(false);
    expect(matchesHeaders({ header: { name: "X-Missing", value: "spring" } }, h)).toBe(false);
  });

  it("never matches criteria it can't check from headers", () => {
    expect(match({ from: ["family@example.org"], subjectWords: "sale" })).toBe(false);
  });
});
