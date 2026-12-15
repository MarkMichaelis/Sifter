#!/usr/bin/env node
// PreToolUse hook: blocks a reply or decision card that skips the numbered
// report format (Results R1, Assumptions A1 or None, Closed N1, Needs you N1,
// Questions Q1 last). See "Task Complete Summaries" in CLAUDE.md.
// Exit 0 lets the tool call run; exit 2 blocks it and shows stderr to Claude.

import { readFileSync } from "node:fs";

const REPLY_TOOL = "mcp__hearthbot__post_message";
const CARD_TOOL = "mcp__hearthbot__request_decision";

// Report sections in their required order, with the letter their items carry.
const SECTIONS = [
  { name: "Results", letter: "R" },
  { name: "Assumptions", letter: "A" },
  { name: "Closed", letter: "N" },
  { name: "Needs you", letter: "N" },
  { name: "Questions", letter: "Q" },
];

const FORMAT = [
  "Every report to the user uses the numbered format, however short:",
  "Results (R1, R2), Assumptions (A1, or None; always present), Closed (N numbers),",
  "Needs you (stable N numbers, each item self-contained), Questions (Q1, each opening",
  "with a short quote of the question) last. A decision card's question starts with",
  "its N number, for example \"N3: Which name should the tool use?\".",
  "Fix the message and send it again.",
].join("\n");

/** Returns the section a heading line opens, null for another heading, undefined for a non-heading. */
function headingOf(line) {
  const trimmed = line.trim();
  const match = /^#{1,6}\s+(.+?)\s*$/.exec(trimmed) ?? /^\*\*([^*]+)\*\*\s*$/.exec(trimmed);
  if (!match) return undefined;
  const title = match[1].replace(/\*/g, "").replace(/:\s*$/, "").trim().toLowerCase();
  return SECTIONS.find((s) => s.name.toLowerCase() === title) ?? null;
}

/** Returns { label, rest } for a top-level line that starts with an item label such as R1. */
function labelOf(line) {
  const match = /^(?:[-*+]\s+|\d+[.)]\s+)?\**([RANQ])(\d+)\b[.:)]?\**\s*(.*)$/.exec(line);
  return match ? { letter: match[1], rest: match[3] } : null;
}

function isListItem(line) {
  return /^(?:[-*+]|\d+[.)])\s+/.test(line);
}

function isNone(line) {
  return /^(?:[-*+]\s+)?\**none\b/i.test(line.trim());
}

export function checkReply(text) {
  const problems = [];
  const seen = [];
  const counts = new Map();
  let current = null;

  for (const raw of text.split(/\r?\n/)) {
    const heading = headingOf(raw);
    if (heading !== undefined) {
      current = heading;
      if (heading) {
        seen.push(heading);
        counts.set(heading.name, 0);
      }
      continue;
    }
    if (/^\s{2,}/.test(raw) || raw.trim() === "") continue; // nested lines and blanks
    const line = raw.trim();
    const label = labelOf(line);

    if (!current) {
      if (label) problems.push(`"${line.slice(0, 40)}" carries an item number outside its report section. Put ${label.letter} items under their section heading.`);
      continue;
    }

    if (current.name === "Assumptions" && isNone(line)) {
      counts.set(current.name, (counts.get(current.name) ?? 0) + 1);
      continue;
    }
    if (!label) {
      if (isListItem(line)) problems.push(`An item under ${current.name} has no ${current.letter} number: "${line.slice(0, 40)}". Number it ${current.letter}1, ${current.letter}2, ...`);
      continue;
    }
    if (label.letter !== current.letter) {
      problems.push(`An item under ${current.name} is numbered with ${label.letter}; items there use ${current.letter} numbers.`);
      continue;
    }
    counts.set(current.name, (counts.get(current.name) ?? 0) + 1);
    if (current.name === "Questions" && !/["“”>]/.test(label.rest)) {
      problems.push("Each Q item opens with a short quote of the user's question, in quotation marks.");
    }
  }

  if (!seen.some((s) => s.name === "Assumptions")) {
    problems.push("The Assumptions section is missing. Add it, with A1, A2, ... or \"None\".");
  } else if ((counts.get("Assumptions") ?? 0) === 0) {
    problems.push("The Assumptions section is empty. List A1, A2, ... or write \"None\".");
  }
  for (const [name, count] of counts) {
    if (count === 0 && name !== "Assumptions") problems.push(`The ${name} section has no numbered items. Remove it or add them.`);
  }

  const order = seen.map((s) => SECTIONS.indexOf(s));
  if (order.some((value, i) => i > 0 && value <= order[i - 1])) {
    problems.push("The sections are out of order. Use Results, Assumptions, Closed, Needs you, then Questions last, each once.");
  }
  return problems;
}

export function checkCard(question) {
  return /^\s*N\d+\s*[:.\-]/.test(question ?? "")
    ? []
    : ["The decision card's question does not start with its N number. Start it with the same N number its Needs you item has, for example \"N3: ...\"."];
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    process.exit(0); // not our input; never block on a parse failure
  }
  const tool = input?.tool_name;
  const args = input?.tool_input ?? {};
  const problems =
    tool === REPLY_TOOL ? checkReply(String(args.text ?? "")) : tool === CARD_TOOL ? checkCard(String(args.question ?? "")) : [];
  if (problems.length === 0) process.exit(0);
  process.stderr.write(`Report format check failed:\n- ${problems.join("\n- ")}\n\n${FORMAT}\n`);
  process.exit(2);
}

main();
