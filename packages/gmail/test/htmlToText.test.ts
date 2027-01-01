import { describe, expect, it } from "vitest";
import { htmlToText, linksIn } from "../src/index.js";

describe("the text of an HTML body", () => {
  it.each([
    ["a quoted > inside a tag", `a<b title="x>y" id='>'>b</b>c`, "abc"],
    ["line breaks and blocks", "<div>one<br/>two</div><P class=x>three</P>", "one\ntwo\n\nthree"],
    ["raw text with a comment opener inside", "<style>a<!--b</style >shown<SCRIPT>x</style></script>", "shown"],
    ["an unclosed raw-text element before a closed one", "<style>a<script>b</script>c", "ac"],
    ["a tag that never ends, shown as written", "1 <b 2", "1 <b 2"],
    ["a tag after one with an unclosed quote", `<a "x <i>y</i>`, `<a "x y`],
    ["a tag inside the quoted part of one that never ends", `<a "<i>" z' <u>v</u>`, `<a "" z' v`],
    ["a < that starts no tag", "1 < 2 <3 <br>", "1 < 2 <3"],
    ["spaces before a line break", "a \t <br>b  c", "a\nb  c"],
  ])("reads %s", (_name, html, text) => {
    expect(htmlToText(html)).toBe(text);
  });

  // Most of these took the earlier regular expressions many seconds, which blocked the whole service. The cases
  // "only inside quotes" and "comments" were fast before too, and guard the code that replaced them.
  it.each([
    ["unclosed <br", "<br ".repeat(125_000)],
    ["unclosed blocks", "<p ".repeat(165_000)],
    ["unclosed tags", "<a ".repeat(165_000)],
    ["unclosed tags with quoted parts", `<a "'" '"' `.repeat(45_000)],
    ["tags that end only inside quotes", `<a ">`.repeat(99_999)],
    ["unclosed raw text", "<style>".repeat(70_000)],
    ["raw-text tags that never end", "<script ".repeat(62_000)],
    ["raw text closed by the other name", "<style></script>".repeat(31_000)],
    ["a long run of spaces", `a${" ".repeat(500_000)}b`],
    ["unclosed comments", "<!--".repeat(125_000)],
  ])("stays fast on %s", (_name, html) => {
    const started = performance.now();
    htmlToText(html);
    htmlToText(html, { everyTagBreaks: true });
    expect(performance.now() - started).toBeLessThan(3000);
  }, 20_000);

  it("stays fast on links whose tags are one long word", () => {
    const started = performance.now();
    linksIn(`<a ${"h".repeat(3990)}>`.repeat(125));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
