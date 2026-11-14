/**
 * Provider Abstraction Layer - Type Definitions (Phase 7.1)
 *
 * Defines interfaces for STT, Translation, and TTS providers
 * allowing seamless switching between Mizan and ElevenLabs.
 */

/**
 * Speech-to-Text request options.
 */
export interface STTRequest {
  /** Audio buffer (WAV format, 16kHz PCM16 mono) */
  audioBuffer: ArrayBuffer;
  /** Source language code (ISO 639-1, e.g., 'en', 'ar', 'ur') */
  language?: string;
  /** Enable VAD filtering */
  vadFilter?: boolean;
}

/**
 * Speech-to-Text response.
 */
export interface STTResponse {
  /** Transcribed text */
  text: string;
  /** Detected language (if available) */
  detectedLanguage?: string;
  /** Confidence score (0-1, if available) */
  confidence?: number;
  /** Provider-specific metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Translation request options.
 */
export interface TranslationRequest {
  /** Text to translate */
  text: string;
  /** Source language code */
  sourceLanguage: string;
  /** Target language code */
  targetLanguage: string;
  /** Optional conversation context for continuity across chunks */
  conversationContext?: string;
  /** Structured conversation context (Phase 7.2). */
  context?: TranslationContext;
}

/**
 * Conversation context handed to the translator (Phase 7.2).
 */
export interface TranslationContext {
  /** Recent turns from all speakers, oldest first. */
  history: Array<{ speaker: string; source: string; target?: string }>;
  /** Target text already spoken for the current turn (early clauses). */
  alreadySpoken?: string;
  /** Terms to keep exactly (drug and clinic names). */
  glossary?: Record<string, string>;
}

/**
 * Translation response.
 */
export interface TranslationResponse {
  /** Translated text */
  text: string;
  /** Detected source language (if different from requested) */
  detectedSourceLanguage?: string;
  /** Provider-specific metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Text-to-Speech request options.
 */
export interface TTSRequest {
  /** Text to synthesize */
  text: string;
  /** Target language code */
  language: string;
  /** Voice ID (provider-specific) */
  voiceId?: string;
  /** Speech speed (0.5-2.0, default 1.0) */
  speed?: number;
  /** Enable streaming response */
  stream?: boolean;
  /** Output format */
  outputFormat?: "mp3" | "wav" | "pcm" | "opus";
}

/**
 * Text-to-Speech response (non-streaming).
 */
export interface TTSResponse {
  /** Audio buffer */
  audioBuffer: ArrayBuffer;
  /** Content type (e.g., 'audio/mpeg') */
  contentType: string;
  /** Duration in milliseconds (if available) */
  durationMs?: number;
}

/**
 * Provider error with retry information.
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    public provider: string,
    public statusCode: number,
    public retryable: boolean,
    public retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * Realtime Speech-to-Text provider interface.
 */
export interface IRealtimeSTTProvider {
  /** Provider name for logging */
  readonly name: string;

  connect(): Promise<void>;
  /** Accepts base64 (legacy) or raw 16 kHz mono Int16 PCM. */
  sendAudio(audio: string | Buffer): void;
  disconnect(): void;
  /** Optional: commit counters, logged by the engine when it stops. */
  getCommitStats?(): { commits: number; forcedCommits: number; droppedNoSpeech?: number; droppedLowConfidence?: number };
  
  on(event: 'partial', listener: (data: { text: string; language: string }) => void): this;
  on(event: 'committed', listener: (data: { text: string; language: string; startMs?: number; endMs?: number }) => void): this;
  on(event: 'error', listener: (error: any) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: 'reconnected', listener: () => void): this;
}

/**
 * Translation provider interface.
 */
export interface ITranslationProvider {
  /** Provider name for logging */
  readonly name: string;

  /** Supported language pairs (source-target) */
  readonly supportedLanguagePairs: Array<{ source: string; target: string }>;

  /**
   * Translates text from source to target language.
   * @param request Translation request options
   * @returns Promise resolving to translation result
   */
  translate(request: TranslationRequest): Promise<TranslationResponse>;

  /**
   * Optional (Phase 7.2): yields target-language text as it is produced.
   * Absent when the provider cannot stream; callers then use translate().
   */
  translateStream?(request: TranslationRequest): AsyncIterable<string>;

  /**
   * Checks if a language pair is supported.
   * @param source Source language code
   * @param target Target language code
   */
  supportsLanguagePair(source: string, target: string): boolean;

  /**
   * Gets provider health status.
   */
  checkHealth(): Promise<{ healthy: boolean; latencyMs?: number }>;
}

/**
 * Streaming TTS session (Phase 7.2). One per source speaker so prosody
 * carries across clauses of a turn.
 */
export interface ITTSStream {
  /** Send text as it arrives from the translator. */
  write(text: string): void;
  /** End of the current segment: force out buffered audio. */
  flush(opts?: { endOfTurn?: boolean }): void;
  close(): void;
  /** pcm is 16-bit little-endian mono at sampleRate. */
  on(e: "audio", l: (pcm: Buffer, sampleRate: number) => void): this;
  /** All audio for the last flush has been delivered. */
  on(e: "drained", l: () => void): this;
  on(e: "error", l: (err: Error) => void): this;
}

/**
 * Text-to-Speech provider interface.
 */
export interface ITTSProvider {
  /** Provider name for logging */
  readonly name: string;

  /** Supported languages */
  readonly supportedLanguages: string[];

  /**
   * Synthesizes speech from text.
   * @param request TTS request options
   * @returns Promise resolving to audio buffer
   */
  synthesize(request: TTSRequest): Promise<TTSResponse>;

  /**
   * Synthesizes speech with streaming response.
   * @param request TTS request options
   * @returns AsyncGenerator yielding audio chunks
   */
  synthesizeStream(
    request: TTSRequest,
  ): AsyncGenerator<Uint8Array, void, undefined>;

  /** Optional (Phase 7.2): open a streaming session. */
  openStream?(opts: {
    language: string;
    voiceId: string;
  }): Promise<ITTSStream>;

  /**
   * Checks if a language is supported.
   * @param language ISO 639-1 language code
   */
  supportsLanguage(language: string): boolean;

  /**
   * Gets the default voice ID for a language.
   * @param language ISO 639-1 language code
   */
  getDefaultVoice(language: string): string | undefined;

  /**
   * Gets provider health status.
   */
  checkHealth(): Promise<{ healthy: boolean; latencyMs?: number }>;
}

/**
 * Voice configuration for TTS.
 */
export interface VoiceConfig {
  /** Voice ID */
  voiceId: string;
  /** Model to use */
  model: string;
  /** Whether voice is verified for this language */
  verified: boolean;
  /** Voice name for display */
  name?: string;
  /** Voice gender */
  gender?: "male" | "female" | "neutral";
}

/**
 * Provider configuration.
 */
export interface ProviderConfig {
  /** API key or credentials */
  apiKey?: string;
  /** Base URL override */
  baseUrl?: string;
  /** Request timeout in ms */
  timeoutMs?: number;
  /** Additional provider-specific options */
  options?: Record<string, unknown>;
}
