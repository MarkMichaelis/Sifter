import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./release.sh", import.meta.url));

/** What the fake Cloud Run does; `fail` names a step that fails. */
interface World {
  /** Revision name to image, oldest first; empty when the service doesn't exist. */
  revisions: Record<string, string>;
  /** Revision name (or LATEST) to percent. */
  traffic: Record<string, number>;
  ready: string;
  fail?: "list" | "describe" | "probe" | "silent" | "promote" | "unserved" | "restore";
}

/** A small Cloud Run: a new revision gets traffic only when it is ready and the traffic follows LATEST. */
const FAKE_GCLOUD = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CALLS, args.join(" ") + "\\n");
const w = JSON.parse(fs.readFileSync(process.env.FAKE_WORLD, "utf8"));
const save = () => fs.writeFileSync(process.env.FAKE_WORLD, JSON.stringify(w));
const flag = (name) => args.find((a) => a.startsWith(name + "="))?.slice(name.length + 1);
const die = (message) => { console.error("ERROR: " + message); process.exit(1); };
const names = Object.keys(w.revisions);
const command = args.filter((a) => !a.startsWith("--")).join(" ");
if (command === "run services list") {
  if (w.fail === "list") die("PERMISSION_DENIED");
  if (names.length) console.log("sifter");
} else if (command === "run services describe sifter") {
  if (w.fail === "describe") die("UNAVAILABLE");
  const traffic = Object.entries(w.traffic).map(([name, percent]) =>
    name === "LATEST" ? { latestRevision: true, revisionName: w.ready, percent } : { revisionName: name, percent });
  traffic.push({ revisionName: names[0], tag: "old" });
  console.log(JSON.stringify({ status: { latestCreatedRevisionName: names.at(-1), latestReadyRevisionName: w.ready, traffic } }));
} else if (command.startsWith("run revisions describe ")) {
  console.log(w.revisions[args[3]] ?? die("NOT_FOUND"));
} else if (command === "run deploy sifter") {
  const name = "sifter-" + (names.length + 1);
  w.revisions[name] = flag("--image");
  if (!names.length) w.traffic = { LATEST: 100 };
  if (w.fail !== "probe" && w.fail !== "silent") w.ready = name;
  save();
  if (w.fail === "probe") die("The user-provided container failed the configured startup probe checks.");
} else if (command === "run services update-traffic sifter") {
  const back = flag("--to-revisions");
  if (back) {
    if (w.fail === "restore") die("UNAVAILABLE");
    w.traffic = Object.fromEntries(back.split(",").map((p) => p.split("=")).map(([n, p]) => [n, Number(p)]));
  } else if (args.includes("--to-latest")) {
    if (w.fail !== "unserved") w.traffic = { LATEST: 100 };
    save();
    if (w.fail === "promote" || w.fail === "restore") die("DEADLINE_EXCEEDED");
  } else die("unknown traffic change");
  save();
} else die("unexpected command: " + args.join(" "));
`;

let dir: string;
let commits: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sifter-release-"));
  writeFileSync(join(dir, "gcloud"), FAKE_GCLOUD);
  chmodSync(join(dir, "gcloud"), 0o755);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  commits = ["one", "two", "three"].map((message) => {
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  });
});

const image = (commit: string) => `region-docker.pkg.dev/p/sifter/service:${commit}`;
const live = (): World => ({ revisions: { "sifter-1": image(commits[0]!) }, traffic: { LATEST: 100 }, ready: "sifter-1" });

/** Releases a commit, and returns how the script ended and which revisions have traffic then. */
function release(commit: string, world: World) {
  const worldFile = join(dir, "world.json");
  const callsFile = join(dir, "calls.txt");
  writeFileSync(worldFile, JSON.stringify(world));
  const run = spawnSync("bash", [script], {
    cwd: dir,
    encoding: "utf8",
    input: "",
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_WORLD: worldFile, FAKE_CALLS: callsFile,
      COMMIT: commit, IMAGE: image(commit), REGION: "region", RUNTIME_SA: "runtime@p.iam.gserviceaccount.com",
    },
  });
  const after = JSON.parse(readFileSync(worldFile, "utf8")) as World;
  const serving = Object.fromEntries(
    Object.entries(after.traffic).filter(([, p]) => p > 0).map(([n, p]) => [n === "LATEST" ? after.ready : n, p]),
  );
  const calls = existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n") : [];
  return { code: run.status, output: run.stdout + run.stderr, serving, traffic: after.traffic, calls };
}

describe("release.sh", () => {
  it("gives all traffic to the new revision", () => {
    const { code, serving, traffic } = release(commits[1]!, live());
    expect(code).toBe(0);
    expect(serving).toEqual({ "sifter-2": 100 });
    // Later changes of the service (such as the setup script's) must serve too.
    expect(traffic).toEqual({ LATEST: 100 });
  });

  it("makes Cloud Run ask /health before the new revision gets mail", () => {
    const deploy = release(commits[1]!, live()).calls.find((c) => c.startsWith("run deploy"))!;
    expect(deploy).toMatch(/--startup-probe=\S*httpGet\.path=\/health/);
    expect(deploy).not.toContain("no-deploy-health-check");
    expect(deploy).not.toContain("--allow-unauthenticated");
  });

  it("makes the first release, when the service doesn't exist yet", () => {
    const { code, serving } = release(commits[0]!, { revisions: {}, traffic: {}, ready: "" });
    expect(code).toBe(0);
    expect(serving).toEqual({ "sifter-1": 100 });
  });

  it("takes over from a revision that someone pinned by hand", () => {
    const { code, serving } = release(commits[1]!, { ...live(), traffic: { "sifter-1": 100 } });
    expect(code).toBe(0);
    expect(serving).toEqual({ "sifter-2": 100 });
  });

  it("fails and leaves the earlier revision serving when the new one doesn't answer", () => {
    const { code, serving, traffic, output } = release(commits[1]!, { ...live(), fail: "probe" });
    expect(code).not.toBe(0);
    expect(serving).toEqual({ "sifter-1": 100 });
    // Traffic never moved, so it isn't pinned.
    expect(traffic).toEqual({ LATEST: 100 });
    expect(output).toContain("::error::");
  });

  it("gives traffic back to the earlier revision when a step fails after traffic moved", () => {
    const { code, serving } = release(commits[1]!, { ...live(), fail: "promote" });
    expect(code).not.toBe(0);
    expect(serving).toEqual({ "sifter-1": 100 });
  });

  it("gives back a split between two revisions as it was", () => {
    const world: World = {
      revisions: { "sifter-1": image(commits[0]!), "sifter-2": image(commits[0]!) },
      traffic: { "sifter-1": 30, "sifter-2": 70 }, ready: "sifter-2", fail: "promote",
    };
    const { code, serving } = release(commits[1]!, world);
    expect(code).not.toBe(0);
    expect(serving).toEqual({ "sifter-1": 30, "sifter-2": 70 });
  });

  it("fails when the newest revision isn't ready, though gcloud reported success", () => {
    const { code, serving } = release(commits[1]!, { ...live(), fail: "silent" });
    expect(code).not.toBe(0);
    expect(serving).toEqual({ "sifter-1": 100 });
  });

  it("fails when the new revision is ready but has no traffic", () => {
    const { code, serving } = release(commits[1]!, { ...live(), traffic: { "sifter-1": 100 }, fail: "unserved" });
    expect(code).not.toBe(0);
    expect(serving).toEqual({ "sifter-1": 100 });
  });

  it("says so when it can't give traffic back", () => {
    const { code, output } = release(commits[1]!, { ...live(), fail: "restore" });
    expect(code).not.toBe(0);
    expect(output).toMatch(/::error::.*could not.*sifter-1=100/i);
  });

  it.each(["list", "describe"] as const)("changes nothing when it can't read what serves now (%s)", (fail) => {
    const { code, calls } = release(commits[1]!, { ...live(), fail });
    expect(code).not.toBe(0);
    expect(calls.join("\n")).not.toMatch(/run deploy|update-traffic/);
  });

  it("doesn't replace a newer commit with an older one", () => {
    const world = { ...live(), revisions: { "sifter-1": image(commits[2]!) } };
    const { code, output, calls } = release(commits[1]!, world);
    expect(code).toBe(0);
    expect(output).toContain("::notice::");
    expect(calls.join("\n")).not.toMatch(/run deploy|update-traffic/);
  });

  it("releases the same commit again, and over an image whose commit it doesn't know", () => {
    expect(release(commits[0]!, live()).serving).toEqual({ "sifter-2": 100 });
    expect(release(commits[0]!, { ...live(), revisions: { "sifter-1": image("unknown") } }).serving).toEqual({ "sifter-2": 100 });
  });
});
