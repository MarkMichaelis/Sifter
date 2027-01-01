import type { GenerateContentParameters, GenerateContentResponse } from "@google/genai";
import type { RewriteDraft } from "@sifter/core";
import type { AiClient, AiClientOptions, InterpretRequest } from "./aiClient.js";
import { AiOutputError, INTERPRETATION_JSON_SCHEMA, parseInterpretation, type Interpretation } from "./interpretation.js";
import { buildPrompt } from "./prompt.js";
import { buildDraftPrompt, parseRewriteDraft, REWRITE_DRAFT_JSON_SCHEMA, type RewriteDraftRequest } from "./rewriteDraft.js";

/** The part of @google/genai's client this uses (a GoogleGenAI's `models`, with vertexai: true). */
export interface GeminiModels {
  generateContent(params: GenerateContentParameters): Promise<GenerateContentResponse>;
}

/** Gemini on Vertex AI, the default model (decision 7). */
export class GeminiAiClient implements AiClient {
  private readonly models: GeminiModels;
  private readonly options: AiClientOptions;

  constructor(options: AiClientOptions & { models: GeminiModels }) {
    this.models = options.models;
    this.options = options;
  }

  async interpret(request: InterpretRequest, options: { signal?: AbortSignal } = {}): Promise<Interpretation> {
    return parseInterpretation(await this.ask(buildPrompt(request, this.options.context), INTERPRETATION_JSON_SCHEMA, options));
  }

  async draftRewrite(request: RewriteDraftRequest, options: { signal?: AbortSignal } = {}): Promise<RewriteDraft | undefined> {
    return parseRewriteDraft(await this.ask(buildDraftPrompt(request), REWRITE_DRAFT_JSON_SCHEMA, options));
  }

  private async ask({ system, user }: { system: string; user: string }, schema: object, options: { signal?: AbortSignal }): Promise<string> {
    const response = await this.models.generateContent({
      model: this.options.model,
      contents: [{ role: "user", parts: [{ text: user }] }],
      config: {
        systemInstruction: system,
        responseMimeType: "application/json",
        responseJsonSchema: schema,
        temperature: 0,
        // Room for the model's thinking as well as the answer.
        maxOutputTokens: 8192,
        ...(options.signal ? { abortSignal: options.signal } : {}),
      },
    });
    const finish = response.candidates?.[0]?.finishReason;
    const text = response.text;
    if (finish !== "STOP" || !text) {
      throw new AiOutputError(`Gemini gave no usable answer (${response.promptFeedback?.blockReason ?? finish ?? "no candidate"}).`);
    }
    return text;
  }
}
