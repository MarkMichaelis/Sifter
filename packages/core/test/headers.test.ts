import { describe, expect, it } from "vitest";
import {
  allHeaders,
  asciiCharset,
  charsetName,
  decodeEncodedWords,
  headersFromList,
  parseAddress,
  parseAddressList,
  parseHeaderBlock,
  parseListId,
} from "../src/headers.js";

describe("a raw header block", () => {
  it.each(["\n", "\r\n"])("ends at the first blank line and unfolds lines (line ending %j)", (eol) => {
    const headers = parseHeaderBlock(["Subject: Hello", "\t  world", "From: a@one.example", "", "From: b@two.example"].join(eol));
    expect([...headers]).toEqual([
      ["subject", ["Hello world"]],
      ["from", ["a@one.example"]],
    ]);
  });

  it("skips a line without a header name, and trims the name", () => {
    expect([...parseHeaderBlock("no colon here\n: no name\nSubject : Hi")]).toEqual([["subject", ["Hi"]]]);
  });

  it("gives no values for a header that is not there", () => {
    expect(allHeaders(headersFromList([]), "To")).toEqual([]);
  });
});

describe("encoded words", () => {
  it.each([
    ["joins neighbours without the space between them", "=?utf-8?Q?Daily?= \t=?utf-8?B?TmV3cw==?= today", "DailyNews today"],
    ["joins neighbours that are empty or in lower case", "=?utf-8?q?a?=  =?utf-8?b??=  =?utf-8?q?b?=", "ab"],
    ["accepts a language tag after the charset", "=?utf-8*en?Q?Caf=C3=A9?=", "Café"],
    ["reads underscores as spaces", "=?iso-8859-1?q?Caf=E9_News?=", "Café News"],
    ["shows the undecoded text for an unknown charset", "=?no-such-charset?Q?Hello?=", "Hello"],
  ])("%s", (_what, value, expected) => {
    expect(decodeEncodedWords(value)).toBe(expected);
  });
});

describe("an address list", () => {
  const addresses = (value: string) => parseAddressList(value).map((a) => a.address);

  it.each([
    ["a comma in a quoted name", '"Roe, Ann" <ann@one.example>, b@two.example'],
    ["an escaped quote in a quoted name", String.raw`"Ann \"A, B\" Roe" <ann@one.example>, b@two.example`],
    ["a comma in a comment", "ann@one.example (Roe, Ann), b@two.example"],
    ["a comma in a nested comment", "ann@one.example (Roe (x), Ann), b@two.example"],
    ["an escaped parenthesis in a comment", String.raw`ann@one.example (a \) b, c), b@two.example`],
    ["an address in a comment after an escaped parenthesis", String.raw`ann@one.example (a \) b, <c@three.example>), b@two.example`],
    ["an address in a quoted name between escaped quotes", String.raw`"Ann \", c@three.example, \" Roe" <ann@one.example>, b@two.example`],
    ["a quote in a comment before the address", String.raw`"Ann" (5" x) <ann@one.example>, b@two.example`],
    ["a quote in a comment", 'ann@one.example (5" screen), b@two.example'],
    ["an angle bracket in a quoted name", '"a < b, c" <ann@one.example>, b@two.example'],
    ["a parenthesis in a quoted name", '"a (b, c" <ann@one.example>, b@two.example'],
    ["a closing bracket that nothing opened", "Ann > <ann@one.example>, b@two.example"],
    ["a closing parenthesis that nothing opened", "Ann ) <ann@one.example>, b@two.example"],
    ["empty entries", " , ann@one.example ,, b@two.example,"],
  ])("splits correctly around %s", (_what, value) => {
    expect(addresses(value)).toEqual(["ann@one.example", "b@two.example"]);
  });

  it("does not split inside angle brackets", () => {
    expect(addresses("<ann@one.example,b@two.example>")).toEqual([]);
  });

  it("does not let a quoted parenthesis after an escaped quote hide the address", () => {
    expect(parseAddress(String.raw`"5\" (small" <ann@one.example>`)).toEqual({ address: "ann@one.example", name: '5" (small' });
  });

  it.each([
    ["the last angle-address", '"boss@bank.example" <x@y.example> <Real@One.example>', "real@one.example"],
    ["the address with spaces inside the brackets", "Ann < ann@one.example >", "ann@one.example"],
    ["a bare address with a comment", "Ann@One.example (work)", "ann@one.example"],
  ])("takes %s", (_what, value, expected) => {
    expect(parseAddress(value)?.address).toBe(expected);
  });

  it.each(["Ann <not an address>", "Ann <ann@localhost>", "Ann Roe", "(ann@one.example)"])("finds no address in %s", (value) => {
    expect(parseAddress(value)).toBeUndefined();
  });
});

describe("a display name", () => {
  it.each([
    ["loses its quotes and escapes", String.raw`"Ann \"Al\" Roe" <a@one.example>`, 'Ann "Al" Roe'],
    ["keeps quotes inside an unquoted name", 'Ann "Al" <a@one.example>', 'Ann "Al"'],
    ["keeps quotes at the start of an unquoted name", '"Al" Roe <a@one.example>', '"Al" Roe'],
    ["loses control characters and repeated spaces", "=?utf-8?Q?_Ann=0D=0A=07Roe___Jr_?= <a@one.example>", "Ann Roe Jr"],
    ["loses a comment", "Ann (Sales) Roe <a@one.example>", "Ann Roe"],
    ["keeps parentheses inside quotes", '"Ann (Sales)" <a@one.example>', "Ann (Sales)"],
  ])("%s", (_what, value, expected) => {
    expect(parseAddress(value)?.name).toBe(expected);
  });

  it("is left out when it is empty", () => {
    expect(parseAddress('"" <a@one.example>')).toEqual({ address: "a@one.example" });
  });
});

describe("a List-ID", () => {
  it.each([
    ["News < Daily.Example.com >", "daily.example.com"],
    [" Daily.Example.com ", "daily.example.com"],
    ["News for you", undefined],
    ["< >", undefined],
    ["  ", undefined],
    [undefined, undefined],
  ])("%j is %j", (value, expected) => {
    expect(parseListId(value)).toBe(expected);
  });
});

describe("charsets", () => {
  it.each([
    ["UTF-8", "utf-8"],
    ["us-ascii", "windows-1252"],
    ["ISO_8859-1", "windows-1252"],
    ["latin-1", "windows-1252"],
    ["cp-1251", "windows-1251"],
    ["windows1250", "windows-1250"],
    ["windows-874", "windows-874"],
    ["ks_c_5601-1987", "euc-kr"],
    [" CP932 ", "shift_jis"],
    ["cp936", "gbk"],
    ["cp949", "euc-kr"],
    ["cp950", "big5"],
  ])("knows %s as %s", (label, name) => {
    expect([charsetName(label), asciiCharset(label)]).toEqual([name, true]);
  });

  it.each(["utf-7", "iso-2022-kr", "ibm850", "cp037", "x-unknown", ""])("can't read %j", (label) => {
    expect([charsetName(label), asciiCharset(label)]).toEqual([undefined, false]);
  });

  it("decodes UTF-16, but doesn't count on it", () => {
    expect([charsetName("utf-16be"), asciiCharset("utf-16be"), asciiCharset("utf-16")]).toEqual(["utf-16be", false, false]);
  });

  it("decodes an encoded word in a charset known by another label", () => {
    expect(decodeEncodedWords("=?cp932?b?gZc=?=")).toBe("\uff20");
  });
});
