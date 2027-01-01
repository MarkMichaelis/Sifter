import type { RewriteParts } from "../../src/index.js";

/** An invented story. Every value here is made up; only the layout follows the sender's (decision 78). */
export interface Story {
  title: string;
  /** HTML after the title. */
  html?: string;
  /** The same as the text part says it, one paragraph an item. */
  text?: string[];
}

const LINK = "https://tracking.tldrnewsletter.com/CL0/invented";
const plain = (title: string) => title.replace(/<[^>]+>/g, "").replaceAll("&amp;", "&");

/** What a story's table cell holds. */
const cell = (s: Story) => `<td class="container"><div class="text-block"><span><a href="${LINK}"><span><strong>${s.title}</strong></span></a><br><br><span>${s.html ?? `About ${s.title}.`}</span></span></div></td>`;
export const story = (s: Story) => `<table align="center" width="100%"><tbody><tr>${cell(s)}</tr></tbody></table>\r\n`;

/** Breaks a line as the sender's text part does. */
function wrapped(line: string): string {
  return line.replace(/(.{20,60})\s/g, "$1\n");
}
export const textStory = (s: Story) => `${wrapped(` ${plain(s.title).toUpperCase()} [4]`)}\n\n${(s.text ?? [`About ${plain(s.title)}.`]).map((p) => `${wrapped(p)}\n\n`).join("")}`;

export const BANNER = `<table width="100%"><tbody>\r\n<tr id="together-with"><td align="center"><strong>Together With </strong><a href="${LINK}"><img src="https://images.example/a.png" alt="Sample Corp"></a></td></tr></tbody></table>`;
export const card = (label = "Sponsor") => `<table width="100%"><tbody><tr id="brand-of-the-week"><td class="container"><table><tbody><tr><td class="brand-of-the-week"><div>Sample Days</div> <div>Join us. <a href="${LINK}"><span>Register.</span></a></div>\r\n<div class="brand-of-the-week-label">${label}</div></td></tr></tbody></table></td></tr></tbody></table>`;

const heading = (name: string) => `<table><tbody><tr><td class="container"><div class="text-block"><div><h1><strong>${name}</strong></h1></div></div></td></tr></tbody></table>`;

/** One issue: the sponsor's story under the masthead, then two sections with a sponsor's card between them. */
export function issue(top: Story | undefined, first: Story[], second: Story[], options: { banner?: boolean; card?: string } = {}): RewriteParts {
  const banner = options.banner ?? true;
  return {
    html: `<!DOCTYPE html><html><head><title>TLDR</title><style>.a{color:red}</style></head><body><div style="display:none">A first look</div>
<table class="document"><tbody><tr><td>
<table><tbody><tr><td class="container"><div><span><a href="${LINK}"><span>Sign Up</span></a> |<a href="${LINK}"><span>Advertise</span></a><br></span></div></td></tr></tbody></table>
${banner ? BANNER : ""}
<table><tbody><tr><td><h1><strong>TLDR <span id="date">2027-01-01</span></strong></h1></td></tr></tbody></table>
<table><tbody><tr id="sponsy-copy">${top ? cell(top) : ""}</tr></tbody></table>
${heading("Big Things")}
<table><tbody><tr><td valign="top">${first.map(story).join("")}</td></tr></tbody></table>
${options.card === undefined ? "" : card(options.card)}
${heading("Quick Links")}
<table><tbody><tr><td valign="top">${second.map(story).join("")}</td></tr></tbody></table>
<table><tbody><tr><td><p>Want to advertise in TLDR?</p><div class="text-block">You may <a href="${LINK}"><strong>advertise with us</strong></a>.</div><br></td></tr></tbody></table>
</td></tr></tbody></table></body></html>`,
    text: `A first look\n\n Sign Up [1] |Advertise [2]\n\n\t\tTLDR\n\n${banner ? "\t\tTOGETHER WITH [Sample Corp] [4]\n\n" : ""}TLDR 2027-01-01\n\n${top ? textStory(top) : ""}🚀\n\nBIG THINGS\n\n${first.map(textStory).join("")}${
      options.card === undefined ? "" : `Sample Days\nJoin us. Register. [7]\n\n${options.card}\n\n`
    }⚡\n\nQUICK LINKS\n\n${second.map(textStory).join("")}Want to advertise in TLDR?\n\nYou may ADVERTISE WITH US [20].\n\nLinks:\n------\n[1] https://example.net/signup\n[4] https://example.net/sponsor\n`,
  };
}
