import { describe, expect, it } from "vitest";
import { Actions, Criteria, GmailCategory, GroupMember, LinkedContent, NotifyDetail } from "@sifter/core";
import { AiOutputError, INTENTS, INTERPRETATION_JSON_SCHEMA, parseInterpretation } from "../src/interpretation.js";

describe("parseInterpretation", () => {
  it("drops empty strings the model sends for optional fields, so a plain list or undo still reads (#56)", () => {
    expect(parseInterpretation({ intent: "list", target: "", group: "" })).toEqual({ intent: "list" });
    expect(parseInterpretation({ intent: "undo", target: "  " }).intent).toBe("undo");
  });

  it("reads which rewriter a command names, and only a reviewed one or none", () => {
    expect(parseInterpretation({ intent: "rewrite", rewriter: "zillow-listings" })).toEqual({ intent: "rewrite", rewriter: "zillow-listings" });
    expect(parseInterpretation({ intent: "rewrite", rewriter: "none" })).toEqual({ intent: "rewrite", rewriter: "none" });
    expect(parseInterpretation({ intent: "list", rewriter: "none" })).toEqual({ intent: "list" });
    // A model may name it for turning one off too.
    expect(parseInterpretation({ intent: "delete", target: "Zillow homes", rewriter: "zillow-listings" })).toEqual({ intent: "delete", target: "Zillow homes" });
    for (const bad of [{ intent: "rewrite" }, { intent: "rewrite", rewriter: "my-own" }, { intent: "rewrite", rewriter: "none", target: "ads" }]) {
      expect(() => parseInterpretation(bad)).toThrow(AiOutputError);
    }
  });

  it("accepts a create with a rule core's schemas allow", () => {
    const result = parseInterpretation({
      intent: "create",
      rule: { name: "Acme news", criteria: { listId: ["news.acme.example"] }, actions: { skipInbox: true } },
    });
    expect(result).toEqual({
      intent: "create",
      rule: { name: "Acme news", criteria: { listId: ["news.acme.example"] }, actions: { skipInbox: true } },
    });
  });

  it("ignores null fields a model fills in for other intents", () => {
    const result = parseInterpretation({ intent: "list", group: null, rule: null, member: null, target: null, question: null });
    expect(result).toEqual({ intent: "list" });
  });

  it("refuses a malformed forwarding address, permanent deletion or any action core doesn't allow", () => {
    for (const actions of [{ forward: "x@evil.example" }, { delete: true }, { forwardTo: "a@b.example, c@d.example" }, { forwardTo: "Books <books@b.example>" }, { forwardTo: "my accountant" }]) {
      expect(() =>
        parseInterpretation({ intent: "create", rule: { name: "x", criteria: { from: ["a@b.example"] }, actions } }),
      ).toThrow(AiOutputError);
    }
  });

  it("refuses a rule with no narrowing criterion, and fields that don't belong to the intent", () => {
    const bad = [
      { intent: "create", rule: { name: "x", criteria: { excludeChats: true }, actions: { skipInbox: true } } },
      { intent: "create" },
      { intent: "add_to_group", group: "Auto-archive" },
      { intent: "add_to_group", group: "Auto-archive", member: { kind: "address", value: "a@b.example" }, rule: { name: "x" } },
      { intent: "delete" },
      { intent: "change" },
      { intent: "unclear" },
      { intent: "forward_everything" },
      "not an object",
    ];
    for (const value of bad) expect(() => parseInterpretation(value), JSON.stringify(value)).toThrow(AiOutputError);
  });

  it("accepts every other intent in its own shape", () => {
    const good = [
      { intent: "revise", rule: { name: "x", criteria: { from: ["a@b.example"] }, actions: { addLabels: ["Receipts"] } } },
      { intent: "create", rule: { name: "x", criteria: { from: ["a@b.example"] }, actions: { skipInbox: true }, group: "Auto-archive" } },
      { intent: "add_to_group", group: "Auto-archive", member: { kind: "domain", value: "@shop.example" } },
      { intent: "remove_from_group", group: "Auto-archive", member: { kind: "listId", value: "news.acme.example" } },
      { intent: "list", group: "Auto-archive" },
      { intent: "list", target: "Acme" },
      { intent: "change", target: "Acme news" },
      { intent: "delete", target: "Acme news" },
      { intent: "undo" },
      { intent: "undo", target: "Acme news" },
      { intent: "unclear", question: "Which label should these go under?" },
    ];
    for (const value of good) expect(parseInterpretation(value), JSON.stringify(value)).toEqual(value);
  });

  it("ignores nulls inside the rule too", () => {
    expect(
      parseInterpretation({
        intent: "create",
        rule: { name: "x", criteria: { from: ["a@b.example"], to: null }, actions: { skipInbox: true, star: null } },
      }),
    ).toEqual({ intent: "create", rule: { name: "x", criteria: { from: ["a@b.example"] }, actions: { skipInbox: true } } });
  });

  it("parses the model's JSON text, and refuses text that isn't JSON", () => {
    expect(parseInterpretation('{"intent":"undo"}')).toEqual({ intent: "undo" });
    expect(() => parseInterpretation("Sure! Here is the rule: {")).toThrow(AiOutputError);
  });
});

function optionalCount(schema: any): number {
  if (!schema || typeof schema !== "object" || !schema.properties) return 0;
  const required = new Set<string>(schema.required ?? []);
  return Object.entries(schema.properties).reduce(
    (n, [key, sub]) => n + (required.has(key) ? 0 : 1) + optionalCount(sub),
    0,
  );
}

describe("INTERPRETATION_JSON_SCHEMA", () => {
  it("stays within Claude structured output's limit of 24 optional properties", () => {
    expect(optionalCount(INTERPRETATION_JSON_SCHEMA)).toBeLessThanOrEqual(24);
  });

  it("matches core's schemas field for field, so the two can't drift apart", () => {
    const props = (INTERPRETATION_JSON_SCHEMA as any).properties;
    expect(Object.keys(props.rule.properties.criteria.properties).sort()).toEqual(Object.keys(Criteria.shape).sort());
    expect(Object.keys(props.rule.properties.actions.properties).sort()).toEqual(Object.keys(Actions.shape).sort());
    expect(props.rule.properties.criteria.properties.category.enum).toEqual(GmailCategory.options);
    expect(props.rule.properties.criteria.properties.hasLinked.enum).toEqual(LinkedContent.options);
    expect(props.member.properties.kind.enum).toEqual(GroupMember.shape.kind.options);
    expect(props.intent.enum).toEqual([...INTENTS]);
  });

  it("accepts an answer that gives every action, false where it doesn't apply", () => {
    const actions = { skipInbox: true, markRead: false, star: false, neverSpam: false, markNotImportant: false, trash: false, notify: false };
    expect(parseInterpretation({ intent: "create", rule: { name: "x", criteria: { from: ["a@b.example"] }, actions } })).toEqual({
      intent: "create",
      rule: { name: "x", criteria: { from: ["a@b.example"] }, actions },
    });
  });

  it("reads an empty list of notification details as none, but never an empty list of senders", () => {
    const answer = (criteria: object) => ({ intent: "create", rule: { name: "x", criteria, actions: { notify: true, notifyLink: "", notifyDetails: [] } } });
    expect(parseInterpretation(answer({ from: ["a@b.example"] }))).toEqual({ intent: "create", rule: { name: "x", criteria: { from: ["a@b.example"] }, actions: { notify: true } } });
    expect(() => parseInterpretation(answer({ from: [], subjectWords: "hi" }))).toThrow(AiOutputError);
    expect((INTERPRETATION_JSON_SCHEMA as any).properties.rule.properties.actions.properties.notifyDetails.items.enum).toEqual([...NotifyDetail.options]);
  });

  it("offers the model only the actions core allows", () => {
    const actions = (INTERPRETATION_JSON_SCHEMA as any).properties.rule.properties.actions;
    expect(Object.keys(actions.properties).sort()).toEqual(
      ["addLabels", "forwardTo", "markNotImportant", "markRead", "neverSpam", "notify", "notifyDetails", "notifyLink", "skipInbox", "star", "trash"].sort(),
    );
    expect(actions.additionalProperties).toBe(false);
  });
});
