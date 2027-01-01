import { describe, expect, it } from "vitest";
import { elementEnd, LayoutError, parseHtml } from "../../src/rewriters/html.js";

const kinds = (html: string) => parseHtml(html).tokens.map((t) => `${t.kind}:${html.slice(t.start, t.end)}`);
const check = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof LayoutError ? error.check : String(error);
  }
  return undefined;
};

describe("parseHtml", () => {
  it("covers the whole source, each token in its place", () => {
    const html = `<!DOCTYPE html><p class="a>b" id=x>1 < 2 <b>bold</b><br/><!-- c > d --></p>\n`;
    const { tokens } = parseHtml(html);
    expect(tokens.map((t) => html.slice(t.start, t.end)).join("")).toBe(html);
    expect(tokens[1]).toMatchObject({ kind: "open", name: "p" });
    expect([...tokens[1]!.attributes]).toEqual([["class", "a>b"], ["id", "x"]]);
  });

  it("reads comments and conditional comments as a browser does", () => {
    expect(kinds("<!--[if mso]><a><![endif]-->x")).toEqual(["comment:<!--[if mso]><a><![endif]-->", "text:x"]);
    expect(kinds("<!-->x<!--->y<!-- a --!>z")).toEqual(["comment:<!-->", "text:x", "comment:<!--->", "text:y", "comment:<!-- a --!>", "text:z"]);
  });

  it("keeps a script's and a style's content as text", () => {
    expect(kinds("<style>a<!-- <b></style >x")).toEqual(["open:<style>", "text:a<!-- <b>", "close:</style >", "text:x"]);
  });

  it("refuses HTML it can't place for certain", () => {
    expect(check(() => parseHtml("a<!-- b"))).toBe("html-unclosed-comment");
    expect(check(() => parseHtml('<a href="x>y'))).toBe("html-unclosed-tag");
    expect(check(() => parseHtml("<style>a"))).toBe("html-unclosed-element");
    expect(check(() => parseHtml("<svg><a></a></svg>"))).toBe("html-unreadable-element");
    expect(check(() => parseHtml("<noscript><a></noscript>"))).toBe("html-unreadable-element");
    // A browser doesn't end this script at its first closing tag.
    expect(check(() => parseHtml("<script><!--<script></script>"))).toBe("html-unreadable-element");
  });

  it("counts as spaces only what a browser does", () => {
    const [table] = parseHtml('<table x=\u00a0"></table></div><table>">').tokens;
    expect([...table!.attributes]).toEqual([["x", '\u00a0"']]);
    expect(parseHtml("<a\u00a0b>").tokens[0]!.name).toBe("a\u00a0b");
  });

  it("counts only the first of two attributes with one name", () => {
    expect(parseHtml("<a href=1 HREF=2>").tokens[0]!.attributes.get("href")).toBe("1");
  });

  it("takes time in proportion to the length of hostile HTML", () => {
    const started = performance.now();
    for (const html of ["<a ".repeat(300_000), "<!--".repeat(300_000), "<style>".repeat(150_000), "<a =".repeat(200_000), `<a ${" ".repeat(900_000)}`]) check(() => parseHtml(html));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("elementEnd", () => {
  const end = (html: string) => {
    const document = parseHtml(html);
    const close = document.tokens[elementEnd(document, 0)]!;
    return html.slice(0, close.end);
  };
  it("finds the closing tag of a whole element", () => {
    expect(end("<table><tr><td><br>x<table></table></td></tr></table></table>")).toBe("<table><tr><td><br>x<table></table></td></tr></table>");
  });
  it("refuses an element whose inside doesn't balance", () => {
    expect(check(() => end("<table><tr><td></tr></table>"))).toBe("html-unbalanced-block");
    expect(check(() => end("<table><tr></tr>"))).toBe("html-unbalanced-block");
  });
});
