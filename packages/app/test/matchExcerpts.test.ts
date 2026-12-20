import { describe, expect, it } from "vitest";
import { findMatches, matchTerms } from "../src/preview.js";

const shown = (excerpt: { text: string; hit: boolean }[]) => excerpt.map((s) => (s.hit ? `[${s.text}]` : s.text)).join("");

describe("findMatches", () => {
  it("counts every match in the subject and the body, word forms included, and keeps up to three excerpts", () => {
    const filler = " lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ".repeat(2);
    const body = `Our branches observe these holidays: Thanksgiving.${filler}Online banking is open every holiday. See${filler}Holiday Hours.${filler}One more holiday here.`;
    const found = findMatches("Holiday Reminder", body, ["holiday"]);
    expect(found.count).toBe(5);
    expect(found.excerpts).toHaveLength(3);
    expect(shown(found.subject)).toBe("[Holiday] Reminder");
    expect(shown(found.excerpts[0]!)).toContain("observe these [holidays]: Thanksgiving.");
    expect(shown(found.excerpts[1]!)).toContain("open every [holiday]. See");
    expect(shown(found.excerpts[2]!)).toContain("[Holiday] Hours.");
    expect(shown(found.excerpts[0]!).startsWith("…")).toBe(false);
    expect(shown(found.excerpts[1]!).startsWith("…")).toBe(true);
  });

  it("matches only at the start of a word, so 'day' does not match inside 'holiday'", () => {
    expect(findMatches("", "holiday today day", ["day"]).count).toBe(1);
  });

  it("treats the sender's text as text: markers and regex characters in it change nothing", () => {
    const found = findMatches("", "a **b** c (x+) d", ["x+", "b"]);
    expect(found.count).toBe(2);
    expect(found.excerpts.map(shown)).toEqual(["a **[b]** c ([x+]) d"]);
  });

  it("gives nothing when no term is found", () => {
    expect(findMatches("Hello", "world", ["holiday"])).toEqual({ count: 0, subject: [{ text: "Hello", hit: false }], excerpts: [] });
  });
});

describe("matchTerms", () => {
  it("takes the words of the search, leaving out OR, negated words and one-letter words", () => {
    expect(matchTerms(['"Giving Receipt" OR holiday -spam a'])).toEqual(["Giving", "Receipt", "holiday"]);
  });
});
