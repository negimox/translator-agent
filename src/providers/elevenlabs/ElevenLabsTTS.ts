/**
 * ElevenLabs Text-to-Speech Provider (Phase 7.1)
 *
 * Implements TTS using ElevenLabs streaming API.
 * Supports 70+ languages with model selection based on language.
 *
 * API: POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream
 * Auth: Header "xi-api-key: <API_KEY>"
 */

import { EventEmitter } from "events";
import { createLogger } from "../../logger";
import {
  ITTSProvider,
  ITTSStream,
  TTSRequest,
  TTSResponse,
  ProviderError,
} from "../types";
import {
  ELEVENLABS_API,
  ELEVENLABS_TTS_LANGUAGES,
  ELEVENLABS_VOICES,
  ElevenLabsConfig,
  DEFAULT_ELEVENLABS_CONFIG,
  ELEVENLABS_MODELS,
  getVoiceConfig,
} from "./config";

const logger = createLogger("ElevenLabsTTS");

/**
 * ElevenLabs TTS request body.
 */
interface ElevenLabsTTSBody {
  text: string;
  model_id: string;
  language_code?: string;
  voice_settings?: {
    stability?: number;
    similarity_boost?: number;
    style?: number;
    use_speaker_boost?: boolean;
  };
}

/**
 * `language_code` is documented as unsupported by eleven_multilingual_v2 (the
 * request is rejected or ignored), so it is only sent for the other models.
 */
function languageCodeFor(
  model: string,
  language: string,
): { language_code?: string } {
  return model === ELEVENLABS_MODELS.ELEVEN_MULTILINGUAL_V2
    ? {}
    : { language_code: language };
}

/** Max characters of already-spoken text sent as `previous_text` by openStream. */
const PREVIOUS_TEXT_MAX_CHARS = 300;
/** Output format of openStream: raw PCM16 mono, 24 kHz. */
const STREAM_OUTPUT_FORMAT = "pcm_24000";
const STREAM_SAMPLE_RATE = 24000;

/**
 * Output format mapping.
 */
const OUTPUT_FORMAT_MAP: Record<string, string> = {
  mp3: "mp3_44100_128",
  wav: "pcm_44100",
  pcm: "pcm_16000",
  opus: "opus_16000",
};

/**
 * ElevenLabs Text-to-Speech Provider.
 *
 * Features:
 * - Automatic model selection (eleven_v3 for Urdu, flash for others)
 * - Streaming support for low latency first-chunk delivery
 * - Voice configuration per language
 */
export class ElevenLabsTTS implements ITTSProvider {
  readonly name = "ElevenLabs-TTS";
  readonly supportedLanguages = ELEVENLABS_TTS_LANGUAGES;

  private config: Required<ElevenLabsConfig>;
  private requestCount = 0;
  private errorCount = 0;

  constructor(config: ElevenLabsConfig) {
    if (!config.apiKey) {
      throw new Error("ElevenLabs API key is required");
    }

    this.config = {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl || DEFAULT_ELEVENLABS_CONFIG.baseUrl!,
      timeoutMs: config.timeoutMs || DEFAULT_ELEVENLABS_CONFIG.timeoutMs!,
    };

    logger.info("ElevenLabsTTS initialized", {
      baseUrl: this.config.baseUrl,
      configuredVoices: Object.keys(ELEVENLABS_VOICES),
    });
  }

  /**
   * Synthesizes speech from text (non-streaming).
   */
  async synthesize(request: TTSRequest): Promise<TTSResponse> {
    const voiceConfig = getVoiceConfig(request.language);
    const voiceId = request.voiceId || voiceConfig.voiceId;
    const model = voiceConfig.model;

    const outputFormat =
      OUTPUT_FORMAT_MAP[request.outputFormat || "mp3"] || "mp3_44100_128";
    const url = `${this.config.baseUrl}${ELEVENLABS_API.TTS_ENDPOINT}/${voiceId}?output_format=${outputFormat}`;

    const body: ElevenLabsTTSBody = {
      text: request.text,
      model_id: model,
      ...languageCodeFor(model, request.language),
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0,
        use_speaker_boost: true,
      },
    };

    logger.debug("Sending TTS request", {
      url,
      language: request.language,
      voiceId,
      model,
      textLength: request.text.length,
      verified: voiceConfig.verified,
    });

    const startTime = Date.now();
    this.requestCount++;

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "xi-api-key": this.config.apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      const latencyMs = Date.now() - startTime;

      if (!response.ok) {
        this.errorCount++;
        throw await this.createError(response);
      }

      const audioBuffer = await response.arrayBuffer();
      const contentType = response.headers.get("content-type") || "audio/mpeg";

      logger.info("TTS request completed", {
        latencyMs,
        audioSize: audioBuffer.byteLength,
        contentType,
        voiceId,
        model,
      });

      return {
        audioBuffer,
        contentType,
      };
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      this.errorCount++;
      throw new ProviderError(
        `TTS request failed: ${error instanceof Error ? error.message : String(error)}`,
        this.name,
        0,
        true,
      );
    }
  }

  /**
   * Synthesizes speech with streaming response.
   * Returns audio chunks as they become available.
   */
  async *synthesizeStream(
    request: TTSRequest,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const voiceConfig = getVoiceConfig(request.language);
    const voiceId = request.voiceId || voiceConfig.voiceId;
    const model = voiceConfig.model;

    // Streaming endpoint (optimize_streaming_latency is deprecated and no longer sent)
    const outputFormat =
      OUTPUT_FORMAT_MAP[request.outputFormat || "mp3"] || "mp3_44100_128";
    const url = `${this.config.baseUrl}${ELEVENLABS_API.TTS_ENDPOINT}/${voiceId}/stream?output_format=${outputFormat}`;

    const body: ElevenLabsTTSBody = {
      text: request.text,
      model_id: model,
      ...languageCodeFor(model, request.language),
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0,
        use_speaker_boost: true,
      },
    };

    logger.debug("Sending streaming TTS request", {
      url,
      language: request.language,
      voiceId,
      model,
      textLength: request.text.length,
    });

    const startTime = Date.now();
    this.requestCount++;

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "xi-api-key": this.config.apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      if (!response.ok) {
        this.errorCount++;
        throw await this.createError(response);
      }

      if (!response.body) {
        throw new ProviderError("Response body is null", this.name, 500, false);
      }

      const reader = response.body.getReader();
      let totalBytes = 0;
      let firstChunkTime: number | null = null;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          if (firstChunkTime === null) {
            firstChunkTime = Date.now();
            logger.debug("TTS first chunk received", {
              latencyMs: firstChunkTime - startTime,
              chunkSize: value.length,
            });
          }

          totalBytes += value.length;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }

      logger.info("TTS streaming completed", {
        totalLatencyMs: Date.now() - startTime,
        firstChunkLatencyMs: firstChunkTime ? firstChunkTime - startTime : null,
        totalBytes,
        voiceId,
        model,
      });
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      this.errorCount++;
      throw new ProviderError(
        `TTS streaming failed: ${error instanceof Error ? error.message : String(error)}`,
        this.name,
        0,
        true,
      );
    }
  }

  /**
   * Checks if a language is supported.
   */
  supportsLanguage(language: string): boolean {
    return this.supportedLanguages.includes(language);
  }

  /**
   * Gets the default voice ID for a language.
   */
  getDefaultVoice(language: string): string | undefined {
    return ELEVENLABS_VOICES[language]?.[0]?.voiceId;
  }

  /**
   * Opens a streaming session on top of the HTTP stream endpoint (Phase 7.2
   * fallback when the dialogue WebSocket is unavailable).
   *
   * write() buffers text; flush() sends the buffered text to
   * /v1/text-to-speech/{voice}/stream (pcm_24000) with `previous_text` set to
   * the last <=300 chars this stream spoke, and emits PCM chunks as they
   * arrive. 'drained' fires once every queued flush has been fully delivered.
   * flush({endOfTurn:true}) also clears the previous_text context.
   */
  async openStream(opts: {
    language: string;
    voiceId: string;
    /** Overrides the model looked up from the voice pool. */
    model?: string;
  }): Promise<ITTSStream> {
    const pooled = ELEVENLABS_VOICES[opts.language]?.find(
      (v) => v.voiceId === opts.voiceId,
    );
    const model = opts.model ?? pooled?.model ?? getVoiceConfig(opts.language).model;
    return new HttpTTSStream({
      baseUrl: this.config.baseUrl,
      apiKey: this.config.apiKey,
      timeoutMs: this.config.timeoutMs,
      language: opts.language,
      voiceId: opts.voiceId,
      model,
      createError: (r) => this.createError(r),
      onRequest: () => {
        this.requestCount++;
      },
      onError: () => {
        this.errorCount++;
      },
    });
  }

  /**
   * Checks provider health.
   */
  async checkHealth(): Promise<{ healthy: boolean; latencyMs?: number }> {
    const url = `${this.config.baseUrl}${ELEVENLABS_API.USER_ENDPOINT}`;
    const startTime = Date.now();

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "xi-api-key": this.config.apiKey,
        },
        signal: AbortSignal.timeout(5000),
      });

      const latencyMs = Date.now() - startTime;

      if (!response.ok) {
        return { healthy: false, latencyMs };
      }

      return { healthy: true, latencyMs };
    } catch {
      return { healthy: false };
    }
  }

  /**
   * Creates a ProviderError from a fetch response.
   */
  private async createError(response: Response): Promise<ProviderError> {
    const retryAfter = response.headers.get("retry-after");
    const retryAfterMs = retryAfter
      ? parseInt(retryAfter, 10) * 1000
      : undefined;

    const retryable = response.status === 429 || response.status >= 500;

    let message = `ElevenLabs TTS error: ${response.status} ${response.statusText}`;

    try {
      const errorData = await response.json();
      if (errorData.detail) {
        message = `ElevenLabs TTS error: ${JSON.stringify(errorData.detail)}`;
      }
    } catch {
      // Body is not JSON
    }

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

interface HttpTTSStreamOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  language: string;
  voiceId: string;
  model: string;
  createError: (response: Response) => Promise<ProviderError>;
  onRequest: () => void;
  onError: () => void;
}

interface StreamJob {
  text: string;
  endOfTurn: boolean;
}

/**
 * ITTSStream backed by the HTTP streaming endpoint. Jobs (one per flush) run
 * strictly in order so audio is never interleaved.
 */
class HttpTTSStream extends EventEmitter implements ITTSStream {
  private buffer = "";
  private queue: StreamJob[] = [];
  private running = false;
  private closed = false;
  private abort = new AbortController();
  /** Last text spoken in the current turn, sent as previous_text. */
  private spoken = "";

  constructor(private readonly o: HttpTTSStreamOptions) {
    super();
  }

  write(text: string): void {
    if (this.closed || !text) return;
    this.buffer += text;
  }

  flush(opts?: { endOfTurn?: boolean }): void {
    if (this.closed) return;
    const text = this.buffer.trim();
    this.buffer = "";
    const endOfTurn = opts?.endOfTurn === true;
    if (!text && !endOfTurn) {
      // Nothing to synthesize: still honour the 'drained' contract when idle.
      if (!this.running && this.queue.length === 0) {
        queueMicrotask(() => {
          if (!this.closed) this.emit("drained");
        });
      }
      return;
    }
    this.queue.push({ text, endOfTurn });
    if (!this.running) void this.pump();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = "";
    this.queue = [];
    this.abort.abort();
    this.removeAllListeners("audio");
    this.removeAllListeners("drained");
  }

  private emitError(err: Error): void {
    this.o.onError();
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    } else {
      logger.error("TTS stream error (no listener)", { error: err.message });
    }
  }

  private async pump(): Promise<void> {
    this.running = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        const job = this.queue.shift()!;
        if (job.text) {
          await this.synthesize(job.text);
          this.spoken = (this.spoken + " " + job.text).trim().slice(-PREVIOUS_TEXT_MAX_CHARS);
        }
        if (job.endOfTurn) this.spoken = "";
      }
    } catch (err) {
      if (!this.closed) {
        this.queue = [];
        this.emitError(
          err instanceof Error
            ? err
            : new ProviderError(String(err), "ElevenLabs-TTS", 0, true),
        );
      }
    } finally {
      this.running = false;
    }
    if (!this.closed) this.emit("drained");
  }

  private async synthesize(text: string): Promise<void> {
    const { o } = this;
    const url = `${o.baseUrl}${ELEVENLABS_API.TTS_ENDPOINT}/${o.voiceId}/stream?output_format=${STREAM_OUTPUT_FORMAT}`;
    const body: ElevenLabsTTSBody & { previous_text?: string } = {
      text,
      model_id: o.model,
      ...languageCodeFor(o.model, o.language),
      ...(this.spoken ? { previous_text: this.spoken } : {}),
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.75,
        style: 0,
        use_speaker_boost: true,
      },
    };
    o.onRequest();
    const started = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "xi-api-key": o.apiKey,
          "Content-Type": "application/json",
          Accept: "application/octet-stream",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(o.timeoutMs)]),
      });
    } catch (error) {
      if (this.closed) return;
      throw new ProviderError(
        `TTS stream request failed: ${error instanceof Error ? error.message : String(error)}`,
        "ElevenLabs-TTS",
        0,
        true,
      );
    }
    if (!response.ok) throw await o.createError(response);
    if (!response.body) {
      throw new ProviderError("Response body is null", "ElevenLabs-TTS", 500, false);
    }

    const reader = response.body.getReader();
    // PCM16 samples are 2 bytes; HTTP chunks can split a sample, so carry the odd byte.
    let carry: Buffer | null = null;
    let first = true;
    try {
      while (!this.closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        let buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (carry) {
          buf = Buffer.concat([carry, buf]);
          carry = null;
        }
        if (buf.length % 2 === 1) {
          carry = Buffer.from(buf.subarray(buf.length - 1));
          buf = buf.subarray(0, buf.length - 1);
        }
        if (buf.length === 0) continue;
        if (first) {
          first = false;
          logger.debug("TTS stream first chunk", { latencyMs: Date.now() - started });
        }
        this.emit("audio", Buffer.from(buf), STREAM_SAMPLE_RATE);
      }
    } catch (error) {
      if (this.closed) return;
      throw new ProviderError(
        `TTS stream read failed: ${error instanceof Error ? error.message : String(error)}`,
        "ElevenLabs-TTS",
        0,
        true,
      );
    } finally {
      reader.releaseLock();
    }
  }
}
