import { describe, expect, it } from "vitest";
import { FakeMailProvider, linksIn } from "../src/index.js";

describe("links in an HTML body", () => {
  it("reads each link's address, entities decoded, and its text", () => {
    const html = `<p>New sign-in</p><table><tr><td><a href="https://accounts.google.com/AccountChooser?Email=a%40b.example&amp;continue=https://myaccount.google.com/alert/nt/1" style="color:#fff">  Check
      <b>activity</b></a></td></tr></table><a href='https://support.google.com/x'>Help</a><a href=https://example.com/bare>Bare</a>`;
    expect(linksIn(html)).toEqual([
      { url: "https://accounts.google.com/AccountChooser?Email=a%40b.example&continue=https://myaccount.google.com/alert/nt/1", text: "Check activity" },
      { url: "https://support.google.com/x", text: "Help" },
      { url: "https://example.com/bare", text: "Bare" },
    ]);
  });

  it("skips tags that aren't links, links without an address, links in comments, and a quoted >", () => {
    const html = `<abbr title="x">A</abbr><area href="https://a.example"><a name="top">Top</a><!-- <a href="https://hidden.example">Hidden</a> --><a title="a>b" href="https://ok.example">OK</a>`;
    expect(linksIn(html)).toEqual([{ url: "https://ok.example", text: "OK" }]);
  });

  it("reads links after text whose case folds to a different length, and doesn't stop at </abbr>", () => {
    expect(linksIn(`\u0130\u0130\u0130\u0130<a href="https://a.example/9">Check <abbr>x</abbr> activity</a>`)).toEqual([{ url: "https://a.example/9", text: "Check x activity" }]);
  });

  it("decodes an href's character references once, and keeps tag-like text in it", () => {
    expect(linksIn(`<a href="https://a.example/?a=1&#38;amp;b=<x>">Go</a>`)).toEqual([{ url: "https://a.example/?a=1&amp;b=<x>", text: "Go" }]);
  });

  it("doesn't let an unclosed link without an address hide the next one, and decodes hrefs as a browser does", () => {
    expect(linksIn(`<a name=x><a href="https://a.example/?x=1&lt=2&amp;y=3">Go</a>`)).toEqual([{ url: "https://a.example/?x=1&lt=2&y=3", text: "Go" }]);
  });

  it("ends an unclosed link where the next one starts, as a browser does", () => {
    expect(linksIn(`<a href="https://a.example/1">unclosed <a href="https://a.example/2">Check activity</a>`)).toEqual([
      { url: "https://a.example/1", text: "unclosed" },
      { url: "https://a.example/2", text: "Check activity" },
    ]);
  });

  it("stays fast on a huge or broken body", () => {
    for (const html of [`<a href="x">${"<br ".repeat(120_000)}`, `<a href="x">${"<style>".repeat(70_000)}`, "<a ".repeat(200_000), `<a href="${"x".repeat(400_000)}`, `<a ${"h".repeat(400_000)}>x</a>`, "<!--".repeat(100_000), "<a href=x>".repeat(100_000)]) {
      const started = performance.now();
      linksIn(html);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("are given with the body by the fake provider, as by Gmail", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const id = mail.addMessage({ headers: { From: "a@b.example" }, text: "t", html: '<a href="https://b.example/x">Go</a>' });
    expect((await mail.getMessage(id, { body: true })).links).toEqual([{ url: "https://b.example/x", text: "Go" }]);
  });
});
