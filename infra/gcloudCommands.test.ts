import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const helper = fileURLToPath(new URL("./GcloudCommands.ps1", import.meta.url));

/**
 * Runs Invoke-Gcloud against a fake gcloud that fails with the given outputs
 * first and then succeeds. Prints the call count, then the result or the error.
 */
function runWithFakeGcloud(failures: string[]): { calls: number; result: string } {
  const failureList = failures.map((f) => `'${f.replace(/'/g, "''")}'`).join(",");
  const script = `
$ErrorActionPreference = 'Stop'
$ProjectId = 'test-project'
. '${helper.replace(/'/g, "''")}'
$script:GcloudRetryDelaysSeconds = @(0, 0, 0, 0, 0)
$global:failures = @(${failureList})
$global:calls = 0
function gcloud {
    $global:calls++
    if ($global:calls -le $global:failures.Count) {
        $global:LASTEXITCODE = 1
        return $global:failures[$global:calls - 1]
    }
    $global:LASTEXITCODE = 0
    'done'
}
try { $r = Invoke-Gcloud projects add-iam-policy-binding test-project } catch { $r = "THREW: $($_.Exception.Message)" }
"CALLS=$global:calls"
"RESULT=$r"
`;
  const out = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
  });
  const calls = /^CALLS=(\d+)$/m.exec(out)?.[1];
  const result = out.slice(out.indexOf("RESULT=") + "RESULT=".length).trim();
  return { calls: Number(calls), result };
}

const conflict =
  "ERROR: (gcloud.projects.add-iam-policy-binding) Resource in projects [test-project:setIamPolicy] is the subject of a conflict: There were concurrent policy changes. Please retry the whole read-modify-write with exponential backoff.";

// Each test starts PowerShell; a cold start on a fresh CI runner can take longer than
// Vitest's 5 s default, so allow for it.
describe("Invoke-Gcloud", { timeout: 30_000 }, () => {
  it("retries a concurrent IAM policy change and returns the later success", () => {
    const { calls, result } = runWithFakeGcloud([conflict, conflict]);
    expect(calls).toBe(3);
    expect(result).toBe("done");
  });

  it("gives up after its retries when the conflict keeps happening", () => {
    const { calls, result } = runWithFakeGcloud(Array(10).fill(conflict));
    expect(calls).toBe(6);
    expect(result).toContain("THREW:");
    expect(result).toContain("concurrent policy changes");
  });

  it("does not retry any other failure", () => {
    const { calls, result } = runWithFakeGcloud(["ERROR: PERMISSION_DENIED"]);
    expect(calls).toBe(1);
    expect(result).toContain("PERMISSION_DENIED");
  });
});

/**
 * Runs Initialize-FirestoreDatabase against a fake gcloud whose project has a
 * database of `type`, or none. Returns the gcloud commands run and the error.
 */
function setUpFirestore(type: string | undefined): { commands: string[]; result: string } {
  const script = `
$ErrorActionPreference = 'Stop'
$ProjectId = 'test-project'
. '${helper.replace(/'/g, "''")}'
$global:commands = @()
function gcloud {
    $global:commands += ($args -join ' ')
    $global:LASTEXITCODE = 0
    if ($args[2] -eq 'describe') {
        ${type === undefined ? "$global:LASTEXITCODE = 1; return 'ERROR: NOT_FOUND: The database (default) does not exist'" : `return '${type}'`}
    }
}
try { Initialize-FirestoreDatabase -Location us-west1; $r = 'ok' } catch { $r = "THREW: $($_.Exception.Message)" }
$global:commands | ForEach-Object { "RAN=$_" }
"RESULT=$r"
`;
  const out = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
  return {
    commands: [...out.matchAll(/^RAN=(.*)$/gm)].map((m) => m[1]!.trim()),
    result: out.slice(out.indexOf("RESULT=") + "RESULT=".length).trim(),
  };
}

describe("Initialize-FirestoreDatabase", { timeout: 30_000 }, () => {
  it("creates a Native mode database when the project has none", () => {
    const { commands, result } = setUpFirestore(undefined);
    expect(result).toBe("ok");
    expect(commands.at(-1)).toContain("firestore databases create --database (default) --location us-west1 --type firestore-native");
  });

  it("keeps an existing Native mode database", () => {
    const { commands, result } = setUpFirestore("FIRESTORE_NATIVE");
    expect(result).toBe("ok");
    expect(commands.some((c) => c.includes("create"))).toBe(false);
  });

  it("stops at an existing database in Datastore mode, and says how to fix it", () => {
    const { commands, result } = setUpFirestore("DATASTORE_MODE");
    expect(result).toContain("THREW:");
    expect(result).toContain("DATASTORE_MODE");
    expect(result).toContain("gcloud firestore databases update --database='(default)' --type=firestore-native");
    expect(commands.some((c) => c.includes("create") || c.includes("update"))).toBe(false);
  });
});
