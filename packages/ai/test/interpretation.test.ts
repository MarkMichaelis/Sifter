import { describe, expect, it } from "vitest";
import { AiOutputError, INTERPRETATION_JSON_SCHEMA, parseInterpretation } from "../src/interpretation.js";

describe("parseInterpretation", () => {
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

  it("refuses forwarding, permanent deletion or any action core doesn't allow", () => {
    for (const actions of [{ forward: "x@evil.example" }, { delete: true }, { skipInbox: true, forwardTo: "x@evil.example" }]) {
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
      { intent: "unclear" },
      { intent: "forward_everything" },
      "not an object",
    ];
    for (const value of bad) expect(() => parseInterpretation(value), JSON.stringify(value)).toThrow(AiOutputError);
  });

  it("accepts every other intent in its own shape", () => {
    const good = [
      { intent: "revise", rule: { name: "x", criteria: { from: ["a@b.example"] }, actions: { addLabels: ["Receipts"] } } },
      { intent: "add_to_group", group: "Auto-archive", member: { kind: "domain", value: "@shop.example" } },
      { intent: "remove_from_group", group: "Auto-archive", member: { kind: "listId", value: "news.acme.example" } },
      { intent: "list", group: "Auto-archive" },
      { intent: "delete", target: "Acme news" },
      { intent: "undo" },
      { intent: "undo", target: "Acme news" },
      { intent: "unclear", question: "Which label should these go under?" },
    ];
    for (const value of good) expect(parseInterpretation(value), JSON.stringify(value)).toEqual(value);
  });

  it("parses the model's JSON text, and refuses text that isn't JSON", () => {
    expect(parseInterpretation('{"intent":"undo"}')).toEqual({ intent: "undo" });
    expect(() => parseInterpretation("Sure! Here is the rule: {")).toThrow(AiOutputError);
  });
});

describe("INTERPRETATION_JSON_SCHEMA", () => {
  it("offers the model only the actions core allows", () => {
    const actions = (INTERPRETATION_JSON_SCHEMA as any).properties.rule.properties.actions;
    expect(Object.keys(actions.properties).sort()).toEqual(
      ["addLabels", "markNotImportant", "markRead", "neverSpam", "skipInbox", "star", "trash"].sort(),
    );
    expect(actions.additionalProperties).toBe(false);
  });
});
