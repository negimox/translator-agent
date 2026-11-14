/**
 * Thin SpeechTranslationEngine adapter over today's mixed-stream
 * TranslationPipeline (Phase 7.1), used when ENGINE=legacy.
 *
 * The legacy pipeline serves the whole meeting from ONE mixed audio stream, so
 * it is not a per-speaker engine and must NOT be created through
 * SpeakerSessionManager (which makes one engine per speaker). The agent keeps
 * feeding it from the old AudioBridge and uses this adapter directly (or via
 * createLegacySingleton) to get the engine-shaped surface.
 *
 * Audio contract: the pipeline produces MP3 bytes, not PCM. They are delivered
 * as `{ segmentId, pcm: <mp3 bytes>, sampleRate: 0 }` - sampleRate 0 means
 * "MP3 container, decode before use".
 */

import { EventEmitter } from "events";
import type { TranslationPipeline } from "../mizan/TranslationPipeline";
import type { EngineAudio, EngineTranscript, SpeechTranslationEngine } from "./types";

export const MP3_SAMPLE_RATE = 0;

export class LegacyEngine extends EventEmitter implements SpeechTranslationEngine {
  constructor(private readonly pipeline: TranslationPipeline) {
    super();
    // Wrapped here (not in start()) so audio is never lost between wiring and start.
    pipeline.setOnAudioReady((audio, sentenceId) => {
      const ev: EngineAudio = {
        segmentId: sentenceId,
        pcm: Buffer.from(audio),
        sampleRate: MP3_SAMPLE_RATE,
      };
      this.emit("audio", ev);
    });
    pipeline.on("stt_disconnected", () => {
      this.emit("failed", new Error("STT connection closed permanently"));
    });
  }

  async start(): Promise<void> {
    await this.pipeline.start();
  }

  /** 16 kHz mono Int16 PCM; forwarded to the pipeline's STT as base64. */
  pushAudio(pcm16: Buffer): void {
    this.pipeline.submitAudio(pcm16.toString("base64"));
  }

  async stop(): Promise<void> {
    this.pipeline.stop();
  }

  isHealthy(): boolean {
    return this.pipeline.isHealthy();
  }

  hasFailed(): boolean {
    return this.pipeline.hasFailed();
  }

  updateRateLimit(capacity: number, refillRate: number): void {
    this.pipeline.updateRateLimit(capacity, refillRate);
  }

  getMetrics() {
    return this.pipeline.getMetrics();
  }

  getPipeline(): TranslationPipeline {
    return this.pipeline;
  }

  on(e: "audio", l: (a: EngineAudio) => void): this;
  on(e: "segment-end", l: (s: { segmentId: string }) => void): this;
  on(e: "transcript", l: (t: EngineTranscript) => void): this;
  on(e: "failed", l: (err: Error) => void): this;
  on(e: string, l: (...args: any[]) => void): this {
    return super.on(e, l);
  }
}

const singletons = new WeakMap<TranslationPipeline, LegacyEngine>();

/** One LegacyEngine per pipeline (the pipeline serves the whole agent). */
export function createLegacySingleton(
  pipeline: TranslationPipeline,
): LegacyEngine {
  let engine = singletons.get(pipeline);
  if (!engine) {
    engine = new LegacyEngine(pipeline);
    singletons.set(pipeline, engine);
  }
  return engine;
}
