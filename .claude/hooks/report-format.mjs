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

const DASH = String.raw`(?::|--|-(?=\s)|—|–)`;

// An item label such as **R1.**, R1:, R1 -, `A1`, or a label alone on its line.
const LABEL = new RegExp(
  String.raw`^(?:[-*+]\s+|\d+[.)]\s+)?[*_\x60]*([RANQ])(\d+)(?:[*_\x60]*\s*(?:[.)]|${DASH})|[*_\x60]+(?=\s|$)|\s*$)[*_\x60]*\s*(.*)$`,
);

/**
 * Parses a heading line. Returns { section, rest } when the line opens a report
 * section (rest is any content on the same line), { section: null } for another
 * Markdown (#) heading, and undefined for an ordinary line.
 */
function headingOf(line) {
  const trimmed = line.trim();
  if (LABEL.test(trimmed)) return undefined; // an item, even when it is all bold
  const hash = /^#{1,6}\s+(.*)$/.exec(trimmed);
  let body = hash ? hash[1] : trimmed;
  let rest = "";
  const bold = /^(\*\*|__)(.+?)\1(.*)$/.exec(body);
  if (bold) [body, rest] = [bold[2], bold[3]];
  const split = new RegExp(String.raw`^([^:—–]+?)\s*${DASH}\s*(.*)$`).exec(body);
  if (split) [body, rest] = [split[1], `${split[2]} ${rest}`];
  const title = body.replace(/^[^A-Za-z]+/, "").replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase();
  rest = rest.replace(new RegExp(String.raw`^\s*:?\s*(?:\(.*?\))?\s*${DASH}?\s*`), "").trim();
  const section = SECTIONS.find((s) => s.name.toLowerCase() === title);
  if (section) {
    // An unmarked "Results: 5 passed." is prose; only "Name:" with nothing, None or an item opens a section.
    const marked = hash || bold;
    if (!marked && !(split || /^[A-Za-z ]+$/.test(trimmed))) return undefined;
    if (!marked && rest && !isNone(rest) && !LABEL.test(rest)) return undefined;
    return { section, rest };
  }
  return hash ? { section: null, rest: "" } : undefined;
}

function labelOf(line) {
  const match = LABEL.exec(line);
  return match ? { letter: match[1], rest: match[3] } : null;
}

function isListItem(line) {
  return /^(?:[-*+]|\d+[.)])\s+/.test(line);
}

function isNone(line) {
  return /^(?:[-*+]\s+)?[*_]*none\b/i.test(line.trim());
}

const QUOTE = /^["\u201C'\u2018>*_]/;
const QUOTE_PROBLEM = "Each Q item opens with a short quote of the user's question, in quotation marks.";

function checkReply(text) {
  const problems = [];
  const seen = [];
  const counts = new Map();
  let current = null;
  let inFence = false;

  let pendingQuote = false;

  const checkLine = (line) => {
    if (pendingQuote) {
      pendingQuote = false;
      if (!QUOTE.test(line)) problems.push(QUOTE_PROBLEM);
      return;
    }
    const label = labelOf(line);
    if (!current) {
      if (label) problems.push(`"${line.slice(0, 40)}" carries an item number outside its report section. Put ${label.letter} items under their section heading.`);
      return;
    }
    if (current.name === "Assumptions" && isNone(line)) {
      counts.set(current.name, counts.get(current.name) + 1);
      return;
    }
    if (!label) {
      // A list after a numbered item is that item's own list, such as its options.
      if (isListItem(line) && counts.get(current.name) === 0) {
        problems.push(`An item under ${current.name} has no ${current.letter} number: "${line.slice(0, 40)}". Number it ${current.letter}1, ${current.letter}2, ...`);
      }
      return;
    }
    if (label.letter !== current.letter) {
      problems.push(`An item under ${current.name} is numbered with ${label.letter}; items there use ${current.letter} numbers.`);
      return;
    }
    counts.set(current.name, counts.get(current.name) + 1);
    if (current.name === "Questions") {
      if (label.rest === "") pendingQuote = true; // the quote may start the next line
      else if (!QUOTE.test(label.rest)) problems.push(QUOTE_PROBLEM);
    }
  };

  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || raw.trim() === "" || /^\s/.test(raw)) continue; // fenced, blank and nested lines
    if (/^([-*_])(\s*\1){2,}\s*$/.test(raw)) continue; // horizontal rule
    const heading = headingOf(raw);
    if (heading !== undefined) {
      current = heading.section;
      if (current) {
        seen.push(current);
        if (!counts.has(current.name)) counts.set(current.name, 0);
        if (heading.rest) checkLine(heading.rest);
      }
      continue;
    }
    checkLine(raw.trim());
  }

  if (pendingQuote) problems.push(QUOTE_PROBLEM);
  if (!seen.some((s) => s.name === "Assumptions")) {
    problems.push("The Assumptions section is missing. Add it, with A1, A2, ... or \"None\".");
  } else if (counts.get("Assumptions") === 0) {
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

function checkCard(question) {
  return /^\s*(?:\*\*|\()?N\d+(?:[:.]\*\*|\*\*:?|\)|\s*(?:[:.\-]|—|–))/.test(question)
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
  const field = tool === REPLY_TOOL ? args.text : tool === CARD_TOOL ? args.question : undefined;
  if (typeof field !== "string" || field.trim() === "") process.exit(0); // nothing we can check
  const problems = tool === REPLY_TOOL ? checkReply(field) : checkCard(field);
  if (problems.length === 0) process.exit(0);
  process.stderr.write(`Report format check failed:\n- ${problems.join("\n- ")}\n\n${FORMAT}\n`);
  process.exit(2);
}

main();
