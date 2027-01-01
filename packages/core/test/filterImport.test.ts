import { describe, expect, it } from "vitest";
import { Criteria, importFilter, toGmailFilterCriteria, type ExistingFilter } from "../src/index.js";

const filter = (f: Partial<ExistingFilter>): ExistingFilter => ({ id: "f1", criteria: {}, addLabels: [], removeLabels: [], ...f });

describe("importing an existing filter as a rule", () => {
  it("keeps plain senders and recipients as lists, and the other fields as they are", () => {
    const result = importFilter(
      filter({
        criteria: { from: "a@b.example OR @c.example", to: "me@x.example", subject: "invoice", query: "list:news.example", negatedQuery: "urgent", hasAttachment: true, size: 1000, sizeComparison: "larger", excludeChats: true },
        addLabels: [{ id: "Label_1", name: "Receipts" }, { id: "STARRED" }],
        removeLabels: [{ id: "INBOX" }, { id: "UNREAD" }, { id: "SPAM" }, { id: "IMPORTANT" }],
      }),
    );
    expect(result).toEqual({
      rule: {
        name: expect.stringMatching(/^Imported filter: /),
        criteria: {
          from: ["a@b.example", "@c.example"],
          to: ["me@x.example"],
          subjectWords: "invoice",
          hasWords: "list:news.example",
          doesNotHave: "urgent",
          hasAttachment: true,
          largerThanBytes: 1000,
          excludeChats: true,
        },
        actions: { addLabels: ["Receipts"], star: true, skipInbox: true, markRead: true, neverSpam: true, markNotImportant: true },
      },
    });
  });

  it("reads Gmail's {a b} sender lists, and keeps anything else in From or To as search words", () => {
    const braces = importFilter(filter({ criteria: { from: "{a@b.example c@d.example}" }, removeLabels: [{ id: "INBOX" }] }));
    expect(braces).toMatchObject({ rule: { criteria: { from: ["a@b.example", "c@d.example"] } } });
    const named = importFilter(filter({ criteria: { from: "Acme Billing" }, removeLabels: [{ id: "INBOX" }] }));
    expect(named).toMatchObject({ rule: { criteria: { hasWords: "from:(Acme Billing)" } } });
    const both = importFilter(filter({ criteria: { from: "Acme Billing", query: "invoice" }, removeLabels: [{ id: "INBOX" }] }));
    expect(both).toMatchObject({ rule: { criteria: { hasWords: "from:(Acme Billing) (invoice)" } } });
  });

  it("produces criteria the schema accepts and that match what the filter matched", () => {
    const result = importFilter(filter({ criteria: { from: "a@b.example", subject: "x" }, removeLabels: [{ id: "INBOX" }] }));
    if (!("rule" in result)) throw new Error("not imported");
    expect(Criteria.safeParse(result.rule.criteria).success).toBe(true);
    expect(toGmailFilterCriteria(result.rule.criteria)).toEqual({ from: "a@b.example", subject: "x" });
  });

  it("leaves alone what Sifter can't manage, saying why", () => {
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, forward: "x@y.example" }))).toEqual({ reason: "It forwards mail, which Sifter never changes." });
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, addLabels: [{ id: "IMPORTANT" }] }))).toMatchObject({ reason: expect.stringMatching(/important/) });
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, addLabels: [{ id: "CATEGORY_PROMOTIONS" }] }))).toMatchObject({ reason: expect.stringMatching(/category/) });
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, addLabels: [{ id: "Label_gone" }] }))).toMatchObject({ reason: expect.stringMatching(/no longer exists/) });
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, removeLabels: [{ id: "Label_1", name: "Old" }] }))).toMatchObject({ reason: expect.stringMatching(/removes the label/) });
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, addLabels: [{ id: "TRASH" }, { id: "STARRED" }] }))).toMatchObject({ reason: expect.stringMatching(/Trash/) });
    expect(importFilter(filter({ criteria: { excludeChats: true }, removeLabels: [{ id: "INBOX" }] }))).toMatchObject({ reason: expect.stringMatching(/narrows/) });
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, removeLabels: [{ id: "Label_9" }] }))).toMatchObject({ reason: expect.stringMatching(/no longer exists/) });
    expect(importFilter(filter({ criteria: { from: "a@b.example" }, addLabels: [{ id: "Label_1", name: " Padded " }] }))).toMatchObject({ reason: expect.stringMatching(/spaces/) });
  });

  it("refuses each From, To or search that isn't balanced on its own, rather than letting the pieces pair up", () => {
    const inbox = { removeLabels: [{ id: "INBOX" }] };
    expect(importFilter(filter({ criteria: { from: "Acme Billing", query: "a) OR (b" }, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/Parentheses/) });
    expect(importFilter(filter({ criteria: { from: "x y) OR (z w" }, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/Parentheses/) });
    expect(importFilter(filter({ criteria: { from: '"Acme', query: 'foo"' }, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/Quotes/) });
    expect(importFilter(filter({ criteria: { from: "{a@b.example OR c@d.example}" }, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/Braces/) });
  });

  it("refuses criteria it can't carry over instead of dropping them", () => {
    const inbox = { removeLabels: [{ id: "INBOX" }] };
    expect(importFilter(filter({ criteria: { from: "a@b.example", size: 5000 }, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/size/) });
    expect(importFilter(filter({ criteria: { from: "a@b.example", size: 5000, sizeComparison: "unspecified" }, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/size/) });
    // Dropping a size of 0 would make the rule match more mail than the filter did.
    for (const sizeComparison of ["smaller", "larger"]) expect(importFilter(filter({ criteria: { from: "a@b.example", size: 0, sizeComparison }, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/criteria can't be held/) });
    const unknown = { from: "a@b.example", someNewField: "x" } as unknown as ExistingFilter["criteria"];
    expect(importFilter(filter({ criteria: unknown, ...inbox }))).toMatchObject({ reason: expect.stringMatching(/someNewField/) });
  });

  it("recompiles search-word and list imports to the same Gmail criteria", () => {
    const inbox = { removeLabels: [{ id: "INBOX" }] };
    const named = importFilter(filter({ criteria: { from: "Acme Billing" }, ...inbox }));
    if (!("rule" in named)) throw new Error("not imported");
    expect(toGmailFilterCriteria(named.rule.criteria)).toEqual({ query: "(from:(Acme Billing))" });
    const list = importFilter(filter({ criteria: { from: "(a@b.example OR c@d.example)" }, ...inbox }));
    if (!("rule" in list)) throw new Error("not imported");
    expect(toGmailFilterCriteria(list.rule.criteria)).toEqual({ from: "a@b.example OR c@d.example" });
  });
});
