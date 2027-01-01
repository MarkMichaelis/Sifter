import { describe, expect, it } from "vitest";
import { customRewriter, parseHtml, planRewrite, rewriteParts, type RewriteDefinition, type RewriteParts, type RewriteState } from "../../src/index.js";
import { card, HOST, item, items, marked, once, page, seen, stories, titles, tracked } from "./customEmail.js";

const run = (definition: RewriteDefinition, parts: RewriteParts, state: RewriteState = seen(), trashesEmpty = false) => planRewrite(customRewriter("custom-1", definition, { trashesEmpty }), parts, state);
async function copyOf(definition: RewriteDefinition, parts: RewriteParts, state?: RewriteState) {
  const plan = await run(definition, parts, state);
  if (plan.outcome !== "replace") throw new Error(JSON.stringify(plan));
  return { ...rewriteParts(customRewriter("custom-1", definition), parts, plan.removed), removed: titles(plan.removed.map((i) => plan.blocks[i])) };
}

describe("showing each item once", () => {
  const abc = items(["a100", "b200", "c300"]);

  it("finds each card around its links, with its title and ID", async () => {
    const plan = await run(once(), abc);
    expect(plan).toMatchObject({ outcome: "keep", blocks: [{ item: "a100" }, { item: "b200" }, { item: "c300" }] });
    expect(titles(plan.outcome === "keep" ? plan.blocks : [])).toEqual(["Chair a100", "Chair b200", "Chair c300"]);
  });

  it("removes the cards seen before from both parts, and leaves the rest as it was", async () => {
    const copy = await copyOf(once(), abc, seen("b200"));
    expect(copy.removed).toEqual(["Chair b200"]);
    expect(copy.html).toBe(abc.html.replace(card("b200"), "").replace("</body>", /<div style="color:#777777[^]*?<\/div>/.exec(copy.html)![0] + "</body>"));
    expect(copy.text).toBe("Your weekly chairs\n\nChair a100\n" + item("a100") + "\nPrice a100\n\nChair c300\n" + item("c300") + "\nPrice c300\n\nOur address. Unsubscribe\n\nSifter removed 1 part you've already seen.\n");
  });

  it("reads the real address from a tracking link's parameter", async () => {
    const definition = once({ blocks: { kind: "links", pattern: `${HOST}/items/{id}/*`, through: { host: "click.mail.example", parameter: "to" } } });
    expect(await run(definition, items(["a100", "b200"], { link: tracked }), seen("a100"))).toMatchObject({ outcome: "replace", removed: [0] });
    expect(await run(once(), items(["a100", "b200"], { link: tracked }))).toMatchObject({ outcome: "failed", check: "text-link-outside-part" });
  });

  it("finds a card again that stands alone after the one beside it is gone", async () => {
    const parts = { html: page(`<div>Your weekly chairs</div><div>${card("a100")}${card("b200")}</div><div>${card("c300")}</div>`) };
    expect((await copyOf(once(), parts, seen("b200"))).html).toContain(`<div>${card("a100")}</div><div>${card("c300")}</div>`);
  });

  it("removes a whole table row or cell that holds one item", async () => {
    const row = (id: string) => `<tr><td><a href="${item(id)}">Chair ${id}</a> and its price</td></tr>`;
    const parts = { html: page(`<div>Your weekly chairs</div><table>${row("a100")}${row("b200")}</table>`) };
    expect((await copyOf(once(), parts, seen("a100"))).html).toContain(`<table>${row("b200")}</table>`);
  });

  it("leaves an email alone when everything in it was seen, or when it has one item, and says what it showed", async () => {
    expect(await run(once(), abc, seen("a100", "b200", "c300"))).toMatchObject({ outcome: "keep", removed: [], blocks: [{}, {}, {}] });
    expect(await run(once(), items(["a100"]), seen("a100"), true)).toMatchObject({ outcome: "keep", blocks: [{ item: "a100" }] });
  });

  it("empties an email only when told to", async () => {
    expect(await run(once(), abc, seen("a100", "b200", "c300"), true)).toMatchObject({ outcome: "trash", removed: [0, 1, 2] });
  });

  it.each([
    ["the same item in two parts", items(["a100", "b200", "a100"]), "item-twice"],
    ["an item in the text part only", { ...abc, text: `${abc.text}See also ${item("d400")}\n` }, "text-link-outside-part"],
    ["a part that the text part doesn't have", { ...abc, text: abc.text!.replace("Price b200", "Price on request") }, "text-part"],
    ["a text part in another order", { ...abc, text: items(["b200", "a100", "c300"]).text! }, "text-order"],
    ["a text part that has a card twice", { ...abc, text: abc.text + abc.text! }, "text-part"],
    ["two items in one paragraph", { html: page(`Your weekly chairs<p><a href="${item("a100")}">A chair</a>, <a href="${item("b200")}">another</a></p>`) }, "link-outside-part"],
    ["an item that can't go whole", { html: page(`Your weekly chairs<ul><li><div><a href="${item("a100")}">A chair</a></div> and more</ul>${card("b200")}`) }, "part-not-whole"],
    ["an address with two IDs", { html: page(`Your weekly chairs${card("a100")}<a href="https://${HOST}/items/b200/items/c300/">A chair</a>`) }, "link-two-ids"],
    ["a card only in pictures", { html: page(`Your weekly chairs<div><a href="${item("a100")}"><img src="x.png"></a></div>${card("b200")}`), text: items(["b200"]).text! }, "part-without-text"],
  ])("fails on %s", async (_, parts, check) => {
    const definition = check === "link-two-ids" ? once({ blocks: { kind: "links", pattern: `${HOST}/*/{id}/*` } }) : once();
    expect(await run(definition, parts, seen("a100"))).toEqual({ outcome: "failed", check });
  });

  it("leaves a text part that shows none of the parts as it is", async () => {
    const copy = await copyOf(once(), { ...abc, text: "See this email in your browser.\n" }, seen("a100"));
    expect(copy.text).toBe("See this email in your browser.\n\nSifter removed 1 part you've already seen.\n");
    expect(copy.html).not.toContain("a100");
  });

  it("never removes a part that holds the link to unsubscribe", async () => {
    const parts = { html: page(`<div>Your weekly chairs</div>${card("a100")}<div>${card("b200")}<a href="https://${HOST}/u">Unsubscribe</a></div>`) };
    expect(await run(once(), parts, seen("a100", "b200"), true)).toMatchObject({ outcome: "replace", removed: [0] });
  });

  it("ignores a link that only looks like the pattern", async () => {
    for (const address of [`https://${HOST}.evil.example/items/z900/`, `https://me@${HOST}/items/z900/`, `https://${HOST}:8443/items/z900/`, `https://${HOST}/items/z9/`, `javascript:${HOST}/items/z900/`, `https://${HOST}/items/${"z".repeat(41)}/`]) {
      expect(await run(once(), items(["a100", "b200"], { after: `<a href="${address}">x</a>` }))).toMatchObject({ outcome: "keep", blocks: [{}, {}] });
    }
  });
});

describe("removing marked parts", () => {
  const four = [{ title: "First" }, { title: "Try this (Sponsor)" }, { title: "Third" }, { title: "Fourth" }];

  it("removes a heading that ends with the marker and what follows it, in both parts", async () => {
    const copy = await copyOf(marked(), stories(four));
    expect(copy.removed).toEqual(["Try this (Sponsor)"]);
    for (const part of [copy.html, copy.text!]) {
      expect(part).not.toMatch(/Try this/);
      expect(part).toContain("About Third.");
      expect(part).toContain("Sifter removed 1 marked part.");
    }
  });

  it("never removes the last part unless the parts are cards, since its end isn't certain", async () => {
    const last = [{ title: "First" }, { title: "Second" }, { title: "Last (Sponsor)" }];
    expect(await run(marked(), stories(last))).toMatchObject({ outcome: "keep" });
    expect(await run(marked(), stories(last, { card: true }))).toMatchObject({ outcome: "replace", removed: [2] });
  });

  it("keeps a part whose end isn't certain because text stands before the next one", async () => {
    const html = page(`<div>The Daily Example</div><div><h2>Zero</h2><h2>One (Sponsor)</h2><p>x</p></div><p>A notice</p><h2>Two</h2><h2>Three</h2>`);
    expect(await run(marked(), { html })).toMatchObject({ outcome: "keep" });
  });

  it("finds headings given by their text", async () => {
    const html = page(`<div>The Daily Example</div><div><p><b>Headlines</b></p><p>News</p><p><b>Partner content</b></p><p>Buy</p><p><b>Weather</b></p><p>Rain</p></div>`);
    const definition = marked({ blocks: { kind: "headings", texts: ["Headlines", "Partner content", "Weather"] }, operation: { kind: "marked", marker: "Partner content" } });
    expect((await copyOf(definition, { html })).html).toContain("<p>News</p><p><b>Weather</b></p>");
  });

  it("finds a heading again that stands alone in the copy", async () => {
    const html = page(`<div>The Daily Example</div><div><h2>One</h2><p>1</p><h2>Two (Sponsor)</h2><p>2</p></div><div><h2>Three</h2><p>3</p></div><div><h2>Four</h2><p>4</p></div>`);
    expect((await copyOf(marked(), { html })).html).toContain("<div><h2>One</h2><p>1</p></div>");
  });

  it("leaves an email alone that would lose more than half its parts", async () => {
    expect(await run(marked(), stories([{ title: "A (Sponsor)" }, { title: "B (Sponsor)" }, { title: "Cee" }]))).toMatchObject({ outcome: "keep" });
  });

  it("leaves another kind of email from the sender alone", async () => {
    expect(await run(marked({ markers: ["The Weekly Example"] }), stories(four))).toEqual({ outcome: "leave", reason: "template" });
    expect(await run(marked({ markers: ["Hidden title"] }), stories(four))).toEqual({ outcome: "leave", reason: "template" });
  });
});

it("reads emails made to be slow in little time", async () => {
  const definition = once({ blocks: { kind: "links", pattern: `${HOST}/*/{id}/*/*/*` } });
  const bodies = [
    `<a href="https://${HOST}/${"aaaa/".repeat(390)}x">x</a>`.repeat(900),
    "<div>".repeat(150_000) + "</b>".repeat(150_000),
    "<div>".repeat(150_000) + card("a100") + "</div>".repeat(150_000),
    "<h2>a</h2>".repeat(150_000),
    `<p>${"a ".repeat(900_000)}`,
  ];
  for (const body of bodies) {
    const started = performance.now();
    for (const d of [definition, marked({ markers: ["Your weekly chairs"] })]) await run(d, { html: page(`Your weekly chairs${body}`), text: "a\n".repeat(4_000) });
    expect(performance.now() - started).toBeLessThan(5_000);
  }
}, 60_000);

it("says in fixed words what a definition does", () => {
  const rewriter = customRewriter("custom-1", once());
  expect(rewriter.removes).toBe(`Sifter removes each part that an earlier email of this kind showed you in the last 365 days. A part is what stands around one link to ${HOST}/items/{id}/*.`);
  expect(customRewriter("custom-1", marked()).removes).toBe('Sifter removes each part whose title ends with "(Sponsor)". A part is a heading and what follows it, up to the next heading.');
  expect(rewriter.templateOf(parseHtml(items(["a100"]).html))).toBe("custom");
});
