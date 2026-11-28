/**
 * Per-speaker engine sessions (Phase 7.2, Task 4).
 *
 * Owns one SpeechTranslationEngine per source speaker:
 *  - engines are created lazily on the first audio frame and stopped after
 *    `idleCloseMs` without audio (the worklet's energy gate makes idle
 *    speakers free);
 *  - at most `maxSessions` engines run at once; the least recently active one
 *    is stopped when the cap is hit;
 *  - an engine that emits `failed` is stopped and recreated on the next audio
 *    frame, up to MAX_CONSECUTIVE_FAILURES times, after which the speaker is
 *    marked failed for `failWindowMs`;
 *  - events are re-emitted with the segment id namespaced as
 *    `${speakerId}:${segmentId}` (engines only guarantee per-engine uniqueness).
 *
 * Events: "audio", "segment-end", "transcript", "failed" (see exported types).
 */

import { EventEmitter } from "events";
import { createLogger } from "../logger";
import type { TokenBucket } from "../mizan/TokenBucket";
import type { TokenWaitQueue } from "../mizan/TokenWaitQueue";
import type { ConversationLog } from "./ConversationLog";
import type { EngineFactory, SpeechTranslationEngine } from "./types";

const logger = createLogger("SpeakerSessionManager");

/** Frames arriving while an engine is starting are buffered up to this much audio. */
const START_BUFFER_MS = 2000;
const BYTES_PER_MS = 32; // 16 kHz * 2 bytes / 1000
const MAX_START_BUFFER_BYTES = START_BUFFER_MS * BYTES_PER_MS;
const MAX_CONSECUTIVE_FAILURES = 3;

export interface SessionClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: SessionClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

/** How often the idle close re-checks an engine that still has pending work. */
const IDLE_BUSY_RECHECK_MS = 1000;

export interface SpeakerSessionManagerOptions {
  factory: EngineFactory;
  targetLanguage: string;
  conversation: ConversationLog;
  maxSessions: number;
  idleCloseMs: number;
  /**
   * Longest the idle close waits for an engine that still has pending work
   * (text being translated or spoken). @default 10000
   */
  idleGraceMs?: number;
  failWindowMs: number;
  /** Shared rate limiter; only used to forward updateRateLimit(). */
  tokenBucket?: TokenBucket;
  /** Poked after a rate-limit change so waiters re-evaluate. */
  tokenWaitQueue?: TokenWaitQueue;
  clock?: SessionClock;
}

export interface ManagerAudioEvent {
  speakerId: string;
  /** `${speakerId}:${engineSegmentId}` */
  segmentId: string;
  pcm: Buffer;
  sampleRate: number;
}
export interface ManagerSegmentEndEvent {
  speakerId: string;
  segmentId: string;
}
export interface ManagerTranscriptEvent {
  speakerId: string;
  segmentId: string;
  source: string;
  target: string;
  /** Epoch ms the speech started / STT committed, when the engine knows. */
  speechStartMs?: number;
  sttCommitMs?: number;
  /** Speaker's language: detected by the engine, else from the page. */
  sourceLanguage?: string;
}
export interface ManagerFailedEvent {
  speakerId: string;
  error: Error;
  /** False once the speaker hit the consecutive-failure cap. */
  willRetry: boolean;
}

export interface SpeakerSessionMetrics {
  sessions: number;
  activeEngines: number;
  startedTotal: number;
  failedTotal: number;
  evictedTotal: number;
  idleClosedTotal: number;
  droppedFrames: number;
  unknownSpeakerFrames: number;
}

interface Session {
  speakerId: string;
  language: string;
  engine: SpeechTranslationEngine | null;
  starting: boolean;
  buffer: Buffer[];
  bufferedBytes: number;
  lastAudioAt: number;
  idleTimer: unknown | null;
  consecutiveFailures: number;
  /** Set when the cap was hit: frames are dropped until this time. */
  blockedUntil: number;
  /** First failure of the current streak; cleared when an engine starts OK. */
  failingSince: number | null;
  /** When the idle close first found the engine still busy; null otherwise. */
  idleBusySince: number | null;
}

export class SpeakerSessionManager extends EventEmitter {
  private readonly sessions = new Map<string, Session>();
  private readonly clock: SessionClock;
  private readonly pendingStops = new Set<Promise<void>>();
  private metrics = {
    startedTotal: 0,
    failedTotal: 0,
    evictedTotal: 0,
    idleClosedTotal: 0,
    droppedFrames: 0,
    unknownSpeakerFrames: 0,
  };

  constructor(private readonly opts: SpeakerSessionManagerOptions) {
    super();
    this.clock = opts.clock ?? systemClock;
  }

  /** Registers a speaker. The engine itself starts on the first audio frame. */
  openSpeaker(speakerId: string, language: string): void {
    if (this.sessions.has(speakerId)) {
      this.setSpeakerLanguage(speakerId, language);
      return;
    }
    this.sessions.set(speakerId, this.newSession(speakerId, language));
  }

  closeSpeaker(speakerId: string): void {
    const s = this.sessions.get(speakerId);
    if (!s) return;
    this.stopEngine(s);
    this.clearIdleTimer(s);
    this.sessions.delete(speakerId);
  }

  /**
   * Stops the speaker's engine; a new one (with the new sourceLanguage) is
   * created lazily on the next frame. If the new language equals the target
   * language the speaker is simply left without an engine.
   */
  setSpeakerLanguage(speakerId: string, language: string): void {
    const s = this.sessions.get(speakerId);
    if (!s) {
      this.sessions.set(speakerId, this.newSession(speakerId, language));
      return;
    }
    if (s.language === language) return;
    s.language = language;
    this.stopEngine(s);
    this.clearIdleTimer(s);
    this.resetFailures(s);
  }

  /** 16 kHz mono Int16 PCM. Unknown speakers are ignored. */
  pushAudio(speakerId: string, pcm16: Buffer): void {
    const s = this.sessions.get(speakerId);
    if (!s) {
      this.metrics.unknownSpeakerFrames++;
      logger.debug("Audio for unknown speaker ignored", { speakerId });
      return;
    }
    if (!this.isTranslated(s)) return;

    const now = this.clock.now();
    if (s.blockedUntil) {
      if (now < s.blockedUntil) {
        this.metrics.droppedFrames++;
        return;
      }
      this.resetFailures(s);
    }

    s.lastAudioAt = now;
    this.armIdleTimer(s, this.opts.idleCloseMs);

    if (!s.engine) this.startEngine(s);
    if (s.starting) {
      this.buffer(s, pcm16);
    } else if (s.engine) {
      s.engine.pushAudio(pcm16);
    }
  }

  async stopAll(): Promise<void> {
    for (const s of this.sessions.values()) {
      this.stopEngine(s);
      this.clearIdleTimer(s);
    }
    this.sessions.clear();
    await Promise.all([...this.pendingStops]);
  }

  /**
   * Unhealthy only when every speaker that should have an engine has been
   * failing for failWindowMs (or hit the failure cap). Healthy with no sessions.
   */
  isHealthy(): boolean {
    const translated = [...this.sessions.values()].filter((s) =>
      this.isTranslated(s),
    );
    if (translated.length === 0) return true;
    return !translated.every((s) => this.sessionFailed(s));
  }

  hasFailed(): boolean {
    return !this.isHealthy();
  }

  getMetrics(): SpeakerSessionMetrics {
    let active = 0;
    for (const s of this.sessions.values()) if (s.engine) active++;
    return {
      sessions: this.sessions.size,
      activeEngines: active,
      ...this.metrics,
    };
  }

  /** Forwards to the shared TokenBucket and wakes the wait queue. */
  updateRateLimit(capacity: number, refillRate: number): void {
    this.opts.tokenBucket?.updateConfig(capacity, refillRate);
    this.opts.tokenWaitQueue?.poke();
  }

  // ---------------------------------------------------------------------------

  private newSession(speakerId: string, language: string): Session {
    return {
      speakerId,
      language,
      engine: null,
      starting: false,
      buffer: [],
      bufferedBytes: 0,
      lastAudioAt: 0,
      idleTimer: null,
      consecutiveFailures: 0,
      blockedUntil: 0,
      failingSince: null,
      idleBusySince: null,
    };
  }

  /** A speaker already speaking the target language needs no engine. */
  private isTranslated(s: Session): boolean {
    return !s.language || s.language !== this.opts.targetLanguage;
  }

  private sessionFailed(s: Session): boolean {
    const now = this.clock.now();
    if (s.blockedUntil && now < s.blockedUntil) return true;
    return (
      s.failingSince !== null && now - s.failingSince >= this.opts.failWindowMs
    );
  }

  private resetFailures(s: Session): void {
    s.consecutiveFailures = 0;
    s.blockedUntil = 0;
    s.failingSince = null;
  }

  private buffer(s: Session, pcm: Buffer): void {
    s.buffer.push(pcm);
    s.bufferedBytes += pcm.length;
    while (s.bufferedBytes > MAX_START_BUFFER_BYTES && s.buffer.length > 1) {
      s.bufferedBytes -= s.buffer.shift()!.length;
      this.metrics.droppedFrames++;
    }
  }

  private startEngine(s: Session): void {
    this.evictIfNeeded(s);

    let engine: SpeechTranslationEngine;
    try {
      engine = this.opts.factory({
        speakerId: s.speakerId,
        sourceLanguage: s.language,
        targetLanguage: this.opts.targetLanguage,
        conversation: this.opts.conversation,
      });
    } catch (err) {
      this.handleFailure(s, null, toError(err));
      return;
    }

    s.engine = engine;
    s.starting = true;
    this.attach(s, engine);
    this.metrics.startedTotal++;

    engine.start().then(
      () => {
        if (s.engine !== engine) return; // stopped or replaced meanwhile
        s.starting = false;
        s.failingSince = null;
        const buffered = s.buffer;
        s.buffer = [];
        s.bufferedBytes = 0;
        for (const b of buffered) engine.pushAudio(b);
      },
      (err) => this.handleFailure(s, engine, toError(err)),
    );
  }

  private attach(s: Session, engine: SpeechTranslationEngine): void {
    const live = () => s.engine === engine;
    const progress = () => {
      s.consecutiveFailures = 0;
    };
    engine.on("audio", (a) => {
      if (!live()) return;
      progress();
      const ev: ManagerAudioEvent = {
        speakerId: s.speakerId,
        segmentId: `${s.speakerId}:${a.segmentId}`,
        pcm: a.pcm,
        sampleRate: a.sampleRate,
      };
      this.emit("audio", ev);
    });
    engine.on("segment-end", (e) => {
      if (!live()) return;
      const ev: ManagerSegmentEndEvent = {
        speakerId: s.speakerId,
        segmentId: `${s.speakerId}:${e.segmentId}`,
      };
      this.emit("segment-end", ev);
    });
    engine.on("transcript", (t) => {
      if (!live()) return;
      progress();
      const ev: ManagerTranscriptEvent = {
        speakerId: s.speakerId,
        segmentId: `${s.speakerId}:${t.segmentId}`,
        source: t.source,
        target: t.target,
        speechStartMs: t.speechStartMs,
        sttCommitMs: t.sttCommitMs,
        sourceLanguage: t.sourceLanguage || s.language || undefined,
      };
      this.emit("transcript", ev);
    });
    engine.on("failed", (err) => {
      if (!live()) return;
      this.handleFailure(s, engine, err);
    });
  }

  private handleFailure(
    s: Session,
    engine: SpeechTranslationEngine | null,
    error: Error,
  ): void {
    if (engine && s.engine !== engine) return; // already handled / replaced
    this.metrics.failedTotal++;
    if (engine) this.stopEngine(s);
    const now = this.clock.now();
    s.failingSince ??= now;
    s.consecutiveFailures++;
    const willRetry = s.consecutiveFailures < MAX_CONSECUTIVE_FAILURES;
    if (!willRetry) s.blockedUntil = now + this.opts.failWindowMs;
    logger.warn("Speaker engine failed", {
      speakerId: s.speakerId,
      error: error.message,
      consecutiveFailures: s.consecutiveFailures,
      willRetry,
    });
    const ev: ManagerFailedEvent = { speakerId: s.speakerId, error, willRetry };
    this.emit("failed", ev);
  }

  /** Detaches and stops the session's engine (fire-and-forget, tracked). */
  private stopEngine(s: Session): void {
    const engine = s.engine;
    s.engine = null;
    s.starting = false;
    s.buffer = [];
    s.bufferedBytes = 0;
    if (!engine) return;
    let p: Promise<void>;
    try {
      p = Promise.resolve(engine.stop()).catch((err) => {
        logger.warn("Engine stop failed", {
          speakerId: s.speakerId,
          error: String(err),
        });
      });
    } catch (err) {
      logger.warn("Engine stop threw", {
        speakerId: s.speakerId,
        error: String(err),
      });
      return;
    }
    this.pendingStops.add(p);
    p.finally(() => this.pendingStops.delete(p));
  }

  private evictIfNeeded(starting: Session): void {
    let active = 0;
    let lru: Session | null = null;
    for (const s of this.sessions.values()) {
      if (!s.engine || s === starting) continue;
      active++;
      if (!lru || s.lastAudioAt < lru.lastAudioAt) lru = s;
    }
    if (active >= this.opts.maxSessions && lru) {
      logger.info("Session cap reached, evicting least recently active", {
        speakerId: lru.speakerId,
      });
      this.metrics.evictedTotal++;
      this.stopEngine(lru);
      this.clearIdleTimer(lru);
    }
  }

  private armIdleTimer(s: Session, delayMs: number): void {
    if (s.idleTimer !== null) return;
    s.idleTimer = this.clock.setTimeout(() => {
      s.idleTimer = null;
      const idleFor = this.clock.now() - s.lastAudioAt;
      if (idleFor >= this.opts.idleCloseMs) {
        if (s.engine?.hasPendingWork?.()) {
          const now = this.clock.now();
          s.idleBusySince ??= now;
          const graceMs = this.opts.idleGraceMs ?? 10_000;
          if (now - s.idleBusySince < graceMs) {
            // Let the last sentence finish before tearing the engine down.
            this.armIdleTimer(s, IDLE_BUSY_RECHECK_MS);
            return;
          }
          logger.warn("Idle grace expired, dropping pending work", {
            speakerId: s.speakerId,
            waitedMs: now - s.idleBusySince,
          });
        }
        s.idleBusySince = null;
        if (s.engine) {
          logger.info("Closing idle speaker engine", {
            speakerId: s.speakerId,
          });
          this.metrics.idleClosedTotal++;
          this.stopEngine(s);
        }
        this.resetFailures(s);
      } else {
        s.idleBusySince = null;
        this.armIdleTimer(s, this.opts.idleCloseMs - idleFor);
      }
    }, delayMs);
  }

  private clearIdleTimer(s: Session): void {
    if (s.idleTimer !== null) {
      this.clock.clearTimeout(s.idleTimer);
      s.idleTimer = null;
    }
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
