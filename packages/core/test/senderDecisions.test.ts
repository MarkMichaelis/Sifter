import { describe, expect, it } from "vitest";
import { headersFromList } from "../src/headers.js";
import { canonicalAddress, identifySender, type SenderIdentity } from "../src/senderIdentity.js";
import { isSharedDomain, suggestMatch } from "../src/matchSelection.js";
import { OWNER } from "./fixtures.js";

/** Identifies the sender of a message with the given headers; the owner is user@ and group@example.com. */
function identify(headers: Record<string, string | string[]>): SenderIdentity {
  return identifySender(
    headersFromList(Object.entries(headers).flatMap(([name, v]) => [v].flat().map((value) => ({ name, value })))),
    OWNER,
  );
}

describe("who really sent a message that shows a group address in From", () => {
  const forged = { From: "'News' via Team <team@lists.example>", "X-Original-From": "News <news@real.example>" };

  it.each([
    ["the delivery address, with a plus tag and other case", { "Delivered-To": "Team+x@Lists.example" }],
    ["the original delivery address", { "X-Original-To": "team@lists.example" }],
    ["one of several To addresses", { To: "a@one.example, Team <TEAM@lists.example>, b@one.example" }],
    ["the Google Groups form of the List-ID", { "List-ID": "<team.lists.example>" }],
  ])("sees through it when From is also %s", (_what, extra) => {
    const identity = identify({ ...forged, ...extra });
    expect(identity).toMatchObject({
      address: "news@real.example",
      domain: "real.example",
      source: "x-original-from",
      displayName: "News",
      appearsFromOwner: true,
      via: { address: "team@lists.example" },
    });
  });

  it.each([
    ["no other header", {}],
    ["another recipient", { To: "user@example.com" }],
    ["the List-ID of another list", { "List-ID": "<other.lists.example>" }],
  ])("keeps the visible sender with only %s to go by, because the sender can write the rewrite headers", (_what, extra) => {
    const identity = identify({ ...forged, ...extra });
    expect(identity.address).toBe("team@lists.example");
    expect(identity.source).toBe("from");
    expect(identity).not.toHaveProperty("via");
  });

  it("does not treat From as a group because it is also in To, without a rewrite header", () => {
    expect(identify({ From: "Ann <ann@one.example>", To: "ann@one.example" }).address).toBe("ann@one.example");
  });

  it.each([
    ["X-Original-From", "x-original-from"],
    ["X-Original-Sender", "x-original-sender"],
    ["Sender", "sender"],
    ["Reply-To", "reply-to"],
  ])("takes the real sender from %s", (header, source) => {
    expect(identify({ From: "user@example.com", [header]: "News <news@real.example>" })).toMatchObject({
      address: "news@real.example",
      source,
    });
  });

  it("uses the order of the headers, and passes over the owner's own addresses", () => {
    const identity = identify({
      From: "group@example.com",
      "X-Original-From": "user+tag@example.com",
      "Reply-To": "late@real.example",
      Sender: "early@real.example",
    });
    expect(identity).toMatchObject({ address: "early@real.example", source: "sender" });
  });

  it("falls back to the name in From, without its wrapper", () => {
    expect(identify({ From: "‘The  Daily’ via Group <group@example.com>" }).displayName).toBe("The Daily");
    expect(identify({ From: "' Spaced ' via Group <group@example.com>" }).displayName).toBe("Spaced");
  });

  it("never gives the owner's own name as the sender's name", () => {
    const identity = identify({ From: "Owner <user@example.com>" });
    expect(identity).toEqual({ appearsFromOwner: true, signingDomains: [], via: { address: "user@example.com", name: "Owner" } });
  });

  it("reads a message without a From header", () => {
    expect(identify({ Subject: "Hi" })).toStrictEqual({ appearsFromOwner: false, signingDomains: [] });
  });

  it("reads a From header without a name", () => {
    expect(identify({ From: "ann@one.example" })).toStrictEqual({
      appearsFromOwner: false,
      signingDomains: [],
      address: "ann@one.example",
      domain: "one.example",
      source: "from",
    });
  });
});

describe("which list a message belongs to", () => {
  it.each([
    ["news.real.example", "news.real.example"],
    ["example.com", undefined],
    ["group.example.com", undefined],
    ["any.example.com", undefined],
    ["notexample.com", "notexample.com"],
    ["example.com.real.example", "example.com.real.example"],
  ])("List-ID %s gives %s", (value, expected) => {
    expect(identify({ From: "a@one.example", "List-ID": `<${value}>` }).listId).toBe(expected);
  });
});

describe("which domains signed a message", () => {
  const signing = (...results: string[]) =>
    identify({ From: "a@one.example", "Authentication-Results": results }).signingDomains;

  it("counts only passes, once each, in header.d or header.i", () => {
    expect(
      signing("mx.example.net; dkim=pass header.d=One.example; dkim=pass header.i=@mail.one.example header.d=one.example; dkim=fail header.d=bad.example;  dkim=pass header.i=x@y@two.example"),
    ).toEqual(["one.example", "mail.one.example", "two.example"]);
  });

  it("does not count another result that mentions a DKIM pass", () => {
    expect(signing("mx.example.net; arc=pass dkim=pass header.d=bad.example; dkim=passed header.d=bad.example")).toEqual([]);
  });

  it("trusts only the topmost header", () => {
    expect(signing("mx.example.net; dkim=none", "forged; dkim=pass header.d=bad.example")).toEqual([]);
  });

  it("drops values that are not a domain, and the owner's domains", () => {
    expect(signing("mx; dkim=pass header.d=a_b.example; dkim=pass header.d=a.example/x; dkim=pass header.i=@; dkim=pass header.d=mail.example.com; dkim=pass header.d=example.com")).toEqual([]);
  });
});

describe("the bounce domain", () => {
  it("is the first Return-Path that is not the owner's", () => {
    const identity = identify({
      From: "a@one.example",
      "Return-Path": ["<>", "<user+bounce@example.com>", "<x@mail.example.com>", "<b@bounces.one.example>", "<c@two.example>"],
    });
    expect(identity.returnPathDomain).toBe("bounces.one.example");
  });

  it("is absent when every Return-Path is the owner's", () => {
    expect(identify({ From: "a@one.example", "Return-Path": "<group@example.com>" })).not.toHaveProperty("returnPathDomain");
  });
});

describe("canonicalAddress", () => {
  it.each([
    ["User+News@X.com", "user@x.com"],
    ["a+b+c@x.com", "a@x.com"],
    ["User", "user"],
    ["@x.com", "@x.com"],
    ['"a@b"@x.com', '"a@b"@x.com'],
  ])("%s becomes %s", (value, expected) => {
    expect(canonicalAddress(value)).toBe(expected);
  });
});

describe("the criteria suggested for a message", () => {
  const base: SenderIdentity = { appearsFromOwner: false, signingDomains: [] };
  const via = { address: "group@example.com" };

  it("explains a match on the list", () => {
    expect(suggestMatch({ ...base, listId: "news.real.example" })).toEqual({
      criteria: { listId: ["news.real.example"] },
      enforcement: "gmail",
      basis: "list-id",
      explanation: "Matches the mailing list news.real.example, whichever address it is sent from.",
    });
  });

  it("explains a match on the owner's address and the name", () => {
    expect(suggestMatch({ ...base, appearsFromOwner: true, via, displayName: 'The "Daily"', address: "n@real.example" })).toEqual({
      criteria: { from: ["group@example.com"], hasWords: '"The Daily"' },
      enforcement: "gmail",
      basis: "owner-address-and-name",
      explanation:
        'It arrives from your own address group@example.com, so this matches that address together with the name "The "Daily"".',
    });
  });

  it.each(['"', "- -", "A", "é"])("does not count %j as a name, and matches the original sender's header", (displayName) => {
    expect(suggestMatch({ ...base, appearsFromOwner: true, via, displayName, address: "n@real.example", source: "sender" })).toEqual({
      criteria: { from: ["group@example.com"], header: { name: "Sender", value: "n@real.example" } },
      enforcement: "gmail",
      basis: "owner-address-and-original-sender",
      explanation:
        "It arrives from your own address group@example.com, so this matches that address together with the original sender n@real.example.",
    });
  });

  it.each(["AB", "é1", "e\u0301x"])("counts %j as a name", (displayName) => {
    expect(suggestMatch({ ...base, appearsFromOwner: true, via, displayName }).basis).toBe("owner-address-and-name");
  });

  it.each([
    ["x-original-from", "X-Original-From"],
    ["x-original-sender", "X-Original-Sender"],
    ["sender", "Sender"],
    [undefined, "X-Original-From"],
  ] as const)("matches the original sender in the header it came from (%s)", (source, name) => {
    const identity: SenderIdentity = { ...base, appearsFromOwner: true, via, address: "n@real.example" };
    if (source) identity.source = source;
    expect(suggestMatch(identity).criteria.header?.name).toBe(name);
  });

  it("suggests nothing when only Reply-To names the original sender, since such a rule is refused (#79)", () => {
    const identity: SenderIdentity = { ...base, appearsFromOwner: true, via, address: "n@real.example", source: "reply-to" };
    expect(() => suggestMatch(identity)).toThrow(/No safe match/);
    expect(suggestMatch({ ...identity, displayName: "The Daily" }).basis).toBe("owner-address-and-name");
    expect(suggestMatch({ ...identity, listId: "news.real.example" }).basis).toBe("list-id");
  });

  const automated: SenderIdentity = { ...base, address: "noreply@real.example", domain: "real.example" };

  it.each([
    ["real.example", "real.example"],
    ["mail.real.example", "real.example"],
    // A name under a public suffix is someone's own domain, whose own signature counts.
    ["shop.myshopify.com", "shop.myshopify.com"],
  ])("widens an automated sender at %s to its domain when %s signed it", (domain, signer) => {
    const address = `noreply@${domain}`;
    expect(suggestMatch({ ...automated, address, domain, signingDomains: ["other.example", signer] })).toEqual({
      criteria: { from: [`@${domain}`] },
      enforcement: "gmail",
      basis: "sender-domain",
      explanation: `${address} is an automated address, so this matches everything from ${domain}.`,
    });
  });

  it.each([
    ["nobody signed it", automated],
    ["only another organization signed it", { ...automated, signingDomains: ["other.example"] }],
    ["only a subdomain signed it", { ...automated, signingDomains: ["mail.real.example"] }],
    ["a signer without a dot signed it", { ...automated, signingDomains: ["example"] }],
    ["the signer's name only ends the same way", { ...automated, signingDomains: ["unreal.example", "l.example"] }],
    ["a person sent it", { ...automated, address: "ann@real.example", signingDomains: ["real.example"] }],
    ["many senders share the domain", { ...automated, address: "noreply@x.substack.com", domain: "x.substack.com", signingDomains: ["substack.com"] }],
    ["the platform it is hosted on signed it", { ...automated, address: "noreply@shop.myshopify.com", domain: "shop.myshopify.com", signingDomains: ["myshopify.com"] }],
    ["the domain is a public suffix that signs its own mail", { ...automated, address: "noreply@myshopify.com", domain: "myshopify.com", signingDomains: ["myshopify.com"] }],
    ["the domain is a public suffix its parent signed for", { ...automated, address: "noreply@s3.dualstack.us-east-1.amazonaws.com", domain: "s3.dualstack.us-east-1.amazonaws.com", signingDomains: ["dualstack.us-east-1.amazonaws.com"] }],
    ["the domain is unknown", { ...base, address: "noreply@real.example", signingDomains: ["real.example"] }],
  ])("matches only the exact address when %s", (_why, identity) => {
    expect(suggestMatch(identity)).toEqual({
      criteria: { from: [identity.address] },
      enforcement: "gmail",
      basis: "sender-address",
      explanation: `Matches messages from ${identity.address}.`,
    });
  });

  it("refuses a message without a sender", () => {
    expect(() => suggestMatch(base)).toThrow("The sender could not be identified from the message headers.");
    expect(() => suggestMatch({ ...base, appearsFromOwner: true, via })).toThrow("could not be identified");
  });

  it("knows shared domains in any case, and only whole labels", () => {
    expect(["GMAIL.com", "a.Substack.com", "notgmail.com", "gmail.com.real.example"].map(isSharedDomain)).toEqual([true, true, false, false]);
  });
});
