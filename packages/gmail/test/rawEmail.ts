import type { RewriteParts } from "@sifter/core";

/** An invented email as Gmail holds it: signed by its sender, and stamped by Gmail. */
export interface RawEmail {
  parts: RewriteParts;
  from?: string;
  to?: string;
  date?: string;
  messageId?: string;
  subject?: string;
  signer?: string;
  /** The headers the signature covers. */
  covers?: string;
  /** Headers added at the top, or a header's line to leave out (by name). */
  extra?: string[];
  without?: string[];
  /** More whole parts, headers included, beside the body. */
  attachments?: string[];
}

/** Quoted-printable, in lines of at most 76 characters. */
export function qp(text: string): string {
  let line = "";
  const lines: string[] = [];
  for (const byte of Buffer.from(text, "utf8")) {
    const token = byte >= 33 && byte <= 126 && byte !== 61 ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    if (line.length + token.length > 75) {
      lines.push(`${line}=`);
      line = "";
    }
    line += token;
  }
  return [...lines, line].join("\r\n");
}

export function rawEmail(email: RawEmail): Buffer {
  const signer = email.signer ?? "mail.zillow.com";
  const headers = [
    ...(email.extra ?? []),
    "Delivered-To: owner@example.com",
    "ARC-Seal: i=1; a=rsa-sha256; d=google.com;\r\n        b=arcarc",
    "ARC-Authentication-Results: i=1; mx.google.com; dkim=pass",
    "Received-SPF: pass (google.com: domain of bounce@example.net)",
    `Authentication-Results: mx.google.com;\r\n       dkim=pass header.i=@${signer} header.s=s1 header.b=AbCd1234;\r\n       spf=pass`,
    `DKIM-Signature: v=1; a=rsa-sha256; d=${signer};\r\n\ts=s1; h=${email.covers ?? "To:Message-ID:Date:Subject:From"};\r\n\tb=AbCd1234EfGh\r\n\t IjKl==`,
    `To: ${email.to ?? "owner@example.com"}`,
    `Message-ID: ${email.messageId ?? "<original-1@mail.zillow.com>"}`,
    `Date: ${email.date ?? "Fri, 01 Jan 2027 10:00:00 +0000"}`,
    `Subject: ${email.subject ?? "Homes for you"}`,
    `From: ${email.from ?? '"Zillow" <alerts@mail.zillow.com>'}`,
    "List-Unsubscribe: <https://example.net/unsubscribe>",
    "MIME-Version: 1.0",
  ].filter((h) => !email.without?.some((name) => h.toLowerCase().startsWith(`${name.toLowerCase()}:`)));
  const part = (type: string, content: string) => `Content-Transfer-Encoding: quoted-printable\r\nContent-Type: ${type}; charset="UTF-8"\r\n\r\n${qp(content)}`;
  const wrap = (kind: string, boundary: string, parts: string[]) => `Content-Type: multipart/${kind}; boundary="${boundary}"\r\n\r\n${parts.map((p) => `--${boundary}\r\n${p}\r\n`).join("")}--${boundary}--\r\n`;
  const { html, text } = email.parts;
  const body = text === undefined ? part("text/html", html) : wrap("alternative", "=_alt", [part("text/plain", text), part("text/html", html)]);
  const all = email.attachments ? wrap("mixed", "=_mixed", [body, ...email.attachments]) : body;
  return Buffer.from(`${headers.join("\r\n")}\r\n${all}`, "latin1");
}
