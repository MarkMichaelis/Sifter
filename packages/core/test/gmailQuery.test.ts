import { describe, expect, it } from "vitest";
import { filterSearchQuery, toGmailFilterAction, toGmailFilterCriteria, toGmailSearchQuery } from "../src/gmailQuery.js";
import type { Criteria } from "../src/rules.js";

/** Criteria, the Gmail filter that they become, and the search that previews them. */
const cases: Array<[string, Criteria, object, string]> = [
  ["one sender", { from: ["a@one.example"] }, { from: "a@one.example" }, "from:(a@one.example)"],
  [
    "several senders and recipients",
    { from: ["a@one.example", "@two.example"], to: ["me@x.example", "us@x.example"] },
    { from: "a@one.example OR @two.example", to: "me@x.example OR us@x.example" },
    "from:(a@one.example OR @two.example) to:(me@x.example OR us@x.example)",
  ],
  ["subject words", { subjectWords: "weekly digest" }, { subject: "weekly digest" }, "subject:(weekly digest)"],
  ["words to leave out", { doesNotHave: "invoice OR receipt" }, { negatedQuery: "invoice OR receipt" }, "-(invoice OR receipt)"],
  ["an attachment", { hasAttachment: true }, { hasAttachment: true }, "has:attachment"],
  ["a minimum size", { largerThanBytes: 5000 }, { size: 5000, sizeComparison: "larger" }, "larger:5000"],
  ["a maximum size", { smallerThanBytes: 900 }, { size: 900, sizeComparison: "smaller" }, "smaller:900"],
  ["one list", { listId: ["news.one.example"] }, { query: "list:news.one.example" }, "list:news.one.example"],
  [
    "several values in one query term",
    { listId: ["a.example", "b.example"], deliveredTo: ["x@c.example", "y@c.example"], cc: ["z@c.example", "w@c.example"] },
    { query: "list:(a.example OR b.example) deliveredto:(x@c.example OR y@c.example) cc:(z@c.example OR w@c.example)" },
    "list:(a.example OR b.example) deliveredto:(x@c.example OR y@c.example) cc:(z@c.example OR w@c.example)",
  ],
  [
    "the terms that have no filter field",
    { filename: "pdf", category: "promotions", hasLinked: "drive" } as Criteria,
    { query: "filename:pdf category:promotions has:drive" },
    "filename:pdf category:promotions has:drive",
  ],
  [
    "a header",
    { header: { name: "X-Original-From", value: "a@one.example" } },
    { query: "header:X-Original-From:a@one.example" },
    "header:X-Original-From:a@one.example",
  ],
  [
    "free text that holds OR, beside another term",
    { listId: ["a.example"], hasWords: "one OR two" },
    { query: "list:a.example (one OR two)" },
    "list:a.example (one OR two)",
  ],
];

describe("criteria become a Gmail filter and the same search", () => {
  it.each(cases)("%s", (_what, criteria, filter, search) => {
    expect(toGmailFilterCriteria(criteria)).toEqual(filter);
    expect(toGmailSearchQuery(criteria)).toBe(search);
  });

  it("passes on whether chats are left out", () => {
    expect(toGmailFilterCriteria({ from: ["a@one.example"], excludeChats: true })).toEqual({ from: "a@one.example", excludeChats: true });
  });

  it("adds no field for a criterion that is not there", () => {
    expect(Object.keys(toGmailFilterCriteria({ from: ["a@one.example"] }))).toEqual(["from"]);
  });
});

describe("a value that Gmail would read as an operator", () => {
  it.each([
    ["-in:inbox", '"-in:inbox"'],
    ["a b", '"a b"'],
    ["a)b", '"a)b"'],
    ['a"b c', '"ab c"'],
    ["re-send-", "re-send-"],
  ])("%s is written as %s", (value, expected) => {
    expect(toGmailFilterCriteria({ filename: value }).query).toBe(`filename:${expected}`);
    expect(toGmailFilterCriteria({ from: [value] }).from).toBe(expected);
  });
});

describe("actions become a Gmail filter action", () => {
  const id = (name: string) => `id-${name}`;
  it.each([
    [{ addLabels: ["News"], star: true, trash: true }, { addLabelIds: ["id-News", "STARRED", "TRASH"] }],
    [{ skipInbox: true, markRead: true, neverSpam: true, markNotImportant: true }, { removeLabelIds: ["INBOX", "UNREAD", "SPAM", "IMPORTANT"] }],
    [{ forwardTo: "a@one.example" }, { forward: "a@one.example" }],
  ])("%j", (actions, expected) => {
    expect(toGmailFilterAction(actions, id)).toStrictEqual(expected);
  });
});

it("shows a Gmail filter's size of 0", () => {
  expect(filterSearchQuery({ from: "a@one.example", size: 0, sizeComparison: "larger" })).toBe("from:(a@one.example) larger:0");
});
