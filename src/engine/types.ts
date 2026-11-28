/**
 * Engine abstraction (Phase 7.2): audio in, translated audio out, one
 * instance per source speaker. A future GeminiLiveEngine implements the same
 * interface.
 */

import { ConversationLog } from "./ConversationLog";

export interface EngineContext {
  speakerId: string;
  /** Declared spokenLanguage from presence; "" if unknown. */
  sourceLanguage: string;
  targetLanguage: string;
  /** Shared across all speakers of this agent: the conversation so far. */
  conversation: ConversationLog;
}

export interface EngineAudio {
  segmentId: string;
  /** 16-bit little-endian mono PCM. */
  pcm: Buffer;
  sampleRate: number;
}

export interface EngineTranscript {
  segmentId: string;
  source: string;
  target: string;
  /** Epoch ms when the speech for this segment started (engine clock). */
  speechStartMs?: number;
  /** Epoch ms when STT committed the segment's text. */
  sttCommitMs?: number;
  /** Language the source text was spoken in, if known. */
  sourceLanguage?: string;
}

export interface SpeechTranslationEngine {
  start(): Promise<void>;
  /** 16 kHz mono Int16 PCM, ~100 ms per call. */
  pushAudio(pcm16: Buffer): void;
  stop(): Promise<void>;
  on(e: "audio", l: (a: EngineAudio) => void): this;
  on(e: "segment-end", l: (s: { segmentId: string }) => void): this;
  on(e: "transcript", l: (t: EngineTranscript) => void): this;
  on(e: "failed", l: (err: Error) => void): this;
  isHealthy(): boolean;
  /** True while committed text is still being translated or spoken. */
  hasPendingWork?(): boolean;
}

export type EngineFactory = (ctx: EngineContext) => SpeechTranslationEngine;

/** Per-segment latency record, logged when playback is handed off. */
export interface SegmentTimeline {
  segmentId: string;
  speechStartMs: number;
  sttCommitMs: number;
  firstTargetTokenMs: number;
  firstAudioByteMs: number;
  audioDurationMs: number;
}
