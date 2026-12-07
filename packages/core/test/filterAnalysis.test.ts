import { describe, expect, it } from "vitest";
import { analyzeRules, covers, type AnalyzedRule } from "../src/index.js";

const rule = (id: string, criteria: AnalyzedRule["criteria"], actions: AnalyzedRule["actions"]): AnalyzedRule => ({ id, criteria, actions });

describe("whether one rule's criteria cover another's", () => {
  it("covers an address by the same address or its exact domain, ignoring case", () => {
    expect(covers({ from: ["@acme.example"] }, { from: ["Billing@ACME.example"] })).toBe(true);
    expect(covers({ from: ["acme.example"] }, { from: ["billing@acme.example", "@acme.example"] })).toBe(true);
    expect(covers({ from: ["a@acme.example"] }, { from: ["A@acme.example"] })).toBe(true);
  });

  it("is conservative: another address, a subdomain, or a missing criterion is not covered", () => {
    expect(covers({ from: ["a@acme.example"] }, { from: ["b@acme.example"] })).toBe(false);
    expect(covers({ from: ["@acme.example"] }, { from: ["x@mail.acme.example"] })).toBe(false);
    expect(covers({ from: ["@acme.example"] }, { from: ["x@acme.example", "y@other.example"] })).toBe(false);
    expect(covers({ from: ["@acme.example"], subjectWords: "invoice" }, { from: ["x@acme.example"] })).toBe(false);
    expect(covers({ to: ["me@x.example"] }, { from: ["x@acme.example"] })).toBe(false);
    // A bare word matches anywhere in the From header, which only Gmail's search could compare.
    expect(covers({ from: ["@acme.example"] }, { from: ["acme.example"] })).toBe(false);
    expect(covers({ from: ["@"] }, { from: ["x@"] })).toBe(false);
  });

  it("a narrower rule may add criteria; other fields must be the same", () => {
    expect(covers({ from: ["@acme.example"] }, { from: ["x@acme.example"], subjectWords: "invoice" })).toBe(true);
    expect(covers({ from: ["@acme.example"], subjectWords: "invoice" }, { from: ["x@acme.example"], subjectWords: "invoice" })).toBe(true);
    expect(covers({ from: ["@acme.example"], subjectWords: "invoice" }, { from: ["x@acme.example"], subjectWords: "receipt" })).toBe(false);
    expect(covers({ from: ["@acme.example"], hasAttachment: true }, { from: ["x@acme.example"], hasAttachment: false })).toBe(false);
  });
});

describe("analyzing imported rules", () => {
  it("finds exact duplicates, keeping the first", () => {
    const findings = analyzeRules(
      [
        rule("r1", { from: ["a@b.example", "c@d.example"] }, { addLabels: ["X", "Y"], skipInbox: true }),
        rule("r2", { from: ["C@d.example", "a@b.example"] }, { skipInbox: true, addLabels: ["Y", "X"] }),
      ],
      new Set(),
    );
    expect(findings).toEqual([{ kind: "duplicate", keep: "r1", remove: ["r2"] }]);
  });

  it("finds a rule covered by a broader one that already does everything it does", () => {
    const findings = analyzeRules(
      [
        rule("narrow", { from: ["billing@acme.example"] }, { skipInbox: true }),
        rule("broad", { from: ["@acme.example"] }, { skipInbox: true, markRead: true }),
        rule("extra", { from: ["news@acme.example"] }, { addLabels: ["News"] }),
      ],
      new Set(),
    );
    expect(findings).toEqual([{ kind: "covered", remove: "narrow", by: "broad" }]);
  });

  it("finds conflicts, where one rule moves to Trash mail that another keeps", () => {
    const findings = analyzeRules(
      [
        rule("keep", { from: ["billing@acme.example"] }, { addLabels: ["Receipts"] }),
        rule("bin", { from: ["@acme.example"] }, { trash: true }),
      ],
      new Set(),
    );
    expect(findings).toEqual([{ kind: "conflict", ruleIds: ["bin", "keep"], reason: "bin moves to Trash mail that keep keeps." }]);
  });

  it("puts every rule a Trash rule clashes with in one conflict, and none of them in any other finding", () => {
    const findings = analyzeRules(
      [
        rule("keep1", { from: ["a@acme.example"] }, { addLabels: ["R"] }),
        rule("keep2", { from: ["b@acme.example"] }, { addLabels: ["R"] }),
        rule("bin", { from: ["@acme.example"] }, { trash: true }),
        rule("narrow", { from: ["c@acme.example"] }, { skipInbox: true }),
        rule("broad", { from: ["@acme.example"] }, { skipInbox: true, markRead: true }),
      ],
      new Set(["keep2"]),
    );
    expect(findings).toEqual([
      { kind: "conflict", ruleIds: ["bin", "keep1", "keep2", "narrow", "broad"], reason: "bin moves to Trash mail that keep1, keep2, narrow and broad keep." },
    ]);
  });

  it("reports a conflict even when the Trash rule also does what the other does", () => {
    const findings = analyzeRules([rule("k", { from: ["@acme.example"] }, { skipInbox: true }), rule("t", { from: ["x@acme.example"] }, { trash: true, markRead: true })], new Set());
    expect(findings).toEqual([{ kind: "conflict", ruleIds: ["t", "k"], reason: "t moves to Trash mail that k keeps." }]);
  });

  it("never removes a rule in favour of one that is itself unused", () => {
    const findings = analyzeRules(
      [rule("narrow", { from: ["billing@acme.example"] }, { skipInbox: true }), rule("broad", { from: ["@acme.example"] }, { skipInbox: true })],
      new Set(["broad"]),
    );
    expect(findings).toEqual([{ kind: "unused", ruleId: "broad" }]);
  });

  it("proposes merging sender-only rules with the same actions into one", () => {
    const findings = analyzeRules(
      [
        rule("r1", { from: ["a@one.example"] }, { skipInbox: true }),
        rule("r2", { from: ["B@two.example"] }, { skipInbox: true }),
        rule("r3", { from: ["c@three.example"], subjectWords: "x" }, { skipInbox: true }),
        rule("r4", { from: ["d@four.example"] }, { skipInbox: true, markRead: true }),
      ],
      new Set(),
    );
    expect(findings).toEqual([{ kind: "merge", ruleIds: ["r1", "r2"], actions: { skipInbox: true }, senders: ["a@one.example", "b@two.example"] }]);
  });

  it("reports unused rules, and leaves them out of merges and conflicts", () => {
    const findings = analyzeRules(
      [
        rule("r1", { from: ["a@one.example"] }, { skipInbox: true }),
        rule("r2", { from: ["b@two.example"] }, { skipInbox: true }),
        rule("r3", { from: ["c@three.example"] }, { skipInbox: true }),
      ],
      new Set(["r3"]),
    );
    expect(findings).toEqual([
      { kind: "unused", ruleId: "r3" },
      { kind: "merge", ruleIds: ["r1", "r2"], actions: { skipInbox: true }, senders: ["a@one.example", "b@two.example"] },
    ]);
  });

  it("reports each rule once: an unused duplicate is unused, and isn't also covered or merged", () => {
    const findings = analyzeRules(
      [
        rule("r1", { from: ["a@one.example"] }, { skipInbox: true }),
        rule("r2", { from: ["a@one.example"] }, { skipInbox: true }),
        rule("r3", { from: ["@one.example"] }, { skipInbox: true }),
      ],
      new Set(["r2"]),
    );
    expect(findings).toEqual([
      { kind: "unused", ruleId: "r2" },
      { kind: "covered", remove: "r1", by: "r3" },
    ]);
  });

  it("finds nothing in rules that don't touch", () => {
    expect(analyzeRules([rule("r1", { from: ["a@one.example"] }, { skipInbox: true }), rule("r2", { to: ["x@two.example"] }, { star: true })], new Set())).toEqual([]);
  });
});
