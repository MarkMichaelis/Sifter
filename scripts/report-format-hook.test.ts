import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HOOK = fileURLToPath(new URL("../.claude/hooks/report-format.mjs", import.meta.url));

function run(toolName: string, toolInput: unknown): { code: number | null; stderr: string } {
  const result = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput }),
    encoding: "utf8",
  });
  return { code: result.status, stderr: result.stderr };
}

const reply = (text: string) => run("mcp__hearthbot__post_message", { text });

const GOOD = [
  "The fix is merged.",
  "",
  "**Results**",
  "- **R1.** Merged PR 12.",
  "",
  "**Assumptions**",
  "- **A1.** I kept the old default.",
  "",
  "**Closed**",
  "- **N1.** You chose option 2; I built it.",
  "",
  "**Needs you**",
  "- **N2.** Pick a name. Options: a or b. I recommend a. Reply \"N2: a\".",
  "",
  "**Questions**",
  "- **Q1.** \"Why did it fail?\" The token had expired.",
].join("\n");

describe("the report-format hook on replies", () => {
  it("lets a full numbered report through", () => {
    expect(reply(GOOD).code).toBe(0);
  });

  it("lets a short report through when Assumptions says None", () => {
    expect(reply("Done, PR 12 is merged.\n\n**Assumptions**\nNone").code).toBe(0);
  });

  it("accepts markdown headings and a None list item", () => {
    expect(reply("Done.\n\n### Results\n1. R1. Merged.\n\n## Assumptions:\n- None").code).toBe(0);
  });

  it("blocks a reply with no Assumptions section and says why", () => {
    const result = reply("Done, PR 12 is merged.");
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/Assumptions/);
  });

  it("blocks an empty Assumptions section", () => {
    expect(reply("Done.\n\n**Assumptions**\n\n**Questions**\n- **Q1.** \"Why?\" Because.").code).toBe(2);
  });

  it("blocks an unnumbered item in a report section", () => {
    const result = reply(GOOD.replace("- **R1.** Merged PR 12.", "- Merged PR 12."));
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/Results/);
    expect(result.stderr).toMatch(/R1/);
  });

  it("blocks an item numbered with the wrong letter for its section", () => {
    expect(reply(GOOD.replace("**N2.** Pick", "**A2.** Pick")).code).toBe(2);
  });

  it("allows only N numbers in Closed", () => {
    expect(reply(GOOD.replace("**N1.** You chose", "**R1.** You chose")).code).toBe(2);
  });

  it("blocks sections out of order", () => {
    const swapped = "Done.\n\n**Questions**\n- **Q1.** \"Why?\" Because.\n\n**Assumptions**\nNone";
    const result = reply(swapped);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/order/i);
  });

  it("blocks a Q item that does not quote the question", () => {
    const result = reply(GOOD.replace("\"Why did it fail?\" The token", "The token"));
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/quote/i);
  });

  it("blocks a Q number used as a label outside the Questions section", () => {
    expect(reply("**Q1.** The token had expired.\n\n**Assumptions**\nNone").code).toBe(2);
  });
});

describe("the report-format hook on decision cards", () => {
  const card = (question: string) => run("mcp__hearthbot__request_decision", { question, options: [], recommended: 0 });

  it("lets a card through when its question starts with its N number", () => {
    expect(card("N3: Which name should the tool use?").code).toBe(0);
  });

  it("blocks a card without an N number", () => {
    const result = card("Which name should the tool use?");
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/N\d|N number/);
  });
});

describe("the report-format hook on other tools", () => {
  it("ignores every other tool", () => {
    expect(run("Bash", { command: "ls" }).code).toBe(0);
  });

  it("is wired in the project settings for exactly the reply and card tools", () => {
    const settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8")) as {
      hooks: { PreToolUse?: { matcher: string; hooks: { command: string }[] }[] };
    };
    const entries = settings.hooks.PreToolUse ?? [];
    const wired = entries.filter((e) => e.hooks.some((h) => h.command.includes("report-format.mjs")));
    expect(wired.map((e) => e.matcher)).toEqual(["mcp__hearthbot__post_message|mcp__hearthbot__request_decision"]);
  });
});
