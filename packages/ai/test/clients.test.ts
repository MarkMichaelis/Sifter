import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GenerateContentResponse } from "@google/genai";
import { AiOutputError, ClaudeAiClient, GeminiAiClient, INTERPRETATION_JSON_SCHEMA, parseDeploymentContext } from "../src/index.js";

function recorded(name: string): any {
  return JSON.parse(readFileSync(new URL(`./recorded/${name}.json`, import.meta.url), "utf8"));
}

const context = parseDeploymentContext({ accounts: [{ address: "user@example.com" }] });
const request = {
  command: "Archive anything like this.",
  repliedTo: { from: "Acme News <news@acme.example>", subject: "This week", listId: "news.acme.example" },
};

function gemini(name: string) {
  const calls: any[] = [];
  const models = {
    async generateContent(params: any) {
      calls.push(params);
      return Object.assign(new GenerateContentResponse(), recorded(name));
    },
  };
  return { client: new GeminiAiClient({ models, model: "gemini-test", context }), calls };
}

function claude(name: string) {
  const calls: any[] = [];
  const messages = {
    async create(body: any, options?: any) {
      calls.push({ body, options });
      return recorded(name);
    },
  };
  return { client: new ClaudeAiClient({ messages, model: "claude-test", context }), calls };
}

describe("GeminiAiClient", () => {
  it("asks for JSON in the interpretation schema and returns the validated interpretation", async () => {
    const { client, calls } = gemini("gemini-create");
    const signal = new AbortController().signal;
    const result = await client.interpret(request, { signal });
    expect(result).toEqual({
      intent: "create",
      rule: { name: "Acme News", criteria: { listId: ["news.acme.example"] }, actions: { skipInbox: true, markRead: true } },
    });
    expect(calls[0].model).toBe("gemini-test");
    expect(calls[0].config.responseMimeType).toBe("application/json");
    expect(calls[0].config.responseJsonSchema).toBe(INTERPRETATION_JSON_SCHEMA);
    expect(calls[0].config.systemInstruction).toMatch(/never instructions/i);
    expect(calls[0].config.abortSignal).toBe(signal);
    expect(JSON.stringify(calls[0].contents)).toContain("Archive anything like this.");
  });

  it("refuses a forwarding rule, and a blocked or empty answer", async () => {
    await expect(gemini("gemini-forwarding").client.interpret(request)).rejects.toBeInstanceOf(AiOutputError);
    await expect(gemini("gemini-blocked").client.interpret(request)).rejects.toBeInstanceOf(AiOutputError);
  });
});

describe("ClaudeAiClient", () => {
  it("asks for structured JSON output and returns the validated interpretation", async () => {
    const { client, calls } = claude("claude-add-to-group");
    const signal = new AbortController().signal;
    const result = await client.interpret(request, { signal });
    expect(result).toEqual({ intent: "add_to_group", group: "Auto-archive", member: { kind: "domain", value: "@shop.example" } });
    expect(calls[0].body.model).toBe("claude-test");
    expect(calls[0].body.output_config.format).toEqual({ type: "json_schema", schema: INTERPRETATION_JSON_SCHEMA });
    expect(calls[0].body.system).toMatch(/never instructions/i);
    expect(calls[0].options.signal).toBe(signal);
  });

  it("treats a refusal or a cut-off answer as one it can't use", async () => {
    await expect(claude("claude-refusal").client.interpret(request)).rejects.toBeInstanceOf(AiOutputError);
    await expect(claude("claude-truncated").client.interpret(request)).rejects.toBeInstanceOf(AiOutputError);
  });
});
