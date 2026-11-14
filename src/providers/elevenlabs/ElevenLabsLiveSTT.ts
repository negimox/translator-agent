/**
 * ElevenLabs scribe_v3_live realtime STT (Phase 7.2, Task 5).
 *
 * Talks to the realtime WebSocket directly with `ws` because the official SDK
 * does not expose `commit_strategy=turn_prediction` or `multilang_mode` yet.
 * `ElevenLabsRealtimeSTT` (SDK based, scribe_v2_realtime) stays for the legacy
 * engine.
 *
 *   wss://api.elevenlabs.io/v1/speech-to-text/realtime
 *     ?model_id=scribe_v3_live&audio_format=pcm_16000
 *     &commit_strategy=turn_prediction&multilang_mode=true
 *     &include_timestamps=true&include_language_detection=true&no_verbatim=true
 *     [&language_code=..][&keyterms=..&keyterms=..]
 *
 * Reconnect/backoff, the stable-session budget reset, the stale-socket CLOSE
 * guard, disconnect()-during-handshake and the plain/timestamped twin handling
 * are ported unchanged from ElevenLabsRealtimeSTT.
 */

import { EventEmitter } from "events";
import WebSocket from "ws";
import { createLogger } from "../../logger";
import { IRealtimeSTTProvider, ProviderError } from "../types";
import {
  ELEVENLABS_API,
  ELEVENLABS_STT_MODELS,
  toWebSocketUrl,
} from "./config";

/** Minimal logger surface so tests/integrators can inject their own. */
export interface LiveSTTLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface ElevenLabsLiveSTTOptions {
  apiKey: string;
  /**
   * REST base URL (https://api.elevenlabs.io/v1) or a ws(s):// base. The
   * scheme is converted to ws(s) and `/speech-to-text/realtime` appended.
   * @default ELEVENLABS_API.BASE_URL
   */
  baseUrl?: string;
  /** @default "scribe_v3_live" */
  model?: string;
  /**
   * `turn_prediction` is only valid with scribe_v3_live.
   * @default "turn_prediction"
   */
  commitStrategy?: "turn_prediction" | "vad" | "manual";
  /** Speaker's declared language (ISO-639-1/3). Omitted from the URL when empty. */
  languageCode?: string;
  /** Domain terms (drug and clinic names) passed as repeated `keyterms` params. */
  keyterms?: string[];
  /** Keep mid-sentence language switches in their own script. @default true */
  multilangMode?: boolean;
  /** Strip fillers and false starts. @default true */
  noVerbatim?: boolean;
  /** Only used when commitStrategy is "vad". */
  vadSilenceThresholdSecs?: number;
  /** Only used when commitStrategy is "vad". */
  vadThreshold?: number;
  /**
   * Safety net: if no audio arrives for this long while a partial transcript
   * is still open, send a manual commit. 0 disables it. The probe
   * (docs/probe/elevenlabs-2026-11-14.md) showed `commit:true` is accepted
   * alongside turn_prediction.
   * @default 0
   */
  maxCommitIntervalMs?: number;
  /**
   * While connected and idle, send one 100 ms block of silence when no audio
   * was sent for this long. The server closes a socket after about 15 s
   * without audio (probe: docs/probe/elevenlabs-2026-11-14.md); the gated
   * capture sends nothing during pauses, so without this every long pause
   * costs a reconnect and drops the first ~1.4 s of the next utterance.
   * 0 disables it. @default 0
   */
  keepAliveMs?: number;
  /**
   * Speech evidence (anti-hallucination). Scribe invents short phrases such as
   * "Hello." or "No." from the near-silent tail the capture gate keeps sending
   * and from keep-alive blocks. When `speechRmsThreshold` > 0, a partial only
   * counts as open (so it can be force-committed), and a commit is only emitted,
   * if at least `minSpeechMs` of audio at or above this RMS (0..1) was sent
   * since the previous commit. 0 disables the check.
   * @default 0
   */
  speechRmsThreshold?: number;
  /** Loud audio required by the speech-evidence check. @default 150 */
  minSpeechMs?: number;
  /**
   * Confidence floor for SHORT commits (at most 2 words). Scribe turns human
   * non-speech (humming, laughing, "shh", a cough) and the quiet tail after
   * speech into short phrases such as "Hello." with a low word `logprob`
   * (measured: real speech -0.5..-1.4, these -1.6..-3.7) or with no word data
   * at all. A short commit whose timestamped event has no words, or a mean word
   * logprob below this (a negative number), is dropped. Longer commits are never
   * affected. 0 disables. @default 0
   */
  minShortLogprob?: number;
  /** Maximum reconnect attempts before emitting "close". @default 10 */
  maxReconnectAttempts?: number;
  /** Base delay for exponential backoff reconnects. @default 1000 */
  reconnectDelayMs?: number;
  /** Maximum reconnect backoff delay. @default 30000 */
  maxReconnectDelayMs?: number;
  /**
   * A session that stays open at least this long is considered healthy: when it
   * closes, the reconnect attempt counter starts over.
   * @default 10000
   */
  stableSessionMs?: number;
  /**
   * How long to hold a plain committed transcript waiting for its
   * timestamped twin (which carries `language_code` and word times).
   * @default 1000
   */
  timestampedWaitMs?: number;
  logger?: LiveSTTLogger;
}

const DEFAULTS = {
  baseUrl: ELEVENLABS_API.BASE_URL,
  model: ELEVENLABS_STT_MODELS.SCRIBE_V3_LIVE as string,
  commitStrategy: "turn_prediction" as "turn_prediction" | "vad" | "manual",
  languageCode: "",
  keyterms: [] as string[],
  multilangMode: true,
  noVerbatim: true,
  maxCommitIntervalMs: 0,
  keepAliveMs: 0,
  speechRmsThreshold: 0,
  minSpeechMs: 150,
  minShortLogprob: 0,
  maxReconnectAttempts: 10,
  reconnectDelayMs: 1000,
  maxReconnectDelayMs: 30_000,
  stableSessionMs: 10_000,
  timestampedWaitMs: 1000,
};

const SAMPLE_RATE = 16000;
/** Commits of at most this many words are subject to the confidence floor. */
const SHORT_COMMIT_WORDS = 2;
/** Loud audio sent within this long before a commit is taken as belonging to the next utterance. */
const EVIDENCE_MARGIN_MS = 300;
/** How long sent-audio loudness is remembered. */
const EVIDENCE_HISTORY_MS = 60_000;
/** One 100 ms block of digital silence (16 kHz Int16), base64, for the keep-alive. */
const SILENT_BLOCK_BASE64 = Buffer.alloc(3200).toString("base64");
/** A commit this soon after a forced commit is taken as the answer to it. */
const FORCED_COMMIT_REPLY_MS = 3000;
/** Beyond this many terms / characters, keyterms go in the first chunk instead of the URL. */
const MAX_URL_KEYTERMS = 50;
const MAX_URL_KEYTERM_CHARS = 1500;

/** How many recently emitted segments we remember to drop their late twin. */
const MAX_REMEMBERED_EMITS = 8;
/** A twin event arriving later than this after its sibling was emitted is a new segment. */
const TWIN_WINDOW_MS = 5000;

/** Server message types that make a reconnect pointless. */
const FATAL_MESSAGE_TYPES = new Set([
  "auth_error",
  "quota_exceeded",
  "unaccepted_terms_error",
  "input_error",
]);

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

interface CommittedPayload {
  text: string;
  language: string;
  startMs?: number;
  endMs?: number;
}

interface RecentEmit {
  text: string;
  /** "fallback": plain emitted first, expecting a late timestamped twin.
   *  "direct": timestamped emitted first, expecting a late plain twin. */
  kind: "fallback" | "direct";
  at: number;
}

interface PendingCommit {
  text: string;
  timer: NodeJS.Timeout;
}

interface ServerWord {
  start?: number;
  end?: number;
  type?: string;
  logprob?: number | null;
}

/** What the timestamped event says about how sure the model was. */
interface CommitConfidence {
  /** Number of `word` tokens (spacing excluded). */
  words: number;
  /** Mean `logprob` over those words; null when none carried one. */
  meanLogprob: number | null;
}

interface ServerMessage {
  message_type?: string;
  text?: string;
  language_code?: string | null;
  words?: ServerWord[];
  session_id?: string;
  error?: string;
  message?: string;
}

export class ElevenLabsLiveSTT extends EventEmitter implements IRealtimeSTTProvider {
  public readonly name = "ElevenLabs-LiveSTT";

  private readonly opts: typeof DEFAULTS & { apiKey: string; vadSilenceThresholdSecs?: number; vadThreshold?: number };
  private readonly log: LiveSTTLogger;

  private ws: WebSocket | null = null;
  /** Socket whose handshake is in flight (so disconnect() can abort it). */
  private pendingSocket: WebSocket | null = null;
  private isConnecting = false;
  private intentionalClose = false;
  /** Set by a non-retryable server/handshake error: no reconnect, emit "close". */
  private fatal = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connectedAt = 0;

  private commitTimer: NodeJS.Timeout | null = null;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastKeepAliveAt = 0;
  private audioChunksSent = 0;
  private lastAudioSentAt = 0;
  /** True from a partial transcript until the next commit (or close). */
  private hasOpenPartial = false;
  private commitCount = 0;
  /** Commits dropped because no speech-level audio preceded them. */
  private droppedCommitCount = 0;
  /** Short commits dropped for low word confidence. */
  private droppedLowConfidenceCount = 0;
  /** Loud chunks sent recently: when, how long, and their RMS. */
  private loudChunks: Array<{ at: number; ms: number; rms: number }> = [];
  /** When the previous commit was emitted or dropped. */
  private lastCommitAt = 0;
  /** Forced commits that the server answered with a committed transcript. */
  private forcedCommitCount = 0;
  /** When the last forced commit was sent; cleared by the next commit. */
  private forcedCommitSentAt = 0;

  /** Sent as previous_text (<= 50 chars) on the first chunk after (re)connect. */
  private lastCommittedText = "";
  private isFirstChunkAfterConnect = true;

  private pendingCommits: PendingCommit[] = [];
  private recentEmits: RecentEmit[] = [];

  constructor(options: ElevenLabsLiveSTTOptions) {
    super();
    const defined = Object.fromEntries(
      Object.entries(options).filter(([, v]) => v !== undefined),
    );
    this.opts = { ...DEFAULTS, ...defined } as ElevenLabsLiveSTT["opts"];
    this.log = options.logger ?? createLogger("ElevenLabsLiveSTT");
  }

  // ─────────────────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────────────────

  async connect(): Promise<void> {
    // An explicit connect() after disconnect() must re-enable auto-reconnect.
    this.intentionalClose = false;
    this.fatal = false;
    if (this.ws || this.isConnecting) return;
    this.isConnecting = true;

    const url = this.buildUrl();
    this.log.info("Connecting to ElevenLabs live STT", {
      model: this.opts.model,
      commitStrategy: this.opts.commitStrategy,
      language: this.opts.languageCode || undefined,
      multilangMode: this.opts.multilangMode,
      keyterms: this.opts.keyterms.length,
    });

    const ws = new WebSocket(url, { headers: { "xi-api-key": this.opts.apiKey } });
    this.pendingSocket = ws;
    // Attach message handling BEFORE the handshake finishes: the server sends
    // session_started immediately and its frame can be dispatched before the
    // continuation below runs.
    this.attachMessageHandlers(ws);

    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          ws.off("open", onOpen);
          ws.off("error", onError);
          ws.off("close", onClose);
        };
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(new Error("WebSocket closed before the handshake completed"));
        };
        ws.once("open", onOpen);
        ws.once("error", onError);
        ws.once("close", onClose);
      });
    } catch (err) {
      this.isConnecting = false;
      this.pendingSocket = null;
      try {
        ws.terminate();
      } catch {
        // Ignore
      }
      if (this.intentionalClose) {
        // disconnect() aborted the handshake: not a failure.
        return;
      }
      const error = this.toHandshakeError(err);
      this.log.error("Failed to connect to ElevenLabs live STT", { error: error.message });
      if (error instanceof ProviderError && !error.retryable && (error.statusCode === 401 || error.statusCode === 403)) {
        this.fatal = true;
      } else {
        this.scheduleReconnect();
      }
      throw error;
    }

    this.pendingSocket = null;
    this.isConnecting = false;

    if (this.intentionalClose) {
      // disconnect() ran while the handshake was in flight: don't leak the session.
      try {
        ws.close();
      } catch {
        // Ignore close errors
      }
      return;
    }

    this.ws = ws;
    this.attachCloseHandler(ws);
    // The attempt budget is NOT reset here: a server that accepts and then
    // immediately closes would otherwise reconnect forever. The close handler
    // resets it only after a session proved stable.
    this.connectedAt = Date.now();
    this.isFirstChunkAfterConnect = true;
    this.startKeepAlive();
    this.log.info("Connected to ElevenLabs live STT");
  }

  /** Accepts raw 16 kHz mono Int16 PCM or a base64 string of the same. */
  sendAudio(audio: string | Buffer): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.log.debug("Cannot send audio - no open connection");
      return;
    }

    const base64 = typeof audio === "string" ? audio : audio.toString("base64");
    const pcm = typeof audio === "string" ? null : audio;
    const first = this.isFirstChunkAfterConnect;
    const previousText =
      first && this.lastCommittedText ? this.lastCommittedText.slice(-50) : undefined;
    const keytermLibrary = first ? this.keytermLibrary() : undefined;

    try {
      ws.send(
        JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: base64,
          commit: false,
          sample_rate: SAMPLE_RATE,
          ...(previousText ? { previous_text: previousText } : {}),
          ...(keytermLibrary ? { keyterm_library: keytermLibrary } : {}),
        }),
      );
      this.isFirstChunkAfterConnect = false;
      this.audioChunksSent++;
      this.lastAudioSentAt = Date.now();
      if (pcm) this.noteLoudness(pcm);
      if (this.audioChunksSent % 100 === 0) {
        this.log.debug("Audio chunks sent to ElevenLabs live STT", {
          totalChunks: this.audioChunksSent,
        });
      }
      this.resetCommitTimer();
    } catch (err) {
      this.log.error("Error sending audio chunk", { error: String(err) });
    }
  }

  /** Records chunks at or above the speech threshold (raw Int16 LE PCM only). */
  private noteLoudness(pcm: Buffer): void {
    const threshold = this.opts.speechRmsThreshold;
    if (threshold <= 0 || pcm.length < 2) return;
    const samples = Math.floor(pcm.length / 2);
    let sumSq = 0;
    for (let i = 0; i < samples; i++) {
      const v = pcm.readInt16LE(i * 2) / 32768;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / samples);
    const now = Date.now();
    if (rms >= threshold) {
      this.loudChunks.push({ at: now, ms: (samples / SAMPLE_RATE) * 1000, rms });
    }
    while (this.loudChunks.length && now - this.loudChunks[0].at > EVIDENCE_HISTORY_MS) {
      this.loudChunks.shift();
    }
  }

  /** Loud audio sent since the previous commit (minus a small margin). */
  private speechEvidence(): { ms: number; peakRms: number } {
    const since = this.lastCommitAt - EVIDENCE_MARGIN_MS;
    let ms = 0;
    let peakRms = 0;
    for (const c of this.loudChunks) {
      if (c.at < since) continue;
      ms += c.ms;
      if (c.rms > peakRms) peakRms = c.rms;
    }
    return { ms, peakRms: +peakRms.toFixed(3) };
  }

  private evidenceEnabled(): boolean {
    return this.opts.speechRmsThreshold > 0;
  }

  /**
   * @param confidence Present only when the commit came from a timestamped
   *   event; the plain-only fallback has nothing to judge and is never filtered
   *   by confidence.
   */
  private emitCommitted(payload: CommittedPayload, confidence?: CommitConfidence): void {
    const shortText = payload.text.trim().split(/\s+/).filter(Boolean).length <= SHORT_COMMIT_WORDS;
    let evidence: { ms: number; peakRms: number } | null = null;
    if (this.evidenceEnabled()) {
      evidence = this.speechEvidence();
      this.lastCommitAt = Date.now();
    }

    if (evidence && evidence.ms < this.opts.minSpeechMs) {
      this.forcedCommitSentAt = 0;
      this.droppedCommitCount++;
      this.log.info("Dropped commit without speech evidence", {
        chars: payload.text.length,
        text: payload.text.length <= 40 ? payload.text : undefined,
        loudMs: Math.round(evidence.ms),
      });
      return;
    }

    if (
      this.opts.minShortLogprob < 0 &&
      confidence &&
      shortText &&
      (confidence.words === 0 ||
        confidence.meanLogprob === null ||
        confidence.meanLogprob < this.opts.minShortLogprob)
    ) {
      this.forcedCommitSentAt = 0;
      this.droppedLowConfidenceCount++;
      this.log.info("Dropped short low-confidence commit", {
        text: payload.text.length <= 40 ? payload.text : undefined,
        words: confidence.words,
        meanLogprob: confidence.meanLogprob === null ? null : +confidence.meanLogprob.toFixed(2),
        minShortLogprob: this.opts.minShortLogprob,
      });
      return;
    }

    this.log.debug("Commit accepted", {
      loudMs: evidence ? Math.round(evidence.ms) : undefined,
      peakRms: evidence?.peakRms,
      words: confidence?.words,
      meanLogprob:
        confidence?.meanLogprob == null ? undefined : +confidence.meanLogprob.toFixed(2),
    });
    this.commitCount++;
    // Only a commit that follows a forced one counts as "forced": the server
    // ignores a forced commit on trailing noise (e.g. a hallucinated "No.").
    if (this.forcedCommitSentAt && Date.now() - this.forcedCommitSentAt < FORCED_COMMIT_REPLY_MS) {
      this.forcedCommitCount++;
    }
    this.forcedCommitSentAt = 0;
    this.emit("committed", payload);
  }

  /** Commits seen from the server and how many of them we forced. */
  getCommitStats(): {
    commits: number;
    forcedCommits: number;
    droppedNoSpeech: number;
    droppedLowConfidence: number;
  } {
    return {
      commits: this.commitCount,
      forcedCommits: this.forcedCommitCount,
      droppedNoSpeech: this.droppedCommitCount,
      droppedLowConfidence: this.droppedLowConfidenceCount,
    };
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.clearCommitTimer();
    this.stopKeepAlive();
    this.clearReconnectTimer();
    this.clearPendingCommits();
    // An explicit stop/start cycle gets a fresh reconnect budget.
    this.reconnectAttempts = 0;

    if (this.pendingSocket) {
      // Handshake in flight: abort it; connect() resolves quietly.
      try {
        this.pendingSocket.terminate();
      } catch {
        // Ignore
      }
    }

    const ws = this.ws;
    if (ws) {
      this.ws = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors
      }
      // Surface "close" even if the server never completes the closing handshake.
      const killTimer = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // Ignore
        }
      }, 2000);
      killTimer.unref();
      ws.once("close", () => clearTimeout(killTimer));
    }

    this.log.info("Live STT disconnected intentionally", {
      totalAudioChunksSent: this.audioChunksSent,
    });
  }

  isConnected(): boolean {
    return this.ws !== null;
  }

  // ─────────────────────────────────────────────────────────────────
  // URL / handshake helpers
  // ─────────────────────────────────────────────────────────────────

  private buildUrl(): string {
    const o = this.opts;
    const params = new URLSearchParams();
    params.set("model_id", o.model);
    params.set("audio_format", "pcm_16000");
    params.set("commit_strategy", o.commitStrategy);
    if (o.commitStrategy === "vad") {
      if (o.vadSilenceThresholdSecs !== undefined) {
        params.set("vad_silence_threshold_secs", String(o.vadSilenceThresholdSecs));
      }
      if (o.vadThreshold !== undefined) params.set("vad_threshold", String(o.vadThreshold));
    }
    params.set("include_timestamps", "true");
    params.set("include_language_detection", "true");
    params.set("no_verbatim", o.noVerbatim ? "true" : "false");
    if (o.multilangMode) params.set("multilang_mode", "true");
    if (o.languageCode) params.set("language_code", o.languageCode);
    if (this.keytermsFitInUrl()) {
      for (const term of o.keyterms) params.append("keyterms", term);
    }
    return `${toWebSocketUrl(o.baseUrl, ELEVENLABS_API.STT_ENDPOINT + "/realtime")}?${params.toString()}`;
  }

  private keytermsFitInUrl(): boolean {
    const terms = this.opts.keyterms;
    if (terms.length === 0) return true;
    return (
      terms.length <= MAX_URL_KEYTERMS &&
      terms.reduce((n, t) => n + t.length, 0) <= MAX_URL_KEYTERM_CHARS
    );
  }

  /** Large keyterm lists ride in the first audio chunk as `keyterm_library`. */
  private keytermLibrary(): string[] | undefined {
    if (this.opts.keyterms.length === 0 || this.keytermsFitInUrl()) return undefined;
    return this.opts.keyterms;
  }

  /** Turns ws handshake failures ("Unexpected server response: 401") into ProviderErrors. */
  private toHandshakeError(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err);
    const m = /Unexpected server response: (\d+)/.exec(message);
    if (m) {
      const status = parseInt(m[1], 10);
      const retryable = status === 429 || status >= 500;
      return new ProviderError(`Live STT handshake rejected: HTTP ${status}`, this.name, status, retryable);
    }
    return err instanceof Error ? err : new Error(message);
  }

  // ─────────────────────────────────────────────────────────────────
  // Socket events
  // ─────────────────────────────────────────────────────────────────

  private attachMessageHandlers(ws: WebSocket): void {
    ws.on("message", (raw) => {
      // Ignore frames from a socket that is neither current nor mid-handshake.
      if (ws !== this.ws && ws !== this.pendingSocket) return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        this.log.warn("Ignoring non-JSON message from live STT");
        return;
      }
      this.handleMessage(msg);
    });

    ws.on("error", (err) => {
      // A "close" always follows; reconnect logic lives there.
      this.log.error("Live STT socket error", { error: err.message });
    });
  }

  private attachCloseHandler(ws: WebSocket): void {
    ws.on("close", () => {
      // A late CLOSE from a dead socket must not tear down its replacement.
      if (this.ws !== null && this.ws !== ws) return;

      this.log.info("ElevenLabs live STT connection closed", {
        audioChunksSent: this.audioChunksSent,
        timeSinceLastAudioMs: this.lastAudioSentAt ? Date.now() - this.lastAudioSentAt : 0,
        intentional: this.intentionalClose,
      });

      this.ws = null;
      this.clearCommitTimer();
      this.stopKeepAlive();
      this.hasOpenPartial = false;

      if (this.intentionalClose || this.fatal) {
        this.emit("close");
        return;
      }
      // A long-lived session proves the server is healthy: start the budget over.
      if (Date.now() - this.connectedAt >= this.opts.stableSessionMs) {
        this.reconnectAttempts = 0;
      }
      this.scheduleReconnect();
    });
  }

  private emitError(err: ProviderError): void {
    // An unhandled "error" event would throw inside the ws callback.
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    } else {
      this.log.error("Live STT error (no listener)", { error: err.message });
    }
  }

  private handleMessage(data: ServerMessage): void {
    const type = data.message_type;
    switch (type) {
      case "session_started":
        this.log.info("Live STT session started", { sessionId: data.session_id });
        return;

      case "partial_transcript":
        if (data.text) {
          // A partial built only from the silent tail is a hallucination: do not
          // let the forced-commit backstop promote it.
          this.hasOpenPartial = !this.evidenceEnabled() || this.speechEvidence().ms >= this.opts.minSpeechMs;
          this.emit("partial", {
            text: data.text,
            language: data.language_code || this.opts.languageCode || "",
          });
        }
        return;

      case "committed_transcript": {
        this.hasOpenPartial = false;
        if (!data.text) return;

        this.log.info("Committed transcript received", { chars: data.text.length });
        this.lastCommittedText = data.text;
        if (this.takeRecentEmit("direct", normalizeText(data.text))) {
          this.log.debug("Plain transcript ignored (timestamped twin already emitted)");
          return;
        }
        // Hold until the timestamped twin supplies language and word times;
        // if it never arrives (not guaranteed), emit after timestampedWaitMs.
        this.holdPendingCommit(data.text);
        return;
      }

      case "committed_transcript_with_timestamps":
        this.hasOpenPartial = false;
        this.handleTimestamped(data);
        return;

      case "insufficient_audio_activity":
        // Silence, not an error.
        this.log.debug("Insufficient audio activity (silence)", { error: data.error ?? data.message });
        return;

      case "commit_throttled":
        this.log.warn("Live STT commit throttled", { error: data.error ?? data.message });
        return;

      default:
        break;
    }

    if (type && this.isErrorType(type)) {
      this.handleServerError(type, data);
    } else if (type) {
      this.log.debug("Unhandled live STT message", { type });
    }
  }

  private isErrorType(type: string): boolean {
    return (
      type === "error" ||
      type === "auth_error" ||
      type === "quota_exceeded" ||
      type === "rate_limited" ||
      type === "transcriber_error" ||
      type === "unaccepted_terms_error" ||
      type === "input_error" ||
      type === "queue_overflow" ||
      type === "resource_exhausted" ||
      type === "session_time_limit_exceeded" ||
      type === "chunk_size_exceeded"
    );
  }

  private handleServerError(type: string, data: ServerMessage): void {
    const text = data.error ?? data.message ?? type;
    let status = 500;
    let retryable = true;
    switch (type) {
      case "auth_error":
        status = 401;
        retryable = false;
        break;
      case "quota_exceeded":
        status = 429;
        retryable = false;
        break;
      case "rate_limited":
        status = 429;
        break;
      case "input_error":
      case "unaccepted_terms_error":
      case "chunk_size_exceeded":
        status = 400;
        retryable = type === "chunk_size_exceeded";
        break;
      default:
        break;
    }
    if (FATAL_MESSAGE_TYPES.has(type)) this.fatal = true;
    this.log.error("Live STT server error", { type, error: text });
    this.emitError(new ProviderError(text, this.name, status, retryable));
  }

  private handleTimestamped(data: ServerMessage): void {
    if (!data.text) return;
    const language = data.language_code || this.opts.languageCode || "";
    const payload: CommittedPayload = { text: data.text, language, ...wordTimes(data.words) };
    const confidence = wordConfidence(data.words);
    this.log.debug("Committed transcript with timestamps received", { language });

    const key = normalizeText(data.text);
    const pendingIdx = this.pendingCommits.findIndex((p) => normalizeText(p.text) === key);
    if (pendingIdx !== -1) {
      clearTimeout(this.pendingCommits[pendingIdx].timer);
      this.pendingCommits.splice(pendingIdx, 1);
      this.emitCommitted(payload, confidence);
      return;
    }

    if (this.takeRecentEmit("fallback", key)) {
      // Already emitted by the fallback timer: never emit a segment twice.
      this.log.debug("Late timestamped transcript ignored (already emitted)", { language });
      return;
    }

    // Timestamped event arrived before its plain twin: emit now and drop the twin.
    this.rememberEmit("direct", key);
    this.lastCommittedText = data.text;
    this.emitCommitted(payload, confidence);
  }

  // ─────────────────────────────────────────────────────────────────
  // Forced-commit backstop (disabled unless maxCommitIntervalMs > 0)
  // ─────────────────────────────────────────────────────────────────

  private resetCommitTimer(): void {
    if (this.opts.maxCommitIntervalMs <= 0) return;
    this.clearCommitTimer();
    this.commitTimer = setTimeout(() => {
      this.commitTimer = null;
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // Turn prediction already committed: a manual commit would only draw
      // commit_throttled / insufficient_audio_activity.
      if (!this.hasOpenPartial) return;
      this.forcedCommitSentAt = Date.now();
      this.log.info("Forced STT commit: no turn-prediction commit after audio stopped", {
        msSinceLastAudio: Date.now() - this.lastAudioSentAt,
      });
      try {
        ws.send(
          JSON.stringify({
            message_type: "input_audio_chunk",
            audio_base_64: "",
            commit: true,
            sample_rate: SAMPLE_RATE,
          }),
        );
      } catch (err) {
        this.log.debug("Manual commit error", { error: String(err) });
      }
    }, this.opts.maxCommitIntervalMs);
  }

  // ─────────────────────────────────────────────────────────────────
  // Keep-alive (disabled unless keepAliveMs > 0)
  // ─────────────────────────────────────────────────────────────────

  private startKeepAlive(): void {
    this.stopKeepAlive();
    const every = this.opts.keepAliveMs;
    if (every <= 0) return;
    this.keepAliveTimer = setInterval(() => this.sendKeepAlive(), Math.max(50, Math.floor(every / 4)));
    this.keepAliveTimer.unref?.();
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  /**
   * Deliberately bypasses sendAudio(): it must not restart the commit timer,
   * count as speech, or consume the first-chunk extras (previous_text, keyterms).
   */
  private sendKeepAlive(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.isFirstChunkAfterConnect) return;
    const now = Date.now();
    if (now - Math.max(this.lastAudioSentAt, this.lastKeepAliveAt) < this.opts.keepAliveMs) return;
    this.lastKeepAliveAt = now;
    try {
      ws.send(
        JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: SILENT_BLOCK_BASE64,
          commit: false,
          sample_rate: SAMPLE_RATE,
        }),
      );
    } catch (err) {
      this.log.debug("Keep-alive send error", { error: String(err) });
    }
  }

  private clearCommitTimer(): void {
    if (this.commitTimer) {
      clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Pending committed transcripts (waiting for the timestamped twin)
  // ─────────────────────────────────────────────────────────────────

  private holdPendingCommit(text: string): void {
    const entry: PendingCommit = {
      text,
      timer: setTimeout(() => {
        const idx = this.pendingCommits.indexOf(entry);
        if (idx === -1) return;
        this.pendingCommits.splice(idx, 1);
        this.log.debug("Timestamped transcript did not arrive - emitting without timestamps", {
          waitMs: this.opts.timestampedWaitMs,
        });
        this.rememberEmit("fallback", normalizeText(text));
        this.emitCommitted({ text, language: this.opts.languageCode || "" });
      }, this.opts.timestampedWaitMs),
    };
    this.pendingCommits.push(entry);
  }

  private clearPendingCommits(): void {
    for (const p of this.pendingCommits) clearTimeout(p.timer);
    this.pendingCommits = [];
    this.recentEmits = [];
  }

  private rememberEmit(kind: RecentEmit["kind"], text: string): void {
    this.recentEmits.push({ text, kind, at: Date.now() });
    if (this.recentEmits.length > MAX_REMEMBERED_EMITS) this.recentEmits.shift();
  }

  /** Removes and returns true if a matching, still-fresh emit is remembered. */
  private takeRecentEmit(kind: RecentEmit["kind"], text: string): boolean {
    const now = Date.now();
    this.recentEmits = this.recentEmits.filter((e) => now - e.at <= TWIN_WINDOW_MS);
    const idx = this.recentEmits.findIndex((e) => e.kind === kind && e.text === text);
    if (idx === -1) return false;
    this.recentEmits.splice(idx, 1);
    return true;
  }

  // ─────────────────────────────────────────────────────────────────
  // Reconnection
  // ─────────────────────────────────────────────────────────────────

  private scheduleReconnect(): void {
    // A reconnect is already queued; don't stack a second one.
    if (this.reconnectTimer) return;

    if (this.reconnectAttempts >= this.opts.maxReconnectAttempts) {
      this.log.error("Max live STT reconnect attempts reached - giving up", {
        attempts: this.reconnectAttempts,
      });
      this.emit("close");
      return;
    }

    this.reconnectAttempts++;
    const delay = Math.min(
      this.opts.reconnectDelayMs * Math.pow(2, this.reconnectAttempts - 1),
      this.opts.maxReconnectDelayMs,
    );
    this.log.info("Scheduling live STT reconnect", {
      attempt: this.reconnectAttempts,
      delayMs: delay,
      maxAttempts: this.opts.maxReconnectAttempts,
    });

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.connect();
        if (this.ws) {
          this.log.info("Live STT reconnected", { attempt: this.reconnectAttempts });
          this.emit("reconnected");
        }
      } catch (error) {
        this.log.error("Live STT reconnect failed", {
          attempt: this.reconnectAttempts,
          error: String(error),
        });
        // connect() already scheduled the next attempt, unless the failure was fatal.
        if (this.fatal) {
          this.emitError(
            error instanceof ProviderError
              ? error
              : new ProviderError(String(error), this.name, 401, false),
          );
          this.emit("close");
        }
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

/** Word-level seconds -> segment startMs/endMs (omitted when the server sent no times). */
function wordConfidence(words: ServerWord[] | null | undefined): CommitConfidence {
  const spoken = (words ?? []).filter((w) => !w.type || w.type === "word");
  const lps = spoken.map((w) => w.logprob).filter((x): x is number => typeof x === "number");
  return {
    words: spoken.length,
    meanLogprob: lps.length ? lps.reduce((a, b) => a + b, 0) / lps.length : null,
  };
}

function wordTimes(words: ServerWord[] | undefined): { startMs?: number; endMs?: number } {
  if (!words || words.length === 0) return {};
  let start = Infinity;
  let end = -Infinity;
  for (const w of words) {
    if (typeof w.start === "number" && w.start < start) start = w.start;
    if (typeof w.end === "number" && w.end > end) end = w.end;
  }
  const out: { startMs?: number; endMs?: number } = {};
  if (Number.isFinite(start)) out.startMs = Math.round(start * 1000);
  if (Number.isFinite(end)) out.endMs = Math.round(end * 1000);
  return out;
}
