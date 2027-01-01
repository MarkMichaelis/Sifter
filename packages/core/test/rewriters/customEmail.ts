import { RewriteDefinition, type CustomBlock, type RewriteParts, type RewriteState } from "../../src/index.js";

/** Invented emails in the shapes personal definitions meet (decision 78): every value here is made up. */
export const HOST = "www.shop.example";
export const item = (id: string) => `https://${HOST}/items/${id}/view?from=mail`;
export const tracked = (id: string) => `https://click.mail.example/go?u=9&amp;to=${encodeURIComponent(item(id))}`;

export const page = (body: string) => `<!DOCTYPE html><html><head><title>Hidden title</title></head><body>${body}</body></html>`;

/** A card: a picture and a title that lead to the same item, and its price. */
export const card = (id: string, link = item) => `<table class="card"><tr><td><a href="${link(id)}"><img src="https://images.example/${id}.png" alt=""></a></td></tr><tr><td><a href="${link(id)}">Chair ${id}</a><p>Price ${id}</p></td></tr></table>`;
export const textCard = (id: string) => `Chair ${id}\n${item(id)}\nPrice ${id}\n\n`;

export function items(ids: readonly string[], options: { link?: (id: string) => string; after?: string } = {}): RewriteParts {
  return {
    html: page(`<div>Your weekly chairs</div>${ids.map((id) => card(id, options.link)).join("\n")}<div>Our address. <a href="https://${HOST}/unsubscribe?u=1">Unsubscribe</a>${options.after ?? ""}</div>`),
    text: `Your weekly chairs\n\n${ids.map(textCard).join("")}Our address. Unsubscribe\n`,
  };
}

export interface Story {
  title: string;
  says?: string;
}
/** A newsletter whose stories are headings with paragraphs after them. */
export function stories(list: readonly Story[], options: { card?: boolean; footer?: string } = {}): RewriteParts {
  const html = list.map(({ title, says = `About ${title}.` }) => `<h2>${title}</h2><p>${says}</p>`).map((s) => (options.card ? `<div>${s}</div>` : s));
  const footer = options.footer ?? "Our address. Unsubscribe here.";
  return {
    html: page(`<div>The Daily Example</div><div>${html.join("\n")}</div><p>${footer}</p>`),
    text: `The Daily Example\n\n${list.map(({ title, says = `About ${title}.` }) => `** ${title}\n-----\n\n${says}\n\n`).join("")}${footer}\n`,
  };
}

export const once = (over: Partial<RewriteDefinition> = {}): RewriteDefinition =>
  RewriteDefinition.parse({ domain: "shop.example", markers: ["Your weekly chairs"], blocks: { kind: "links", pattern: `${HOST}/items/{id}/*` }, operation: { kind: "once", days: 365 }, ...over });
export const marked = (over: Partial<RewriteDefinition> = {}): RewriteDefinition =>
  RewriteDefinition.parse({ domain: "news.example", markers: ["The Daily Example"], blocks: { kind: "headings" }, operation: { kind: "marked", marker: "(Sponsor)" }, ...over });

export const seen = (...ids: string[]): RewriteState => ({ seen: async (asked) => new Set(asked.filter((i) => ids.includes(i))) });
export const titles = (blocks: readonly unknown[]) => (blocks as readonly CustomBlock[]).map((b) => b.title);
