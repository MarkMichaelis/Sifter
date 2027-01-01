import { describe, expect, it } from "vitest";
import { gmailPhoneSearchUrl, gmailSearchLink, gmailSearchUrl, MAX_GMAIL_LINK_LENGTH } from "../src/gmailLink.js";

describe("gmailSearchLink", () => {
  it("opens the rule's Gmail search in the account's own Gmail", () => {
    const link = gmailSearchLink("user@example.com", { listId: ["billing.acme.example"], subjectWords: "March invoice" });
    expect(link).toEqual({
      url: "https://mail.google.com/mail/?authuser=user%40example.com#search/%28subject%3A%28March%20invoice%29%20list%3Abilling.acme.example%29%20in%3Aanywhere%20-in%3Aspam%20%7B-in%3Atrash%20-label%3A_sift-commands%7D",
      phoneUrl: "https://mail.google.com/mail/mu/mp/?authuser=user%40example.com#tl/search/%28subject%3A%28March%20invoice%29%20list%3Abilling.acme.example%29%20in%3Aanywhere%20-in%3Aspam%20%7B-in%3Atrash%20-label%3A_sift-commands%7D",
      query: "(subject:(March invoice) list:billing.acme.example) in:anywhere -in:spam {-in:trash -label:_sift-commands}",
      withoutHeader: false,
    });
  });

  it("covers mail in Trash, but not Spam or Sifter's own trashed mail (#202)", () => {
    const link = gmailSearchLink("user@example.com", { from: ["a@b.example"], hasWords: "x OR y" }) as { query: string };
    // The rule's search is in brackets, so an OR in it can't widen the places searched.
    expect(link.query).toBe("(from:(a@b.example) (x OR y)) in:anywhere -in:spam {-in:trash -label:_sift-commands}");
  });

  it("gives a phone link in Gmail's mobile web format, which the Gmail app doesn't take over (#148)", () => {
    expect(gmailPhoneSearchUrl("user+x@example.com", "from:(a@b.example) #1")).toBe("https://mail.google.com/mail/mu/mp/?authuser=user%2Bx%40example.com#tl/search/from%3A%28a%40b.example%29%20%231");
    expect(gmailPhoneSearchUrl("user@example.com#x", "in:inbox")).toBeUndefined();
  });

  it("gives no link when the phone link would be too long, so the two links come together or not at all", () => {
    // A web link of exactly 2,000 characters: the phone link, a few characters longer, is over the limit.
    const base = gmailSearchLink("user@example.com", { hasWords: "x" }) as { url: string };
    const words = "x".repeat(MAX_GMAIL_LINK_LENGTH - base.url.length + 1);
    const query = (gmailSearchLink("user@example.com", { hasWords: "x".repeat(10) }) as { query: string }).query.replace("x".repeat(10), words);
    expect(gmailSearchUrl("user@example.com", query)!.length).toBe(MAX_GMAIL_LINK_LENGTH);
    expect(gmailSearchLink("user@example.com", { hasWords: words })).toEqual({ missing: "too-long" });
  });

  it("encodes characters that would end or change the search, such as + in a plus address and #", () => {
    const link = gmailSearchLink("user@example.com", { to: ["user+sift@example.com"], hasWords: '"#1 deal" & more' });
    expect(link?.url).toContain("user%2Bsift%40example.com");
    expect(link?.url.split("#")).toHaveLength(2);
    expect(decodeURIComponent(link!.url.split("#search/")[1]!)).toBe(link!.query);
  });

  it("percent-encodes the account in authuser, so a + in it isn't read as a space", () => {
    expect((gmailSearchLink("user+x@example.com", { from: ["a@b.example"] }) as { url: string }).url).toMatch(/^https:\/\/mail\.google\.com\/mail\/\?authuser=user%2Bx%40example\.com#search\//);
  });

  it("refuses an account that isn't a plain address, so it can't change the link", () => {
    for (const account of ["user@example.com/../x", "user@example.com#x", "not an address", "us%2Fer@example.com"]) {
      expect(gmailSearchLink(account, { from: ["a@b.example"] })).toEqual({ missing: "account" });
    }
  });

  it("leaves out a header Sifter checks itself, and says so", () => {
    const link = gmailSearchLink("user@example.com", { from: ["family@example.org"], header: { name: "X-Original-From", value: "news@shop.example" } }, "sifter");
    expect(link?.withoutHeader).toBe(true);
    expect(link?.query).toBe("(from:(family@example.org)) in:anywhere -in:spam {-in:trash -label:_sift-commands}");
    expect(link?.url).not.toMatch(/header/i);
  });

  it("encodes the brackets, so a mail app can't drop a trailing ) and cut the search", () => {
    const link = gmailSearchLink("user@example.com", { from: ["news@shop.example"] });
    expect(link?.url).toBe("https://mail.google.com/mail/?authuser=user%40example.com#search/%28from%3A%28news%40shop.example%29%29%20in%3Aanywhere%20-in%3Aspam%20%7B-in%3Atrash%20-label%3A_sift-commands%7D");
    expect(link?.url).not.toMatch(/[()!'*]/);
  });

  it("searches the header too when a Gmail filter matches it, but never one Gmail might misread (#33)", () => {
    const criteria = (value: string) => ({ from: ["family@example.org"], header: { name: "X-Original-From", value } });
    const link = gmailSearchLink("user@example.com", criteria("news@shop.example"));
    expect(link).toMatchObject({ withoutHeader: false, query: expect.stringContaining("(from:(family@example.org) header:X-Original-From:news@shop.example) in:anywhere") });
    expect(gmailSearchLink("user@example.com", criteria("a|b"))).toMatchObject({ withoutHeader: true });
  });

  it("gives no link when nothing but a header is left to search", () => {
    expect(gmailSearchLink("user@example.com", { header: { name: "X-Mailer", value: "shop" } }, "sifter")).toEqual({ missing: "header-only" });
  });

  it("still links a search holding a lone surrogate, instead of throwing", () => {
    const link = gmailSearchLink("user@example.com", { hasWords: "deal \uD800" });
    expect(link.missing).toBeUndefined();
    expect(link.url).toContain("%EF%BF%BD");
  });

  it("gives no link when it would be too long to use", () => {
    const from = Array.from({ length: 200 }, (_, i) => `sender${i}@example${i}.com`);
    expect(gmailSearchLink("user@example.com", { from })).toEqual({ missing: "too-long" });
    const short = gmailSearchLink("user@example.com", { from: from.slice(0, 5) });
    expect(short.missing).toBeUndefined();
    expect(short.url!.length).toBeLessThanOrEqual(MAX_GMAIL_LINK_LENGTH);
  });
});
