import { describe, expect, it } from "vitest";
import { planRewrite, rewriterNamed, rewriteParts, type RewriteParts, type RewriteState, type Rewriter } from "../../src/index.js";
import { alert, card, homes, listingLink, recommended } from "./zillowEmail.js";

const zillow = rewriterNamed("zillow-listings")!;
const seen = (...ids: number[]): RewriteState => ({ seen: async (items) => new Set(items.filter((i) => ids.includes(Number(i)))) });

/** What becomes of an email when these homes were seen before, and its copy when it gets one. */
async function run(parts: RewriteParts, ...ids: number[]) {
  const decision = await planRewrite(zillow, parts, seen(...ids));
  return { decision, copy: decision.outcome === "replace" ? rewriteParts(zillow, parts, decision.removed) : undefined };
}
const mentioned = (part: string | undefined) => [...new Set([...(part ?? "").matchAll(/(\d+)_zpid/g)].map((m) => Number(m[1])))];

describe("the Zillow rewriter", () => {
  it("removes the homes seen before from both parts, and keeps the rest as it was", async () => {
    const parts = recommended(homes(11, 12, 13, 14));
    const { decision, copy } = await run(parts, 12, 14);
    expect(decision).toMatchObject({ outcome: "replace", removed: [1, 3] });
    expect(mentioned(copy!.html)).toEqual([11, 13]);
    expect(mentioned(copy!.text)).toEqual([11, 13]);
    const note = "Sifter removed 2 homes you've already seen.";
    expect(copy!.text!.trimEnd().split("\n").at(-1)).toBe(note);
    expect(copy!.html).toMatch(new RegExp(`${note}</div></body>\\s*</html>$`));
    // Besides the cards and the note, the HTML is the original's, byte for byte.
    const without = (html: string, ids: number[]) => homes(...ids).reduce((rest, h) => rest.replace(card(h).trimEnd(), ""), html);
    expect(copy!.html.replace(/<div style="color:#777777[^>]*>[^<]*<\/div>/, "")).toBe(without(parts.html, [12, 14]));
  });

  it("removes the first card after the introduction, and keeps the introduction", async () => {
    const { copy } = await run(recommended(homes(11, 12)), 11);
    expect(mentioned(copy!.text)).toEqual([12]);
    expect(copy!.text).toContain("2 homes you might like\nSimilar to others\n");
    expect(copy!.html).toContain("2 homes you might like");
    expect(copy!.text).toContain("Sifter removed 1 home you've already seen.");
  });

  it("removes a saved-search alert's main home with both of its links", async () => {
    const { copy } = await run(alert(homes(21)[0]!, homes(22, 23)), 21, 23);
    expect(mentioned(copy!.text)).toEqual([22]);
    expect(mentioned(copy!.html)).toEqual([22]);
    expect(copy!.text).not.toContain("Explore this home");
    expect(copy!.text).toContain("Our recommendations for you");
  });

  it("works on an email with no text part", async () => {
    const { html } = recommended(homes(11, 12));
    const { copy } = await run({ html }, 11);
    expect(mentioned(copy!.html)).toEqual([12]);
    expect(copy).not.toHaveProperty("text");
  });

  it("keeps the line endings of the text part", async () => {
    const parts = recommended(homes(11, 12));
    const { copy } = await run({ html: parts.html, text: parts.text!.replaceAll("\n", "\r\n") }, 11);
    expect(copy!.text).not.toMatch(/[^\r]\n/);
  });

  it("changes nothing when every home is new, and trashes an email with none", async () => {
    expect((await run(recommended(homes(11, 12)))).decision.outcome).toBe("keep");
    expect((await run(recommended(homes(11, 12)), 11, 12)).decision.outcome).toBe("trash");
  });

  it("always keeps a card with no listing ID, such as a building's", async () => {
    const building = { address: "Sample Building" };
    const parts = { html: recommended([building, ...homes(11)]).html };
    const { decision, copy } = await run(parts, 11);
    expect(decision.outcome).toBe("replace");
    expect(copy!.html).toContain("Sample Building");
  });

  it("leaves any other Zillow email alone", async () => {
    const parts = recommended(homes(11));
    const leave = { outcome: "leave", reason: "template" };
    expect((await run({ html: parts.html.replace("home_recs_batch_vr", "tour_confirmation") }, 11)).decision).toEqual(leave);
    expect((await run({ html: parts.html.replace(/<!-- template_id.*-->/, "") }, 11)).decision).toEqual(leave);
    expect((await run({ html: `${parts.html}<!-- template_id: home_recs_batch_vr -->` }, 11)).decision).toEqual(leave);
  });

  it("leaves an email with too many cards alone", async () => {
    const many = homes(...Array.from({ length: 101 }, (_, i) => i + 1));
    expect((await run({ html: recommended(many).html }, 1)).decision).toEqual({ outcome: "leave", reason: "too-many-blocks" });
  });
});

describe("when the layout isn't the one it knows, the email is left alone", () => {
  const good = recommended(homes(11, 12));
  const checkOf = async (parts: RewriteParts) => {
    const { decision } = await run(parts, 11);
    return decision.outcome === "failed" ? decision.check : decision.outcome;
  };
  it.each([
    ["a listing link outside a card", { ...good, html: good.html.replace("<h2>", `<h2><a href="${listingLink("77")}">x</a>`) }, "listing-outside-card"],
    ["a listing hidden in a comment outside a card", { ...good, html: good.html.replace("<h2>", "<!-- https://www.zillow.com/homedetails/77_zpid/ --><h2>") }, "listing-outside-card"],
    ["a listing whose ID is written in escapes outside a card", { ...good, html: good.html.replace("<h2>", '<h2><a href="https://www.zillow.com/homedetails/77&#95;zpid/"></a>') }, "listing-outside-card"],
    ["a card that names a second home in escapes", { html: good.html.replace("<h5>", '<h5 title="/77%5Fzpid/">') }, "card-listing-id"],
    ["a card that names a second home with a tab inside the ID", { html: good.html.replace("<h5>", '<h5 title="/77_zp&Tab;id/">') }, "card-listing-id"],
    ["a text card with no line of its own", { ...good, text: `${"=".repeat(60)}\nwords\nView this listing -\n${listingLink("11")}\n` }, "text-card"],
    ["a loose < that would start a tag once the card after it is gone", { html: good.html.replace(card(homes(11)[0]!), `<${card(homes(11)[0]!).trimEnd()}div style="display:none">`) }, "html-content-changed"],
    ["a card in an open, hidden paragraph that the card's table closes", { html: good.html.replace(card(homes(11)[0]!), `<p style="display:none">${card(homes(11)[0]!)}`) }, "html-block-place"],
    ["a card straight inside a hidden table that the card's table closes", { html: good.html.replace(card(homes(11)[0]!), `<table style="display:none"><tr>${card(homes(11)[0]!)}<td>`) }, "html-block-place"],
    ["a card with two listings", { html: good.html.replace(listingLink("12"), listingLink("11")) }, "card-listing-id"],
    ["a card whose links go elsewhere", { html: good.html.replaceAll("click.mail.zillow.com/f", "click.mail.zillow.com.example/f") }, "card-listing-id"],
    ["a card whose target is another site", { html: good.html.replaceAll("www.zillow.com%2Fattr%2Femail%2Fhomedetails", "zillow.example%2Fattr%2Femail%2Fhomedetails") }, "card-listing-id"],
    ["a card that isn't a whole element", { html: good.html.replace("</th>\n<th>", "<th>") }, "html-unbalanced-block"],
    ["no closing body tag", { html: good.html.replace("</body>", "") }, "html-body-end"],
    ["a text part in another order", { ...good, text: recommended(homes(12, 11)).text! }, "text-order"],
    ["a text part with a home missing", { ...good, text: recommended(homes(11)).text! }, "text-order"],
    ["a text part with a link under no label", { ...good, text: good.text!.replace("Zillow, Inc.", listingLink("77")) }, "text-listing-outside-card"],
    ["a text part with another link inside a card", { ...good, text: good.text!.replace("Sample Realty", "https://realty.example/") }, "text-card"],
  ])("%s", async (_, parts, check) => {
    expect(await checkOf(parts)).toBe(check);
  });
});

describe("the shared checks on a rewriter's answer", () => {
  const parts = recommended(homes(11, 12));
  const plan = (changes: Partial<Rewriter>) => planRewrite({ ...zillow, ...changes }, parts, seen(11));
  it("refuses a block that isn't whole elements, or overlaps another", async () => {
    const shifted = (by: number): Partial<Rewriter> => ({ findBlocks: (d, t) => zillow.findBlocks(d, t).map((b) => ({ ...b, html: { start: b.html.start, end: b.html.end + by } })) });
    expect(await plan(shifted(-1))).toEqual({ outcome: "failed", check: "html-block-not-whole" });
    expect(await plan(shifted(60))).toEqual({ outcome: "failed", check: "html-block-not-whole" });
    expect(await plan({ findBlocks: (d, t) => zillow.findBlocks(d, t).reverse() })).toEqual({ outcome: "failed", check: "html-block-order" });
  });
  it("refuses a block that isn't whole lines of the text", async () => {
    const findBlocks: Rewriter["findBlocks"] = (d, t) => zillow.findBlocks(d, t).map((b) => ({ ...b, text: { start: b.text!.start + 1, end: b.text!.end } }));
    expect(await plan({ findBlocks })).toEqual({ outcome: "failed", check: "text-block-not-whole" });
  });
  it("refuses to remove a block that the text part doesn't hold", async () => {
    const findBlocks: Rewriter["findBlocks"] = (d, t) => zillow.findBlocks(d, t).map(({ text, ...b }) => (b.item === "11" || !text ? b : { ...b, text }));
    expect(await plan({ findBlocks })).toEqual({ outcome: "failed", check: "text-block-missing" });
  });
  it("leaves an email alone that would be left empty, for a rewriter that doesn't trash", async () => {
    expect(await planRewrite({ ...zillow, trashesEmpty: false }, parts, seen(11, 12))).toEqual({ outcome: "failed", check: "nothing-left" });
  });
  it("refuses a copy that no longer reads as the same template", async () => {
    let calls = 0;
    expect(await plan({ templateOf: (d) => (++calls === 2 ? "other" : zillow.templateOf(d)) })).toEqual({ outcome: "failed", check: "copy-template" });
  });
  it("takes time in proportion to the length of a hostile email", async () => {
    const started = performance.now();
    for (const filler of ["7".repeat(900_000), "&#".repeat(400_000), "%".repeat(900_000)]) {
      await planRewrite(zillow, { html: parts.html.replace("<h2>", `<h2>${filler}`), text: `${filler}\n${"View this listing -\n".repeat(30_000)}` }, seen(11));
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });
  it("refuses a copy in which the rewriter finds other blocks", async () => {
    let calls = 0;
    const findBlocks: Rewriter["findBlocks"] = (d, t) => (++calls < 3 ? zillow.findBlocks(d, t) : zillow.findBlocks(d, t).map((b) => ({ ...b, item: "99" })));
    expect(await plan({ findBlocks })).toEqual({ outcome: "failed", check: "copy-blocks" });
  });
});
