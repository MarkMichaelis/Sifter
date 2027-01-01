import { describe, expect, it } from "vitest";
import { planRewrite, rewriterNamed, rewriteParts, type RewriteParts } from "../../src/index.js";
import { BANNER, cell, issue, story, textStory, type Story } from "./tldrEmail.js";

const tldr = rewriterNamed("tldr-sponsors")!;
const named = (...titles: string[]): Story[] => titles.map((title) => ({ title }));
const AD: Story = { title: "Ship faster with Sample Corp (Sponsor)" };
const NEWS = named("A chip that sips power (4 minute read)", "Seven ways to name a cat (GitHub Repo)");

async function run(parts: RewriteParts) {
  const decision = await planRewrite(tldr, parts, { seen: async () => new Set() });
  return { decision, copy: decision.outcome === "replace" ? rewriteParts(tldr, parts, decision.removed) : undefined };
}
const outcomeOf = async (parts: RewriteParts) => {
  const { decision } = await run(parts);
  return decision.outcome === "failed" ? decision.check : decision.outcome;
};

describe("the TLDR rewriter", () => {
  it("removes each sponsored story, the banner and the sponsor's card from both parts, and nothing else", async () => {
    const quick: Story = { title: "Try the Sample CLI (Sponsor)", html: "Free for a month.", text: ["Free for a month."] };
    const parts = issue(AD, NEWS, [NEWS[1]!, quick], { card: "Sponsor" });
    const { copy } = await run(parts);
    const clean = issue(undefined, NEWS, [NEWS[1]!], { banner: false });
    // Besides the emptied places and the note, both parts are those of an issue that never had a sponsor.
    const tidy = (html: string) => html.replace(/<table><tbody><tr id="sponsy-copy"><\/tr><\/tbody><\/table>|<div style="color:#777777[^>]*>[^<]*<\/div>|\s+/g, "");
    expect(tidy(copy!.html)).toBe(tidy(clean.html));
    expect(copy!.text).toBe(`${clean.text}\nSifter removed 4 sponsored parts.\n`);
    expect(copy!.html).toContain("Sifter removed 4 sponsored parts.</div></body>");
  });

  it("reads lists, quotes, links and signs in a story as the text part writes them", async () => {
    const rich: Story = {
      title: "🚂 Caf&eacute; <em>says</em> Q&amp;A is free&trade; (Sponsor)",
      html: 'Take control:<p></p><ul><li>Run it</li><li>Share <strong>it</strong></li></ul><p>&gt; <a href="https://example.net/">Start &#x2192;</a></p><p>It&#39;s &quot;new&quot;&nbsp;now</p>',
      text: ["Take control:", "\t* Run it\n\t* Share IT", "> Start → [5]", `It's "new" now`],
    };
    const parts = issue(undefined, [rich, ...NEWS], NEWS, { banner: false });
    parts.text = parts.text!.replace("CAF&EACUTE;", "CAFÉ").replace("SAYS", "_SAYS_").replace("&TRADE;", "(tm)");
    const { copy } = await run(parts);
    expect(copy!.text).toBe(`${issue(undefined, NEWS, NEWS, { banner: false }).text}\nSifter removed 1 sponsored part.\n`);
  });

  it("keeps an advertisement with no mark, and a story that only mentions one", async () => {
    const hiring = named("TLDR is hiring curators! (TLDR Curator, 2 hrs/week)")[0]!;
    const about: Story = { title: "How newsletters earn (3 minute read)", html: "Some mark each ad (Sponsor)", text: ["Some mark each ad (Sponsor)"] };
    expect(await outcomeOf(issue(hiring, NEWS, [about], { banner: false }))).toBe("keep");
    expect(await outcomeOf(issue(undefined, NEWS, NEWS, { banner: false, card: "Event" }))).toBe("keep");
  });

  it.each([
    ["the mark inside its title", "Why (Sponsor) labels matter (3 minute read)"],
    ["the mark only in a picture's description", 'Real news <img src="x" alt="(Sponsor)">'],
    ["the mark written so that a reader sees no bracket", "Entities &#38;lpar;Sponsor&#38;rpar;"],
  ])("keeps a story with %s", async (_, title) => {
    expect(await outcomeOf({ html: issue(undefined, [{ title }, ...NEWS], NEWS, { banner: false }).html })).toBe("keep");
  });

  it("keeps a card whose label says more than Sponsor", async () => {
    expect(await outcomeOf(issue(undefined, NEWS, NEWS, { banner: false, card: "Become a sponsor" }))).toBe("keep");
    expect(await outcomeOf(issue(undefined, NEWS, NEWS, { banner: false, card: 'Sponsor</div><div class="brand-of-the-week-label">News' }))).toBe("keep");
  });

  it("reads many cards in time that grows with the issue only", async () => {
    const { html } = issue(AD, NEWS, NEWS);
    const many = html.replace("</body>", `${'<table><tr id="brand-of-the-week"><td>x</td></tr></table>'.repeat(20_000)}</body>`);
    const start = performance.now();
    expect(await outcomeOf({ html: many })).toBe("replace");
    // Far above what it takes (about a second), and far below the minutes of a scan of the whole issue for each card.
    expect(performance.now() - start).toBeLessThan(15_000);
  });

  it("reads letters and arrows written as references, and no hidden text", async () => {
    const parts = issue(AD, [{ title: "Stra&szlig;e &rarr; K&oslash;ge" }], NEWS);
    const html = parts.html.replace("<style>", "<style>/* (Sponsor) */");
    const text = parts.text!.replaceAll(/&szlig;/gi, "ß").replaceAll(/&rarr;/gi, "→").replaceAll(/&oslash;/gi, "ø");
    expect(await outcomeOf({ html, text })).toBe("replace");
  });

  it("tells two equal stories apart by their order", async () => {
    const { copy } = await run(issue(AD, [NEWS[0]!, AD], [AD, NEWS[1]!], { banner: false }));
    expect(copy!.text).not.toContain("SPONSOR");
    expect(copy!.text).toContain("Sifter removed 3 sponsored parts.");
  });

  it("works on an issue with no text part", async () => {
    const { html } = issue(AD, NEWS, NEWS);
    const { copy } = await run({ html });
    expect(copy!.html).not.toMatch(/\(Sponsor\)|Together/);
    expect(copy).not.toHaveProperty("text");
  });

  it("works with the other line ending in the text part", async () => {
    const { html, text } = issue(AD, NEWS, NEWS);
    const { copy } = await run({ html, text: text!.replaceAll("\n", "\r\n") });
    expect(copy!.text).not.toMatch(/[^\r]\n|\(SPONSOR/);
  });

  it("leaves an issue alone that would have no story left, and any other TLDR email", async () => {
    expect(await outcomeOf(issue(AD, [AD], [AD]))).toBe("keep");
    const { html } = issue(AD, NEWS, NEWS);
    const leave = { outcome: "leave", reason: "template" };
    expect((await run({ html: html.replace('id="date"', "") })).decision).toEqual(leave);
    expect((await run({ html: html.replace('class="document"', "") })).decision).toEqual(leave);
  });
});

describe("when the layout isn't the one it knows, the issue is left alone", () => {
  const good = issue(AD, NEWS, [AD, NEWS[1]!]);
  it.each([
    ["a mark in a heading", { html: good.html.replace("Quick Links", "Quick Links (Sponsor)") }, "sponsor-outside-story"],
    ["a mark after the title's link", { html: good.html.replace(story(AD), story(AD).replace(" (Sponsor)</strong></span></a>", "</strong></span></a> (Sponsor)")) }, "sponsor-outside-story"],
    ["a sponsored story in a layout of its own", { html: good.html.replace(story(AD), `<div><a href="x">${AD.title}</a><br>words</div>`) }, "sponsor-outside-story"],
    ["a mark in the text part that the HTML doesn't have", { ...good, text: good.text!.replace("QUICK LINKS", "QUICK LINKS (SPONSOR)") }, "sponsor-outside-story"],
    ["a story that says something else in the text part", { ...good, text: good.text!.replace("About Seven ways", "About eight ways") }, "text-story"],
    ["a story missing from the text part", { ...good, text: good.text!.replace(textStory(NEWS[0]!), "") }, "text-story"],
    ["a story that runs on in the text part", { ...good, text: good.text!.replace("(Sponsor).", "(Sponsor). More.") }, "text-story"],
    ["a heading in the paragraph of a sponsored title", { ...good, text: good.text!.replace(`QUICK LINKS\n\n${textStory(AD)}`, `QUICK LINKS\n${textStory(AD)}`) }, "text-story"],
    ["a sponsored story whose table holds other stories", { html: good.html.replace(story(AD), story(AD).replace("</td>", `${story(NEWS[0]!)}</td>`)) }, "sponsor-outside-story"],
    ["a sponsored story with another in the next row", { html: good.html.replace(story(AD), story(AD).replace("</tr>", `</tr><tr>${cell(NEWS[0]!)}</tr>`)) }, "sponsor-outside-story"],
    ["a sponsored story with another in the same cell", { html: good.html.replace(story(AD), story(AD).replace("</td>", '<div class="text-block"><a href="x">News</a><br>words</div></td>')) }, "sponsor-outside-story"],
    ["a sponsored story with words in the next row", { html: good.html.replace(story(AD), story(AD).replace("</tr>", "</tr><tr><td>News</td></tr>")) }, "sponsor-outside-story"],
    ["a sponsored story with words in the next cell", { html: good.html.replace(story(AD), story(AD).replace("</td>", "</td><td>News</td>")) }, "sponsor-outside-story"],
    ["a sponsored story with a table after its title", { html: good.html.replace(story(AD), story(AD).replace("</td>", "<table><tbody></tbody></table></td>")) }, "sponsor-outside-story"],
    ["a text part of very many paragraphs", { ...good, text: `${good.text}${"\na\n".repeat(2000)}` }, "text-length"],
    ["a sponsored title of two links", { html: good.html.replace(story(AD), story(AD).replace("<br>", '<a href="x">More</a><br>')) }, "sponsor-outside-story"],
    ["a banner that shares its table", { html: good.html.replace(BANNER, BANNER.replace("</tbody>", "<tr><td>News</td></tr></tbody>")) }, "sponsor-row"],
    ["a banner outside a table of its own", { html: good.html.replace(BANNER, BANNER.replace('<tr id="together-with">', '<tr><td>News</td></tr><tr id="together-with">')) }, "sponsor-row"],
    ["a very long story", { ...good, html: good.html.replace(story(NEWS[0]!), story({ ...NEWS[0]!, html: "x".repeat(6000) })) }, "story-length"],
    ["a story that isn't a whole element", { html: good.html.replace(story(AD), story(AD).replace("</strong>", "")) }, "html-unbalanced-block"],
  ])("%s", async (_, parts, check) => {
    expect(await outcomeOf(good)).toBe("replace");
    expect(await outcomeOf(parts)).toBe(check);
  });
});
