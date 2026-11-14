/**
 * ElevenLabs streaming TTS over the Text-to-Dialogue WebSocket (Phase 7.2, Task 8).
 *
 *   wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input
 *     ?model_id=<eleven_v4_turbo | eleven_v3_conversational>&output_format=pcm_24000
 *
 * One connection per source speaker (the conversational models allow exactly
 * one voice per connection), so prosody carries across the clauses of a turn.
 *
 * Protocol (documented):
 *   first message  { voices: [voiceId], voice_settings? }
 *   text           { inputs: [{ text, voice_id, new_turn }] }
 *   force output   { flush: true }              (server otherwise buffers ~40 chars / 8 words)
 *   keep-alive     { keep_alive: true }         (20 s inactivity timeout on the server)
 *   server frames  { audio: <base64> } ... { is_final: true } (documented only after close_socket)
 *   server error   { error: ... }
 *
 * UNDOCUMENTED: how the server signals "all audio for this flush was sent".
 * That decision is isolated in `isEndOfFlushMarker()` and `armDrainTimer()`;
 * correct them after the Task 0A probe.
 */

import { EventEmitter } from "events";
import WebSocket from "ws";
import { createLogger } from "../../logger";
import { ITTSStream, ProviderError } from "../types";
import { ELEVENLABS_API, ELEVENLABS_MODELS, toWebSocketUrl } from "./config";

export interface DialogueLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface ElevenLabsDialogueTTSOptions {
  apiKey: string;
  voiceId: string;
  /**
   * REST base URL (https://api.elevenlabs.io/v1) or a ws(s):// base.
   * @default ELEVENLABS_API.BASE_URL
   */
  baseUrl?: string;
  /** @default "eleven_v4_turbo" */
  model?: string;
  /**
   * Must be a PCM format (pcm_16000, pcm_24000, pcm_44100, pcm_48000 ...).
   * @default "pcm_24000"
   */
  outputFormat?: string;
  /** Target language (ISO 639-1). Sent as `language_code` only if sendLanguageCode is true. */
  language?: string;
  /**
   * Whether the dialogue socket accepts `language_code` is unverified (Task 0A);
   * off by default so an unknown query parameter cannot break the handshake.
   * @default false
   */
  sendLanguageCode?: boolean;
  /** Optional first-message voice settings (stability, clone_strength ...). */
  voiceSettings?: Record<string, unknown>;
  /** @default 10000 */
  keepAliveMs?: number;
  /**
   * End-of-flush fallback: no audio frame for this long after the last one
   * means the flush is complete.
   * @default 600
   */
  drainIdleMs?: number;
  /** End-of-flush fallback when no audio arrives at all after a flush. @default 4000 */
  firstAudioTimeoutMs?: number;
  /** @default 10000 */
  connectTimeoutMs?: number;
  /** Delay before the single reconnect attempt. @default 100 */
  reconnectDelayMs?: number;
  logger?: DialogueLogger;
}

export interface OpenDialogueStreamOptions
  extends Omit<ElevenLabsDialogueTTSOptions, "apiKey" | "voiceId"> {
  apiKey: string;
  voiceId: string;
}

interface DialogueMessage {
  audio?: string | null;
  is_final?: boolean;
  isFinal?: boolean;
  /** Observed live (Task 0A probe, 2026-11-14): sent when a flush's audio is complete. */
  is_final_audio_for_turn?: boolean;
  error?: unknown;
  message?: string;
  detail?: unknown;
  message_type?: string;
  type?: string;
}

const DEFAULTS = {
  baseUrl: ELEVENLABS_API.BASE_URL,
  model: ELEVENLABS_MODELS.ELEVEN_V4_TURBO as string,
  outputFormat: "pcm_24000",
  sendLanguageCode: false,
  keepAliveMs: 10_000,
  drainIdleMs: 600,
  firstAudioTimeoutMs: 4000,
  connectTimeoutMs: 10_000,
  reconnectDelayMs: 100,
};

const PROVIDER = "ElevenLabs-DialogueTTS";

/** pcm_24000 -> 24000. Returns null for non-PCM formats (mp3_*, opus_*, ulaw_*). */
export function pcmSampleRate(outputFormat: string): number | null {
  const m = /^pcm_(\d+)$/.exec(outputFormat);
  return m ? parseInt(m[1], 10) : null;
}

export class ElevenLabsDialogueTTS extends EventEmitter implements ITTSStream {
  private readonly o: typeof DEFAULTS & ElevenLabsDialogueTTSOptions;
  private readonly log: DialogueLogger;
  private readonly sampleRate: number;

  private ws: WebSocket | null = null;
  private closed = false;
  /** An explicit server error was surfaced: do not reconnect behind it. */
  private failed = false;
  private reconnectsUsed = 0;
  private reconnecting = false;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  /** Text received by write() but not yet forwarded (partial last word). */
  private tail = "";
  /** Text was forwarded since the last flush. */
  private unflushedText = false;
  /** The forwarded-but-unflushed text, replayed after a reconnect. */
  private segmentText = "";
  private segmentNewTurn = false;
  /** The next forwarded input starts a new turn (set by flush({endOfTurn})). */
  private nextNewTurn = false;

  /**
   * One entry per flush() call, in call order, until its "drained" is emitted.
   * `true`: the flush sent text and waits for audio plus an end marker.
   * `false`: an empty flush that only needs to be reported, in order.
   * Invariant: every flush() yields exactly one "drained", in call order.
   */
  private pendingFlushes: boolean[] = [];
  /** Audio bytes received since the last completed flush (logging only). */
  private flushAudioBytes = 0;
  private drainTimer: NodeJS.Timeout | null = null;
  /** Odd trailing byte of the previous audio frame (PCM16 needs 2-byte alignment). */
  private carry: Buffer | null = null;
  /** Messages produced while the socket is down (during the reconnect gap). */
  private outbox: Record<string, unknown>[] = [];

  constructor(options: ElevenLabsDialogueTTSOptions) {
    super();
    const defined = Object.fromEntries(
      Object.entries(options).filter(([, v]) => v !== undefined),
    );
    this.o = { ...DEFAULTS, ...defined } as ElevenLabsDialogueTTS["o"];
    this.log = options.logger ?? createLogger("ElevenLabsDialogueTTS");
    const rate = pcmSampleRate(this.o.outputFormat);
    // Validated in connect(); 0 only for non-PCM formats, which never connect.
    this.sampleRate = rate ?? 0;
  }

  // ─────────────────────────────────────────────────────────────────
  // ITTSStream
  // ─────────────────────────────────────────────────────────────────

  /** Opens the socket and sends the first (voices) message. */
  async connect(): Promise<void> {
    if (this.sampleRate === 0) {
      throw new ProviderError(
        `Dialogue TTS needs a PCM output_format (e.g. pcm_24000) so audio can be played ` +
          `without decoding; got "${this.o.outputFormat}"`,
        PROVIDER,
        400,
        false,
      );
    }
    await this.openSocket();
  }

  /**
   * Streams text. Forwarded at word boundaries (never mid-word); the trailing
   * partial word is held until the next write() or flush().
   */
  write(text: string): void {
    if (this.closed || this.failed || !text) return;
    this.tail += text;
    // Cut after the last whitespace run so only complete words are sent.
    const m = /\s(?=\S*$)/.exec(this.tail);
    if (!m) return;
    const cut = m.index + 1;
    const ready = this.tail.slice(0, cut);
    this.tail = this.tail.slice(cut);
    this.sendText(ready);
  }

  /**
   * End of the current segment: forward the held partial word and force the
   * server to generate. With `endOfTurn`, the next write() starts a new turn so
   * prosody resets between turns but carries across clauses of the same turn.
   */
  flush(opts?: { endOfTurn?: boolean }): void {
    if (this.closed || this.failed) return;
    if (this.tail) {
      this.sendText(this.tail);
      this.tail = "";
    }
    if (opts?.endOfTurn) this.nextNewTurn = true;

    if (!this.unflushedText) {
      // Nothing was sent since the last flush: no audio will come. Report it
      // in order, i.e. after any earlier flush that is still generating.
      this.pendingFlushes.push(false);
      queueMicrotask(() => this.settleEmptyFlushes());
      return;
    }
    this.unflushedText = false;
    this.segmentText = "";
    this.segmentNewTurn = false;
    this.pendingFlushes.push(true);
    this.log.debug("Dialogue flush sent", { outstanding: this.outstandingFlushes() });
    this.sendJson({ flush: true });
    this.armDrainTimer(this.o.firstAudioTimeoutMs);
  }

  private outstandingFlushes(): number {
    return this.pendingFlushes.filter(Boolean).length;
  }

  /** Emits "drained" for empty flushes at the head of the list. */
  private settleEmptyFlushes(): void {
    while (!this.closed && this.pendingFlushes[0] === false) {
      this.pendingFlushes.shift();
      this.emit("drained");
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.outbox = [];
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore
      }
      // Never let a half-closed socket linger.
      const killTimer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // Ignore
        }
      }, 1000);
      killTimer.unref();
      ws.once("close", () => clearTimeout(killTimer));
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // END-OF-FLUSH DETECTION (undocumented: correct after the Task 0A probe)
  // ─────────────────────────────────────────────────────────────────

  /**
   * Reading 1 (explicit): the live probe showed the server sends
   * `is_final_audio_for_turn` when a flush's audio is complete. Whether it also
   * fires for mid-turn flushes (new_turn=false) is unverified, which is why the
   * idle timer below stays armed. `is_final: true` is also accepted. The docs only promise
   * it after `close_socket`, but if the server also sends it per flush, it is
   * the exact signal and ends the flush at once.
   */
  private isEndOfFlushMarker(msg: DialogueMessage): boolean {
    return (
      msg.is_final_audio_for_turn === true ||
      msg.is_final === true ||
      msg.isFinal === true
    );
  }

  /**
   * Reading 2 (fallback, always armed): no frame for `drainIdleMs` after the
   * last audio frame (or `firstAudioTimeoutMs` after the flush if none came)
   * means the segment is complete. If the probe shows an explicit per-flush
   * marker, this timer becomes a safety net only.
   */
  private armDrainTimer(ms: number): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.completeFlushes("idle");
    }, ms);
  }

  /**
   * Completes flushes and emits one "drained" per flush, in order. A marker
   * completes the oldest audio flush; idle and reconnect complete all of them
   * (no frame arrived for a while, or the audio died with the socket).
   */
  private completeFlushes(reason: "marker" | "idle" | "reconnect"): void {
    if (!this.pendingFlushes.includes(true)) return;
    const count = reason === "marker" ? 1 : this.outstandingFlushes();
    for (let i = 0; i < count; i++) {
      this.settleEmptyFlushes();
      if (this.pendingFlushes[0] !== true) break;
      this.pendingFlushes.shift();
      this.log.debug("Dialogue flush drained", {
        reason,
        audioBytes: this.flushAudioBytes,
        stillOutstanding: this.outstandingFlushes(),
      });
      this.flushAudioBytes = 0;
      if (!this.closed) this.emit("drained");
    }
    this.settleEmptyFlushes();
    if (this.pendingFlushes.includes(true)) {
      this.armDrainTimer(this.o.firstAudioTimeoutMs);
    } else if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Sending
  // ─────────────────────────────────────────────────────────────────

  private sendText(text: string): void {
    if (!text) return;
    const newTurn = this.nextNewTurn;
    this.nextNewTurn = false;
    if (!this.unflushedText) this.segmentNewTurn = newTurn;
    this.segmentText += text;
    this.unflushedText = true;
    this.sendJson({ inputs: [{ text, voice_id: this.o.voiceId, new_turn: newTurn }] });
  }

  private sendJson(msg: Record<string, unknown>): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(msg));
      } catch (err) {
        this.log.error("Dialogue send failed", { error: String(err) });
      }
    } else if (this.reconnecting) {
      this.outbox.push(msg);
    } else {
      this.log.debug("Dialogue message dropped - socket not open");
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Socket lifecycle
  // ─────────────────────────────────────────────────────────────────

  private buildUrl(): string {
    const params = new URLSearchParams({
      model_id: this.o.model,
      output_format: this.o.outputFormat,
    });
    if (this.o.sendLanguageCode && this.o.language) {
      params.set("language_code", this.o.language);
    }
    return `${toWebSocketUrl(this.o.baseUrl, "/text-to-dialogue/stream-input")}?${params.toString()}`;
  }

  private async openSocket(): Promise<void> {
    const ws = new WebSocket(this.buildUrl(), {
      headers: { "xi-api-key": this.o.apiKey },
      handshakeTimeout: this.o.connectTimeoutMs,
    });
    // Attach before open: the server may send a frame immediately.
    ws.on("message", (raw) => {
      if (ws !== this.ws) return;
      this.onMessage(raw.toString());
    });
    ws.on("error", (err) => {
      this.log.error("Dialogue socket error", { error: err.message });
    });

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.off("error", onError);
        ws.off("close", onCloseEarly);
        resolve();
      };
      const onError = (err: Error) => {
        ws.off("open", onOpen);
        ws.off("close", onCloseEarly);
        reject(this.toHandshakeError(err));
      };
      const onCloseEarly = () => {
        ws.off("open", onOpen);
        ws.off("error", onError);
        reject(new Error("Dialogue socket closed before the handshake completed"));
      };
      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onCloseEarly);
    });

    if (this.closed) {
      try {
        ws.close();
      } catch {
        // Ignore
      }
      return;
    }

    this.ws = ws;
    ws.on("close", () => this.onSocketClose(ws));

    const init: Record<string, unknown> = { voices: [this.o.voiceId] };
    if (this.o.voiceSettings) init.voice_settings = this.o.voiceSettings;
    ws.send(JSON.stringify(init));

    this.startKeepAlive();
    this.log.info("Dialogue TTS connected", {
      model: this.o.model,
      outputFormat: this.o.outputFormat,
    });
  }

  private toHandshakeError(err: Error): Error {
    const m = /Unexpected server response: (\d+)/.exec(err.message);
    if (!m) return err;
    const status = parseInt(m[1], 10);
    return new ProviderError(
      `Dialogue TTS handshake rejected: HTTP ${status}`,
      PROVIDER,
      status,
      status === 429 || status >= 500,
    );
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      const ws = this.ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ keep_alive: true }));
        } catch {
          // The close handler deals with a dead socket
        }
      }
    }, this.o.keepAliveMs);
    this.keepAliveTimer.unref();
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopKeepAlive();
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private onSocketClose(ws: WebSocket): void {
    // A late CLOSE from a replaced socket must not affect its successor.
    if (ws !== this.ws) return;
    this.ws = null;
    this.stopKeepAlive();
    if (this.closed || this.failed) return;

    if (this.reconnectsUsed >= 1) {
      this.fail(new ProviderError("Dialogue TTS socket closed again after reconnect", PROVIDER, 0, true));
      return;
    }
    this.reconnectsUsed++;
    this.reconnecting = true;
    this.log.warn("Dialogue TTS socket closed unexpectedly - reconnecting once");

    // Audio for an in-flight flush died with the socket: release the waiter
    // instead of hanging (the cascade re-synthesizes or moves on).
    this.carry = null;
    this.completeFlushes("reconnect");
    // Text forwarded but not yet flushed died with the old session: replay it.
    if (this.segmentText) {
      this.outbox.unshift({
        inputs: [{ text: this.segmentText, voice_id: this.o.voiceId, new_turn: this.segmentNewTurn }],
      });
    }

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.openSocket();
      } catch (err) {
        this.reconnecting = false;
        this.fail(
          err instanceof Error
            ? err
            : new ProviderError(String(err), PROVIDER, 0, true),
        );
        return;
      }
      this.reconnecting = false;
      if (this.closed) return;
      const queued = this.outbox;
      this.outbox = [];
      for (const m of queued) this.sendJson(m);
    }, this.o.reconnectDelayMs);
  }

  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = true;
    this.clearTimers();
    this.outbox = [];
    this.log.error("Dialogue TTS failed", { error: err.message });
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.terminate();
      } catch {
        // Ignore
      }
    }
    if (!this.closed && this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
    // Waiters must not hang on a dead stream.
    this.completeFlushes("reconnect");
  }

  // ─────────────────────────────────────────────────────────────────
  // Receiving
  // ─────────────────────────────────────────────────────────────────

  private onMessage(raw: string): void {
    if (this.closed) return;
    let msg: DialogueMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.log.warn("Ignoring non-JSON dialogue frame");
      return;
    }

    if (msg.error || msg.message_type === "error" || msg.type === "error") {
      const detail = msg.error ?? msg.detail ?? msg.message ?? "unknown error";
      const text = typeof detail === "string" ? detail : JSON.stringify(detail);
      this.fail(new ProviderError(`Dialogue TTS error: ${text}`, PROVIDER, 500, true));
      return;
    }

    if (typeof msg.audio === "string" && msg.audio.length > 0) {
      this.emitAudio(Buffer.from(msg.audio, "base64"));
      if (this.pendingFlushes.includes(true)) this.armDrainTimer(this.o.drainIdleMs);
    } else {
      // Settles whether the server sends one end marker per overlapping flush.
      this.log.debug("Dialogue control frame", {
        keys: Object.keys(msg),
        marker: this.isEndOfFlushMarker(msg),
        outstanding: this.outstandingFlushes(),
      });
    }

    if (this.isEndOfFlushMarker(msg)) this.completeFlushes("marker");
  }

  /** Emits PCM16 with even byte alignment across frame boundaries. */
  private emitAudio(chunk: Buffer): void {
    let buf = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
    this.carry = null;
    if (buf.length % 2 === 1) {
      this.carry = Buffer.from(buf.subarray(buf.length - 1));
      buf = buf.subarray(0, buf.length - 1);
    }
    if (buf.length === 0) return;
    this.flushAudioBytes += buf.length;
    this.emit("audio", buf, this.sampleRate);
  }
}

/**
 * Opens a connected dialogue stream. Rejects when the output format is not
 * PCM, on handshake failure, or on auth failure.
 */
export async function openDialogueStream(
  opts: OpenDialogueStreamOptions,
): Promise<ITTSStream> {
  const stream = new ElevenLabsDialogueTTS(opts);
  await stream.connect();
  return stream;
}
