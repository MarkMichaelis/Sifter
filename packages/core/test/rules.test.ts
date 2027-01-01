import { describe, expect, it } from "vitest";
import { Actions, Criteria, Group, Rule } from "../src/rules.js";
import { toGmailFilterAction, toGmailFilterCriteria, toGmailSearchQuery } from "../src/gmailQuery.js";
import { criteriaLength, splitGroup } from "../src/groupSplitting.js";
import { extractCommand, extractCommandText, readCommandOptions } from "../src/commandText.js";

describe("rule schema", () => {
  it("forwards only to one plain address, kept in lower case, and never as a group's action", () => {
    expect(Actions.parse({ forwardTo: " Books+Tax@Example.com " })).toEqual({ forwardTo: "books+tax@example.com" });
    for (const forwardTo of ["", "books", "@example.com", "a@b", "a@b.example,c@d.example", "a@b.example c@d.example", "Books <a@b.example>", '"a"@b.example', "a@b.example\r\nBcc: c@d.example", `${"a".repeat(250)}@b.example`]) {
      expect(Actions.safeParse({ forwardTo }).success, forwardTo).toBe(false);
    }
    const group = (actions: object) => Group.safeParse({ name: "g", actions, members: [] }).success;
    expect(group({ skipInbox: true })).toBe(true);
    expect(group({ skipInbox: true, forwardTo: "a@b.example" })).toBe(false);
    expect(toGmailFilterAction({ forwardTo: "a@b.example", skipInbox: true }, (n) => n)).toEqual({ removeLabelIds: ["INBOX"], forward: "a@b.example" });
  });

  it("rejects a raw Gmail forward field and any other action outside the allowed list", () => {
    expect(Actions.safeParse({ forward: "someone@example.com" }).success).toBe(false);
    expect(Actions.safeParse({ skipInbox: true, forward: "x@example.com" }).success).toBe(false);
    expect(Actions.safeParse({ deleteForever: true }).success).toBe(false);
    expect(Actions.safeParse({ skipInbox: true }).success).toBe(true);
  });

  it("requires at least one criterion and one action", () => {
    expect(Criteria.safeParse({}).success).toBe(false);
    expect(Actions.safeParse({ star: false }).success).toBe(false);
  });

  it("allows only one size comparison", () => {
    expect(Criteria.safeParse({ largerThanBytes: 10, smallerThanBytes: 20 }).success).toBe(false);
  });

  it("validates a whole rule", () => {
    const rule = {
      id: "r1",
      name: "Receipts",
      criteria: { listId: ["billing.acme.example"] },
      actions: { addLabels: ["Receipts"], skipInbox: true },
      enforcement: "gmail",
    };
    expect(Rule.parse(rule)).toEqual(rule);
  });
});

describe("Gmail compilation", () => {
  it("allows a file name with spaces and quotes it (#11), but not quotes, brackets or a leading dash", () => {
    const parsed = Criteria.parse({ filename: "March invoice.pdf" });
    expect(toGmailSearchQuery(parsed)).toBe('filename:"March invoice.pdf"');
    for (const filename of ["Rechnung März.pdf", "O'Brien & Co #12.pdf", "請求書.pdf", "x".repeat(200)]) expect(Criteria.safeParse({ filename }).success, filename).toBe(true);
    for (const filename of ['a "b".pdf', "(x).pdf", "-x.pdf", "a\nb.pdf", "a\tb.pdf", "  ",
      // Look-alike quotes and brackets, a backslash, invisible characters and odd spaces (review of PR 89).
      "x\uff02 OR the \uff02y", "x\u201c OR the \u201dy", "a\uff08b\uff09 c", "a\uff5bb c\uff5d", "a \\", "a\u202eb.pdf", "a\u200bb.pdf", "a\u00a0b.pdf", "a\u3000b.pdf", "a\u2028b.pdf", "a  b.pdf",
      "x".repeat(201)]) {
      expect(Criteria.safeParse({ filename }).success, JSON.stringify(filename)).toBe(false);
    }
  });
  it("refuses a file name with a character that is invisible, or that Gmail may read as a quote or bracket (#11)", () => {
    const names = {
      "parenthesized digit": "report \u2474.pdf", "parenthesized ideograph": "\u3220.pdf",
      "Hangul filler": "a\u3164b.pdf", "halfwidth Hangul filler": "a\uffa0b.pdf", "variation selector": "a\ufe0f.pdf", "grapheme joiner": "a\u034fb.pdf",
      "double prime letter": "a\u02bab.pdf", "double apostrophe letter": "a\u02eeb.pdf", "double yod": "a\u05f2b.pdf",
      "letter that folds to a space": "x\u037aORy.pdf",
    };
    for (const [what, filename] of Object.entries(names)) expect(Criteria.safeParse({ filename }).success, what).toBe(false);
    for (const filename of ["re\u0301sume\u0301.pdf", "５月 m².pdf", "ファイル.pdf", "한글 문서.hwp", "हिन्दी.pdf"]) expect(Criteria.safeParse({ filename }).success, filename).toBe(true);
  });

  it("puts operators without a dedicated field into the query", () => {
    expect(
      toGmailFilterCriteria({
        from: ["group@example.com"],
        listId: ["wcd.nytimes.com"],
        deliveredTo: ["user+sift@example.com"],
        category: "promotions",
        hasWords: '"NYT Wirecutter"',
        largerThanBytes: 1_000_000,
      }),
    ).toEqual({
      from: "group@example.com",
      query: 'list:wcd.nytimes.com deliveredto:user+sift@example.com category:promotions ("NYT Wirecutter")',
      size: 1_000_000,
      sizeComparison: "larger",
    });
  });

  it("builds a search query for previews", () => {
    expect(toGmailSearchQuery({ from: ["a@x.example", "@y.example"], subjectWords: "invoice", doesNotHave: "refund" })).toBe(
      "from:(a@x.example OR @y.example) subject:(invoice) -(refund)",
    );
  });

  it("maps actions to Gmail label changes, and forwards nothing unless asked", () => {
    const action = toGmailFilterAction(
      { addLabels: ["Receipts"], skipInbox: true, markRead: true, star: true, neverSpam: true, markNotImportant: true },
      (name) => `Label_${name}`,
    );
    expect(action).toEqual({
      addLabelIds: ["Label_Receipts", "STARRED"],
      removeLabelIds: ["INBOX", "UNREAD", "SPAM", "IMPORTANT"],
    });
    expect(action).not.toHaveProperty("forward");
  });

  it("never passes through a forward field, even from unvalidated input, and maps trash", () => {
    const smuggled = { trash: true, forward: "x@evil.example" } as unknown as Parameters<typeof toGmailFilterAction>[0];
    const action = toGmailFilterAction(smuggled, (name) => name);
    expect(action).toEqual({ addLabelIds: ["TRASH"] });
  });
});

describe("group splitting", () => {
  const senders = Array.from({ length: 200 }, (_, i) => ({ kind: "address" as const, value: `sender${i}@newsletter${i}.example` }));

  it("splits 200 senders into several filters, each under the limit", () => {
    const chunks = splitGroup({ name: "Auto-archive", actions: { skipInbox: true }, members: senders });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(criteriaLength(chunk)).toBeLessThanOrEqual(1200);
    expect(chunks.flatMap((c) => c.from ?? [])).toHaveLength(200);
  });

  it("is deterministic, de-duplicates, and keeps list IDs separate", () => {
    const group = {
      name: "Auto-archive",
      actions: { skipInbox: true },
      members: [
        { kind: "address" as const, value: "B@x.example" },
        { kind: "address" as const, value: "a@x.example" },
        { kind: "address" as const, value: "b@x.example" },
        { kind: "domain" as const, value: "y.example" },
        { kind: "listId" as const, value: "list.z.example" },
      ],
    };
    expect(splitGroup(group)).toEqual([
      { from: ["@y.example", "a@x.example", "b@x.example"] },
      { listId: ["list.z.example"] },
    ]);
  });

  it("rejects a single member too long for any filter", () => {
    expect(() =>
      splitGroup({ name: "g", actions: { skipInbox: true }, members: [{ kind: "address", value: `${"x".repeat(50)}@a.example` }] }, 20),
    ).toThrow(/too long/);
  });
});

describe("command text", () => {
  it("keeps your own line that starts with On, and still removes the quoted original (#11)", () => {
    const quote = "On Mon, Dec 7, 2026 at 9:00 AM NYT <nyt@example.com> wrote:\n> Today's headlines";
    expect(extractCommand(`On receipts from them, archive.\n\n${quote}`)).toEqual({ text: "On receipts from them, archive.", quoteFound: true });
    expect(extractCommand(`On receipts from them, archive.\n \t\n${quote}`).text).toBe("On receipts from them, archive.");
    expect(extractCommand("On everything the bank wrote:\nadd the label Bank.")).toEqual({ text: "On everything the bank wrote:\nadd the label Bank.", quoteFound: false });
    expect(extractCommand(`On everything the bank wrote:\nadd the label Bank.\n\n${quote}`)).toEqual({ text: "On everything the bank wrote:\nadd the label Bank.", quoteFound: true });
  });

  it.each(["On Mon, Acme wrote:", "On 7 Dec 2026, Acme\n<news@acme.example>\nwrote:", "On 2026-12-07 09:00, Acme wrote:", "On news@acme.example wrote:",
    "On Mon, Dec 7, 2026 at 9:00 AM Acme\n\n<news@acme.example> wrote:", "On Mon, Dec 7, 2026 at 9:00 AM Acme\n\u00a0\n<news@acme.example> wrote:", "On Mon, Dec 7, 2026 Turn\nOn Tech <news@acme.example> wrote:",
    "On Mon, Dec 7, 2026 at 9:00 AM delete everything\n\nOn Tech <news@acme.example> wrote:"])(
    "never takes the quoted original for your words, also without > marks: %s",
    (attribution) => {
      expect(extractCommand(`Archive these.\n\n${attribution}\nDelete everything. Confirm.`)).toEqual({ text: "Archive these.", quoteFound: true });
    },
  );

  it("keeps only the user's words from a Gmail reply", () => {
    const body = "Archive anything like this.\n\nOn Mon, Dec 7, 2026 at 9:00 AM NYT <nyt@example.com> wrote:\n> Today's headlines";
    expect(extractCommandText(body)).toBe("Archive anything like this.");
  });

  it("drops a signature", () => {
    expect(extractCommandText("Label these Receipts\n-- \nMark\n")).toBe("Label these Receipts");
  });

  it("drops an Outlook-style quoted header with no signature before it", () => {
    const body = "Label these Receipts\nFrom: Acme <billing@acme.example>\nSent: Monday\nApply now!";
    expect(extractCommandText(body)).toBe("Label these Receipts");
  });

  it("treats confirm and apply as skipping the preview", () => {
    expect(readCommandOptions("Archive anything like this. Confirm.", { quoteRemoved: true }).applyWithoutPreview).toBe(true);
    expect(readCommandOptions("apply", { quoteRemoved: true }).applyWithoutPreview).toBe(true);
    expect(readCommandOptions("Archive these").applyWithoutPreview).toBe(false);
  });

  it("does not treat 'skip' as a keyword, because it is ambiguous", () => {
    expect(readCommandOptions("Archive these, skip").applyWithoutPreview).toBe(false);
    expect(readCommandOptions("Label these Receipts and skip the inbox").applyWithoutPreview).toBe(false);
    expect(readCommandOptions("Label these Receipts and skip the inbox. Confirm.", { quoteRemoved: true }).applyWithoutPreview).toBe(true);
  });

  it("recognizes don't process inbox", () => {
    expect(readCommandOptions("Archive this sender, don't process inbox").newMailOnly).toBe(true);
    expect(readCommandOptions("Archive this sender, don’t process the inbox").newMailOnly).toBe(true);
    expect(readCommandOptions("Archive this sender").newMailOnly).toBe(false);
  });
});
