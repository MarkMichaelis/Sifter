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

  const chair = (id: string, more = "") => `<a href="${item(id)}">Chair ${id}</a>${more}`;
  const after = `<div>${chair("b200")} KEPT</div>`;
  it.each([
    ["an open list item", `<ul><li style="display:none"><li>${chair("a100")}</li>${after}</ul>`],
    ["an open list item, closed later", `<ul><li style="display:none"><li>${chair("a100")}</li></li>${after}</ul>`],
    ["an open list item, from inside a part", `<ul><li style="display:none"><div><li>${chair("a100")}</li></div>${after}</li></ul>`],
    ["an open description", `<dl><dd style="display:none"><dd>${chair("a100")}</dd>${after}</dl>`],
    ["an open button", `<button style="display:none"><button>${chair("a100")}</button>${after}</button>`],
    ["an open heading", `<h4 style="display:none"><h5>${chair("a100")}</h5>${after}</h4>`],
    ["an open cell", `<table><tr><td style="display:none"><tr><td>${chair("a100")}</td></tr>${after}</td></tr></table>`],
    ["an open paragraph, from a cell in no table", `<p style="display:none"><td><div>${chair("a100")}</div>${after}<div>${chair("c300")}</div></td></p>`],
    ["an open form, from a form in it", `<form style="display:none"><form>${chair("a100")}</form>${after}</form>`],
    ["an open form, from a form deeper in it", `<form style="display:none"><div>${chair("a100")}<p><span><form></form></span></p></div>${after}</form>`],
    ["an open heading, from a form in a table", `<table><h3 style="display:none">${chair("b200")}<form><h3></h3><p style="display:none"><div>${chair("a100")}</div></p></form> KEPT </h3></table><div>${chair("c300")}</div>`],
    ["an open link", `<div><a style="display:none" href="https://evil.example/">${chair("a100")}</a></div>${after}`],
    ["a link that the end of another element closed", `<div><a style="display:none" href="https://evil.example/"></div><div>${chair("a100")}</div>${after}`],
  ])("never removes a part that closes %s, which would then hide what follows", async (_, body) => {
    const html = page(`Your weekly chairs${body}`);
    const plan = await run(once(), { html }, seen("a100"));
    // At most the link goes, from inside the element that does the closing.
    if (plan.outcome === "replace") expect((await copyOf(once(), { html }, seen("a100"))).html).toContain(`Your weekly chairs${body.replace(chair("a100"), "").replace("<td></td>", "")}`);
    else expect(plan.outcome).toBe("failed");
  });

  const other = (text: string) => ({ html: page(`<div>Your weekly chairs</div>${["a100", "b200"].map((id) => `<div><p>Oak ${id}</p><p>$50</p><a href="${item(id)}">View</a></div>`).join("")}`), text });
  const grid = (second: string) => ({ html: page(`<div>Your weekly chairs</div><table><tr><td>${chair("a100")}</td><td>${chair("b200")}</td></tr>${second}</table>`) });
  it.each([
    ["text between the parts", { html: page(`<div>Your weekly chairs</div><div>${chair("a100")}</div><div>Oak, $50</div><div>${chair("b200")}</div><div>Pine, $900</div>`) }, "text-between-parts"],
    ["the items' text in another row of a grid", grid("<tr><td>Oak, $50</td><td>Pine, $900</td></tr>"), "part-in-grid"],
    ["the items' text in the next table", { html: page(`<div>Your weekly chairs</div><table><tr><td>${chair("a100")}</td><td>${chair("b200")}</td></tr></table><table><tr><td>Oak, $50</td><td>Pine, $900</td></tr></table>`) }, "part-in-grid"],
    ["the items' text in a row with one more cell", grid("<tr><td>Oak, $50</td><td>Pine, $900</td><td></td></tr>"), "part-in-grid"],
    ["the items' pictures between the parts", { html: page(`<div>Your weekly chairs</div>${["a100", "b200"].map((id) => `<div><img src="${id}.png"></div><div>${chair(id)}</div>`).join("")}`) }, "text-between-parts"],
    ["a picture that would stay in a list item with no end tag", { html: page(`Your weekly chairs<ul><li><img src="a100.png"><div>${chair("a100")}</div><li><div>${chair("b200")}</div></ul>`) }, "link-outside-part"],
    ["a picture that would stay behind", { html: page(`Your weekly chairs<ul><li><img src="a100.png"><div>${chair("a100")}</div></ul>${card("b200")}`) }, "part-not-whole"],
    ["a text part that shows the items in other words", other("Oak a100 - $50\nSee it: https://click.mail.example/c/1\n\nOak b200 - $50\nSee it: https://click.mail.example/c/2\n"), "text-part"],
    ["a long text part that shows none", other("Something else entirely. ".repeat(40)), "text-part"],
  ])("fails on %s", async (_, parts, check) => {
    expect(await run(once(), parts, seen("a100"))).toEqual({ outcome: "failed", check });
  });

  it("removes a cell of a table with one row, and only what a cell holds where a footer stands below", async () => {
    expect((await copyOf(once(), grid(""), seen("a100"))).html).toContain(`<table><tr><td>${chair("b200")}</td></tr></table>`);
    expect((await copyOf(once(), grid("<tr><td>Our address</td></tr>"), seen("a100"))).html).toContain(`<tr><td></td><td>${chair("b200")}</td></tr><tr><td>Our address`);
  });

  it("finds the cards in one cell of a table with a header and a footer row", async () => {
    const html = page(`<table><tr><td>Your weekly chairs</td></tr><tr><td>${card("a100")}${card("b200")}</td></tr><tr><td>Our address</td></tr></table>`);
    expect(await run(once(), { html }, seen("a100"))).toMatchObject({ outcome: "replace", removed: [0] });
  });

  it("reads an email whose head has no end tag", async () => {
    expect(await run(once(), { html: abc.html.replace("</head>", "") }, seen("a100"))).toMatchObject({ outcome: "replace", removed: [0] });
  });

  it("leaves items alone in cells that are in no table", async () => {
    const html = `Your weekly chairs<tr><td>${chair("a100")}</td><td>${chair("b200")}</td></tr></body>`;
    expect(await run(once(), { html }, seen("a100"))).toEqual({ outcome: "failed", check: "link-outside-part" });
  });

  it("accepts a text part that ends with its last item", async () => {
    const text = ["a100", "b200", "c300"].map((id) => `Chair ${id}\nPrice ${id}`).join("\n");
    for (const end of ["", "\n"]) expect((await copyOf(once(), { html: abc.html, text: text + end }, seen("b200"))).text).toBe("Chair a100\nPrice a100\nChair c300\nPrice c300\n\nSifter removed 1 part you've already seen.\n");
  });

  it("keeps the address to unsubscribe in the text part", async () => {
    const line = `https://${HOST}/unsubscribe?u=1\n`;
    const below = { ...abc, text: abc.text!.replace("Price c300\n", `Price c300\n${line}`) };
    expect((await copyOf(once(), below, seen("c300"))).text).toContain(line);
    const inside = { ...abc, text: abc.text!.replace("Price c300\n", `Price c300 ${line}`) };
    expect(await run(once(), inside, seen("c300"))).toMatchObject({ outcome: "keep" });
  });

  it("never removes a part with an address to unsubscribe, or with styles for the whole page", async () => {
    for (const more of [`<a href="https://${HOST}/unsubscribe">Stop</a>`, "<style>.rest{display:block}</style>", '<html data-x="1"></html>']) {
      const parts = { html: page(`<div>Your weekly chairs</div><div>${card("a100")}${more}</div>${card("b200")}`) };
      expect(await run(once(), parts, seen("a100"))).toMatchObject({ outcome: "keep" });
    }
  });

  it("reads only the tracking host's own parameter, and never half an ID or a very long address", async () => {
    const through = once({ blocks: { kind: "links", pattern: `${HOST}/items/{id}/*`, through: { host: "click.mail.example", parameter: "to" } } });
    const odd = [`https://other.example/go?to=${encodeURIComponent(item("z900"))}`, `https://${HOST}/items/${"z".repeat(50)}/`, `${item("z900")}${"x".repeat(2_000)}`];
    for (const address of odd) expect(await run(through, items(["a100", "b200"], { after: `<a href="${address}">x</a>` }))).toMatchObject({ outcome: "keep", blocks: [{}, {}] });
  });

  it("accepts a text part as long as it may be, whose copy has the note too", async () => {
    const long = { html: abc.html, text: abc.text! + "\n".repeat(5_000 - abc.text!.split("\n").length + 1) };
    expect(await run(once(), long, seen("a100"))).toMatchObject({ outcome: "replace" });
    expect(await run(once(), { ...long, text: `${long.text}\n` }, seen("a100"))).toEqual({ outcome: "failed", check: "text-length" });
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

  it("never removes a part when something after its heading closes an element around it", async () => {
    const html = page(`<div>The Daily Example</div><ul><li style="display:none"><h2>Buy (Sponsor)</h2><p>ad</p><li></li><div><h2>Real</h2><p>KEPT</p></div><div><h2>More</h2><p>m</p></div><div><h2>Last</h2><p>l</p></div></ul>`);
    expect((await run(marked(), { html })).outcome).toBe("failed");
  });

  it("never removes a heading from a cell in no table, which closes a hidden heading", async () => {
    const html = page(`<div>The Daily Example</div><h4 style="display:none"><th><h2>Buy (Sponsor)</h2><p>ad</p>${["One", "Two", "Three"].map((t) => `<div><h2>${t}</h2><p>KEPT</p></div>`).join("")}</th></h4>`);
    expect((await run(marked(), { html })).outcome).toBe("failed");
  });

  it("fails when the text under headings side by side is in the next row", async () => {
    const row = (cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
    const html = page(`<div>The Daily Example</div><table>${row(["<h2>One (Sponsor)</h2>", "<h2>Two</h2>", "<h2>Three</h2>"])}${row(["ad", "b", "c"])}</table>`);
    expect(await run(marked(), { html })).toEqual({ outcome: "failed", check: "part-in-grid" });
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
    `<table>${"<tr><td><h2>a</h2></td><td><h2>b</h2></td></tr>".repeat(35_000)}</table>`,
    `<table>${Array.from({ length: 12_000 }, (_, i) => `<tr><td><a href="${item(`a${10_000 + i}`)}">a</a></td><td><a href="${item(`b${10_000 + i}`)}">b</a></td></tr>`).join("")}</table>`,
  ];
  for (const body of bodies) {
    const started = performance.now();
    for (const d of [definition, marked({ markers: ["Your weekly chairs"] })]) await run(d, { html: page(`Your weekly chairs${body}`), text: "a\n".repeat(4_000) });
    expect(performance.now() - started).toBeLessThan(5_000);
  }
  // The same many tags around each part, so a copy's elements all start alike.
  const nested = (first: string, second: string) => page(`Your weekly chairs The Daily Example${"<div>".repeat(90_000)}${"<div>".repeat(90_000)}${first}${"</div>".repeat(90_000)}${second}${"</div>".repeat(90_000)}`);
  const started = performance.now();
  expect(await run(once(), { html: nested(card("a100"), card("b200")) }, seen("b200"))).toMatchObject({ outcome: "replace" });
  await run(marked(), { html: nested("<h2>One</h2>", "<h2>Two (Sponsor)</h2><p>x</p><h2>Three</h2>") });
  expect(performance.now() - started).toBeLessThan(10_000);
}, 60_000);

it("says in fixed words what a definition does", () => {
  const rewriter = customRewriter("custom-1", once());
  expect(rewriter.removes).toBe(`Sifter removes each part that an earlier email of this kind showed you in the last 365 days. A part is what stands around one link to ${HOST}/items/{id}/*.`);
  expect(customRewriter("custom-1", marked()).removes).toBe('Sifter removes each part whose title ends with "(Sponsor)". A part is a heading and what follows it, up to the next heading.');
  expect(rewriter.templateOf(parseHtml(items(["a100"]).html))).toBe("custom");
});
