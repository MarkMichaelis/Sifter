import { READ_SCOPE, WRITE_SCOPE } from "@sifter/mcp";
import { escapeHtml, page as plainPage, PAGE_HEADERS } from "./connectPages.js";

export interface PageAnswer {
  status: number;
  html: string;
  headers?: Record<string, string>;
}

const CSP = PAGE_HEADERS["content-security-policy"]!;
/** The browser applies `form-action` to where a form's answer redirects too, and that is the app's own address here, so this page sets none. All its text is escaped. */
export const CONSENT_HEADERS = { ...PAGE_HEADERS, "content-security-policy": CSP.replace(/ form-action [^;]*;/, "") };
/** The preview has the email's layout, whose styles are on its elements. Still no script, image or other site. */
export const PREVIEW_HEADERS = { ...PAGE_HEADERS, "content-security-policy": CSP.replace(/style-src [^;]*;/, "style-src 'unsafe-inline';") };

/** The pages of one MCP service. `about` is the address of the sign-in service's pages. */
export class McpPages {
  constructor(private readonly about: string) {}

  page(title: string, body: string): string {
    return plainPage(title, body, `<a href="/access">Connected apps</a><a href="${this.about}/">About Sifter</a><a href="${this.about}/privacy">Privacy</a>`);
  }

  home(mcpUrl: string): string {
    return this.page(
      "Sifter for AI apps",
      `<p>Add this address to an app that speaks the Model Context Protocol (MCP), such as Claude, to manage your Gmail filters from it:</p>
<p><b>${escapeHtml(mcpUrl)}</b></p>
<p>The app can list your rules and preview changes. Sifter changes nothing until you confirm it on a page here.</p>`,
    );
  }

  consent(request: { client: { id: string; name: string }; redirectUri: string; loopback: boolean; scopes: readonly string[]; account: string; fields: Record<string, string>; switchUrl: string }): string {
    const { client, account } = request;
    const hidden = Object.entries(request.fields)
      .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
      .join("");
    return this.page(
      `Let ${escapeHtml(client.name)} use Sifter?`,
      `<p>An app that calls itself <b>${escapeHtml(client.name)}</b>, from <b>${escapeHtml(new URL(client.id).hostname)}</b>, asks to use Sifter for <b>${escapeHtml(account)}</b>. ${this.switchLink(request.switchUrl)}</p>
<p>Your answer goes to <b>${escapeHtml(new URL(request.redirectUri).host)}</b>.${request.loopback ? " That is a program on the computer you use now. <b>Go on only if you just started this from an app on this computer.</b>" : ""}</p>
<h2>It will be able to</h2>
<ul>${request.scopes.includes(READ_SCOPE) ? "<li>see your rules, groups and Sifter's log of changes;</li><li>search your mail through previews, which show senders, subjects and short snippets;</li>" : ""}
${request.scopes.includes(WRITE_SCOPE) ? "<li>prepare changes, and apply or undo one after you confirm it on a page here.</li>" : "<li>nothing else: it can't change a rule.</li>"}</ul>
<form method="post" action="/authorize">${hidden}<button name="answer" value="allow">Allow</button> <button name="answer" value="deny">Don't allow</button></form>
<p>You can end this at any time under <a href="/access">Connected apps</a>.</p>`,
    );
  }

  access(account: string, switchUrl: string): string {
    return this.page(
      "Connected apps",
      `<p>Apps that you allowed can use Sifter for <b>${escapeHtml(account)}</b>. ${this.switchLink(switchUrl)}</p>
<p>This ends the access of all of them at once. An app you still want then asks you again.</p>
<form method="post" action="/access"><button>End all access</button></form>`,
    );
  }

  accessEnded(account: string): string {
    return this.page("Access ended", `<p>No app can use Sifter for <b>${escapeHtml(account)}</b> now, until you allow one again.</p>`);
  }

  /** `preview` is HTML whose values are escaped already. */
  confirm(title: string, preview: string, account: string, id: string): string {
    return this.page(
      title,
      `<p>An app asks Sifter to do this for <b>${escapeHtml(account)}</b>. Nothing happens until you confirm.</p>
${preview}
<form method="post" action="/confirm/${id}"><button>Confirm</button></form>
<p>To leave everything as it is, close this page.</p>`,
    );
  }

  confirmed(): string {
    return this.page("Confirmed", `<p>Go back to the app, which finishes the change now. If it says it still waits, ask it to go on.</p>`);
  }

  nothingToConfirm(account: string, switchUrl: string): string {
    return this.page(
      "Nothing to confirm",
      `<p>Sifter has nothing with this address to confirm for <b>${escapeHtml(account)}</b>. It may be done already, its hour may be over, or it is for another account. ${this.switchLink(switchUrl)}</p>
<p>Otherwise ask the app to try again.</p>`,
    );
  }

  changedSince(): string {
    return this.page("That has changed", `<p>The change isn't the one you were asked about any more, so Sifter did nothing. Ask the app to show you the change again.</p>`);
  }

  notManaged(account: string, switchUrl: string): string {
    return this.page(
      "Sifter doesn't manage this mailbox",
      `<p>You signed in as <b>${escapeHtml(account)}</b>, and Sifter doesn't work on that mailbox. ${this.switchLink(switchUrl)} To use this one, <a href="${this.about}/connect">connect it</a> first.</p>`,
    );
  }

  problem(title: string, text: string): string {
    return this.page(title, `<p>${escapeHtml(text)}</p>`);
  }

  private switchLink(url: string): string {
    return `<a href="${escapeHtml(url)}">Use another account</a>.`;
  }
}
