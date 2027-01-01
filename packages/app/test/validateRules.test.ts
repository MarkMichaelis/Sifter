import { describe, expect, it } from "vitest";
import type { SenderIdentity } from "@sifter/core";
import { validateRuleInput } from "../src/validate.js";
import type { CallerContext } from "../src/index.js";

const ctx: CallerContext = { account: "ann.roe@example.com", ownerAddresses: ["ann.roe@example.com"], channel: "email" };

/** What the rule check says about the criteria: "ok", or the refusal. */
function check(criteria: object, extra: { actions?: object; evidence?: SenderIdentity; group?: string } = {}): string {
  try {
    validateRuleInput(
      { name: "Rule", criteria, actions: extra.actions ?? { skipInbox: true }, ...(extra.group ? { group: extra.group } : {}) },
      ctx,
      extra.evidence,
    );
    return "ok";
  } catch (error) {
    return (error as Error).message;
  }
}

const HINT_OWN = "A rule can't match on your own address alone, since that would catch your own mail. Add the newsletter's name or list ID.";
const viaGroup: SenderIdentity = {
  appearsFromOwner: true,
  signingDomains: [],
  address: "news@real.example",
  domain: "real.example",
  source: "x-original-from",
  via: { address: "team@lists.example" },
};
/** A rule on mail through a group, narrowed by the header that names the original sender. */
const throughGroup = (from: string[], name = "X-Original-From", value = "news@real.example") => ({ from, header: { name, value } });

describe("a rule on mail that came through a group", () => {
  it.each([
    ["the group with the message's original sender", throughGroup(["team@lists.example"])],
    ["the group written with a plus tag, and other case", throughGroup(["Team+x@Lists.example"], "x-original-sender", "NEWS@real.example")],
    ["a list ID beside the original sender", { from: ["news@real.example"], listId: ["news.real.example"] }],
    ["the group as recipient beside the original sender", { from: ["news@real.example"], to: ["team@lists.example"] }],
    ["the group as delivery address beside the original sender", { from: ["news@real.example"], deliveredTo: ["other@x.example", "team@lists.example"] }],
    ["another sender", { from: ["ann@one.example"] }],
  ])("may match %s", (_what, criteria) => {
    expect(check(criteria, { evidence: viaGroup })).toBe("ok");
  });

  const alone =
    "This message came through the group team@lists.example, so a rule can't match its original sender alone; use the newsletter's list ID or the group address with its name.";
  it.each([
    ["alone", { from: ["news@real.example"] }],
    ["beside another sender", { from: ["ann@one.example", "News+x@real.example"] }],
    ["with another recipient", { from: ["news@real.example"], to: ["ann.roe@example.com"] }],
  ])("may not match the original sender %s", (_what, criteria) => {
    expect(check(criteria, { evidence: viaGroup })).toBe(alone);
  });

  it.each(["real.example", "@Real.example"])("may not match the original sender's whole domain (%s), even when it is signed", (domain) => {
    const evidence = { ...viaGroup, address: "news@mail.real.example", signingDomains: ["real.example"] };
    expect(check({ from: [domain] }, { evidence })).toBe(alone);
  });

  it.each([
    ["the group is one of several senders", throughGroup(["team@lists.example", "ann@one.example"])],
    ["the header names somebody else", throughGroup(["team@lists.example"], "X-Original-From", "other@real.example")],
    ["the header is one that the owner sets", throughGroup(["team@lists.example"], "Reply-To")],
  ])("needs more than that when %s", (_why, criteria) => {
    expect(check(criteria, { evidence: viaGroup })).toBe(HINT_OWN);
  });

  it("needs the message as evidence", () => {
    expect(check(throughGroup(["ann.roe@example.com"]))).toBe(HINT_OWN);
  });
});

describe("a rule that names the owner", () => {
  it.each([["ann.roe@example.com"], ["Ann.Roe+tag@Example.com"], ["@example.com"], ["Example.com"]])("is refused with only %s", (from) => {
    expect(check({ from: ["x@one.example", from] })).toBe(HINT_OWN);
    expect(check({ from: [from], hasWords: "Newsletter" })).toBe("ok");
  });

  it.each(["example.com", "news.example.com", "ann.roe.example.com", "ann.roe", "roe", "com.example"])("does not take %s as a newsletter's list ID", (id) => {
    expect(check({ listId: [id] })).toContain(`${id} is your group's own list ID`);
    expect(check({ from: ["x@one.example"], header: { name: "List-Id", value: `<${id.toUpperCase()}>` } })).toContain("is your group's own list ID");
  });

  it.each(["example.com.real.example", "notexample.com", "roe.example.org"])("takes %s as a newsletter's list ID", (id) => {
    expect(check({ listId: [id] })).toBe("ok");
  });
});

describe("a whole domain", () => {
  const signed = (...signingDomains: string[]): { evidence: SenderIdentity } => ({ evidence: { appearsFromOwner: false, signingDomains } });
  const needs = (d: string) => `Matching everything from ${d} needs a message DKIM-signed by ${d} as evidence; reply to one of its messages, or match the exact address.`;

  it.each([
    ["real.example", ["real.example"], "ok"],
    ["@Mail.Real.example", ["other.example", "real.example"], "ok"],
    ["real.example", ["mail.real.example"], needs("real.example")],
    ["unreal.example", ["real.example"], needs("unreal.example")],
    ["real.example", ["example"], needs("real.example")],
    ["real.example", [], needs("real.example")],
    // A platform that is a public suffix signs for every name on it, so only the name's own signature counts (#103).
    ["shop.myshopify.com", ["myshopify.com"], needs("shop.myshopify.com")],
    ["acme.co.uk", ["co.uk"], needs("acme.co.uk")],
    ["shop.myshopify.com", ["myshopify.com", "shop.myshopify.com"], "ok"],
    ["mail.acme.co.uk", ["acme.co.uk"], "ok"],
  ])("%s with signatures of %j", (domain, signatures, expected) => {
    expect(check({ from: [domain] }, signed(...signatures))).toBe(expected);
  });

  it.each(["co.uk", "com.au", "github.io", "gmail.com"])("%s is refused even when it signed the message", (domain) => {
    expect(check({ from: [`@${domain}`] }, signed(domain))).toBe(`${domain} is shared by many unrelated senders, so a rule can't match all of it.`);
  });
});

describe("free text", () => {
  it.each(["subjectWords", "hasWords", "doesNotHave"])("says which field holds an operator or a control character (%s)", (field) => {
    expect(check({ from: ["x@one.example"], [field]: "from:me" })).toMatch(new RegExp(`^The ${field} words can't contain a Gmail search operator`));
    expect(check({ from: ["x@one.example"], [field]: "a\u200bb" })).toMatch(new RegExp(`^The ${field} words must be on one line`));
  });

  it.each(["subjectWords", "hasWords"])("may not exclude words (%s)", (field) => {
    expect(check({ from: ["x@one.example"], [field]: "news -sale" })).toBe(
      `The ${field} words can't exclude words; use "doesn't have" for that, or put a phrase with a dash or NOT in double quotes.`,
    );
  });

  it.each(["5\ufe0f\u20e3 tips", "5\u20e3 tips", "a\u2764\ufe0fb"])("may hold an emoji (%j)", (hasWords) => {
    expect(check({ from: ["x@one.example"], hasWords })).toBe("ok");
  });

  // A rule on the owner's own address needs a word in every alternative.
  it.each([
    ["news", "ok"],
    ["news OR tips", "ok"],
    ["(news | tips) ( )", HINT_OWN],
    ["news OR", HINT_OWN],
    ["OR news", HINT_OWN],
    ["| news", HINT_OWN],
    ["(news OR ann) tips", "ok"],
    ["(news OR ann)", HINT_OWN],
    ["ann OR (news)", HINT_OWN],
    ["news,OR,tips", HINT_OWN],
    ["news AROUND 3 tips", HINT_OWN],
    ['"news AROUND tips"', "ok"],
    ['"news,OR,tips"', "ok"],
    ["and or", HINT_OWN],
    ["x", HINT_OWN],
  ])("%s beside the owner's address: %s", (hasWords, expected) => {
    expect(check({ from: ["ann.roe@example.com"], hasWords })).toBe(expected);
  });
});

describe("addresses and headers", () => {
  it.each(["to", "cc", "deliveredTo"])("says which recipient is wrong (%s)", (field) => {
    expect(check({ from: ["x@one.example"], [field]: ["b@one.example", "a@b"] })).toBe('"a@b" isn\'t a plain address or domain.');
  });

  const needs = (d: string) => `Matching everything from ${d} needs a message DKIM-signed by ${d} as evidence; reply to one of its messages, or match the exact address.`;
  it.each([
    ["<x@one.example>", "ok"],
    ["<<x@one.example>>", '"<x@one.example>" isn\'t a plain sender address or domain.'],
    ["*.one.example", '"*.one.example" isn\'t a plain sender address or domain.'],
    ["*@one.example", '"*@one.example" isn\'t a plain sender address or domain.'],
    ["one.example.com", needs("one.example.com")],
    ["v2.4", "ok"],
  ])("a header value %s is held to the sender rules: %s", (value, expected) => {
    expect(check({ from: ["x@one.example"], header: { name: "X-Campaign", value } })).toBe(expected);
  });
});

describe("a rule that Sifter checks itself", () => {
  const header = { header: { name: "X-Campaign", value: "a|b" } };
  const notify = { actions: { notify: true } };

  it.each([
    ["A rule that matches this header", header, {}, "a rule that matches this header"],
    ["A rule that sends a notification", {}, notify, "a rule that sends a notification"],
  ])("%s has limits, and says why", (kind, criteria, extra, inSentence) => {
    const from = ["x@one.example"];
    const actions = (extra as { actions?: object }).actions ?? { skipInbox: true };
    expect(check({ from, ...criteria }, { actions })).toBe("ok");
    expect(check({ from, ...criteria }, { actions: { ...actions, neverSpam: true } })).toBe(`${kind} is checked by Sifter on inbox mail, so it can't keep mail out of spam.`);
    expect(check({ from, ...criteria }, { actions, group: "News" })).toBe(
      "header" in criteria
        ? "A rule that matches a header can't join a group, which holds only senders and mailing lists. Send it without the group."
        : `${kind} is checked by Sifter itself, so it can't join a group, whose senders become Gmail filters. Send it without the group.`,
    );
    expect(check({ from, to: ["B.example"], ...criteria }, { actions })).toBe(`Write the whole domain as @b.example in ${inSentence}.`);
    expect(check({ from, hasAttachment: true, ...criteria }, { actions })).toBe(
      `${kind} is checked by Sifter itself, so it can only match senders, recipients, the mailing list and plain subject words, not other words, size, attachments or categories.`,
    );
    expect(check({ from, subjectWords: "a OR b", ...criteria }, { actions })).toBe(
      `${kind} is checked by Sifter itself, so its subject words must be plain words, without quotes, OR or other symbols.`,
    );
    expect(check({ subjectWords: "daily news", ...criteria }, { actions })).toBe(`${kind} also needs a sender, recipient or mailing list, so Sifter knows which mail to check.`);
  });

  it.each([{ to: ["@b.example"] }, { cc: ["b@b.example"] }, { deliveredTo: ["b@b.example"] }, { listId: ["news.b.example"] }])("is enough with %j", (criteria) => {
    expect(check({ ...criteria, ...header })).toBe("ok");
  });

  it("leaves a header Gmail can check to its filter, without those limits, but not in a group (#33)", () => {
    const plain = { header: { name: "X-Campaign", value: "daily" } };
    expect(check(plain)).toBe("ok");
    expect(check({ ...plain, hasAttachment: true }, { actions: { neverSpam: true } })).toBe("ok");
    expect(check({ from: ["x@one.example"], ...plain }, { group: "News" })).toMatch(/can't join a group/);
  });

  it("sends a link only with a notification, on one line", () => {
    const from = ["x@one.example"];
    expect(check({ from }, { actions: { skipInbox: true, notifyLink: "Track" } })).toBe("A link to include in the notification needs the rule to send a notification.");
    expect(check({ from }, { actions: { notify: true, notifyLink: "Track\u200b it" } })).toBe("The link's words must be on one line, without control or invisible characters.");
    expect(check({ from }, { actions: { notify: true, notifyLink: "Track it" } })).toBe("ok");
  });
});

it.each(["X-Sender", "X-Envelope-From"])("doesn't count %s, which names a sender and can be forged, as content that narrows your own address (#56)", (name) => {
  expect(check({ from: ["ann.roe@example.com"], header: { name, value: "news@real.example" } })).toBe(HINT_OWN);
  expect(check({ from: ["ann.roe@example.com"], header: { name: "X-Campaign", value: "spring-sale" } })).toBe("ok");
});
