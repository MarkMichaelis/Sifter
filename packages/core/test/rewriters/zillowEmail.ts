import type { RewriteParts } from "../../src/index.js";

/** An invented home. Every value here is made up; only the layout follows the sender's (decision 78). */
export interface Home {
  id?: string;
  address: string;
}

export const homes = (...ids: number[]): Home[] => ids.map((id) => ({ id: String(id), address: `${id} Example Street, Sampletown, ZZ` }));

const track = (target: string) => `https://click.mail.zillow.com/f/a/invented~~/AAAA?target=${encodeURIComponent(target)}`;
export const listingLink = (id: string) => track(`https://www.zillow.com/attr/email/homedetails/${id}_zpid/?utm_source=email`);
const alertLink = (id: string) => track(`https://www.zillow.com/attr/email/property-notifications/zpid_target/${id}_zpid/X0-INVENTED_sse/?z&a=b`);
const searchLink = track("https://www.zillow.com/attr/email/homes/for_sale/");

const html = (address: string) => address.replaceAll("&", "&amp;");

/** One listing card as the HTML part holds it, with the spacer that follows it. */
export function card(home: Home, link = listingLink): string {
  const href = home.id === undefined ? track("https://www.zillow.com/b/sample-building/") : link(home.id);
  const outlook = home.id === undefined ? "" : `<!--[if gte mso 9]>\n<v:rect href="https://www.zillow.com/attr/email/homedetails/${home.id}_zpid/?z">\n<![endif]-->`;
  return `<table role="group" aria-label="property" tabindex="0" class="card">
<tr>
<th>
${outlook}
<a href="${html(href)}"><table role="presentation"><tr><td>For sale</td></tr></table></a>
<!--[if gte mso 9]>
</v:rect>
<![endif]-->
</th>
<th><a href="${html(href)}"><h5>$100,000</h5><p><b>3</b>&nbsp;bd<br />${home.address}</p></a></th>
</tr>
</table>
<div style="height: 24px">&nbsp;</div>
`;
}

const RULE = "------------------------------";

function textCard(home: Home, link = listingLink): string {
  const label = home.id === undefined ? "View this building" : "View this listing";
  return `For sale\n\n$100,000\n3 bd | 2 ba | 1,200 sqft\n${home.address}\n\nSample Realty\n\n${label} -\n${home.id === undefined ? track("https://www.zillow.com/b/sample-building/") : link(home.id)}\n`;
}

function page(template: string, body: string): string {
  return `<!DOCTYPE html>
<html><head><title>Zillow</title><style>a > b { color: #fff; }</style></head>
<body class="body">
<!--[if !mso]><! -->
<div style="display: none">Preview words&#847;&zwnj;</div>
<!--<![endif]-->
<!-- template_id: ${template} -->
<table role="presentation" width="100%"><tr><td>
${body}
<a href="${html(searchLink)}">See all results</a>
</td></tr></table>
<img src="https://click.mail.zillow.com/q/pixel" alt="">
</body>
</html>`;
}

/** The recommended-homes email: its first card follows the introduction with no rule between them. */
export function recommended(list: readonly Home[]): RewriteParts {
  const cards = list.map((h) => textCard(h));
  const text = cards.length > 1 ? [cards[0]!, `\n${cards[1]!}`, ...cards.slice(2).map((c) => `\n${RULE}\n\n${c}`)].join("") : cards.join("");
  return {
    html: page("home_recs_batch_vr", `<h2>${list.length} homes you might like</h2>\n${list.map((h) => card(h)).join("")}`),
    text: `A home for you\n\n${"=".repeat(60)}\nZillow (r) -\n${searchLink}\n${"=".repeat(60)}\n\n${list.length} homes you might like\nSimilar to others\n\n${text}\nFind more homes -\n${searchLink}\n\n${"=".repeat(60)}\n\nZillow, Inc.\n`,
  };
}

/** The saved-search alert: a main card, then recommended ones. */
export function alert(main: Home, others: readonly Home[]): RewriteParts {
  return {
    html: page("instant_saved_search_for_sale_email", `<h2>New listing</h2>\n${card(main, alertLink)}<h3>Our recommendations for you</h3>\n${others.map((h) => card(h, alertLink)).join("")}`),
    text: `New listing\n\n${"=".repeat(60)}\nZillow (r) -\n${searchLink}\n${"=".repeat(60)}\n\nNew listing for sale\nThis home matches your search\n${searchLink}\n\n${"-".repeat(60)}\n${textCard(main, alertLink)}\nExplore this home -\n${alertLink(main.id!)}\n\n${"-".repeat(60)}\nOur recommendations for you\n${RULE}\n\n${others.map((h) => `${textCard(h, alertLink)}\n${RULE}\n`).join("\n")}See latest search results -\n${searchLink}\n`,
  };
}
