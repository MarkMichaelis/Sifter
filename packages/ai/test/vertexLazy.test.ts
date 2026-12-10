import { describe, expect, it, vi } from "vitest";

// AnthropicVertex starts a Google credential lookup in its constructor. Without
// credentials (CI, or a Gemini deployment) that lookup rejects with nobody
// awaiting it, so the client must not be built until Claude is first called.
const constructed = vi.hoisted(() => ({ count: 0 }));
vi.mock("@anthropic-ai/vertex-sdk", () => ({
  AnthropicVertex: class {
    messages = { create: vi.fn(async () => ({ content: [] })) };
    constructor() {
      constructed.count++;
    }
  },
}));

const { createVertexAiClient } = await import("../src/index.js");

describe("the Claude client on Vertex AI", () => {
  it("does not start signing in until the first request", async () => {
    const client = createVertexAiClient({ provider: "claude", model: "m", project: "my-sifter", location: "us-east5", context: {}, timeoutMs: 1000 });
    expect(constructed.count).toBe(0);
    await client.interpret({ command: "archive mail from news@example.com" }).catch(() => undefined);
    expect(constructed.count).toBe(1);
  });
});
