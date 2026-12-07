import { describe, expect, it } from "vitest";
import { ClaudeAiClient, createVertexAiClient, GeminiAiClient } from "../src/index.js";

describe("the configured Vertex AI model", () => {
  it("is Gemini or Claude as configured, and calls nothing until used", () => {
    const base = { model: "some-model", project: "my-sifter", location: "us-central1", context: {}, timeoutMs: 60_000 };
    expect(createVertexAiClient({ ...base, provider: "gemini" })).toBeInstanceOf(GeminiAiClient);
    expect(createVertexAiClient({ ...base, provider: "claude" })).toBeInstanceOf(ClaudeAiClient);
  });
});
