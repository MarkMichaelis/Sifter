import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeMailProvider, GmailApiError } from "@sifter/gmail";
import { createCommandHandler, isCommandAddress, readCommand, wordsForAddress, type Command, type OwnerConfig } from "../src/commandIntake.js";

// Edge cases of reading a command that mutation testing found no test for.

const OWNER: OwnerConfig = { addresses: ["user@example.com"] };

afterEach(() => vi.restoreAllMocks());

/** A message, and a command that replies to it. */
function reply(over: { original?: Record<string, string>; originalText?: string; originalHtml?: string; originalLabels?: string[]; command?: Record<string, string>; text?: string } = {}) {
  const mail = new FakeMailProvider("user@example.com");
  const original = mail.addMessage({
    threadId: "t1",
    ...(over.originalLabels ? { labelIds: over.originalLabels } : {}),
    headers: { From: "news@acme.example", To: "user@example.com", Subject: "Sale", "Message-ID": "<o1@acme.example>", ...over.original },
    text: over.originalText ?? "Big sale!",
    ...(over.originalHtml !== undefined ? { html: over.originalHtml } : {}),
  });
  const command = mail.addMessage({
    threadId: "t1",
    labelIds: ["SENT"],
    headers: { From: "user@example.com", To: "user+sift@example.com", Subject: "Re: Sale", "Message-ID": "<c1@x>", "In-Reply-To": "<o1@acme.example>", ...over.command },
    text: over.text ?? "Archive these.\nConfirm.\n\nOn Mon, 1 Dec 2026 at 09:00, Acme <news@acme.example> wrote:\n> Big sale!\n",
  });
  return { mail, original, command };
}

async function read(mail: FakeMailProvider, id: string): Promise<Command> {
  const result = await readCommand(mail, OWNER, id);
  if (result.kind !== "command") throw new Error(`ignored: ${result.reason}`);
  return result.command;
}

/** Makes reading one message's body fail. */
function failBody(mail: FakeMailProvider, id: string, error: Error) {
  const real = mail.getMessage.bind(mail);
  mail.getMessage = async (messageId, options) => {
    if (messageId === id && options?.body) throw error;
    return real(messageId, options);
  };
}

const gone = () => new GmailApiError(404, "messages.get", "Not found");
const down = () => new GmailApiError(500, "messages.get", "Backend error");

describe("isCommandAddress", () => {
  it("accepts surrounding spaces, and refuses text that is no address or has an empty part", () => {
    expect(isCommandAddress(" user+sift@example.com ", OWNER)).toBe(true);
    for (const text of ["user+sift", "+sift@example.com", "@example.com", "sift", ""]) expect(isCommandAddress(text, OWNER)).toBe(false);
  });
});

describe("a Gmail failure while reading a command", () => {
  it("is passed on, so the command is tried again, not dropped as gone", async () => {
    const { mail, command } = reply();
    const real = mail.getMessage.bind(mail);
    mail.getMessage = async () => {
      throw down();
    };
    await expect(readCommand(mail, OWNER, command)).rejects.toThrow("Backend error");
    mail.getMessage = real;
    failBody(mail, command, down());
    await expect(readCommand(mail, OWNER, command)).rejects.toThrow("Backend error");
  });

  it("counts a command deleted between the two reads as gone", async () => {
    const { mail, command } = reply();
    failBody(mail, command, gone());
    expect(await readCommand(mail, OWNER, command)).toEqual({ kind: "ignored", reason: "gone" });
  });

  it("is passed on when the original can't be checked for a confirm", async () => {
    const { mail, original, command } = reply();
    failBody(mail, original, down());
    await expect(readCommand(mail, OWNER, command)).rejects.toThrow("Backend error");
  });
});

describe("a command with parts missing", () => {
  it("has no Message-ID, references or subject of its own", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const id = mail.addMessage({ labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com" }, text: "Help" });
    const command = await read(mail, id);
    expect(command).toMatchObject({ subject: "", references: [], text: "Help" });
    expect(command).not.toHaveProperty("rfcMessageId");
    expect(command).not.toHaveProperty("repliedToMissing");
  });

  it("is a reply to an unknown message by its subject or by its headers alone", async () => {
    const mail = new FakeMailProvider("user@example.com");
    const add = (headers: Record<string, string>) => mail.addMessage({ labelIds: ["SENT"], headers: { From: "user@example.com", To: "user+sift@example.com", ...headers }, text: "Archive these." });
    expect((await read(mail, add({ Subject: "Re: Sale" }))).repliedToMissing).toBe(true);
    expect((await read(mail, add({ Subject: "Sale", "In-Reply-To": "<none@x>" }))).repliedToMissing).toBe(true);
    expect((await read(mail, add({ Subject: "Sale" }))).repliedToMissing).toBeUndefined();
  });
});

describe("the message replied to", () => {
  const sifter = { "X-Sifter-Command": "m1", "X-Sifter-Change": "c1", "X-Sifter-Preview": "3", "X-Sifter-Asked": "m0", "X-Sifter-Import": "first-run" };

  it("gives the change, preview, question and import only of Sifter's own reply", async () => {
    const own = reply({ original: { ...sifter, From: "user@example.com" }, originalLabels: ["SENT"] });
    expect((await read(own.mail, own.command)).repliedTo).toMatchObject({
      isSifterReply: true,
      sifterCommandId: "m1",
      sifterChangeId: "c1",
      sifterPreviewVersion: 3,
      sifterAskedId: "m0",
      sifterImportId: "first-run",
    });
    const forged = reply({ original: sifter });
    const { headers, ...rest } = (await read(forged.mail, forged.command)).repliedTo!;
    expect(rest).toEqual({ messageId: forged.original, isSifterReply: false });
    expect(headers.map((h) => h.name).filter((n) => n.startsWith("X-Sifter"))).toEqual([]);
  });

  it.each(["0", "03", "-1", "1.5", "3x", "x3", "1234567890"])("ignores the preview number %j", async (value) => {
    const { mail, command } = reply({ original: { ...sifter, "X-Sifter-Preview": value, From: "user@example.com" }, originalLabels: ["SENT"] });
    expect((await read(mail, command)).repliedTo).not.toHaveProperty("sifterPreviewVersion");
  });

  it.each(["a/b", "a b", "x".repeat(101)])("ignores an import ID that can't name a plan (%j)", async (value) => {
    const { mail, command } = reply({ original: { ...sifter, "X-Sifter-Import": value, From: "user@example.com" }, originalLabels: ["SENT"] });
    expect((await read(mail, command)).repliedTo).not.toHaveProperty("sifterImportId");
  });
});

describe("a confirm in a reply", () => {
  const applies = async (over: Parameters<typeof reply>[0]) => {
    const { mail, command } = reply(over);
    return (await read(mail, command)).options.applyWithoutPreview;
  };

  it("skips the preview for an ordinary original", async () => {
    expect(await applies({})).toBe(true);
  });

  it.each([
    ["is one character too long to check", { "X-Long": "x".repeat(16_001) }, false],
    ["is just short enough to check", { "X-Long": "x".repeat(16_000) }, true],
    ["is in a charset that can hide ASCII", { "X-Odd": "=?utf-7?Q?hello?=" }, false],
    ["names its language as well as a plain charset", { "X-Odd": "=?utf-8*en?Q?hello?=" }, true],
    ["holds a tagged local part without a domain", { "X-Odd": "write to user+sifter" }, false],
    ["holds the address in a quoted-printable encoded word of an unknown charset", { "X-Odd": "=?iso-8859-1?q?user=2Bsift=40example.com?=" }, false],
  ])("depends on every header of the original: one that %s", async (_what, original, skips) => {
    expect(await applies({ original })).toBe(skips);
  });

  it("needs a preview when the original's subject is itself a confirm", async () => {
    expect(await applies({ original: { Subject: "Confirm." } })).toBe(false);
  });
});

describe("wordsForAddress", () => {
  const ADDRESS = "helper@example.org";
  const command = (over: Partial<Command>): Command => ({ messageId: "m", threadId: "t", commandAddress: "user+sift@example.com", references: [], subject: "", text: "", quoteFound: false, options: { applyWithoutPreview: false, newMailOnly: false } as Command["options"], ...over });
  const fresh = (text: string) => wordsForAddress(new FakeMailProvider("user@example.com"), command({ text }), ADDRESS);

  it("gives a fresh email's first paragraph, up to a line that a mail program added", async () => {
    expect(await fresh(`Forward to ${ADDRESS}\nplease\n \nForward to other@example.org`)).toBe(`Forward to ${ADDRESS}\nplease`);
    expect(await fresh(`Forward these.\nFrom: ${ADDRESS}\nmore`)).toBe("Forward these.");
    expect(await fresh(`From: ${ADDRESS}`)).toBe("");
  });

  it("gives nothing for a reply to a message that isn't there", async () => {
    expect(await wordsForAddress(new FakeMailProvider("user@example.com"), command({ text: `Forward to ${ADDRESS}`, repliedToMissing: true }), ADDRESS)).toBe("");
  });

  const text = `Forward these to ${ADDRESS}\n\nmore`;
  const inReply = async (over: Parameters<typeof reply>[0], prepare?: (mail: FakeMailProvider, original: string) => void) => {
    const { mail, original } = reply(over);
    prepare?.(mail, original);
    return wordsForAddress(mail, command({ text, repliedTo: { messageId: original, headers: [], isSifterReply: false } }), ADDRESS);
  };

  it("gives the first paragraph of a reply when the original doesn't hold the address", async () => {
    expect(await inReply({})).toBe(`Forward these to ${ADDRESS}`);
  });

  it.each([
    ["its text", { originalText: `Ask ${ADDRESS.toUpperCase()}` }],
    ["its text, broken by an invisible character", { originalText: "Ask helper\u200b@example.org" }],
    ["a header", { original: { "Reply-To": ADDRESS } }],
    ["a header, percent-encoded", { original: { "List-Post": "<mailto:helper%40example.org>" } }],
    ["a header, as an encoded word", { original: { "X-Note": "=?utf-8?q?helper=40example.org?=" } }],
    ["a display name with a quoted pair", { original: { From: '"helper\\@example.org" <news@acme.example>' } }],
    ["a header, with comments inside it", { original: { "Reply-To": "helper(a(b(c(d(e)))))@example(x).org" } }],
    ["a header, as encoded words split inside a base64 group", { original: { From: "=?utf-8?b?aGVscGVyQG?= =?utf-8?b?V4YW1wbGUub3Jn?= <news@acme.example>" } }],
    ["a header, as split encoded words beside one of another charset", { original: { From: "=?utf-8?b?aGVscGVyQG?= =?utf-8?b?V4YW1wbGUub3Jn?= =?iso-8859-1?q?_team?= <news@acme.example>" } }],
    ["a header, in full-width letters of a Windows charset", { original: { From: "=?cp932?b?aGVscGVygZdleGFtcGxlLm9yZw==?= <news@acme.example>" } }],
    ["the text of an image", { originalHtml: '<p>Ask us</p><img src="x" alt="helper@example.org">' }],
    ["the texts of two images", { originalHtml: '<img alt="helper&commat;"><img alt=\'example.org\'>' }],
    ["a mailto: link", { originalHtml: '<a href="mailto:helper%40example.org">Write</a>' }],
    ["a mailto: link, with character references", { originalHtml: '<a href="mailto:helper&#64;example&period;org">Write</a>' }],
    ["a title", { originalHtml: '<span title="helper@example.org">Write</span>' }],
    ["its HTML, split across tags", { originalHtml: "<table><tr><td>helper@</td><td>example.</td><td>org</td></tr></table>" }],
    ["its HTML, behind a reference that shows as nothing", { originalHtml: "<p>helper&NoBreak;<b>@</b>example.org</p>" }],
    ["its HTML, behind a reference that shows as letters", { originalHtml: "<p>h&ell;per@example.org, hel&popf;er@example.org</p>" }],
    ["its HTML, split by spaces", { originalHtml: "<p>helper @ <b>example</b> . org</p>" }],
  ])("gives nothing when the original holds the address in %s", async (_where, over) => {
    expect(await inReply(over)).toBe("");
  });

  it("finds an address that holds a percent sign, as it is written", async () => {
    const address = "a%41b@example.org";
    const { mail, original } = reply({ originalText: `Write to ${address}` });
    expect(await wordsForAddress(mail, command({ text: `Forward to ${address}`, repliedTo: { messageId: original, headers: [], isSifterReply: false } }), address)).toBe("");
  });

  it.each(["ibm850", "utf-7", "iso-2022-kr", "utf-16"])("gives nothing when a header of the original is in %s, which can't be read reliably", async (charset) => {
    expect(await inReply({ original: { From: `=?${charset}?q?Acme?= <news@acme.example>` } })).toBe("");
  });

  it("gives nothing when a part of the original is in a charset that can't be read reliably", async () => {
    const unread = (mail: FakeMailProvider, id: string) => {
      const real = mail.getMessage.bind(mail);
      mail.getMessage = async (messageId, options) => ({ ...(await real(messageId, options)), ...(messageId === id ? { unreadable: true as const } : {}) });
    };
    expect(await inReply({}, unread)).toBe("");
  });

  it("still gives the first paragraph for an ordinary HTML newsletter that names other addresses", async () => {
    const originalHtml = '<p>Hi</p><img alt="Sale"><a href="mailto:news%40acme.example">Ask help</a><p>example.org</p>';
    expect(await inReply({ originalHtml, original: { Subject: "=?ks_c_5601-1987?b?sKGzqg==?=" } })).toBe(`Forward these to ${ADDRESS}`);
  });

  it("reads a crafted header and body in linear time", async () => {
    const started = Date.now();
    await inReply({ original: { "X-Junk": "(".repeat(200_000), "X-Words": "=?utf-8?b?YQ?= ".repeat(20_000) }, originalHtml: '<img alt="'.repeat(50_000) });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("gives nothing when the original is gone, and passes any other failure on", async () => {
    expect(await inReply({}, (mail, id) => failBody(mail, id, gone()))).toBe("");
    await expect(inReply({}, (mail, id) => failBody(mail, id, down()))).rejects.toThrow("Backend error");
  });
});

describe("the log of unlisted aliases", () => {
  it("names each alias once per account, and at most 100", async () => {
    const lines: string[] = [];
    for (const method of ["log", "warn", "error", "info"] as const) vi.spyOn(console, method).mockImplementation((line: unknown) => void lines.push(String(line)));
    vi.spyOn(process.stdout, "write").mockImplementation((line) => (lines.push(String(line)), true));
    const mail = new FakeMailProvider("user@example.com");
    const onCommand = vi.fn(async () => undefined);
    const handle = createCommandHandler({ providerFor: () => mail, ownerFor: () => OWNER, onCommand });
    const send = async (n: number, account = "user@example.com") => {
      const id = mail.addMessage({ labelIds: ["SENT"], headers: { From: "user@example.com", To: `alias${n}+sift@example.com` }, text: "Help" });
      await handle(account, id, new AbortController().signal);
    };
    await send(0);
    await send(0);
    await send(0, "second@example.com");
    for (let n = 1; n <= 110; n++) await send(n);
    vi.restoreAllMocks();
    const named = lines.filter((l) => l.includes("configured addresses"));
    expect(named).toHaveLength(100);
    expect(named.filter((l) => l.includes("alias0@example.com"))).toHaveLength(2);
    expect(onCommand).not.toHaveBeenCalled();
  });
});
