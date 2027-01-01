import { describe, expect, it } from "vitest";
import type { ImportPlan } from "@sifter/app";
import { renderConsolidationPlan } from "../src/emailAdapter.js";

const plan: ImportPlan = {
  id: "imp-1",
  account: "user@example.com",
  status: "pending",
  version: 1,
  createdAt: Date.UTC(2026, 11, 7),
  expiresAt: Date.UTC(2026, 11, 14),
  backupFileIds: ["f1", "f2"],
  unmanaged: [{ filterId: "x1", reason: "It forwards mail, which Sifter never changes." }],
  plan: {
    before: 9,
    after: 4,
    items: [
      { number: 1, kind: "unused", remove: ["r1"], related: [], approvable: true },
      { number: 2, kind: "duplicate", remove: ["r2"], related: ["r3"], approvable: true },
      { number: 3, kind: "covered", remove: ["r4"], related: ["r5"], approvable: true },
      {
        number: 4,
        kind: "merge",
        remove: ["r6", "r7"],
        related: [],
        approvable: true,
        group: { name: "Imported: skip inbox", actions: { skipInbox: true }, members: [{ kind: "address", value: "a@one.example" }, { kind: "domain", value: "@two.example" }] },
      },
      { number: 5, kind: "conflict", remove: [], related: ["r8", "r9"], approvable: false, reason: "r8 moves to Trash mail that r9 keeps." },
    ],
  },
  ruleNames: { r1: "Old", r2: "Dup", r3: "Keep", r4: 'Narrow "x" which stays', r5: "Broad", r6: "Six", r7: "Seven", r8: "Bin\nit", r9: "Kept" },
};

describe("the consolidation plan email", () => {
  it("lists each numbered item with the rules by name, the counts, what was left alone and how to answer", () => {
    expect(renderConsolidationPlan(plan)).toBe(
      [
        "Sifter backed up your Gmail filters to your Drive (JSON, and Gmail's own XML you can import in Gmail's settings) and took them over as rules. Nothing has changed yet.",
        "",
        "Gmail filters now: 9. After this plan: 4.",
        "",
        "Proposed changes:",
        '1. Remove "Old": no mail found for it in the last year.',
        '2. Remove "Dup": the same as "Keep", which stays.',
        '3. Remove "Narrow \'x\' which stays": "Broad" already does all it does, for all its mail.',
        '4. Merge "Six" and "Seven" into a new group "Imported: skip inbox" (skip inbox) with 2 senders: a@one.example, @two.example.',
        "",
        "For you to decide (approving the plan doesn't change these; send a command to change or delete one):",
        '5. "Bin it" and "Kept" overlap, and some of them move to Trash mail the others keep.',
        "",
        "Left exactly as they are, because Sifter can't manage them:",
        "- It forwards mail, which Sifter never changes.",
        "",
        'Reply "yes" to apply every proposed change, or "yes" and the numbers, such as "yes 1 2", to apply only those. This plan expires 2026-12-14 00:00 UTC; after that, reply "new plan" to get a new one.',
      ].join("\n"),
    );
  });

  it("lists at most 20 filters left alone", () => {
    const many = renderConsolidationPlan({ ...plan, unmanaged: Array.from({ length: 23 }, (_, i) => ({ filterId: `x${i}`, reason: "It forwards mail, which Sifter never changes." })) });
    expect(many.split("\n").filter((l) => l.startsWith("- It forwards"))).toHaveLength(20);
    expect(many).toContain("- and 3 more.");
  });

  it("says so when there is nothing to change", () => {
    const empty = renderConsolidationPlan({ ...plan, unmanaged: [], plan: { before: 3, after: 3, items: [] } });
    expect(empty).toContain("Gmail filters now: 3. Sifter found nothing to consolidate.");
    expect(empty).not.toContain('Reply "yes"');
  });
});
