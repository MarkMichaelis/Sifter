import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import { GoogleGenAI } from "@google/genai";
import type { AiClient } from "./aiClient.js";
import { ClaudeAiClient, type ClaudeMessages } from "./claude.js";
import type { DeploymentContext } from "./context.js";
import { GeminiAiClient } from "./gemini.js";

export interface VertexAiSettings {
  provider: "gemini" | "claude";
  model: string;
  /** The Google Cloud project Vertex AI runs in. */
  project: string;
  /** The Vertex AI location, such as "us-central1" or "global". */
  location: string;
  context: DeploymentContext;
  /** How long one request may take. */
  timeoutMs: number;
}

/**
 * The configured model on Vertex AI (decision 7), signed in as the service's
 * own Google identity, so there is no AI key. Nothing is called until the
 * first command.
 */
export function createVertexAiClient(settings: VertexAiSettings): AiClient {
  const { model, context } = settings;
  if (settings.provider === "claude") {
    // AnthropicVertex starts a credential lookup when it is built; build it on
    // first use so an unused or credential-less client leaves no unhandled rejection.
    let messages: ClaudeMessages | undefined;
    const lazyMessages: ClaudeMessages = {
      create: (body, options) =>
        (messages ??= new AnthropicVertex({ projectId: settings.project, region: settings.location, timeout: settings.timeoutMs, maxRetries: 1 }).messages).create(body, options),
    };
    return new ClaudeAiClient({ model, context, messages: lazyMessages });
  }
  return new GeminiAiClient({ model, context, models: new GoogleGenAI({ vertexai: true, project: settings.project, location: settings.location, httpOptions: { timeout: settings.timeoutMs } }).models });
}
