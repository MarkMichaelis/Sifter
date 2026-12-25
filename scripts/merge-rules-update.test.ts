import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./merge-rules-update.sh", import.meta.url));
const rulesFile = ".claude/rules/intellisdlc-global.md";
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

interface Scenario {
  pulls?: object[];
  files?: string[];
  /** The CI run that appears once the script starts CI. */
  startedRun?: object;
}

/** Runs the script against a stand-in `gh` that answers from files and applies `--jq` with the real jq. */
function run({ pulls = [{ number: 7, head: { sha: "abc123" } }], files = [rulesFile], startedRun }: Scenario) {
  const folder = mkdtempSync(join(tmpdir(), "merge-rules-"));
  folders.push(folder);
  const write = (name: string, value: unknown) => writeFileSync(join(folder, name), JSON.stringify(value));
  // An older failed run on the same commit must never count as the result.
  const oldRun = { id: 10, status: "completed", conclusion: "failure" };
  write("pulls", pulls);
  write("files", files.map((filename) => ({ filename })));
  write("runs", { workflow_runs: [oldRun] });
  write("runs-after", { workflow_runs: startedRun ? [startedRun, oldRun] : [oldRun] });
  writeFileSync(join(folder, "calls"), "");
  writeFileSync(
    join(folder, "gh"),
    `#!/usr/bin/env bash
echo "$*" >> "${folder}/calls"
filter=.
for ((i = 1; i <= $#; i++)); do [ "\${!i}" != --jq ] || { next=$((i + 1)); filter=\${!next}; }; done
case "$*" in
  */dispatches*) cp "${folder}/runs-after" "${folder}/runs"; exit 0 ;;
  */merge*) echo '{"message":"merged"}' > "${folder}/answer" ;;
  */files*) cp "${folder}/files" "${folder}/answer" ;;
  */runs*) cp "${folder}/runs" "${folder}/answer" ;;
  *) cp "${folder}/pulls" "${folder}/answer" ;;
esac
jq -r "$filter" "${folder}/answer"
`,
  );
  chmodSync(join(folder, "gh"), 0o755);
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${folder}:${process.env.PATH}`, GITHUB_REPOSITORY: "owner/repo", POLL_SECONDS: "0", MAX_POLLS: "3" },
  });
  const calls = readFileSync(join(folder, "calls"), "utf8").split("\n");
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    startedCi: calls.some((call) => call.includes("/dispatches")),
    merge: calls.find((call) => call.includes("/merge")),
  };
}

describe("merging the shared-rules update", () => {
  it("merges the tested commit after CI passes", () => {
    const result = run({ startedRun: { id: 11, status: "completed", conclusion: "success" } });
    expect(result.output).toContain("merged");
    expect(result.status).toBe(0);
    expect(result.merge).toContain("pulls/7/merge");
    expect(result.merge).toContain("sha=abc123");
  });

  it.each([
    ["CI fails", { id: 11, status: "completed", conclusion: "failure" }],
    ["CI does not finish in time", { id: 11, status: "in_progress", conclusion: null }],
    ["CI never starts", undefined],
  ])("leaves the pull request open when %s", (_, startedRun) => {
    const result = run({ startedRun });
    expect(result.status).toBe(1);
    expect(result.startedCi).toBe(true);
    expect(result.merge).toBeUndefined();
  });

  it("refuses a pull request that changes another file", () => {
    const result = run({
      files: [rulesFile, "packages/core/src/index.ts"],
      startedRun: { id: 11, status: "completed", conclusion: "success" },
    });
    expect(result.status).toBe(1);
    expect(result.startedCi).toBe(false);
    expect(result.merge).toBeUndefined();
  });

  it("does nothing when no update is open", () => {
    const result = run({ pulls: [] });
    expect(result.status).toBe(0);
    expect(result.startedCi).toBe(false);
    expect(result.merge).toBeUndefined();
  });
});
