import { describe, expect, it } from "vitest";
import { buildConsolidationPlan, groupMembersLength, splitGroup, type PlanRule } from "../src/index.js";

const rule = (id: string, filterIds: string[], criteria: PlanRule["criteria"], actions: PlanRule["actions"]): PlanRule => ({ id, name: `Imported filter: ${id}`, filterIds, criteria, actions });

describe("building a consolidation plan", () => {
  it("numbers the items, says what each removes, and counts filters before and after", () => {
    const rules = [
      rule("keep", ["f1"], { from: ["a@one.example"] }, { skipInbox: true }),
      rule("dup", ["f2"], { from: ["a@one.example"] }, { skipInbox: true }),
      rule("old", ["f3", "f4"], { from: ["old@two.example"] }, { addLabels: ["A", "B"] }),
      rule("narrow", ["f5"], { from: ["x@three.example"] }, { markRead: true }),
      rule("broad", ["f6"], { from: ["@three.example"] }, { markRead: true }),
      rule("bin", ["f7"], { from: ["@four.example"] }, { trash: true }),
      rule("kept", ["f8"], { from: ["y@four.example"] }, { star: true }),
    ];
    const plan = buildConsolidationPlan(
      rules,
      [
        { kind: "conflict", ruleIds: ["bin", "kept"], reason: "bin moves to Trash mail that kept keeps." },
        { kind: "unused", ruleId: "old" },
        { kind: "duplicate", keep: "keep", remove: ["dup"] },
        { kind: "covered", remove: "narrow", by: "broad" },
      ],
      [],
      3,
    );
    expect(plan).toEqual({
      before: 11,
      after: 7,
      items: [
        { number: 1, kind: "unused", remove: ["old"], related: [], approvable: true },
        { number: 2, kind: "duplicate", remove: ["dup"], related: ["keep"], approvable: true },
        { number: 3, kind: "covered", remove: ["narrow"], related: ["broad"], approvable: true },
        { number: 4, kind: "conflict", remove: [], related: ["bin", "kept"], approvable: false, reason: "bin moves to Trash mail that kept keeps." },
      ],
    });
  });

  it("merges senders into a new group, named for its actions and unique among groups", () => {
    const plan = buildConsolidationPlan(
      [
        rule("r1", ["f1"], { from: ["a@one.example"] }, { addLabels: ["News"], skipInbox: true }),
        rule("r2", ["f2"], { from: ["@two.example", "B@three.example"] }, { addLabels: ["News"], skipInbox: true }),
      ],
      [{ kind: "merge", ruleIds: ["r1", "r2"], actions: { addLabels: ["News"], skipInbox: true }, senders: ["@two.example", "a@one.example", "b@three.example"] }],
      ["Imported: label News, skip inbox"],
    );
    expect(plan.items).toEqual([
      {
        number: 1,
        kind: "merge",
        remove: ["r1", "r2"],
        related: [],
        approvable: true,
        group: {
          name: "Imported: label News, skip inbox 2",
          actions: { addLabels: ["News"], skipInbox: true },
          members: [
            { kind: "domain", value: "@two.example" },
            { kind: "address", value: "a@one.example" },
            { kind: "address", value: "b@three.example" },
          ],
        },
      },
    ]);
    expect(plan).toMatchObject({ before: 2, after: 1 });
  });

  it("drops a merge that wouldn't reduce the filters, or whose senders a group can't hold exactly", () => {
    const labels = buildConsolidationPlan(
      [rule("r1", ["f1"], { from: ["a@one.example"] }, { addLabels: ["A", "B", "C"] }), rule("r2", ["f2"], { from: ["b@two.example"] }, { addLabels: ["A", "B", "C"] })],
      [{ kind: "merge", ruleIds: ["r1", "r2"], actions: { addLabels: ["A", "B", "C"] }, senders: ["a@one.example", "b@two.example"] }],
      [],
    );
    expect(labels.items).toEqual([]);
    const odd = buildConsolidationPlan(
      [rule("r1", ["f1"], { from: ["@"] }, { skipInbox: true }), rule("r2", ["f2"], { from: ["@@x.example"] }, { skipInbox: true }), rule("r3", ["f3"], { from: [`${"a".repeat(1300)}@x.example`] }, { skipInbox: true })],
      [{ kind: "merge", ruleIds: ["r1", "r2", "r3", "gone"], actions: { skipInbox: true }, senders: [] }],
      [],
    );
    expect(odd.items).toEqual([]);
  });

  it("skips findings about rules it wasn't given", () => {
    const plan = buildConsolidationPlan([rule("r1", ["f1"], { from: ["a@one.example"] }, { skipInbox: true })], [{ kind: "unused", ruleId: "gone" }, { kind: "duplicate", keep: "r1", remove: ["gone"] }], []);
    expect(plan.items).toEqual([]);
  });

  it("leaves a rule with a bare word out of a merge, since a group would match it differently", () => {
    const plan = buildConsolidationPlan(
      [
        rule("r1", ["f1"], { from: ["a@one.example"] }, { skipInbox: true }),
        rule("r2", ["f2"], { from: ["two.example"] }, { skipInbox: true }),
        rule("r3", ["f3"], { from: ["c@three.example"] }, { skipInbox: true }),
      ],
      [{ kind: "merge", ruleIds: ["r1", "r2", "r3"], actions: { skipInbox: true }, senders: ["a@one.example", "c@three.example", "two.example"] }],
      [],
    );
    expect(plan.items).toMatchObject([{ kind: "merge", remove: ["r1", "r3"], group: { members: [{ value: "a@one.example" }, { value: "c@three.example" }] } }]);
    const single = buildConsolidationPlan(
      [rule("r1", ["f1"], { from: ["a@one.example"] }, { skipInbox: true }), rule("r2", ["f2"], { from: ["two.example"] }, { skipInbox: true })],
      [{ kind: "merge", ruleIds: ["r1", "r2"], actions: { skipInbox: true }, senders: ["a@one.example", "two.example"] }],
      [],
    );
    expect(single).toEqual({ before: 2, after: 2, items: [] });
  });

  it("doesn't propose a merge whose senders are more than one group can hold", () => {
    const rules = [rule("r1", ["f1"], { from: ["a@one.example"] }, { skipInbox: true }), rule("r2", ["f2"], { from: ["b@two.example"] }, { skipInbox: true })];
    const findings = [{ kind: "merge" as const, ruleIds: ["r1", "r2"], actions: { skipInbox: true }, senders: ["a@one.example", "b@two.example"] }];
    const length = groupMembersLength([
      { kind: "address", value: "a@one.example" },
      { kind: "address", value: "b@two.example" },
    ]);
    expect(buildConsolidationPlan(rules, findings, [], 0, { maxGroupMembersLength: length }).items).toHaveLength(1);
    expect(buildConsolidationPlan(rules, findings, [], 0, { maxGroupMembersLength: length - 1 }).items).toEqual([]);
  });

  it("shares a merge too big for one group out over several, each rule whole in one of them", () => {
    const rules = Array.from({ length: 7 }, (_, i) => rule(`r${i}`, [`f${i}`], { from: [`a${i}@x.example`, `b${i}@x.example`, "shared@x.example"] }, { skipInbox: true }));
    // Too big for any group by itself, so it is left as it is.
    rules.splice(1, 0, rule("big", ["fb"], { from: Array.from({ length: 9 }, (_, i) => `big${i}@x.example`) }, { skipInbox: true }));
    // Alone in the last group, so it merges with nothing, though a group would need one filter fewer.
    rules[7] = rule("r6", ["f6", "f6b"], { from: ["a6@x.example", "b6@x.example", "shared@x.example"] }, { skipInbox: true });
    const senders = (ids: number[]) => ["shared@x.example", ...ids.flatMap((i) => [`a${i}@x.example`, `b${i}@x.example`])].sort();
    const max = groupMembersLength(senders([0, 1, 2]).map((value) => ({ kind: "address" as const, value })));
    const plan = buildConsolidationPlan(rules, [{ kind: "merge", ruleIds: rules.map((r) => r.id), actions: { skipInbox: true }, senders: [] }], [], 0, { maxGroupMembersLength: max });
    expect(plan.items.map((i) => [i.number, i.group!.name, i.remove, i.group!.members.map((m) => m.value)])).toEqual([
      [1, "Imported: skip inbox", ["r0", "r1", "r2"], senders([0, 1, 2])],
      [2, "Imported: skip inbox 2", ["r3", "r4", "r5"], senders([3, 4, 5])],
    ]);
    for (const item of plan.items) expect(groupMembersLength(item.group!.members)).toBe(max);
    expect(plan).toMatchObject({ before: 9, after: 5 });
  });

  it("puts a rule in the first group with room, so small rules after big ones still merge", () => {
    const rules = [["a", 6], ["c", 6], ["b", 1], ["d", 1]].map(([id, n]) => rule(`${id}`, [`f-${id}`], { from: Array.from({ length: Number(n) }, (_, i) => `${id}${i}@x.example`) }, { skipInbox: true }));
    const member = (r: PlanRule) => r.criteria.from!.map((value) => ({ kind: "address" as const, value }));
    const max = groupMembersLength([...member(rules[0]!), ...member(rules[2]!)]);
    const plan = buildConsolidationPlan(rules, [{ kind: "merge", ruleIds: ["a", "c", "b", "d"], actions: { skipInbox: true }, senders: [] }], [], 0, { maxGroupMembersLength: max });
    expect(plan.items.map((i) => i.remove)).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("counts once a filter that two groups need", () => {
    // Enough shared senders to fill a whole filter, which sorts first in both groups.
    const shared = Array.from({ length: 60 }, (_, i) => `a-shared-sender-${100 + i}@x.example`);
    const rules = ["p", "q", "r", "s"].map((id) => rule(id, [`f-${id}`, `g-${id}`], { from: [...shared, `z${id}@x.example`] }, { skipInbox: true }));
    const member = (ids: string[]) => [...shared, ...ids.map((id) => `z${id}@x.example`)].map((value) => ({ kind: "address" as const, value }));
    const plan = buildConsolidationPlan(rules, [{ kind: "merge", ruleIds: ["p", "q", "r", "s"], actions: { skipInbox: true }, senders: [] }], [], 0, { maxGroupMembersLength: groupMembersLength(member(["p", "q"])) });
    const filters = plan.items.flatMap((i) => splitGroup(i.group!).map((c) => JSON.stringify(c)));
    expect(plan.items).toHaveLength(2);
    expect(new Set(filters).size).toBeLessThan(filters.length);
    expect(plan.after).toBe(new Set(filters).size);
  });

  it("holds at most the merges asked for, and says how many it left out", () => {
    const rules = [{ skipInbox: true }, { star: true }, { markRead: true }].flatMap((actions, n) => [0, 1].map((i) => rule(`r${n}${i}`, [`f${n}${i}`], { from: [`a${n}${i}@x.example`] }, actions)));
    const findings = [0, 1, 2].map((n) => ({ kind: "merge" as const, ruleIds: [`r${n}0`, `r${n}1`], actions: rules[2 * n]!.actions, senders: [] }));
    expect(buildConsolidationPlan(rules, findings, [], 0, { maxMerges: 1 })).toMatchObject({ before: 6, after: 5, items: [{ remove: ["r00", "r01"] }], mergesLeftOut: 2 });
    expect(buildConsolidationPlan(rules, findings, [], 0, { maxMerges: 3 })).not.toHaveProperty("mergesLeftOut");
  });
});
