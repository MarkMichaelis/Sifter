import { describe, expect, it } from "vitest";
import { decodeEncodedWords, headersFromList, parseAddress, parseHeaderBlock } from "../src/headers.js";
import { identifySender } from "../src/senderIdentity.js";
import { suggestMatch } from "../src/matchSelection.js";
import { OWNER, fixtureNames, fixtureStartingWith, loadFixture } from "./fixtures.js";

describe("header parsing", () => {
  it("unfolds continuation lines and keeps repeated headers in order", () => {
    const headers = parseHeaderBlock(
      "Return-Path: <a@one.example>\r\nReturn-Path: <b@two.example>\r\nSubject: Hello\r\n  world\r\n\r\nbody",
    );
    expect(headers.get("return-path")).toEqual(["<a@one.example>", "<b@two.example>"]);
    expect(headers.get("subject")).toEqual(["Hello world"]);
  });

  it("decodes encoded display names", () => {
    expect(decodeEncodedWords("=?utf-8?Q?Journal=20of=20Business?=")).toBe("Journal of Business");
    expect(parseAddress("=?utf-8?Q?Journal=20of=20Business?= <circulation@spokanejournal.com>")).toEqual({
      address: "circulation@spokanejournal.com",
      name: "Journal of Business",
    });
  });

  it("accepts the name/value list the Gmail API returns", () => {
    const headers = headersFromList([{ name: "From", value: "Every <hello@every.to>" }]);
    expect(identifySender(headers, OWNER).address).toBe("hello@every.to");
  });
});

describe("identifySender on real newsletter headers", () => {
  it("finds a real, non-owner sender for every newsletter fixture", () => {
    const names = fixtureNames().filter((n) => !n.startsWith("NYT Todays Headlines(20260515"));
    expect(names.length).toBeGreaterThan(40);
    for (const name of names) {
      const identity = identifySender(loadFixture(name), OWNER);
      expect(identity.address, name).toBeDefined();
      expect(OWNER.addresses, name).not.toContain(identity.address);
    }
  });

  it("sees through a newsletter forwarded by the owner's Google Group", () => {
    const identity = identifySender(fixtureStartingWith("NYT Wirecutter"), OWNER);
    expect(identity).toMatchObject({
      appearsFromOwner: true,
      address: "nytdirect@nytimes.com",
      domain: "nytimes.com",
      displayName: "NYT Wirecutter",
      listId: "wcd.nytimes.com",
      source: "x-original-from",
      via: { address: "group@example.com" },
    });
  });

  it("ignores the owner's own group List-ID and falls back to the original sender", () => {
    const identity = identifySender(fixtureStartingWith("POLITICO"), OWNER);
    expect(identity.appearsFromOwner).toBe(true);
    expect(identity.listId).toBeUndefined();
    expect(identity.address).toBe("alert@email.politico.com");
    expect(identity.displayName).toBe("POLITICO");
  });

  it("reads a direct newsletter's own List-ID and signing domain", () => {
    const identity = identifySender(fixtureStartingWith("Journal of Business"), OWNER);
    expect(identity.appearsFromOwner).toBe(false);
    expect(identity.address).toBe("circulation@spokanejournal.com");
    expect(identity.listId).toBe("31109275d4617e121ece45417.328170.list-id.mcsv.net");
    expect(identity.signingDomains).toContain("spokanejournal.com");
    expect(identity.returnPathDomain).toBe("mail76.suw15.mcsv.net");
  });

  it("never treats a From address that is also the delivery address as the sender, even when unconfigured", () => {
    const headers = parseHeaderBlock(
      [
        "From: \"'Some Newsletter' via Other Group\" <othergroup@example.org>",
        "To: othergroup@example.org",
        "Delivered-To: user@example.com",
        "X-Original-From: Some Newsletter <news@newsletter.example>",
      ].join("\r\n"),
    );
    const identity = identifySender(headers, OWNER);
    expect(identity.appearsFromOwner).toBe(true);
    expect(identity.address).toBe("news@newsletter.example");
    expect(identity.via?.address).toBe("othergroup@example.org");
  });

  it("treats a message the owner sent to themselves as having no outside sender", () => {
    const identity = identifySender(fixtureStartingWith("NYT Todays Headlines(20260515"), OWNER);
    expect(identity.appearsFromOwner).toBe(true);
    expect(identity.address).toBeUndefined();
  });
});

describe("suggestMatch", () => {
  it("never suggests a plain from-owner filter for any fixture", () => {
    for (const name of fixtureNames()) {
      const identity = identifySender(loadFixture(name), OWNER);
      if (!identity.address && !identity.listId) continue;
      const suggestion = suggestMatch(identity);
      const ownAddresses = [...OWNER.addresses, ...(identity.via ? [identity.via.address] : [])];
      const usesOwnAddress = suggestion.criteria.from?.some((f) => ownAddresses.includes(f)) ?? false;
      if (usesOwnAddress) {
        expect(suggestion.basis, name).toBe("owner-address-and-name");
        expect(suggestion.criteria.hasWords, name).toMatch(/^".+"$/);
      }
      expect(suggestion.criteria.listId ?? [], name).not.toContain("group.example.com");
    }
  });

  it("prefers the List-ID", () => {
    const suggestion = suggestMatch(identifySender(fixtureStartingWith("NYT Wirecutter"), OWNER));
    expect(suggestion.basis).toBe("list-id");
    expect(suggestion.criteria).toEqual({ listId: ["wcd.nytimes.com"] });
  });

  it("uses the owner address plus the newsletter name when there is no List-ID", () => {
    const suggestion = suggestMatch(identifySender(fixtureStartingWith("POLITICO"), OWNER));
    expect(suggestion.basis).toBe("owner-address-and-name");
    expect(suggestion.criteria).toEqual({ from: ["group@example.com"], hasWords: '"POLITICO"' });
  });

  it("matches the whole domain for automated senders and the exact address otherwise", () => {
    expect(
      suggestMatch({ address: "noreply@online.zdnet.com", domain: "online.zdnet.com", appearsFromOwner: false, signingDomains: ["zdnet.com"] })
        .criteria,
    ).toEqual({ from: ["@online.zdnet.com"] });
    expect(
      suggestMatch({ address: "dan@tldrnewsletter.com", domain: "tldrnewsletter.com", appearsFromOwner: false, signingDomains: [] })
        .criteria,
    ).toEqual({ from: ["dan@tldrnewsletter.com"] });
  });

  it("falls back to the original sender's header when mail appears to come from the owner with no name to match", () => {
    const suggestion = suggestMatch({
      address: "news@sender.example",
      domain: "sender.example",
      appearsFromOwner: true,
      via: { address: "group@example.com" },
      source: "x-original-sender",
      signingDomains: [],
    });
    expect(suggestion.enforcement).toBe("gmail");
    expect(suggestion.criteria).toEqual({
      from: ["group@example.com"],
      header: { name: "X-Original-Sender", value: "news@sender.example" },
    });
  });
});
