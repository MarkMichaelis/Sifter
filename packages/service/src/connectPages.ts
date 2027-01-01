import { createHash } from "node:crypto";

const STYLE = `body{margin:0;background:#f6f7f9;color:#1c2330;font:17px/1.55 system-ui,sans-serif}
main{max-width:40rem;margin:0 auto;padding:3rem 1.25rem}
h1{font-size:1.7rem;line-height:1.25}h2{font-size:1.15rem;margin-top:2rem}
a{color:#1a56c4}button{font:inherit;font-weight:600;color:#fff;background:#1a56c4;border:0;border-radius:.5rem;padding:.7rem 1.2rem;cursor:pointer}
button:focus-visible,a:focus-visible{outline:3px solid #f0a500;outline-offset:2px}
nav{margin-top:3rem;border-top:1px solid #d5dae2;padding-top:1rem;font-size:.95rem}nav a{margin-right:1rem}
@media(prefers-color-scheme:dark){body{background:#14181f;color:#e6e9ef}a{color:#8ab4ff}button{background:#2f6fe0}nav{border-color:#39414e}}`;

/** The pages run no script and load nothing; a form may only lead here and on to Google's sign-in. */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; form-action 'self' https://accounts.google.com; base-uri 'none'; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  // Not "no-referrer": the browser would then hide where a form was sent from, which is checked.
  "referrer-policy": "same-origin",
  "strict-transport-security": "max-age=31536000",
  "cache-control": "no-store",
};

/** Where a person ends Sifter's access at Google. */
const PERMISSIONS = `<a href="https://myaccount.google.com/permissions">your Google account's permissions page</a>`;

const NAV = `<a href="/">About Sifter</a><a href="/connect">Connect</a><a href="/disconnect">Disconnect</a><a href="/privacy">Privacy</a>`;

/** A page. `body` is HTML written here; any text from outside goes through `escapeHtml` first. */
export function page(title: string, body: string, nav: string = NAV): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Sifter</title><style>${STYLE}</style></head>
<body><main><h1>${title}</h1>${body}
<nav>${nav}</nav></main></body></html>`;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export const home = page(
  "Sifter",
  `<p>Sifter manages your Gmail filters from plain-English emails. Reply to a newsletter with "skip the inbox for these", addressed to your own address with <b>+sift</b> added, and Sifter shows you what the rule would match, then makes the filter when you say yes.</p>
<p>Sifter works only on a mailbox whose owner, or whose Google Workspace administrator, connected it.</p>
<p><a href="/connect">Connect your mailbox</a></p>`,
);

export const connect = page(
  "Connect your mailbox",
  `<p>You sign in with Google and allow Sifter to:</p>
<ul><li>read your mail, label it, archive it and move it to Trash, and send you its answers;</li>
<li>make and delete Gmail filters and labels;</li>
<li>keep your rules in a Google Sheet that it makes in your Drive. It can't see your other files.</li></ul>
<p>Leave every box ticked on Google's page, or Sifter can't work. Google may first say that it hasn't verified this app. To go on, choose <b>Advanced</b>.</p>
<form method="post" action="/connect"><button>Sign in with Google</button></form>
<p>Sifter never deletes mail permanently. The <a href="/privacy">privacy page</a> says what it does with your mail.</p>`,
);

export const disconnect = page(
  "Disconnect your mailbox",
  `<p>Sign in once more, so that Sifter knows the mailbox is yours. It then deletes your stored sign-in, stops reading your mail, also if your Google Workspace administrator connected it, and ends its access to your Google account.</p>
<p>Filters that Sifter made stay in Gmail, as does its Sheet in your Drive. You can delete both yourself.</p>
<form method="post" action="/disconnect"><button>Sign in and disconnect</button></form>`,
);

export const privacy = page(
  "Privacy",
  `<h2>What Sifter reads</h2>
<p>Sifter reads new mail in a connected mailbox to find the commands you send it, to apply the rules you approved, and, if you turned it on, to send verification codes to your phone. To preview a rule, it searches your mail for messages the rule would match.</p>
<h2>What it uses that for</h2>
<p>Only to run your own commands and rules. Your mail is never sold, never used for advertising and never used to train AI models. Nobody reads it, unless you ask for help with a problem and agree to it, or the law requires it.</p>
<p>Sifter's use of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
<h2>Who else handles it</h2>
<ul><li>Google Cloud runs Sifter. To understand a command, Sifter sends what you wrote and some headers of the email you replied to (such as its sender and subject) to an AI model on Google Cloud's Vertex AI. It takes the quoted email out of your reply first.</li>
<li>Pushover delivers phone notifications, only for a mailbox that has them set up.</li>
<li>A rule you approve may forward mail to an address you named.</li>
<li>An app you allow to use Sifter, such as an AI assistant, sees your rules and the headers and short snippets of mail they match. It can change nothing until you confirm it on Sifter's page.</li></ul>
<h2>What it keeps</h2>
<ul><li>Your sign-in, encrypted, until you disconnect. Sifter never sees your Google password.</li>
<li>Your rules, a log of changes and the status of recent emails (sender and subject), in a Google Sheet in your own Drive.</li>
<li>Previews waiting for your answer, which are deleted about 30 days after they expire, and applied changes, so that you can undo them.</li>
<li>Technical logs, which name your address and message IDs but hold no mail content.</li></ul>
<h2>How to stop</h2>
<p><a href="/disconnect">Disconnect your mailbox</a> at any time, or remove Sifter on ${PERMISSIONS}. Sifter deletes your stored sign-in when you disconnect, or when Google next refuses it. It remembers your address as disconnected, so that it stays away. To have the remaining records deleted too, ask the person who runs this Sifter for you.</p>`,
);

export function connected(address: string, watching: boolean): string {
  return page(
    "Your mailbox is connected",
    `<p>Sifter now works on <b>${escapeHtml(address)}</b>. ${watching ? "It is ready in about a minute." : "It starts within a day."}</p>
<p>To try it, reply to a newsletter, change the address to your own with <b>+sift</b> before the @, and write what should happen to mail like it.</p>`,
  );
}

export function disconnected(address: string, revoked: boolean): string {
  const access = revoked ? "Its access to your Google account has ended." : `Sifter couldn't end its access at Google. Remove Sifter on ${PERMISSIONS}.`;
  return page(
    "Your mailbox is disconnected",
    `<p>Sifter no longer works on <b>${escapeHtml(address)}</b>, and keeps no sign-in for it. ${access}</p>`,
  );
}

/** Why a sign-in didn't finish, each with what to do. */
export const PROBLEMS = {
  expired: page("That sign-in expired", `<p>It took longer than 10 minutes, or it was started in another browser. <a href="/connect">Start again</a>.</p>`),
  declined: page("Nothing was changed", `<p>You didn't allow access at Google. <a href="/connect">Start again</a> if that was a mistake.</p>`),
  notAllowed: page("Sifter isn't open to this account", `<p>Only people its operator invited can connect a mailbox. Ask them to add your address. Sifter kept nothing. If it is still listed on ${PERMISSIONS}, you can remove it there.</p>`),
  incomplete: page("Sifter needs every permission", `<p>At least one box on Google's page wasn't ticked, so Sifter kept nothing. <a href="/connect">Start again</a> and leave all of them ticked. If you'd rather not, remove Sifter on ${PERMISSIONS}.</p>`),
  failed: page("That didn't work", `<p>Google's answer couldn't be used. Try again in a few minutes.</p>`),
  notFound: page("Page not found", `<p>There is nothing at this address.</p>`),
  wrongOrigin: page("That didn't work", `<p>Open the page again and use its button.</p>`),
} as const;
