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

  it("ignores code fences, so a command block or captured output never blocks", () => {
    const text = "```text\nR1 weird\n```\n\n**Assumptions**\nNone\n\n**Needs you**\n- **N1.** Run this:\n\n```powershell\n& {\n- x\n}\n```";
    expect(reply(text).code).toBe(0);
  });

  it("does not count an Assumptions section that is only inside a code fence", () => {
    expect(reply("Done.\n\n```\n**Assumptions**\nNone\n```").code).toBe(2);
  });

  it("allows option lists under a numbered item, nested or at column 0", () => {
    const text = [
      "**Assumptions**", "None", "", "**Needs you**",
      "**N1.** Pick a name.", "1. Option a does x.", "2. Option b does y.",
      "- **N2.** Pick a port.", "\t- Option 80", " - Option 443",
    ].join("\n");
    expect(reply(text).code).toBe(0);
  });

  it("lets prose mention an item number without a delimiter", () => {
    expect(reply("N3 is now answered, thanks.\n\n**Assumptions**\nNone").code).toBe(0);
  });

  it("accepts a heading with its content on the same line", () => {
    expect(reply("Done.\n\n**Assumptions** -- None").code).toBe(0);
    expect(reply("Done.\n\n**Assumptions:** None").code).toBe(0);
    expect(reply("Done.\n\n**Results**:\n- **R1.** Merged.\n\nAssumptions: None").code).toBe(0);
    expect(reply("Done.\n\n## Needs you (1)\n- **N1.** \"Pick\" a or b.\n\n__Assumptions__\nNone").code).toBe(2); // out of order
  });

  it("counts a fully bold item line as an item, not a heading", () => {
    expect(reply("**Assumptions**\nNone\n\n**Needs you**\n\n**N1. Which merge strategy?**\nText.\n- Option 1\n- Option 2").code).toBe(0);
  });

  it("keeps a section open across a bold sub-heading", () => {
    expect(reply("**Assumptions**\nNone\n\n**Needs you**\n**N1.** Pick.\n**Options:**\n- a\n- b\n\n**N2.** Other.").code).toBe(0);
  });

  it("accepts Markdown and bold headings with trailing text", () => {
    for (const h of ["## Assumptions: None", "### Assumptions -- None", "**Assumptions: None**", "## \u2705 Assumptions\nNone"]) {
      expect(reply(`Done.\n\n${h}`).code).toBe(0);
    }
    expect(reply("## Results (2 items)\n- R1. a\n- R2. b\n\n## Needs you \u2014 1 open\n- N1. pick a or b\n\n**Assumptions**\nNone").code).toBe(2); // order only
    expect(reply("## Results (2 items)\n- R1. a\n- R2. b\n\n**Assumptions**\nNone\n\n## Needs you \u2014 1 open\n- N1. pick a or b").code).toBe(0);
  });

  it("treats prose that starts with a section name as prose", () => {
    expect(reply("**Results**\n- R1. x\nClosed: issue 12 after merge.\nResults: 5 passed.\n\n**Assumptions**\nNone").code).toBe(0);
  });

  it("accepts a single-hyphen label and a label alone on its line", () => {
    expect(reply("**Results**\n- R1 - did it\n\n**Assumptions**\nNone\n\n**Questions**\n**Q1.**\n\"Why skipped?\" Because.").code).toBe(0);
  });

  it("requires the quote at the start of a Q item", () => {
    expect(reply(GOOD.replace("\"Why did it fail?\" The token", "The token; see the \"auth\" module")).code).toBe(2);
    expect(reply(GOOD.replace("\"Why did it fail?\"", "*Why did it fail?*")).code).toBe(0);
  });

  it("never blocks a call whose text is missing or not a string", () => {
    expect(run("mcp__hearthbot__post_message", {}).code).toBe(0);
    expect(run("mcp__hearthbot__post_message", { text: { a: 1 } }).code).toBe(0);
    const garbage = spawnSync(process.execPath, [HOOK], { input: "not json", encoding: "utf8" });
    expect(garbage.status).toBe(0);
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

  it("accepts common N-number prefixes on a card", () => {
    for (const q of ["**N3:** Which?", "(N3) Which?", "N3 \u2014 Which?", "N3 - Which?"]) expect(card(q).code).toBe(0);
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
