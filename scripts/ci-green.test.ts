import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const jobs = new Map(
  [...ci.slice(ci.indexOf("\njobs:\n") + 7).matchAll(/^ {2}([\w-]+):\n((?: {4}.*\n|\s*\n| {2}#.*\n)*)/gm)].map((m) => [m[1]!, m[2]!]),
);

/** The shared rules sync lands an update on main when this one job passed, so it must stand for all of CI. */
describe("the ci-green job", () => {
  it("waits for every other job", () => {
    const needs = /^ {4}needs: \[(.*)\]$/m.exec(jobs.get("ci-green")!)![1]!.split(", ");
    const others = [...jobs.keys()].filter((name) => name !== "ci-green");
    expect(others).toContain("test");
    expect(needs.sort()).toEqual(others.sort());
  });

  it("reports also when another job failed", () => {
    expect(jobs.get("ci-green")).toMatch(/^ {4}if: always\(\)$/m);
  });

  it("can be started on the branch of the rules sync", () => {
    expect(ci.slice(0, ci.indexOf("\njobs:\n"))).toMatch(/^ {2}workflow_dispatch:$/m);
  });
});
