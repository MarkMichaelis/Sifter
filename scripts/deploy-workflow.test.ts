import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const deploy = read(".github/workflows/deploy.yml");

/** Evaluates an expression of the workflow, whose operators mean the same in JavaScript. */
function evaluate(expression: string, run: Record<string, unknown>, vars: Record<string, string> = {}): unknown {
  const github = {
    repository: "me/Sifter",
    run_id: 7,
    event: {
      workflow_run: { conclusion: "success", event: "push", head_branch: "main", head_repository: { full_name: "me/Sifter" }, ...run },
    },
  };
  const format = (text: string, value: unknown) => text.replace("{0}", String(value));
  return new Function("vars", "github", "format", `return (${expression});`)({ GCP_PROJECT_ID: "", ...vars }, github, format);
}

const starts = (run: Record<string, unknown> = {}, vars: Record<string, string> = { GCP_PROJECT_ID: "p" }) =>
  evaluate(/^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(deploy)![1]!, run, vars);
const group = (run: Record<string, unknown> = {}) =>
  evaluate(/^ {2}group: >-\n {4}\$\{\{([\s\S]*?)\}\}$/m.exec(deploy)![1]!, run);

const NOT_DEPLOYED: [string, Record<string, unknown>][] = [
  ["CI failed", { conclusion: "failure" }],
  ["CI was cancelled", { conclusion: "cancelled" }],
  ["a pull request from a branch named main", { event: "pull_request" }],
  ["a fork", { head_repository: { full_name: "other/Sifter" } }],
  ["another branch", { head_branch: "feature" }],
];

describe("the Deploy workflow", () => {
  it("starts only when the CI workflow completed", () => {
    const on = /^on:\n((?: {2}.*\n)+)/m.exec(deploy)![1]!;
    expect([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1])).toEqual(["workflow_run"]);
    const ci = /^name: (.*)$/m.exec(read(".github/workflows/ci.yml"))![1];
    expect(on).toContain(`workflows: [${ci}]`);
    expect(on).toContain("types: [completed]");
  });

  it("deploys after CI passed for a push to main, or for a run started by hand there", () => {
    expect(starts()).toBe(true);
    expect(starts({ event: "workflow_dispatch" })).toBe(true);
  });

  it.each(NOT_DEPLOYED)("doesn't deploy: %s", (_, run) => {
    expect(starts(run)).toBe(false);
  });

  it("runs one release at a time", () => {
    expect(group()).toBe("deploy");
    expect(group({ event: "workflow_dispatch" })).toBe("deploy");
    // A newer release waits; it doesn't stop one that is half done.
    expect(deploy).toMatch(/^ {2}cancel-in-progress: false$/m);
  });

  // GitHub keeps one waiting run per group: a run that deploys nothing would cancel a release that waits.
  it.each(NOT_DEPLOYED)("doesn't push a waiting release out of the queue: %s", (_, run) => {
    expect(group(run)).toBe("deploy-nothing-7");
  });

  it("checks that the commit is on main before it signs in", () => {
    const check = deploy.indexOf('git merge-base --is-ancestor "$COMMIT" origin/main');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(deploy.indexOf("uses: google-github-actions/auth@"));
  });

  it("skips itself until the Google Cloud variables are set", () => {
    expect(starts({}, {})).toBe(false);
  });

  it("builds and releases the commit that CI tested, not the newest one", () => {
    expect(deploy).toMatch(/^ {6}COMMIT: \$\{\{ github\.event\.workflow_run\.head_sha \}\}$/m);
    expect(deploy).toMatch(/^ {10}ref: \$\{\{ env\.COMMIT \}\}$/m);
    expect(deploy).not.toMatch(/\$\{\{[^}]*github\.sha/);
  });
});

describe("what a release is built from", () => {
  it("pins every action by commit in a workflow that can sign in to Google Cloud", () => {
    const folder = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
    const signedIn = readdirSync(folder).map((f) => read(`.github/workflows/${f}`)).filter((text) => /id-token: write/.test(text));
    expect(signedIn).toContain(deploy);
    for (const [, action] of signedIn.join("\n").matchAll(/uses: (\S+)/g)) expect(action).toMatch(/@[0-9a-f]{40}$/);
  });

  it("pins the base image by digest", () => {
    const bases = [...read("Dockerfile").matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!);
    expect(bases.length).toBeGreaterThan(0);
    for (const base of bases) expect(base).toMatch(/^node:22-slim@sha256:[0-9a-f]{64}$/);
    expect(new Set(bases).size).toBe(1);
  });
});

it("git ignores the settings file, which holds real addresses", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  expect(execFileSync("git", ["check-ignore", "sifter-config.json"], { cwd: root, encoding: "utf8" }).trim()).toBe("sifter-config.json");
});
