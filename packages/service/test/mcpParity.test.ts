import { createMcpHandler } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { AiClient, Interpretation } from "@sifter/ai";
import { createApp, InMemoryChangeStore, InMemoryRuleStore, type CallerContext } from "@sifter/app";
import { FakeMailProvider } from "@sifter/gmail";
import { createSifterMcpServer, InMemoryConfirmations, READ_SCOPE, WRITE_SCOPE } from "@sifter/mcp";
import { readCommand } from "../src/commandIntake.js";
import { respondToCommand } from "../src/emailAdapter.js";

const ACCOUNT = "user@example.com";
const caller = (channel: CallerContext["channel"]): CallerContext => ({ account: ACCOUNT, ownerAddresses: [ACCOUNT], channel });

function mailbox(answers: Interpretation[]) {
  const mail = new FakeMailProvider(ACCOUNT);
  const newsletter = mail.addMessage({
    threadId: "t1",
    headers: { From: "Acme Billing <billing@acme.example>", To: ACCOUNT, Subject: "Your March invoice", "Message-ID": "<news-1@acme.example>" },
    text: "Your invoice is attached.",
  });
  const changes = new InMemoryChangeStore();
  const app = createApp({ mail, changes, rules: new InMemoryRuleStore() });
  const requests: unknown[] = [];
  const ai: AiClient = { interpret: async (request) => (requests.push(request), answers.shift()!) };
  return { mail, newsletter, app, ai, requests };
}

/** Sends the words as a reply to the newsletter, then "yes" to the preview. */
async function byEmail(words: string, answers: Interpretation[]) {
  const box = mailbox(answers);
  const owner = { addresses: [ACCOUNT] };
  const send = async (text: string, inReplyTo: string) => {
    const id = box.mail.addMessage({ threadId: "t1", labelIds: ["SENT"], headers: { From: ACCOUNT, To: "user+sift@example.com", Subject: "Re: Your March invoice", "Message-ID": `<${inReplyTo.length}@mail.example.com>`, "In-Reply-To": inReplyTo }, text });
    const read = await readCommand(box.mail, owner, id);
    if (read.kind !== "command") throw new Error("not a command");
    const outcome = await respondToCommand({ mail: box.mail, ai: box.ai, app: box.app, owner }, caller("email"), read.command);
    if (!("sentId" in outcome)) throw new Error(`nothing was sent (${outcome.kind})`);
    return { id, sentId: outcome.sentId };
  };
  const { id: changeId, sentId: previewId } = await send(words, "<news-1@acme.example>");
  const preview = await box.app.getChange(caller("email"), changeId);
  const { headers } = await box.mail.getMessage(previewId, { headers: ["Message-ID"] });
  await send("yes", headers[0]!.value);
  return { preview, filters: [...box.mail.filters.values()], requests: box.requests };
}

async function byMcp(words: string, answers: Interpretation[]) {
  const box = mailbox(answers);
  const confirmations = new InMemoryConfirmations();
  const server = createMcpHandler(() =>
    createSifterMcpServer({ app: box.app, ai: box.ai, ctx: caller("mcp"), confirmations, confirmationUrl: ({ id }) => `https://sifter.example.com/confirm/${id}`, exclusive: (work) => work(), onError: () => {} }, "1"),
  );
  const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { url: {} } }, versionNegotiation: { mode: "auto" } });
  client.setRequestHandler("elicitation/create", async (request) => (confirmations.confirm(ACCOUNT, (request.params as { url: string }).url.split("/").at(-1)!), { action: "accept" }));
  const authInfo = { token: "t", clientId: "c", scopes: [READ_SCOPE, WRITE_SCOPE] };
  await client.connect(new StreamableHTTPClientTransport(new URL("https://sifter.example.com/mcp"), { fetch: (url, init) => server.fetch(new Request(url, init), { authInfo }) }));
  const previewed = await client.callTool({ name: "preview_command", arguments: { text: words, messageId: box.newsletter } });
  const { changeId } = (previewed.structuredContent as { change: { changeId: string } }).change;
  const preview = await box.app.getChange(caller("mcp"), changeId);
  await client.callTool({ name: "apply_change", arguments: { changeId } });
  return { preview, filters: [...box.mail.filters.values()], requests: box.requests };
}

/** What a change would do, without who asked and when. */
const planOf = (change: Awaited<ReturnType<typeof byEmail>>["preview"]) => {
  const { rule, kind, match, enforcement, processInbox, preview, missesRepliedTo, movedFromSubject, droppedTo, unusedWords } = change as unknown as Record<string, unknown> & { rule: object };
  return { rule, kind, match, enforcement, processInbox, preview, missesRepliedTo, movedFromSubject, droppedTo, unusedWords };
};

describe("one command, by email and through MCP", () => {
  const rule = (criteria: object, actions: object): Interpretation => ({ intent: "create", rule: { name: "Acme", criteria, actions } }) as Interpretation;
  it.each([
    ["a sender", "Label these Receipts and skip the inbox", rule({ from: ["billing@acme.example"] }, { addLabels: ["Receipts"], skipInbox: true })],
    ["new mail only", "Star these, but don't process the inbox", rule({ from: ["billing@acme.example"] }, { star: true })],
    ["guessed subject words", "Trash the ones about shipping", rule({ from: ["billing@acme.example"], subjectWords: "shipping" }, { trash: true })],
    ["quoted words the rule leaves out", 'Archive "weekly digest" from this sender', rule({ from: ["@acme.example"] }, { skipInbox: true })],
  ])("gives the same preview and the same filters: %s", async (_name, words, answer) => {
    const [email, mcp] = [await byEmail(words, [answer]), await byMcp(words, [answer])];
    expect(mcp.requests).toEqual(email.requests);
    expect(mcp.preview).toBeDefined();
    expect(planOf(mcp.preview)).toEqual(planOf(email.preview));
    expect(email.filters).toHaveLength(1);
    expect(mcp.filters).toEqual(email.filters);
  });
});
