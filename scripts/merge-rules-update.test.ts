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
  /** What each poll sees of the CI run that the script starts, in order. */
  startedRun?: object[];
  /** A run on the same commit from before; it must never count as the result. */
  oldConclusion?: string;
  proposed?: string;
}

/** Runs the script against a stand-in `gh` that answers from files and applies `--jq` with the real jq. */
function run({ pulls = [{ number: 7, head: { sha: "abc123" } }], files = [rulesFile], startedRun = [], oldConclusion = "failure", proposed = "# header\n\nthe rules\n" }: Scenario) {
  const folder = mkdtempSync(join(tmpdir(), "merge-rules-"));
  folders.push(folder);
  const write = (name: string, value: unknown) => writeFileSync(join(folder, name), JSON.stringify(value));
  const oldRun = { id: 10, status: "completed", conclusion: oldConclusion };
  write("pulls", pulls);
  write("files", files.map((filename) => ({ filename })));
  write("runs", { workflow_runs: [oldRun] });
  startedRun.forEach((state, poll) => write(`runs-${poll}`, { workflow_runs: [state, oldRun] }));
  writeFileSync(join(folder, "deployed"), "the rules\n");
  writeFileSync(join(folder, "proposed"), proposed);
  writeFileSync(join(folder, "calls"), "");
  writeFileSync(
    join(folder, "gh"),
    `#!/usr/bin/env bash
echo "$*" >> "${folder}/calls"
filter=.
for ((i = 1; i <= $#; i++)); do [ "\${!i}" != --jq ] || { next=$((i + 1)); filter=\${!next}; }; done
case "$*" in
  */dispatches*) echo 0 > "${folder}/poll"; exit 0 ;;
  *IntelliSDLC.ai/contents/*ref=deployed) cat "${folder}/deployed"; exit 0 ;;
  *owner/repo/contents/*ref=abc123) cat "${folder}/proposed"; exit 0 ;;
  */merge*) echo '{"message":"merged"}' > "${folder}/answer" ;;
  */files*) cp "${folder}/files" "${folder}/answer" ;;
  */runs*head_sha=abc123*)
    if [ -f "${folder}/poll" ]; then
      poll=$(cat "${folder}/poll"); echo $((poll + 1)) > "${folder}/poll"
      [ ! -f "${folder}/runs-$poll" ] || cp "${folder}/runs-$poll" "${folder}/runs"
    fi
    cp "${folder}/runs" "${folder}/answer" ;;
  *pulls?state=open*base=main*head=owner:chore/sync-global-rules*) cp "${folder}/pulls" "${folder}/answer" ;;
  *) echo "unexpected call: $*" >&2; exit 1 ;;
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

const queued = { id: 11, status: "queued", conclusion: null };
const running = { id: 11, status: "in_progress", conclusion: null };
const passed = { id: 11, status: "completed", conclusion: "success" };
const failed = { id: 11, status: "completed", conclusion: "failure" };

describe("merging the shared-rules update", () => {
  it("waits for CI, then merges the tested commit", () => {
    const result = run({ startedRun: [queued, running, passed] });
    expect(result.output).toContain("merged");
    expect(result.status).toBe(0);
    expect(result.merge).toContain("pulls/7/merge");
    expect(result.merge).toContain("sha=abc123");
  });

  it.each([
    ["CI fails", { startedRun: [running, failed] }],
    ["CI does not finish in time", { startedRun: [running] }],
    ["CI never starts, although an earlier run passed", { oldConclusion: "success" }],
  ])("leaves the pull request open when %s", (_, scenario) => {
    const result = run(scenario);
    expect(result.output).toContain("stays open");
    expect(result.status).toBe(1);
    expect(result.startedCi).toBe(true);
    expect(result.merge).toBeUndefined();
  });

  it("refuses a pull request that changes another file", () => {
    const result = run({ files: [rulesFile, "packages/core/src/index.ts"], startedRun: [passed] });
    expect(result.status).toBe(1);
    expect(result.startedCi).toBe(false);
    expect(result.merge).toBeUndefined();
  });

  it("leaves an old pull request open when the deployed rules have changed since", () => {
    const result = run({ proposed: "# header\n\nrules that were taken back\n", startedRun: [passed] });
    expect(result.output).toContain("does not hold the rules deployed now");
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
