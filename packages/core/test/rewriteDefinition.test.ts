import { describe, expect, it } from "vitest";
import { canonicalDefinition, checkDraft, DraftError, headersFromList, outlineOf, parseHtml, RewriteDefinition, RewriteDraft, rewriteEligibility, sampleSender, type RewriteParts } from "../src/index.js";
import { HOST, items, marked, once, page, stories } from "./rewriters/customEmail.js";

const RECEIVED = Date.parse("2027-01-01T10:00:00Z");
/** An email's headers, signed by `signer`. */
const signedBy = (signer: string, from: string, extra: Record<string, string> = {}, covers = "To:From:List-ID") =>
  headersFromList(
    Object.entries({
      "Authentication-Results": `mx.google.com; dkim=pass header.i=@${signer} header.s=s1 header.b=AbCd1234`,
      "DKIM-Signature": `v=1; d=${signer}; s=s1; h=${covers}; b=AbCd1234EfGh`,
      To: "owner@example.com",
      Date: "Fri, 01 Jan 2027 09:59:00 +0000",
      From: from,
      ...extra,
    }).map(([name, value]) => ({ name, value })),
  );
const options = { addresses: ["owner@example.com", "owner@team.example.org"], receivedAt: RECEIVED };

describe("whose mail a definition covers", () => {
  it.each([
    ["the domain of the From address that signed it", signedBy("mail.shop.example", "a@mail.shop.example"), { domain: "mail.shop.example" }],
    ["a parent of the From domain that signed it", signedBy("shop.example", "a@mail.shop.example"), { domain: "shop.example" }],
    ["a platform, with the list that the signature covers", signedBy("substack.com", "a@substack.com", { "List-ID": "<chairs.substack.com>" }), { domain: "substack.com", listId: "chairs.substack.com" }],
    ["nobody: a platform with no list", signedBy("substack.com", "a@substack.com"), { refused: "shared" }],
    ["nobody: a platform whose signature leaves the list out", signedBy("substack.com", "a@substack.com", { "List-ID": "<chairs.substack.com>" }, "To:From"), { refused: "shared" }],
    ["nobody: another domain signed it", signedBy("sender.example", "a@shop.example"), { refused: "signature" }],
    ["nobody: only a narrower domain signed it", signedBy("mail.shop.example", "a@shop.example"), { refused: "signature" }],
    ["nobody: the owner's own domain, as for mail through a group", signedBy("example.com", "group@example.com"), { refused: "own" }],
    ["nobody: a part of the owner's own domain", signedBy("example.org", "a@example.org"), { refused: "own" }],
    ["nobody: a name under the owner's own domain", signedBy("lists.example.com", "a@lists.example.com"), { refused: "own" }],
    ["nobody: a public suffix signed it", signedBy("github.io", "a@shop.github.io"), { refused: "signature" }],
    ["nobody: it was sent to someone else", signedBy("shop.example", "a@shop.example", { To: "other@example.com" }), { refused: "recipient" }],
    ["nobody: no From address", signedBy("shop.example", ""), { refused: "sender" }],
  ])("is %s", (_, headers, sender) => {
    expect(sampleSender(headers, options)).toEqual(sender);
  });

  it("leaves a later email alone that isn't signed by its From domain or a parent, or is another list's", () => {
    const check = (headers: ReturnType<typeof signedBy>, listId?: string) => rewriteEligibility(headers, { ...options, senderDomains: ["shop.example"], aligned: true, listId });
    expect(check(signedBy("shop.example", "a@mail.shop.example"))).toEqual({ eligible: true, signingDomain: "shop.example" });
    expect(check(signedBy("other.shop.example", "a@mail.shop.example"))).toEqual({ eligible: false, reason: "signature" });
    const list = { "List-ID": "Chairs <chairs.shop.example>" };
    expect(check(signedBy("shop.example", "a@shop.example", list), "chairs.shop.example")).toMatchObject({ eligible: true });
    expect(check(signedBy("shop.example", "a@shop.example", list), "tables.shop.example")).toEqual({ eligible: false, reason: "sender" });
    const two = headersFromList([...signedBy("shop.example", "a@shop.example", list)].flatMap(([name, values]) => values.map((value) => ({ name, value }))).concat({ name: "List-ID", value: "<tables.shop.example>" }));
    expect(check(two, "chairs.shop.example")).toEqual({ eligible: false, reason: "sender" });
    expect(check(signedBy("shop.example", "a@shop.example", list, "To:From"), "chairs.shop.example")).toEqual({ eligible: false, reason: "signature" });
  });
});

describe("what a definition may hold", () => {
  const links = (pattern: string, more = {}) => ({ markers: ["Your weekly chairs"], blocks: { kind: "links", pattern, ...more }, operation: { kind: "once", days: 365 } });
  it.each([
    `${HOST}/items/{id}/*`,
    `${HOST}/items?id={id}`,
    `${HOST}/*/items/*/{id}/*?*`,
  ])("takes the pattern %s", (pattern) => expect(RewriteDraft.safeParse(links(pattern)).success).toBe(true));

  it.each([
    ["a * in the host", "*.shop.example/items/{id}/"],
    ["a scheme", "https://www.shop.example/{id}/"],
    ["no path", `${HOST}/{id`],
    ["five *", `${HOST}/*/*/*/*/*/{id}/`],
    ["two IDs", `${HOST}/{id}/{id}/`],
    ["an ID beside a *", `${HOST}/*{id}/`],
    ["an ID beside a letter", `${HOST}/item{id}/`],
    ["no ID, for showing each once", `${HOST}/items/*`],
    ["a space", `${HOST}/items /{id}/`],
    ["a pattern that is too long", `${HOST}/${"a".repeat(200)}/{id}/`],
  ])("refuses %s", (_, pattern) => expect(RewriteDraft.safeParse(links(pattern)).success).toBe(false));

  it("refuses a pattern that every link of a site matches", () => {
    const draft = (pattern: string) => RewriteDraft.safeParse({ ...links(pattern), operation: { kind: "marked", marker: "(Sponsor)" } }).success;
    expect([`${HOST}/*`, `${HOST}/`, `${HOST}/*/*`, `${HOST}/stories/*`].map(draft)).toEqual([false, false, false, true]);
  });

  it("refuses short or hidden text, more than it may hold, and any other field", () => {
    const draft = (change: object) => RewriteDraft.safeParse({ markers: ["The Daily Example"], blocks: { kind: "headings" }, operation: { kind: "marked", marker: "(Sponsor)" }, ...change }).success;
    expect(draft({})).toBe(true);
    for (const bad of [{ markers: [] }, { markers: ["Short"] }, { markers: ["The Daily\u200b Example"] }, { markers: Array(6).fill("The Daily Example") }, { operation: { kind: "marked", marker: "(Ad)" } }, { operation: { kind: "once", days: 30 } }, { domain: "shop.example" }, { trash: true }, { script: "x" }]) {
      expect(draft(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(draft(links(`${HOST}/{id}/`, { through: { host: "click.*", parameter: "to" } }))).toBe(false);
    expect(RewriteDefinition.safeParse({ ...marked(), markers: Array(5).fill("\u{1F600}".repeat(100)), blocks: { kind: "headings", texts: Array(10).fill("\u{1F600}".repeat(100)) } }).success).toBe(false);
  });

  it("has one fixed form, whatever order it was written in", () => {
    const { domain, markers, blocks, operation } = once();
    expect(canonicalDefinition({ operation, blocks: { ...blocks }, markers, domain, listId: undefined })).toBe(canonicalDefinition(once()));
    expect(canonicalDefinition(once({ operation: { kind: "once", days: 30 } }))).not.toBe(canonicalDefinition(once()));
  });
});

describe("checking a draft against its sample", () => {
  const why = (definition: RewriteDefinition, sample: RewriteParts) => {
    try {
      return checkDraft(definition, sample).map((b) => b.title);
    } catch (error) {
      if (error instanceof DraftError) return error.check;
      throw error;
    }
  };
  const sample = stories([{ title: "First" }, { title: "Buy now (Sponsor)" }, { title: "Third" }]);
  it.each([
    ["gives the parts it finds", marked(), sample, ["First", "Buy now (Sponsor)", "Third"]],
    ["refuses a marker the sample doesn't say", marked({ markers: ["The Weekly Example"] }), sample, "markers"],
    ["refuses a marker that only a card says", once({ markers: ["Chair a100"] }), items(["a100", "b200"]), "markers-in-parts"],
    ["refuses fewer than two parts", once(), items(["a100"]), "too-few-parts"],
    ["refuses a sample with nothing marked", marked({ operation: { kind: "marked", marker: "(Advert)" } }), sample, "nothing-marked"],
    ["refuses a layout that the rewriter can't read", once(), items(["a100", "a100"]), "item-twice"],
  ])("%s", (_, definition, parts, result) => {
    expect(why(definition, parts)).toEqual(result);
  });
});

it("outlines a sample for the AI: headings, text and links, without what is hidden in the code, up to a limit", () => {
  const document = parseHtml(page(`<style>.a{}</style><h2>One &amp; two</h2><p>Read <a href="https://${HOST}/a?b=1&amp;c=2">this</a><!-- secret --></p><img alt="A chair" src="x">`));
  expect(outlineOf(document, 1_000)).toBe(`<h2> One & two\nRead [link https://${HOST}/a?b=1&c=2] this [end of link]\n[picture: A chair]`);
  expect(outlineOf(document, 10)).toHaveLength(10);
});
