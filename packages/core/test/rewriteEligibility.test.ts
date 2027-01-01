import { describe, expect, it } from "vitest";
import { headersFromList, rewriteEligibility } from "../src/index.js";

const RECEIVED = Date.parse("2027-01-01T10:00:00Z");
const base: [string, string][] = [
  ["Authentication-Results", "mx.google.com; dkim=pass header.i=@mail.zillow.com header.s=s1 header.b=AbCd1234; spf=pass"],
  ["DKIM-Signature", "v=1; d=mail.zillow.com; s=s1; h=To:Date:From:Subject; bh=x=; b=AbCd1234 EfGh+/=="],
  ["To", "Owner <owner+homes@example.com>"],
  ["Date", "Fri, 01 Jan 2027 09:59:00 +0000"],
  ["From", '"Zillow" <alerts@mail.zillow.com>'],
];
const check = (changes: Record<string, string | undefined> = {}, extra: [string, string][] = []) => {
  const list = base.flatMap(([name, value]) => (name in changes ? (changes[name] === undefined ? [] : [{ name, value: changes[name]! }]) : [{ name, value }]));
  const result = rewriteEligibility(headersFromList([...list, ...extra.map(([name, value]) => ({ name, value }))]), { senderDomains: ["mail.zillow.com"], addresses: ["owner@example.com"], receivedAt: RECEIVED });
  return result.eligible ? result.signingDomain : result.reason;
};

describe("which emails a rewrite rule may touch", () => {
  it("takes the sender's own email to the account, and names the domain that signed it", () => {
    expect(check()).toBe("mail.zillow.com");
  });
  it.each([
    ["another sender", { From: "a@zillow.example" }, "sender"],
    ["a sender whose name only ends like it", { From: "a@notmail.zillow.com" }, "sender"],
    ["two From addresses", { From: "a@mail.zillow.com, b@mail.zillow.com" }, "sender"],
    ["no stamp", { "Authentication-Results": undefined }, "signature"],
    ["another server's stamp", { "Authentication-Results": "mx.example.com; dkim=pass header.s=s1 header.b=AbCd1234" }, "signature"],
    ["a failed signature", { "Authentication-Results": "mx.google.com; dkim=fail header.s=s1 header.b=AbCd1234" }, "signature"],
    ["a stamp for another signature", { "Authentication-Results": "mx.google.com; dkim=pass header.s=s1 header.b=ZZZZZZZZ" }, "signature"],
    ["a forged signature beside the one that passed", { "Authentication-Results": "mx.google.com; dkim=pass header.i=@attacker.example header.s=s1 header.b=AbCd1234" }, "signature"],
    ["another domain's signature", { "DKIM-Signature": "d=zillow.example; s=s1; h=To; b=AbCd1234" }, "signature"],
    ["a signature over part of the body", { "DKIM-Signature": "d=mail.zillow.com; s=s1; h=To; l=10; b=AbCd1234" }, "signature"],
    ["a signature that leaves To out", { "DKIM-Signature": "d=mail.zillow.com; s=s1; h=From:Date; b=AbCd1234" }, "recipient"],
    ["someone else's email, sent on", { To: "other@example.com" }, "recipient"],
    ["no Date", { Date: undefined }, "date"],
    ["a Date that doesn't parse", { Date: "yesterday" }, "date"],
    ["a Date two days old", { Date: "Wed, 30 Dec 2026 09:00:00 +0000" }, "date"],
  ])("leaves alone %s", (_, changes, reason) => {
    expect(check(changes)).toBe(reason);
  });
  it("leaves alone an email with a second signature that could be the one that passed", () => {
    const forged: [string, string] = ["DKIM-Signature", "d=mail.zillow.com; s=s1; h=From:To; b=AbCd1234forged"];
    expect(check({ "DKIM-Signature": "d=mail.zillow.com; s=s1; h=From:Subject; b=AbCd1234real" }, [forged])).toBe("signature");
    expect(check({}, [["DKIM-Signature", "d=other.example; s=s2; h=To; b=ZyXw9876"]])).toBe("mail.zillow.com");
  });
  it("leaves alone a copy Sifter made, and an email with a second To", () => {
    expect(check({}, [["X-Sifter-Kind", "rewritten"]])).toBe("sifter");
    expect(check({}, [["To", "owner@example.com"]])).toBe("recipient");
  });
});
