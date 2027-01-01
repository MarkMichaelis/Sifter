import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const setup = fileURLToPath(new URL("./Setup-GoogleCloud.ps1", import.meta.url));

/** Runs the setup script against a fake gcloud in a project that has nothing yet, and returns the commands it ran. */
function run({ afterDeploy = false, signInVersion = "", signInSecret = true, mcp = false } = {}): { commands: string[]; output: string } {
  const file = join(mkdtempSync(join(tmpdir(), "sifter-setup-")), "run.ps1");
  writeFileSync(
    file,
    `
$global:commands = @()
function gcloud {
    $line = $args -join ' '
    $global:commands += $line
    $global:LASTEXITCODE = 0
    if ($line -match '^projects describe') { return '123' }
    if ($line -match 'status.url') { return 'https://sifter.example' }
    if ($line -match 'containers\\[0\\].image') { return 'registry/service:abc' }
    if ($line -match '^secrets .*sifter-sign-in' -and $${afterDeploy} -and -not $${signInSecret}) { $global:LASTEXITCODE = 1; return 'NOT_FOUND' }
    if ($line -match '^secrets versions access latest --secret sifter-sign-in') { return '{"clientSecret":"the-client-secret"${mcp ? ',"mcpBaseUrl":"https://mcp.example"' : ""}}' }
    if ($line -match '^secrets versions list sifter-sign-in') { return '${signInVersion}' }
    if ($line -match '^secrets versions list') { return '1' }
    if ($line -match 'oauth2ClientId') { return '42' }
    if ($line -match ' describe ' -and -not ($line -match '^(run|secrets) ' -and $${afterDeploy})) { $global:LASTEXITCODE = 1; return 'NOT_FOUND' }
}
function Invoke-RestMethod { @{ id = 7 } }
& '${setup.replace(/'/g, "''")}' -ProjectId my-sifter -GitHubRepository me/Sifter ${afterDeploy ? "-AfterDeploy" : ""}
$global:commands | ForEach-Object { "RAN=$_" }
`,
  );
  const output = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", file], { encoding: "utf8" });
  return { commands: [...output.matchAll(/^RAN=(.*)$/gm)].map((m) => m[1]!.trim()), output };
}

const CONNECT = "serviceAccount:sifter-connect@my-sifter.iam.gserviceaccount.com";
const RUNTIME = "serviceAccount:sifter-runtime@my-sifter.iam.gserviceaccount.com";

describe("Setup-GoogleCloud.ps1", { timeout: 30_000 }, () => {
  it("gives the public service only what it needs to store a sign-in, and never the right to read one", () => {
    const { commands, output } = run();
    const granted = commands.filter((c) => c.includes(CONNECT)).map((c) => `${c.split(" ").slice(0, 2).join(" ")} ${/--role (\S+)/.exec(c)![1]}`);
    expect(granted.sort()).toEqual([
      "kms keys roles/cloudkms.cryptoKeyEncrypter",
      "projects add-iam-policy-binding roles/datastore.user",
      "secrets add-iam-policy-binding roles/secretmanager.secretAccessor",
    ]);
    const database = commands.find((c) => c.includes(CONNECT) && c.includes("datastore.user"))!;
    expect(database).toContain("--condition expression=resource.name=='projects/my-sifter/databases/sifter-sign-in',title=");
    expect(commands.find((c) => c.includes(CONNECT) && c.startsWith("secrets"))).toContain("sifter-sign-in");
    expect(commands.find((c) => c.includes("cryptoKeyDecrypter"))).toContain(RUNTIME);
    expect(commands.filter((c) => c.startsWith("firestore databases create")).map((c) => c.split(" ")[4])).toEqual(["(default)", "sifter-sign-in"]);
    expect(output).toContain("https://sifter-connect-123.us-west1.run.app/oauth/callback");
  });

  it("leaves sign-in off while its settings have no version", () => {
    const { commands } = run({ afterDeploy: true });
    expect(commands.join("\n")).not.toMatch(/run deploy|etc\/sifter-sign-in/);
  });

  it("still finishes in a project set up before sign-in existed", () => {
    const { commands, output } = run({ afterDeploy: true, signInSecret: false });
    expect(output).toContain("Done.");
    expect(output).toContain("run this script once without -AfterDeploy");
    expect(commands.join("\n")).not.toMatch(/run deploy|etc\/sifter-sign-in/);
  });

  it("gives the worker the sign-in settings, then makes the public service with its own account and entry point", () => {
    const { commands } = run({ afterDeploy: true, signInVersion: "1" });
    const mount = commands.findIndex((c) => c.startsWith("run services update sifter ") && c.includes("/etc/sifter-sign-in/config.json=sifter-sign-in:latest"));
    const deploy = commands.findIndex((c) => c.startsWith("run deploy sifter-connect "));
    expect(mount).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(mount);
    for (const part of ["--image registry/service:abc", "--service-account sifter-connect@my-sifter.iam", "--command node --args packages/service/dist/connect.js", "--no-invoker-iam-check"]) {
      expect(commands[deploy]).toContain(part);
    }
    // Only the public service is public.
    expect(commands.filter((c) => /invoker-iam-check|allUsers|allow-unauthenticated/.test(c))).toHaveLength(1);
  });

  it("makes the MCP service too once the settings name its address, and never shows the client's secret", () => {
    const { commands, output } = run({ afterDeploy: true, signInVersion: "1", mcp: true });
    const deploy = commands.find((c) => c.startsWith("run deploy sifter-mcp "))!;
    for (const part of ["--service-account sifter-runtime@my-sifter.iam", "--command node --args packages/service/dist/mcp.js", "--no-invoker-iam-check", "/etc/sifter/config.json=sifter-config:latest,/etc/sifter-sign-in/config.json=sifter-sign-in:latest"]) {
      expect(deploy).toContain(part);
    }
    expect(output).toContain("https://mcp.example/mcp");
    expect(output).not.toContain("the-client-secret");
    expect(commands.join("\n")).not.toContain("services delete");
  });

  it("removes the MCP service once the settings no longer name its address, since it couldn't start", () => {
    const { commands } = run({ afterDeploy: true, signInVersion: "1" });
    expect(commands.filter((c) => c.includes(" delete "))).toEqual([expect.stringMatching(/^run services delete sifter-mcp /)]);
  });
});
