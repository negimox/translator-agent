/**
 * OutputMixer - serialises translated audio from several speakers onto the
 * agent's single published track.
 *
 * One agent publishes one track but may translate several speakers at once.
 * Engines call push()/end() per segment as audio arrives; the mixer plays ONE
 * segment at a time, ordered by when each segment first produced audio, and
 * hands 48 kHz mono Int16 LE PCM to an injected `sink` (the integrator wires it
 * to `mediaSocket.sendPlayback`). The browser keeps a ring buffer, so chunks of
 * the current segment are forwarded as they arrive.
 *
 * Rules:
 * - Only the head segment sends. The next one starts once the head has been
 *   end()ed, all of its audio has been sent, and its audio duration has elapsed
 *   in wall-clock terms (minus `leadMs`, so the next segment is in the ring
 *   before the previous one drains and there is no audible gap).
 * - Bounded lead: at most `maxAheadMs` of audio is in flight at a time, so a
 *   long segment that streams faster than real time cannot overflow the
 *   browser's 10 s ring.
 * - Backlog cap: if audio queued behind the head exceeds `maxBacklogMs`, the
 *   oldest unstarted segment is dropped (logged + `drop` event). The newest
 *   segment is never dropped, even when it alone exceeds the cap.
 * - A head segment that never receives end() is force-finished after
 *   `idleTimeoutMs` without new audio, so one engine bug cannot stall output.
 *
 * Events: `drop` {segmentId, speakerId, durationMs, reason},
 *         `segment-start` {segmentId, speakerId},
 *         `segment-end` {segmentId, speakerId, forced}.
 */

import { EventEmitter } from "events";
import { createLogger } from "../logger";

const logger = createLogger("OutputMixer");

/** Output sample rate expected by the browser playback worklet. */
export const OUTPUT_SAMPLE_RATE = 48000;

/** Default for MAX_OUTPUT_BACKLOG_MS. */
export const DEFAULT_MAX_OUTPUT_BACKLOG_MS = 8000;

const MAX_REMEMBERED_CLOSED_IDS = 512;

// ---------------------------------------------------------------------------
// Resampling
// ---------------------------------------------------------------------------

/**
 * Streaming linear-interpolation resampler for mono Int16 LE PCM.
 *
 * State is carried across calls, so chunk boundaries are seamless. For 24 kHz
 * to 48 kHz every input sample yields exactly two output samples. Equal rates
 * pass through untouched. Linear interpolation does not low-pass when
 * downsampling; the mixer only needs upsampling (24k/44.1k to 48k).
 */
export class LinearResampler {
  private readonly step: number;
  private prev = 0;
  private pos = 0;
  private primed = false;

  constructor(
    readonly fromRate: number,
    readonly toRate: number = OUTPUT_SAMPLE_RATE,
  ) {
    if (!(fromRate > 0) || !(toRate > 0)) {
      throw new Error(`Invalid sample rate: ${fromRate} -> ${toRate}`);
    }
    this.step = fromRate / toRate;
  }

  /** `pcm` must hold whole Int16 samples (even length). */
  process(pcm: Buffer): Buffer {
    const n = pcm.length >> 1;
    if (n === 0) return Buffer.alloc(0);
    if (this.fromRate === this.toRate) return pcm;

    if (!this.primed) {
      this.prev = pcm.readInt16LE(0);
      this.primed = true;
    }

    const capacity = Math.ceil((n - this.pos) / this.step) + 2;
    const out = Buffer.allocUnsafe(capacity * 2);
    let count = 0;
    let pos = this.pos;
    while (pos < n) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const a = i === 0 ? this.prev : pcm.readInt16LE((i - 1) * 2);
      const b = pcm.readInt16LE(i * 2);
      let v = Math.round(a + (b - a) * frac);
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out.writeInt16LE(v, count * 2);
      count++;
      pos += this.step;
    }
    this.pos = pos - n;
    this.prev = pcm.readInt16LE((n - 1) * 2);
    return out.subarray(0, count * 2);
  }
}

/** One-shot resample of a complete mono Int16 LE buffer to 48 kHz. */
export function resampleTo48k(pcm: Buffer, fromRate: number): Buffer {
  const even = pcm.length - (pcm.length % 2);
  return new LinearResampler(fromRate, OUTPUT_SAMPLE_RATE).process(
    even === pcm.length ? pcm : pcm.subarray(0, even),
  );
}

function durationMs(pcm48k: Buffer): number {
  return (pcm48k.length / 2 / OUTPUT_SAMPLE_RATE) * 1000;
}

// ---------------------------------------------------------------------------
// Mixer
// ---------------------------------------------------------------------------

export interface OutputMixerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: OutputMixerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface OutputMixerOptions {
  /** Receives 48 kHz mono Int16 LE PCM, in playback order. */
  sink: (pcm48k: Buffer) => void;
  /** Called by flush() so the browser ring can be emptied too (e.g. sendControl({type:"flush"})). */
  onFlush?: () => void;
  /** MAX_OUTPUT_BACKLOG_MS: audio queued behind the head beyond this drops the oldest unstarted segment. Default 8000. */
  maxBacklogMs?: number;
  /** Max audio in flight to the browser at once. Default 6000 (the ring holds 10 s). */
  maxAheadMs?: number;
  /** Start the next segment this long before the head's audio finishes (gapless join). Default 200. 0 = strictly after. */
  leadMs?: number;
  /** Force-finish a head segment that gets no audio and no end() for this long. Default 20000. */
  idleTimeoutMs?: number;
  /** Injectable clock for tests. */
  clock?: OutputMixerClock;
}

interface Segment {
  id: string;
  speakerId: string;
  seq: number;
  firstPushAt: number;
  lastActivityAt: number;
  sourceRate: number;
  resampler: LinearResampler;
  /** Odd trailing byte of the previous chunk, if any. */
  remainder: Buffer | null;
  /** 48 kHz chunks not yet handed to the sink. */
  pending: Buffer[];
  /** Total 48 kHz audio received so far. */
  totalMs: number;
  ended: boolean;
  started: boolean;
}

export class OutputMixer extends EventEmitter {
  private readonly sink: (pcm48k: Buffer) => void;
  private readonly onFlush?: () => void;
  private readonly maxBacklogMs: number;
  private readonly maxAheadMs: number;
  private readonly leadMs: number;
  private readonly idleTimeoutMs: number;
  private readonly clock: OutputMixerClock;

  private readonly segments = new Map<string, Segment>();
  private current: Segment | null = null;
  private seq = 0;
  /** Wall-clock time at which everything sent so far has finished playing. */
  private playUntil = 0;
  private timer: unknown = null;
  private disposed = false;
  private readonly closedIds = new Set<string>();

  constructor(options: OutputMixerOptions) {
    super();
    this.sink = options.sink;
    this.onFlush = options.onFlush;
    this.maxBacklogMs = options.maxBacklogMs ?? DEFAULT_MAX_OUTPUT_BACKLOG_MS;
    this.maxAheadMs = options.maxAheadMs ?? 6000;
    this.leadMs = options.leadMs ?? 200;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 20000;
    this.clock = options.clock ?? realClock;
  }

  /** Engines call this as audio arrives; `pcm` is mono Int16 LE at `sampleRate`. */
  push(
    segmentId: string,
    speakerId: string,
    pcm: Buffer,
    sampleRate: number,
  ): void {
    if (this.disposed) return;
    if (this.closedIds.has(segmentId)) {
      logger.debug("Ignoring audio for closed/dropped segment", { segmentId });
      return;
    }

    const now = this.clock.now();
    let seg = this.segments.get(segmentId);
    if (!seg) {
      seg = {
        id: segmentId,
        speakerId,
        seq: this.seq++,
        firstPushAt: now,
        lastActivityAt: now,
        sourceRate: sampleRate,
        resampler: new LinearResampler(sampleRate, OUTPUT_SAMPLE_RATE),
        remainder: null,
        pending: [],
        totalMs: 0,
        ended: false,
        started: false,
      };
      this.segments.set(segmentId, seg);
    } else if (seg.ended) {
      logger.warn("Audio pushed after end(); ignoring", { segmentId });
      return;
    }

    if (sampleRate !== seg.sourceRate) {
      logger.warn("Sample rate changed mid-segment", {
        segmentId,
        from: seg.sourceRate,
        to: sampleRate,
      });
      seg.sourceRate = sampleRate;
      seg.resampler = new LinearResampler(sampleRate, OUTPUT_SAMPLE_RATE);
      seg.remainder = null;
    }
    seg.lastActivityAt = now;

    let data = pcm;
    if (seg.remainder) {
      data = Buffer.concat([seg.remainder, pcm]);
      seg.remainder = null;
    }
    if (data.length % 2 === 1) {
      seg.remainder = Buffer.from(data.subarray(data.length - 1));
      data = data.subarray(0, data.length - 1);
    }

    const out = seg.resampler.process(data);
    if (out.length > 0) {
      // Copy: callers often reuse/pool their buffers.
      seg.pending.push(Buffer.from(out));
      seg.totalMs += durationMs(out);
    }

    this.enforceBacklog();
    this.pump();
  }

  /** Marks the segment complete; no more audio will be pushed for it. */
  end(segmentId: string): void {
    if (this.disposed) return;
    const seg = this.segments.get(segmentId);
    if (!seg) {
      logger.debug("end() for unknown/closed segment", { segmentId });
      return;
    }
    if (seg.ended) return;
    seg.ended = true;
    seg.lastActivityAt = this.clock.now();
    this.pump();
  }

  /**
   * Drops everything queued and playing and asks the browser to do the same
   * (via `onFlush`). Late audio for flushed segments is ignored.
   */
  flush(): void {
    if (this.disposed) return;
    this.resetAll();
    try {
      this.onFlush?.();
    } catch (err) {
      logger.warn("onFlush failed", { error: String(err) });
    }
  }

  /** Stops all timers and ignores further input. Does not call onFlush. */
  dispose(): void {
    if (this.disposed) return;
    this.resetAll();
    this.disposed = true;
    this.removeAllListeners();
  }

  /** Snapshot for logs/tests. */
  getStats(): {
    currentSegmentId: string | null;
    queuedSegments: number;
    backlogMs: number;
    aheadMs: number;
  } {
    return {
      currentSegmentId: this.current?.id ?? null,
      queuedSegments: this.unstarted().length,
      backlogMs: this.backlogMs(),
      aheadMs: this.aheadMs(this.clock.now()),
    };
  }

  // ----- internals --------------------------------------------------------

  private resetAll(): void {
    this.clearTimer();
    for (const id of this.segments.keys()) this.rememberClosed(id);
    this.segments.clear();
    this.current = null;
    this.playUntil = 0;
  }

  private rememberClosed(id: string): void {
    this.closedIds.add(id);
    if (this.closedIds.size > MAX_REMEMBERED_CLOSED_IDS) {
      const oldest = this.closedIds.values().next().value;
      if (oldest !== undefined) this.closedIds.delete(oldest);
    }
  }

  private unstarted(): Segment[] {
    const out: Segment[] = [];
    for (const seg of this.segments.values()) {
      if (!seg.started) out.push(seg);
    }
    out.sort((a, b) => a.firstPushAt - b.firstPushAt || a.seq - b.seq);
    return out;
  }

  private backlogMs(): number {
    let total = 0;
    for (const seg of this.segments.values()) {
      if (!seg.started) total += seg.totalMs;
    }
    return total;
  }

  private enforceBacklog(): void {
    for (;;) {
      const queue = this.unstarted();
      if (queue.length <= 1 || this.backlogMs() <= this.maxBacklogMs) return;
      const victim = queue[0];
      this.segments.delete(victim.id);
      this.rememberClosed(victim.id);
      logger.warn("Output backlog exceeded; dropping oldest queued segment", {
        segmentId: victim.id,
        speakerId: victim.speakerId,
        droppedMs: Math.round(victim.totalMs),
        backlogMs: Math.round(this.backlogMs() + victim.totalMs),
        maxBacklogMs: this.maxBacklogMs,
      });
      this.emit("drop", {
        segmentId: victim.id,
        speakerId: victim.speakerId,
        durationMs: victim.totalMs,
        reason: "backlog",
      });
    }
  }

  private aheadMs(now: number): number {
    return Math.max(0, this.playUntil - now);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private finishCurrent(forced: boolean): void {
    const cur = this.current;
    if (!cur) return;
    this.segments.delete(cur.id);
    this.rememberClosed(cur.id);
    this.current = null;
    this.emit("segment-end", {
      segmentId: cur.id,
      speakerId: cur.speakerId,
      forced,
    });
  }

  private pump(): void {
    if (this.disposed) return;
    this.clearTimer();
    let wakeIn: number | null = null;

    for (;;) {
      if (!this.current) {
        const next = this.unstarted()[0];
        if (!next) break;
        next.started = true;
        this.current = next;
        this.emit("segment-start", {
          segmentId: next.id,
          speakerId: next.speakerId,
        });
      }
      const cur = this.current;
      const now = this.clock.now();

      // Send as much as the in-flight cap allows.
      while (cur.pending.length > 0 && this.aheadMs(now) <= this.maxAheadMs) {
        const chunk = cur.pending.shift()!;
        this.playUntil = Math.max(this.playUntil, now) + durationMs(chunk);
        try {
          this.sink(chunk);
        } catch (err) {
          logger.warn("Output sink threw", { error: String(err) });
        }
      }
      if (cur.pending.length > 0) {
        wakeIn = this.aheadMs(now) - this.maxAheadMs;
        break;
      }

      if (!cur.ended) {
        const idleLeft = cur.lastActivityAt + this.idleTimeoutMs - now;
        if (idleLeft > 0) {
          wakeIn = idleLeft;
          break;
        }
        logger.warn("Segment received no audio and no end(); forcing finish", {
          segmentId: cur.id,
          speakerId: cur.speakerId,
          idleMs: this.idleTimeoutMs,
        });
        this.finishCurrent(true);
        continue;
      }

      // Ended and fully handed over: wait for its audio to (almost) finish.
      const waitMs = this.playUntil - this.leadMs - now;
      if (waitMs > 0) {
        wakeIn = waitMs;
        break;
      }
      this.finishCurrent(false);
    }

    if (wakeIn !== null) {
      this.timer = this.clock.setTimeout(
        () => {
          this.timer = null;
          this.pump();
        },
        Math.max(1, Math.ceil(wakeIn)),
      );
    }
  }
}
