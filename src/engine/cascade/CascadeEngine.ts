/**
 * CascadeEngine (Phase 7.2, Task 9): one instance per source speaker.
 *
 *   pushAudio -> scribe_v3_live STT -> Segmenter -> streaming translation
 *             -> streaming TTS -> "audio" events
 *
 * Segments of one speaker are processed strictly in order; different
 * speakers run in parallel and are serialised later by OutputMixer.
 */

import { EventEmitter } from "events";
import type { AgentConfig } from "../../config";
import { createLogger } from "../../logger";
import type { CircuitBreaker } from "../../mizan/CircuitBreaker";
import { PIPELINE_TOKEN_COSTS, TokenBucket } from "../../mizan/TokenBucket";
import type { TokenWaitQueue } from "../../mizan/TokenWaitQueue";
import type {
  IRealtimeSTTProvider,
  ITranslationProvider,
  ITTSStream,
  TranslationContext,
} from "../../providers/types";
import type { ProviderFactory } from "../../providers";
import { translateToStream } from "../../providers/translateStream";
import { loadGlossary } from "../../providers/glossary";
import { ElevenLabsLiveSTT } from "../../providers/elevenlabs/ElevenLabsLiveSTT";
import { openDialogueStream } from "../../providers/elevenlabs/ElevenLabsDialogueTTS";
import { pickVoice } from "../../providers/elevenlabs/config";
import type {
  EngineAudio,
  EngineContext,
  EngineTranscript,
  SegmentTimeline,
  SpeechTranslationEngine,
} from "../types";
import { Segment, Segmenter } from "./Segmenter";

const logger = createLogger("CascadeEngine");

const MAX_CONSECUTIVE_TTS_ERRORS = 3;

export interface CascadeDeps {
  config: AgentConfig;
  providerFactory: ProviderFactory;
  tokenBucket: TokenBucket;
  tokenWaitQueue: TokenWaitQueue;
  circuitBreaker: CircuitBreaker;
  // Test seams -------------------------------------------------------------
  createSTT?: (opts: { languageCode: string }) => IRealtimeSTTProvider;
  /** Opens a streaming TTS session; the default tries the dialogue socket, then HTTP streaming. */
  openTTS?: (opts: {
    language: string;
    voiceId: string;
    speakerId: string;
  }) => Promise<ITTSStream>;
  translation?: ITranslationProvider;
  glossary?: Record<string, string>;
  now?: () => number;
}

const LANGUAGE_CODE_MAP: Record<string, string> = {
  hin: "hi",
  eng: "en",
  urd: "ur",
  ara: "ar",
  fra: "fr",
  tur: "tr",
};

function mapLanguageCode(code: string | undefined): string {
  const c = (code || "").toLowerCase();
  return LANGUAGE_CODE_MAP[c] || c;
}

interface TimelineState {
  speechStartMs: number;
  sttCommitMs: number;
  firstTargetTokenMs: number;
  firstAudioByteMs: number;
  audioBytes: number;
  sampleRate: number;
}

export class CascadeEngine
  extends EventEmitter
  implements SpeechTranslationEngine
{
  private stt: IRealtimeSTTProvider | null = null;
  private segmenter: Segmenter | null = null;
  private tts: ITTSStream | null = null;
  private ttsOpening: Promise<ITTSStream | null> | null = null;
  private translation: ITranslationProvider | null = null;
  private glossary: Record<string, string> | undefined;

  private running = false;
  private failed = false;
  private sttGaveUp = false;
  private consecutiveTtsErrors = 0;

  private queue: Segment[] = [];
  private processing = false;

  /** Detected language of the speaker's latest committed transcript. */
  private detectedLanguage = "";
  private turnInProgress = false;
  /** Whole-turn accumulators; written to the ConversationLog when the turn ends. */
  private currentTurnId: string | null = null;
  private turnSource = "";
  private turnTarget = "";
  /** Segment ids whose flush has not drained yet (null = flush without audio bookkeeping). */
  private flushQueue: Array<string | null> = [];
  private timelines = new Map<string, TimelineState>();
  private readonly now: () => number;

  constructor(
    private readonly ctx: EngineContext,
    private readonly deps: CascadeDeps,
  ) {
    super();
    this.now = deps.now ?? Date.now;
  }

  // -------------------------------------------------------------------------
  // SpeechTranslationEngine
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.running) return;
    const { config } = this.deps;

    this.translation =
      this.deps.translation ?? this.deps.providerFactory.getTranslationProvider();
    this.glossary =
      this.deps.glossary ??
      (config.glossaryPath
        ? loadGlossary(config.glossaryPath, this.ctx.targetLanguage)
        : undefined);

    this.segmenter = new Segmenter({
      language: this.ctx.sourceLanguage,
      stablePartials: config.stablePartials,
      minClauseWords: config.minClauseWords,
      minSegmentWords: config.minSegmentWords,
      fragmentHoldMs: config.fragmentHoldMs,
    });
    this.segmenter.on("segment", (s: Segment) => this.enqueue(s));

    const stt = this.deps.createSTT
      ? this.deps.createSTT({ languageCode: this.ctx.sourceLanguage })
      : new ElevenLabsLiveSTT({
          apiKey: config.elevenLabsApiKey,
          baseUrl: config.elevenLabsBaseUrl,
          model: config.sttModel,
          commitStrategy: config.sttCommitStrategy,
          languageCode: this.ctx.sourceLanguage,
          keyterms: config.sttKeyterms,
          maxCommitIntervalMs: config.sttMaxCommitIntervalMs,
          keepAliveMs: config.sttKeepAliveMs,
          speechRmsThreshold: config.sttMinSpeechMs > 0 ? config.vadRmsThreshold : 0,
          minSpeechMs: config.sttMinSpeechMs,
          minShortLogprob: config.sttMinShortLogprob,
        });
    this.stt = stt;
    stt.on("partial", (d) => this.onPartial(d.text));
    stt.on("committed", (d) => this.onCommitted(d));
    stt.on("error", (err) =>
      logger.error("STT error", {
        speakerId: this.ctx.speakerId,
        error: String(err?.message ?? err),
      }),
    );
    stt.on("close", () => {
      if (!this.running) return;
      this.sttGaveUp = true;
      this.fail(new Error("STT connection closed permanently"));
    });
    stt.on("reconnected", () => {
      this.sttGaveUp = false;
    });

    this.running = true;
    try {
      await stt.connect();
    } catch (err) {
      this.running = false;
      this.segmenter.dispose();
      throw err;
    }
    logger.info("CascadeEngine started", {
      speakerId: this.ctx.speakerId,
      sourceLanguage: this.ctx.sourceLanguage,
      targetLanguage: this.ctx.targetLanguage,
    });
  }

  pushAudio(pcm16: Buffer): void {
    if (!this.running || !this.stt) return;
    this.stt.sendAudio(pcm16);
  }

  async stop(): Promise<void> {
    if (!this.running && !this.stt) return;
    this.running = false;
    this.queue = [];
    this.segmenter?.dispose();
    const commitStats = this.stt?.getCommitStats?.();
    if (commitStats) {
      logger.info("STT commit stats", {
        speakerId: this.ctx.speakerId,
        ...commitStats,
      });
    }
    this.stt?.disconnect();
    this.stt = null;
    this.closeTTS();
    this.releaseFlushWaiters();
  }

  isHealthy(): boolean {
    return this.running && !this.failed && !this.sttGaveUp;
  }

  /** True while committed text is still waiting for translation or audio. */
  hasPendingWork(): boolean {
    return (
      this.queue.length > 0 ||
      this.processing ||
      this.flushQueue.some((id) => id !== null)
    );
  }

  // -------------------------------------------------------------------------
  // STT -> Segmenter
  // -------------------------------------------------------------------------

  private onPartial(text: string): void {
    if (!this.running || !text.trim()) return;
    if (!this.turnInProgress) {
      this.turnInProgress = true;
      // Pre-warm: connection setup overlaps with the speaker still talking.
      void this.ensureTTS();
    }
    this.segmenter?.onPartial(text);
  }

  private onCommitted(d: {
    text: string;
    language: string;
    startMs?: number;
    endMs?: number;
  }): void {
    if (!this.running || !d.text.trim()) return;
    this.turnInProgress = false;
    const lang = mapLanguageCode(d.language);
    // A speaker who declared the wrong language: the segment is already in
    // the target language, so there is nothing to translate.
    if (lang && lang === this.ctx.targetLanguage) {
      logger.debug("Committed language equals target, skipping", {
        speakerId: this.ctx.speakerId,
      });
      return;
    }
    if (lang) this.detectedLanguage = lang;
    this.segmenter?.onCommitted(d.text, {
      language: lang,
      startMs: d.startMs,
      endMs: d.endMs,
    });
  }

  // -------------------------------------------------------------------------
  // Ordered segment queue with backpressure merge
  // -------------------------------------------------------------------------

  private enqueue(seg: Segment): void {
    if (!this.running) return;
    this.queue.push(seg);
    const max = this.deps.config.maxPendingSegments;
    if (this.queue.length > max) {
      this.queue = [this.mergeSegments(this.queue)];
      logger.warn("Merged pending segments under backpressure", {
        speakerId: this.ctx.speakerId,
      });
    }
    void this.drainQueue();
  }

  private mergeSegments(segs: Segment[]): Segment {
    const last = segs[segs.length - 1];
    return {
      segmentId: last.segmentId,
      turnId: last.turnId,
      text: segs
        .map((s) => s.text)
        .filter(Boolean)
        .join(" "),
      final: segs.some((s) => s.final),
      speechStartMs: Math.min(...segs.map((s) => s.speechStartMs)),
      commitMs: last.commitMs,
    };
  }

  private async drainQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.running && this.queue.length > 0) {
        const seg = this.queue.shift()!;
        try {
          await this.processSegment(seg);
        } catch (err) {
          this.deps.circuitBreaker.recordFailure();
          logger.error("Segment failed", {
            speakerId: this.ctx.speakerId,
            segmentId: seg.segmentId,
            error: String((err as Error)?.message ?? err),
          });
          // Never leave the turn half-open.
          this.resetTurnState();
        }
      }
    } finally {
      this.processing = false;
    }
  }

  // -------------------------------------------------------------------------
  // Translate -> TTS
  // -------------------------------------------------------------------------

  private resetTurnState(): void {
    this.currentTurnId = null;
    this.turnSource = "";
    this.turnTarget = "";
  }

  private primaryIsMizan(): boolean {
    const p = this.deps.config.translationProvider;
    return p === "mizan" || p === "mizan-with-deepl-fallback";
  }

  private buildContext(): TranslationContext {
    const { config } = this.deps;
    let turns = this.ctx.conversation.recent(
      config.contextTurns,
      config.contextMaxAgeMs,
    );
    // DeepL's `context` must be in the source language; Mizan benefits from
    // the whole multi-speaker conversation.
    const speakerLang = this.ctx.sourceLanguage || this.detectedLanguage;
    if (!this.primaryIsMizan() && speakerLang) {
      turns = turns.filter((t) => !t.sourceLang || t.sourceLang === speakerLang);
    }
    return {
      history: turns.map((t) => ({
        speaker: t.speakerId,
        source: t.source,
        target: t.target,
      })),
      alreadySpoken: this.turnTarget || undefined,
      glossary:
        this.glossary && Object.keys(this.glossary).length
          ? this.glossary
          : undefined,
    };
  }

  private resolveSourceLanguage(): string {
    const lang = this.detectedLanguage || this.ctx.sourceLanguage;
    if (!lang || !this.translation) return "";
    // STT can report a code neither provider translates from: auto-detect then.
    return this.translation.supportsLanguagePair(lang, this.ctx.targetLanguage)
      ? lang
      : "";
  }

  private async processSegment(seg: Segment): Promise<void> {
    if (this.currentTurnId !== seg.turnId) {
      this.resetTurnState();
      this.currentTurnId = seg.turnId;
    }

    // Everything of this turn was already spoken as early clauses: just close it.
    if (!seg.text.trim()) {
      if (seg.final) await this.endTurn();
      return;
    }

    const { circuitBreaker, tokenWaitQueue, config } = this.deps;
    if (!circuitBreaker.allowRequest()) {
      logger.warn("Circuit breaker open, dropping segment", {
        speakerId: this.ctx.speakerId,
      });
      if (seg.final) this.resetTurnState();
      return;
    }

    if (this.primaryIsMizan()) {
      const ok = await tokenWaitQueue.acquire(PIPELINE_TOKEN_COSTS.SEGMENT);
      if (!ok || !this.running) {
        circuitBreaker.releaseRequest();
        logger.warn("Dropping segment under backpressure", {
          speakerId: this.ctx.speakerId,
        });
        return;
      }
    }

    const timeline: TimelineState = {
      speechStartMs: seg.speechStartMs,
      sttCommitMs: seg.commitMs ?? this.now(),
      firstTargetTokenMs: 0,
      firstAudioByteMs: 0,
      audioBytes: 0,
      sampleRate: 0,
    };
    this.timelines.set(seg.segmentId, timeline);

    const sourceLanguage = this.resolveSourceLanguage();
    const request = {
      text: seg.text,
      sourceLanguage,
      targetLanguage: this.ctx.targetLanguage,
      context: this.buildContext(),
    };

    let target = "";
    let pending = "";
    let wroteAny = false;
    const writeSpeakable = (text: string) => {
      if (!text) return;
      this.tts!.write(text);
      wroteAny = true;
    };

    try {
      // Opening the stream can take a moment; translation overlaps with it
      // only when the pre-warm already started it.
      const tts = await this.ensureTTS();
      if (!tts) throw new Error("TTS stream unavailable");

      for await (const chunk of translateToStream(this.translation!, request)) {
        if (!this.running) return;
        if (!timeline.firstTargetTokenMs) timeline.firstTargetTokenMs = this.now();
        target += chunk;
        pending += chunk;
        // Forward at word boundaries only.
        const cut = pending.search(/\s\S*$/);
        if (cut > 0) {
          writeSpeakable(pending.slice(0, cut + 1));
          pending = pending.slice(cut + 1);
        }
      }
      writeSpeakable(pending);
      circuitBreaker.recordSuccess();
    } catch (err) {
      circuitBreaker.recordFailure();
      this.timelines.delete(seg.segmentId);
      throw err;
    }

    if (!target.trim() || !wroteAny) {
      logger.debug("Empty translation, skipping TTS", {
        speakerId: this.ctx.speakerId,
      });
      this.timelines.delete(seg.segmentId);
      if (seg.final) await this.endTurn();
      return;
    }

    this.flushQueue.push(seg.segmentId);
    this.tts?.flush({ endOfTurn: seg.final });

    this.turnSource += (this.turnSource ? " " : "") + seg.text;
    this.turnTarget += (this.turnTarget ? " " : "") + target.trim();

    const transcript: EngineTranscript = {
      segmentId: seg.segmentId,
      source: seg.text,
      target,
      speechStartMs: seg.speechStartMs,
      sttCommitMs: seg.commitMs ?? timeline.sttCommitMs,
      sourceLanguage: sourceLanguage || this.detectedLanguage || undefined,
    };
    this.emit("transcript", transcript);
    logger.info(
      "Segment translated",
      config.logTranscripts
        ? {
            segmentId: seg.segmentId,
            speakerId: this.ctx.speakerId,
            sourceLang: sourceLanguage || this.detectedLanguage,
            source: seg.text,
            target,
            provider: this.translation?.name,
          }
        : {
            segmentId: seg.segmentId,
            speakerId: this.ctx.speakerId,
            provider: this.translation?.name,
          },
    );

    if (seg.final) this.recordTurn();
  }

  /** Closes a turn whose last segment carried no new text. */
  private async endTurn(): Promise<void> {
    if (this.tts && this.turnTarget) {
      // Resets prosody for the next turn; produces no audio of its own.
      this.flushQueue.push(null);
      this.tts.flush({ endOfTurn: true });
    }
    this.recordTurn();
  }

  private recordTurn(): void {
    if (this.turnSource && this.turnTarget) {
      this.ctx.conversation.add({
        speakerId: this.ctx.speakerId,
        sourceLang: this.detectedLanguage || this.ctx.sourceLanguage,
        source: this.turnSource,
        target: this.turnTarget,
      });
    }
    this.resetTurnState();
  }

  // -------------------------------------------------------------------------
  // TTS stream management
  // -------------------------------------------------------------------------

  private ensureTTS(): Promise<ITTSStream | null> {
    if (this.tts) return Promise.resolve(this.tts);
    if (this.ttsOpening) return this.ttsOpening;
    this.ttsOpening = this.openTTS().finally(() => {
      this.ttsOpening = null;
    });
    return this.ttsOpening;
  }

  private async openTTS(): Promise<ITTSStream | null> {
    const language = this.ctx.targetLanguage;
    const voiceId = pickVoice(language, this.ctx.speakerId).voiceId;
    const open = this.deps.openTTS ?? ((o) => this.defaultOpenTTS(o));
    try {
      const stream = await open({
        language,
        voiceId,
        speakerId: this.ctx.speakerId,
      });
      if (!this.running) {
        stream.close();
        return null;
      }
      stream.on("audio", (pcm, sampleRate) => this.onTTSAudio(pcm, sampleRate));
      stream.on("drained", () => this.onTTSDrained());
      stream.on("error", (err) => this.onTTSError(stream, err));
      this.tts = stream;
      return stream;
    } catch (err) {
      this.consecutiveTtsErrors++;
      logger.error("Failed to open TTS stream", {
        speakerId: this.ctx.speakerId,
        error: String((err as Error)?.message ?? err),
      });
      if (this.consecutiveTtsErrors >= MAX_CONSECUTIVE_TTS_ERRORS) {
        this.fail(err as Error);
      }
      return null;
    }
  }

  /** Dialogue socket first (eleven_v4_turbo); HTTP streaming if that is unavailable. */
  private async defaultOpenTTS(o: {
    language: string;
    voiceId: string;
  }): Promise<ITTSStream> {
    const { config, providerFactory } = this.deps;
    try {
      return await openDialogueStream({
        apiKey: config.elevenLabsApiKey,
        baseUrl: config.elevenLabsBaseUrl,
        model: config.ttsModel,
        voiceId: o.voiceId,
        outputFormat: config.ttsOutputFormat,
        language: o.language,
      });
    } catch (err) {
      logger.warn("Dialogue TTS unavailable, using HTTP streaming", {
        error: String((err as Error)?.message ?? err),
      });
      const provider = providerFactory.getTTSProvider("elevenlabs");
      if (!provider.openStream) throw err;
      return provider.openStream({ language: o.language, voiceId: o.voiceId });
    }
  }

  private closeTTS(): void {
    const t = this.tts;
    this.tts = null;
    try {
      t?.close();
    } catch {
      /* already closed */
    }
  }

  private onTTSAudio(pcm: Buffer, sampleRate: number): void {
    const segmentId = this.flushQueue.find((id) => id !== null) ?? null;
    if (!segmentId) return;
    this.consecutiveTtsErrors = 0;
    const tl = this.timelines.get(segmentId);
    if (tl) {
      if (!tl.firstAudioByteMs) tl.firstAudioByteMs = this.now();
      tl.audioBytes += pcm.length;
      tl.sampleRate = sampleRate;
    }
    const audio: EngineAudio = { segmentId, pcm, sampleRate };
    this.emit("audio", audio);
  }

  private onTTSDrained(): void {
    const id = this.flushQueue.shift();
    if (!id) return;
    this.emitTimeline(id);
    this.emit("segment-end", { segmentId: id });
  }

  private emitTimeline(segmentId: string): void {
    const tl = this.timelines.get(segmentId);
    this.timelines.delete(segmentId);
    if (!tl) return;
    const timeline: SegmentTimeline = {
      segmentId,
      speechStartMs: tl.speechStartMs,
      sttCommitMs: tl.sttCommitMs,
      firstTargetTokenMs: tl.firstTargetTokenMs,
      firstAudioByteMs: tl.firstAudioByteMs,
      audioDurationMs: tl.sampleRate
        ? Math.round((tl.audioBytes / 2 / tl.sampleRate) * 1000)
        : 0,
    };
    logger.info("Segment timeline", {
      ...timeline,
      speakerId: this.ctx.speakerId,
      commitToFirstAudioMs: timeline.firstAudioByteMs
        ? timeline.firstAudioByteMs - timeline.sttCommitMs
        : undefined,
    });
    this.emit("timeline", timeline);
  }

  private onTTSError(stream: ITTSStream, err: Error): void {
    logger.error("TTS stream error", {
      speakerId: this.ctx.speakerId,
      error: String(err?.message ?? err),
    });
    if (this.tts === stream) this.tts = null;
    try {
      stream.close();
    } catch {
      /* ignore */
    }
    // Audio for in-flight flushes is lost; release their waiters so the mixer
    // does not stall on segments that will never end.
    this.releaseFlushWaiters();
    this.consecutiveTtsErrors++;
    if (this.consecutiveTtsErrors >= MAX_CONSECUTIVE_TTS_ERRORS) {
      this.fail(err);
    }
  }

  private releaseFlushWaiters(): void {
    const ids = this.flushQueue.filter((id): id is string => id !== null);
    this.flushQueue = [];
    for (const id of ids) {
      this.timelines.delete(id);
      this.emit("segment-end", { segmentId: id });
    }
  }

  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = true;
    this.emit("failed", err);
  }
}

export function buildCascadeEngine(
  ctx: EngineContext,
  deps: CascadeDeps,
): SpeechTranslationEngine {
  return new CascadeEngine(ctx, deps);
}
