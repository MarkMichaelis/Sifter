import { describe, expect, it } from "vitest";
import { gmailSearchLink, MAX_GMAIL_LINK_LENGTH } from "../src/gmailLink.js";

describe("gmailSearchLink", () => {
  it("opens the rule's Gmail search in the account's own Gmail", () => {
    const link = gmailSearchLink("user@example.com", { listId: ["billing.acme.example"], subjectWords: "March invoice" });
    expect(link).toEqual({
      url: "https://mail.google.com/mail/u/user@example.com/#search/subject%3A(March%20invoice)%20list%3Abilling.acme.example",
      query: "subject:(March invoice) list:billing.acme.example",
      withoutHeader: false,
    });
  });

  it("encodes characters that would end or change the search, such as + in a plus address and #", () => {
    const link = gmailSearchLink("user@example.com", { to: ["user+sift@example.com"], hasWords: '"#1 deal" & more' });
    expect(link?.url).toContain("user%2Bsift%40example.com");
    expect(link?.url.split("#")).toHaveLength(2);
    expect(decodeURIComponent(link!.url.split("#search/")[1]!)).toBe(link!.query);
  });

  it("refuses an account that isn't a plain address, so it can't change the link's path", () => {
    expect(gmailSearchLink("user@example.com/../x", { from: ["a@b.example"] })).toBeUndefined();
    expect(gmailSearchLink("user@example.com#x", { from: ["a@b.example"] })).toBeUndefined();
    expect(gmailSearchLink("not an address", { from: ["a@b.example"] })).toBeUndefined();
  });

  it("searches a header rule's other criteria, since Gmail search can't match the header, and says so", () => {
    const link = gmailSearchLink("user@example.com", { from: ["family@example.org"], header: { name: "X-Original-From", value: "news@shop.example" } });
    expect(link?.withoutHeader).toBe(true);
    expect(link?.query).toBe("from:(family@example.org)");
    expect(link?.url).not.toMatch(/header/i);
  });

  it("gives no link when nothing but a header is left to search", () => {
    expect(gmailSearchLink("user@example.com", { header: { name: "X-Mailer", value: "shop" } } as never)).toBeUndefined();
  });

  it("gives no link when it would be too long to use", () => {
    const from = Array.from({ length: 200 }, (_, i) => `sender${i}@example${i}.com`);
    expect(gmailSearchLink("user@example.com", { from })).toBeUndefined();
    const short = gmailSearchLink("user@example.com", { from: from.slice(0, 5) });
    expect(short!.url.length).toBeLessThanOrEqual(MAX_GMAIL_LINK_LENGTH);
  });
});
