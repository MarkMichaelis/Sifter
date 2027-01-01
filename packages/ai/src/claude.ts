import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import type { RewriteDraft } from "@sifter/core";
import type { AiClient, AiClientOptions, InterpretRequest } from "./aiClient.js";
import { AiOutputError, INTERPRETATION_JSON_SCHEMA, parseInterpretation, type Interpretation } from "./interpretation.js";
import { buildPrompt } from "./prompt.js";
import { buildDraftPrompt, parseRewriteDraft, REWRITE_DRAFT_JSON_SCHEMA, type RewriteDraftRequest } from "./rewriteDraft.js";

/** The part of an Anthropic client this uses (an AnthropicVertex's `messages`). */
export interface ClaudeMessages {
  create(body: MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<Message>;
}

/** Claude on Vertex AI, the configurable alternative (decision 7). */
export class ClaudeAiClient implements AiClient {
  private readonly messages: ClaudeMessages;
  private readonly options: AiClientOptions;

  constructor(options: AiClientOptions & { messages: ClaudeMessages }) {
    this.messages = options.messages;
    this.options = options;
  }

  async interpret(request: InterpretRequest, options: { signal?: AbortSignal } = {}): Promise<Interpretation> {
    return parseInterpretation(await this.ask(buildPrompt(request, this.options.context), INTERPRETATION_JSON_SCHEMA, options));
  }

  async draftRewrite(request: RewriteDraftRequest, options: { signal?: AbortSignal } = {}): Promise<RewriteDraft | undefined> {
    return parseRewriteDraft(await this.ask(buildDraftPrompt(request), REWRITE_DRAFT_JSON_SCHEMA, options));
  }

  private async ask({ system, user }: { system: string; user: string }, schema: object, options: { signal?: AbortSignal }): Promise<string> {
    const message = await this.messages.create(
      {
        model: this.options.model,
        // Thinking counts against max_tokens.
        max_tokens: 16000,
        system,
        messages: [{ role: "user", content: user }],
        output_config: { format: { type: "json_schema", schema: schema as Record<string, unknown> } },
      },
      options.signal ? { signal: options.signal } : {},
    );
    if (message.stop_reason !== "end_turn") {
      const category = message.stop_details?.category ? `, ${message.stop_details.category}` : "";
      throw new AiOutputError(`Claude gave no usable answer (${message.stop_reason ?? "no stop reason"}${category}).`);
    }
    const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    if (!text) throw new AiOutputError("Claude's answer had no text.");
    return text;
  }
}
