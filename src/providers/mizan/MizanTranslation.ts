/**
 * Mizan Translation Provider (Phase 7.1)
 *
 * Implements translation using Mizan Labs API with template-based approach.
 * Templates: translator_{target} (e.g., translator_en, translator_hi, translator_ar, translator_ur)
 *
 * API: POST https://platform.mizanlabs.com/api/v1/chat/completions?template_name=<name>
 * Auth: Basic Auth
 */

import { createLogger } from "../../logger";
import {
  ITranslationProvider,
  TranslationRequest,
  TranslationResponse,
  ProviderError,
} from "../types";
import {
  renderPrompt,
  validateTargetScript,
  PromptVariant,
} from "./translationPrompts";
import { parseSSE } from "./sse";
import { TranslateTagStream } from "./TranslateTagStream";

const logger = createLogger("MizanTranslation");

/**
 * Mizan API configuration.
 */
export interface MizanTranslationConfig {
  baseUrl: string;
  username: string;
  password: string;
  timeoutMs: number;
  /** Template pattern - use {target} placeholder */
  templatePattern: string;
  /** Model name for X-LLM-Passthrough requests */
  modelName: string;
  /** Fallback model name if primary returns 404 */
  fallbackModelName?: string;
  /** 'think' (<think>/<translate> format) or 'direct' (bare translation). */
  promptVariant: PromptVariant;
  /**
   * Enables translateStream() (SSE). Off by default: streaming is unverified
   * against the Mizan passthrough until the probe has been run.
   */
  streaming: boolean;
  /** Max history turns rendered into the prompt (default: as supplied). */
  contextTurns?: number;
}

/**
 * Default configuration.
 */
export const DEFAULT_MIZAN_TRANSLATION_CONFIG: Omit<
  MizanTranslationConfig,
  "username" | "password"
> = {
  baseUrl: "https://platform.mizanlabs.com/api/v1",
  timeoutMs: 30000,
  templatePattern: "translator_{target}",
  modelName: "Qwen/Qwen2.5-7B-Instruct",
  promptVariant: "think",
  streaming: false,
};

/**
 * Supported language pairs for Mizan translation.
 * Based on available templates: translator_en, translator_hi, translator_ar, translator_ur
 */
const MIZAN_SUPPORTED_PAIRS: Array<{ source: string; target: string }> = [
  // English output
  { source: "hi", target: "en" },
  { source: "ar", target: "en" },
  { source: "ur", target: "en" },
  // Hindi output
  { source: "en", target: "hi" },
  { source: "ar", target: "hi" },
  { source: "ur", target: "hi" },
  // Arabic output
  { source: "en", target: "ar" },
  { source: "hi", target: "ar" },
  { source: "ur", target: "ar" },
  // Urdu output
  { source: "en", target: "ur" },
  { source: "hi", target: "ur" },
  { source: "ar", target: "ur" },
];

/**
 * Cleans raw model output: drops <think> reasoning (including unterminated
 * blocks), extracts <translate> content, and removes residual markers.
 */
export function cleanTranslationOutput(text: string): string {
  let cleaned = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim();

  const translateMatch = cleaned.match(/<translate>([\s\S]*?)<\/translate>/i);
  if (translateMatch) {
    cleaned = translateMatch[1].trim();
  } else {
    cleaned = cleaned.replace(/<\/?translate>/gi, "");

    // Remove any residual [TRANSLATE] markers
    cleaned = cleaned.replace(/\[TRANSLATE\]/gi, "");
    cleaned = cleaned.replace(/\[\/TRANSLATE\]/gi, "");
    cleaned = cleaned.trim();

    // Remove common LLM meta-commentary patterns
    cleaned = cleaned.replace(
      /^(Translation|Translated text|Output|Result):\s*/i,
      "",
    );

    // Remove language labels that the few-shot format can teach the model to emit
    cleaned = cleaned.replace(
      /^(Hindi|Arabic|Urdu|English|अनुवाद|الترجمة|ترجمہ):\s*/i,
      "",
    );

    // Remove any leaked context history reference blocks
    const refRegex = /<<<REFERENCE_ONLY_DO_NOT_TRANSLATE>>>[\s\S]*?<<<END_REFERENCE>>>/i;
    cleaned = cleaned.replace(refRegex, "");
    cleaned = cleaned.replace(/<<<END_REFERENCE>>>/i, "");
  }

  cleaned = cleaned.trim();

  // Remove wrapping quotes if the LLM added them
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
      (cleaned.startsWith("\u201C") && cleaned.endsWith("\u201D")))
  ) {
    cleaned = cleaned.slice(1, -1);
  }

  return cleaned.trim();
}

/**
 * Mizan Translation Provider.
 *
 * Uses template-based translation with Mizan LLM API.
 * Templates are pre-configured on Mizan platform.
 */
export class MizanTranslation implements ITranslationProvider {
  readonly name = "Mizan-Translation";
  readonly supportedLanguagePairs = MIZAN_SUPPORTED_PAIRS;

  private config: MizanTranslationConfig;
  private authHeader: string;
  private requestCount = 0;
  private errorCount = 0;

  /**
   * Streaming translation. Only assigned when `config.streaming` is true, so
   * `typeof provider.translateStream === "function"` is a reliable feature
   * test; otherwise callers use translate().
   */
  translateStream?: (request: TranslationRequest) => AsyncIterable<string>;

  constructor(
    config: Partial<MizanTranslationConfig> & {
      username: string;
      password: string;
    },
  ) {
    // Ignore explicitly-undefined/empty optional values so defaults survive.
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(config)) {
      if (v !== undefined && v !== "") cleaned[k] = v;
    }
    this.config = {
      ...DEFAULT_MIZAN_TRANSLATION_CONFIG,
      ...(cleaned as Partial<MizanTranslationConfig>),
    } as MizanTranslationConfig;

    if (!this.config.username || !this.config.password) {
      throw new Error("Mizan API credentials required (username and password)");
    }

    // Create Basic Auth header
    const credentials = `${this.config.username}:${this.config.password}`;
    this.authHeader = `Basic ${Buffer.from(credentials).toString("base64")}`;

    logger.info("MizanTranslation initialized", {
      baseUrl: this.config.baseUrl,
      modelName: this.config.modelName,
      fallbackModelName: this.config.fallbackModelName || "none",
      promptVariant: this.config.promptVariant,
      streaming: this.config.streaming,
    });

    if (this.config.streaming) {
      this.translateStream = (request) => this.streamTranslation(request);
    }
  }

  /**
   * Translates text from source to target language.
   *
   * Uses X-LLM-Passthrough header to bypass Mizan template processing
   * and send requests directly to the underlying LLM (Qwen2.5-7B-Instruct)
   * in OpenAI-compatible chat completions format. This gives us full control
   * over the system prompt, temperature, and message structure.
   *
   * If the primary model returns 404, retries once with the fallback model.
   */
  async translate(request: TranslationRequest): Promise<TranslationResponse> {
    try {
      return await this.executeTranslation(request, this.config.modelName);
    } catch (error) {
      if (
        error instanceof ProviderError &&
        error.statusCode === 404 &&
        this.config.fallbackModelName &&
        this.config.fallbackModelName !== this.config.modelName
      ) {
        logger.warn(
          "Primary model returned 404, retrying with fallback model",
          {
            primaryModel: this.config.modelName,
            fallbackModel: this.config.fallbackModelName,
            targetLanguage: request.targetLanguage,
          },
        );
        return await this.executeTranslation(
          request,
          this.config.fallbackModelName,
        );
      }
      throw error;
    }
  }

  /**
   * Executes a single translation request against the Mizan passthrough API
   * with the given model name.
   */
  private async executeTranslation(
    request: TranslationRequest,
    modelName: string,
  ): Promise<TranslationResponse> {
    const url = new URL(`${this.config.baseUrl}/chat/completions`);
    const body = this.buildRequest(request, modelName, false);

    logger.debug("Sending translation request (passthrough)", {
      targetLanguage: request.targetLanguage,
      sourceLanguage: request.sourceLanguage,
      textLength: request.text.length,
      model: modelName,
    });

    const startTime = Date.now();
    this.requestCount++;

    try {
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: {
          Authorization: this.authHeader,
          "Content-Type": "application/json",
          "X-LLM-Passthrough": "true",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      const latencyMs = Date.now() - startTime;

      if (!response.ok) {
        this.errorCount++;
        throw await this.createError(response, modelName);
      }

      const data = await response.json();

      // Parse OpenAI-compatible response format
      let translatedText = "";
      if (data.choices && data.choices.length > 0) {
        translatedText = data.choices[0].message?.content || "";
      } else if (data.response) {
        // Fallback: Mizan may still return in its own format
        translatedText = data.response;
      }

      // Strip any residual [TRANSLATE] markers or meta-commentary from response
      translatedText = this.cleanTranslation(translatedText);
      this.warnOnStrayScript(translatedText, request);

      logger.info("Translation request completed", {
        latencyMs,
        responseLength: translatedText.length,
        targetLanguage: request.targetLanguage,
        model: modelName,
      });

      return {
        text: translatedText,
        metadata: {
          provider: this.name,
          targetLanguage: request.targetLanguage,
          latencyMs,
        },
      };
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      this.errorCount++;
      throw new ProviderError(
        `Translation request failed: ${error instanceof Error ? error.message : String(error)}`,
        this.name,
        0,
        true,
      );
    }
  }

  /**
   * Cleans up translation output by removing residual markers and meta-commentary.
   */
  private cleanTranslation(text: string): string {
    return cleanTranslationOutput(text);
  }

  /**
   * Checks if a language pair is supported.
   */
  supportsLanguagePair(source: string, target: string): boolean {
    if (source === "") {
      // Auto-detected source: supported if any pair targets this language
      return this.supportedLanguagePairs.some((pair) => pair.target === target);
    }
    return this.supportedLanguagePairs.some(
      (pair) => pair.source === source && pair.target === target,
    );
  }

  /**
   * Checks provider health.
   */
  async checkHealth(): Promise<{ healthy: boolean; latencyMs?: number }> {
    const url = `${this.config.baseUrl}/health`;
    const startTime = Date.now();

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: this.authHeader,
        },
        signal: AbortSignal.timeout(5000),
      });

      const latencyMs = Date.now() - startTime;

      if (!response.ok) {
        return { healthy: false, latencyMs };
      }

      const data = await response.json();
      return {
        healthy: data.status === "healthy",
        latencyMs,
      };
    } catch {
      return { healthy: false };
    }
  }

  /**
   * Gets the template name for a target language.
   */
  private getTemplateName(targetLanguage: string): string {
    return this.config.templatePattern.replace("{target}", targetLanguage);
  }

  /**
   * Builds the OpenAI-compatible chat completions body. Shared by the
   * streaming and non-streaming paths so both send identical prompts.
   */
  buildRequest(
    request: TranslationRequest,
    modelName: string,
    stream: boolean,
  ): {
    model: string;
    messages: Array<{ role: string; content: string }>;
    temperature: number;
    top_p: number;
    max_tokens: number;
    stream: boolean;
  } {
    const prompt = renderPrompt(
      request.targetLanguage,
      request.sourceLanguage,
      request.context,
      this.config.promptVariant,
      {
        maxTurns: this.config.contextTurns,
        conversationContext: request.conversationContext,
      },
    );
    return {
      model: modelName,
      messages: [
        { role: "system", content: prompt.system },
        ...prompt.examples,
        // [TRANSLATE] delimiters reinforce translation-only behaviour
        { role: "user", content: `[TRANSLATE]\n${request.text}\n[/TRANSLATE]` },
      ],
      temperature: 0.1,
      top_p: 0.95,
      // A spoken clause never needs 2048; bounds a runaway reply.
      max_tokens: 512,
      stream,
    };
  }

  /**
   * Logs (never strips) Latin tokens in a non-Latin target that appear in
   * neither the source text nor the glossary. Loanwords and drug names that
   * the prompt asks to keep in Latin script are therefore not flagged.
   */
  private warnOnStrayScript(text: string, request: TranslationRequest): void {
    const v = validateTargetScript(text, request.targetLanguage, {
      source: request.text,
      glossary: request.context?.glossary,
    });
    if (!v.ok) {
      logger.warn("Translation contains tokens outside the target script", {
        targetLanguage: request.targetLanguage,
        stray: v.stray.slice(0, 5),
      });
    }
  }

  /**
   * Streaming translation over SSE. Registered as `translateStream` only when
   * config.streaming is true.
   *
   * A 404 on the primary model retries once with fallbackModelName, always
   * before the first chunk is yielded. Mid-stream failures throw; callers
   * (FallbackTranslation) end the segment with what was already produced.
   */
  private async *streamTranslation(
    request: TranslationRequest,
  ): AsyncGenerator<string, void, undefined> {
    const startTime = Date.now();
    this.requestCount++;

    let response: Response;
    let modelUsed = this.config.modelName;
    try {
      try {
        response = await this.openStream(request, modelUsed);
      } catch (error) {
        if (
          error instanceof ProviderError &&
          error.statusCode === 404 &&
          this.config.fallbackModelName &&
          this.config.fallbackModelName !== this.config.modelName
        ) {
          logger.warn("Primary model returned 404 (stream), retrying with fallback model", {
            primaryModel: this.config.modelName,
            fallbackModel: this.config.fallbackModelName,
            targetLanguage: request.targetLanguage,
          });
          modelUsed = this.config.fallbackModelName;
          response = await this.openStream(request, modelUsed);
        } else {
          throw error;
        }
      }
    } catch (error) {
      this.errorCount++;
      throw this.toProviderError(error);
    }

    const filter = new TranslateTagStream();
    let produced = "";
    let firstChunkMs: number | undefined;

    try {
      const contentType = response.headers.get("content-type") || "";
      if (/application\/json/i.test(contentType)) {
        // The server ignored stream:true and sent one JSON body.
        const data = await response.json();
        const raw: string =
          data?.choices?.[0]?.message?.content ?? data?.response ?? "";
        const text = this.cleanTranslation(raw);
        if (text) {
          firstChunkMs = Date.now() - startTime;
          produced = text;
          yield text;
        }
      } else {
        if (!response.body) {
          throw new ProviderError("Mizan stream has no body", this.name, 0, true);
        }
        for await (const delta of parseSSE(response.body)) {
          const speakable = filter.push(delta);
          if (speakable) {
            if (firstChunkMs === undefined) firstChunkMs = Date.now() - startTime;
            produced += speakable;
            yield speakable;
          }
        }
        const tail = filter.end();
        if (tail) {
          if (firstChunkMs === undefined) firstChunkMs = Date.now() - startTime;
          produced += tail;
          yield tail;
        }
      }
    } catch (error) {
      this.errorCount++;
      throw this.toProviderError(error);
    }

    if (!produced) {
      this.errorCount++;
      throw new ProviderError(
        "Mizan stream produced no translation text",
        this.name,
        200,
        true,
      );
    }

    this.warnOnStrayScript(produced, request);
    logger.info("Streaming translation completed", {
      latencyMs: Date.now() - startTime,
      firstChunkMs,
      responseLength: produced.length,
      targetLanguage: request.targetLanguage,
      model: modelUsed,
    });
  }

  /** Opens the SSE connection; throws a ProviderError on a non-2xx status. */
  private async openStream(
    request: TranslationRequest,
    modelName: string,
  ): Promise<Response> {
    const url = `${this.config.baseUrl}/chat/completions`;
    const body = this.buildRequest(request, modelName, true);

    logger.debug("Sending streaming translation request (passthrough)", {
      targetLanguage: request.targetLanguage,
      sourceLanguage: request.sourceLanguage,
      textLength: request.text.length,
      model: modelName,
    });

    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: this.authHeader,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "X-LLM-Passthrough": "true",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    if (!response.ok) {
      throw await this.createError(response, modelName);
    }
    return response;
  }

  private toProviderError(error: unknown): ProviderError {
    if (error instanceof ProviderError) return error;
    return new ProviderError(
      `Translation stream failed: ${error instanceof Error ? error.message : String(error)}`,
      this.name,
      0,
      true,
    );
  }

  /**
   * Creates a ProviderError from a fetch response.
   */
  private async createError(response: Response, modelName?: string): Promise<ProviderError> {
    const retryAfter = response.headers.get("retry-after");
    const retryAfterMs = retryAfter
      ? parseInt(retryAfter, 10) * 1000
      : undefined;

    const retryable = response.status === 429 || response.status >= 500;

    let message = `Mizan Translation error: ${response.status} ${response.statusText}`;
    let errorBody = "";

    try {
      const errorData = await response.json();
      errorBody = JSON.stringify(errorData);
      if (errorData.error) {
        message = `Mizan Translation error: ${errorData.error}`;
      }
    } catch {
      // Body is not JSON
    }

    // Log detailed error info for debugging
    logger.error("Mizan API error", {
      status: response.status,
      statusText: response.statusText,
      model: modelName,
      errorBody: errorBody.substring(0, 200),
      url: response.url,
    });

    return new ProviderError(
      message,
      this.name,
      response.status,
      retryable,
      retryAfterMs,
    );
  }

  /**
   * Gets client metrics.
   */
  getMetrics(): {
    requestCount: number;
    errorCount: number;
    errorRate: number;
  } {
    return {
      requestCount: this.requestCount,
      errorCount: this.errorCount,
      errorRate:
        this.requestCount > 0 ? this.errorCount / this.requestCount : 0,
    };
  }
}
