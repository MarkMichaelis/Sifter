import { describe, expect, it } from "vitest";
import { headersFromList, allHeaders, parseHeaderBlock } from "@sifter/core";
import { buildMimeCopy, FakeMailProvider, MimeError, readMimeParts } from "../src/index.js";
import { rawEmail } from "./rawEmail.js";

const parts = { html: "<html><body>\n<p>Café — 10 € &amp; more = fun</p>\n</body></html>", text: "Café — 10 €\r\n--=_alt\r\nlast line = end " };
const PNG = 'Content-Type: image/png; name="a.png"\r\nContent-ID: <a>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=';
const ID = "<copy-1@sifter.invalid>";
const reason = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof MimeError ? error.reason : String(error);
  }
  return undefined;
};

describe("reading an email's body", () => {
  it("decodes the HTML and the text part", () => {
    expect(readMimeParts(rawEmail({ parts }))).toEqual(parts);
    expect(readMimeParts(rawEmail({ parts: { html: parts.html } }))).toEqual({ html: parts.html });
  });
  it("reads base64 and another charset", () => {
    const raw = Buffer.from(`Content-Type: text/html; charset=iso-8859-1\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from("<p>é</p>", "latin1").toString("base64")}\r\n`);
    expect(readMimeParts(raw).html).toBe("<p>é</p>");
  });
  it("counts an attached page or text file as an attachment", () => {
    const attached = 'Content-Type: text/html\r\nContent-Disposition: attachment; filename="x.html"\r\n\r\n<p>file</p>';
    expect(readMimeParts(rawEmail({ parts, attachments: [attached, PNG] }))).toEqual(parts);
  });
  const multi = (kind: string, ...bodies: string[]) => Buffer.from(`Content-Type: multipart/${kind}; boundary=b\r\n\r\n${bodies.map((b) => `--b\r\n${b}\r\n`).join("")}--b--\r\n`);
  const html = "Content-Type: text/html\r\n\r\n<p>x</p>";
  it.each([
    ["an AMP part", multi("alternative", html, "Content-Type: text/x-amp-html\r\n\r\n<html amp>"), "other-body"],
    ["a calendar version of the body", multi("alternative", html, "Content-Type: text/calendar\r\n\r\nBEGIN"), "other-body"],
    ["two HTML parts", multi("mixed", html, html), "two-html-parts"],
    ["two text parts", multi("mixed", html, "Content-Type: text/plain\r\n\r\na", "\r\nb"), "two-text-parts"],
    ["no HTML part", multi("mixed", "Content-Type: text/plain\r\n\r\na"), "no-html-part"],
    ["a signed body", multi("signed", html), "multipart-kind"],
    ["a multipart that never ends", Buffer.from("Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n"), "boundary"],
    ["no boundary", Buffer.from("Content-Type: multipart/mixed\r\n\r\nx"), "boundary"],
    ["bytes that aren't in its charset", Buffer.from("Content-Type: text/html; charset=utf-8\r\n\r\n\xe9", "latin1"), "charset"],
    ["a broken quoted-printable body", Buffer.from("Content-Type: text/html\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=ZZ"), "quoted-printable"],
    ["a header line of spaces, where some readers end the headers", Buffer.from("Content-Type: text/html\r\n \r\nX-A: b\r\n\r\nx"), "header-line"],
    ["an unknown encoding", Buffer.from("Content-Type: text/html\r\nContent-Transfer-Encoding: x-new\r\n\r\nx"), "transfer-encoding"],
  ])("refuses %s", (_, raw, expected) => {
    expect(reason(() => readMimeParts(raw))).toBe(expected);
  });
  it("takes time in proportion to the length of a hostile email", () => {
    const started = performance.now();
    reason(() => readMimeParts(Buffer.from(`Content-Type: multipart/mixed; boundary=b\r\n\r\n${"--b\r\n".repeat(200_000)}`)));
    reason(() => readMimeParts(Buffer.from(`Content-Type: text/html\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${" ".repeat(900_000)}x`)));
    reason(() => readMimeParts(Buffer.from(`Content-Type: text/html${"; ".repeat(400_000)}\r\n\r\nx`)));
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("building the copy", () => {
  const changed = { html: "<p>short é</p>", text: "short é\n" };
  it("holds the new parts, and every attachment as it was sent", () => {
    const raw = rawEmail({ parts, attachments: [PNG] });
    const copy = buildMimeCopy(raw, changed, ID);
    expect(readMimeParts(copy)).toEqual(changed);
    expect(copy.toString("latin1")).toContain(`\r\n${PNG}\r\n`);
  });
  it("drops what vouched for the original, gives a new Message-ID and the mark, and keeps every other header", () => {
    const raw = rawEmail({ parts });
    const before = parseHeaderBlock(raw.toString("latin1"));
    const after = parseHeaderBlock(buildMimeCopy(raw, changed, ID).toString("latin1"));
    const gone = ["dkim-signature", "authentication-results", "received-spf", "arc-seal", "arc-authentication-results"];
    for (const name of gone) expect(allHeaders(after, name)).toEqual([]);
    expect(allHeaders(after, "Message-ID")).toEqual([ID]);
    expect(allHeaders(after, "X-Sifter-Kind")).toEqual(["rewritten"]);
    for (const [name, values] of before) if (![...gone, "message-id"].includes(name)) expect(allHeaders(after, name)).toEqual(values);
  });
  it("builds a copy of an email with only an HTML part", () => {
    const copy = buildMimeCopy(rawEmail({ parts: { html: parts.html } }), { html: changed.html }, ID);
    expect(readMimeParts(copy)).toEqual({ html: changed.html });
    expect(allHeaders(parseHeaderBlock(copy.toString("latin1")), "Content-Type")).toEqual(['text/html; charset="UTF-8"']);
  });
  it("refuses an ID that could add a header, and a part the original lacks", () => {
    expect(() => buildMimeCopy(rawEmail({ parts }), changed, "<a@b>\r\nBcc: x")).toThrow("Message-ID");
    expect(reason(() => buildMimeCopy(rawEmail({ parts: { html: parts.html } }), changed, ID))).toBe("parts-differ");
  });
});

describe("the fake mailbox", () => {
  it("inserts a copy as Gmail does: its own labels and thread, dated from its Date", async () => {
    const mail = new FakeMailProvider("owner@example.com");
    const { id } = await mail.insertMessage(rawEmail({ parts }), ["INBOX", "Label_9"]);
    const message = await mail.getMessage(id, { body: true });
    expect(message).toMatchObject({ labelIds: ["INBOX", "Label_9"], internalDate: Date.parse("2027-01-01T10:00:00Z"), text: parts.text });
    expect(headersFromList(message.headers).get("subject")).toEqual(["Homes for you"]);
    await mail.trash([id]);
    expect(await mail.restore(id)).toBe(true);
    expect((await mail.getMessage(id)).labelIds).toEqual(["Label_9", "INBOX"]);
    mail.deleteForever(id);
    expect(await mail.restore(id)).toBe(false);
  });
});
