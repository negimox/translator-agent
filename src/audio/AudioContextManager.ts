/**
 * AudioContext Manager for the Translator Agent.
 *
 * Handles:
 * - AudioContext creation and state management
 * - AudioWorklet setup with inline code (avoiding file path issues)
 * - GC prevention for both capture and output nodes
 * - MediaStreamDestination for publishing translated audio
 * - VAD (Voice Activity Detection) via RMS energy threshold (Phase 3)
 *
 * Phase 7.2 (natural voice) additions:
 * - Per-speaker capture (opt-in via `perSpeakerCapture`): one worklet node per
 *   remote participant, batched to 100 ms Int16 blocks, energy gated, sent over
 *   the `/media` WebSocket. The shared `captureWorklet` then only serves as the
 *   input-less heartbeat worklet.
 * - A second, 48 kHz `outputContext` owns the published MediaStreamDestination;
 *   a playback worklet (ring buffer) fed from `/media` type-2 frames (or from
 *   decoded legacy MP3s) renders into it.
 *
 * Browser-side surface (all on `window.__translatorAudio`):
 *   media            WebSocket to ws://127.0.0.1:<botPagePort>/media (auto-reconnect)
 *   sendCapture(id, ArrayBuffer)   frame type 1; false (and dropped) while disconnected
 *   sendControl(obj)               JSON text frame; false while disconnected
 *   pushPlayback(Float32Array)     append 48 kHz mono samples to the playback ring
 *   flushPlayback()                drop everything queued in the ring
 *   playbackStats                  {queuedMs, playing, underruns, framesDropped, ...}
 *   perSpeakerCapture, vadRmsThreshold, outputContext, playbackWorklet
 * and `window.__speakerNodes` (Map participantId -> AudioWorkletNode), which bot.js owns.
 */

import { Page } from "puppeteer";
import { AgentConfig } from "../config";
import { createLogger } from "../logger";

const logger = createLogger("AudioManager");

/**
 * Capture AudioWorklet processor code as an inline string.
 * This is converted to a Blob URL to avoid file loading issues in Puppeteer.
 *
 * Two modes, selected by `processorOptions.speakerId`:
 *
 * 1. Legacy / heartbeat (no speakerId): passes audio through, posts every
 *    128-sample frame as `{type:"audioData"}` and a `{type:"heartbeat"}` every
 *    300 ms. Used by the shared capture worklet (legacy engine) and as the
 *    input-less heartbeat worklet in per-speaker mode.
 *
 * 2. Per-speaker (speakerId set): accumulates `batchSamples` (default 1600 =
 *    100 ms at 16 kHz) of mono input into an Int16 block, computes its RMS and
 *    posts `{type:"pcm", buffer}` (transferable ArrayBuffer of Int16 LE) only
 *    while the block is at/above `rmsThreshold` and for `hangoverMs` (default
 *    2500, must exceed the STT end-of-turn time) afterwards. One block of pre-roll is sent when speech starts so word
 *    onsets are not clipped. Heartbeats are still posted.
 *
 * Exported so tests can evaluate the exact shipped source.
 */
export const AUDIO_WORKLET_CODE = `
class TranslatorAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.frameCount = 0;
        this.lastHeartbeat = currentTime;
        this.heartbeatInterval = 0.3; // 300ms
        this.lastDebugLog = currentTime;
        this.debugLogInterval = 1.0; // Log every 1 second for debugging
        this.totalSamplesReceived = 0;
        this.nonZeroSamplesReceived = 0;
        this.inputChannelCount = 0;

        // VAD configuration (Phase 3)
        const processorOptions = (options && options.processorOptions) || {};
        this.rmsThreshold = processorOptions.rmsThreshold || 0.01; // -40dB default

        // Per-speaker batching mode (Phase 7.2)
        this.speakerId =
            typeof processorOptions.speakerId === 'string' && processorOptions.speakerId.length > 0
                ? processorOptions.speakerId
                : null;
        this.batchMode = this.speakerId !== null;
        this.batchSize = processorOptions.batchSamples || 1600;
        const hangoverMs =
            processorOptions.hangoverMs !== undefined ? processorOptions.hangoverMs : 2500;
        this.hangoverBlocks = Math.max(
            0,
            Math.ceil(((hangoverMs / 1000) * sampleRate) / this.batchSize)
        );
        this.batch = new Int16Array(this.batchSize);
        this.batchFill = 0;
        this.batchSumSq = 0;
        this.prevBlock = null;
        this.hangoverLeft = 0;
        this.sentBlocks = 0;
        this.droppedBlocks = 0;

        console.log('[Worklet] TranslatorAudioProcessor created with options:', processorOptions);
    }

    /**
     * Calculates RMS (Root Mean Square) of audio samples.
     * RMS is a good measure of signal energy/loudness.
     */
    calculateRMS(samples) {
        if (!samples || samples.length === 0) return 0;

        let sumSquares = 0;
        for (let i = 0; i < samples.length; i++) {
            sumSquares += samples[i] * samples[i];
        }
        return Math.sqrt(sumSquares / samples.length);
    }

    postBlock(block) {
        // Int16Array.slice() copies into a fresh, transferable ArrayBuffer.
        const copy = block.slice();
        this.port.postMessage({ type: 'pcm', buffer: copy.buffer }, [copy.buffer]);
    }

    /** Energy gate: decides whether the completed 100 ms block is sent. */
    completeBlock() {
        const rms = Math.sqrt(this.batchSumSq / this.batchSize);
        let send = false;
        if (rms >= this.rmsThreshold) {
            this.hangoverLeft = this.hangoverBlocks;
            send = true;
        } else if (this.hangoverLeft > 0) {
            this.hangoverLeft--;
            send = true;
        }

        if (send) {
            if (this.prevBlock) {
                // Speech just started: send the block before it (pre-roll).
                this.postBlock(this.prevBlock);
                this.prevBlock = null;
                this.sentBlocks++;
            }
            this.postBlock(this.batch);
            this.sentBlocks++;
        } else {
            this.prevBlock = this.batch.slice();
            this.droppedBlocks++;
        }

        this.batchFill = 0;
        this.batchSumSq = 0;
    }

    processBatch(input) {
        if (!input || !input[0] || input[0].length === 0) return;
        const samples = input[0];
        for (let i = 0; i < samples.length; i++) {
            let s = samples[i];
            if (s !== s) s = 0; // NaN
            if (s > 1) s = 1;
            else if (s < -1) s = -1;
            this.batch[this.batchFill++] = s < 0 ? s * 32768 : s * 32767;
            this.batchSumSq += s * s;
            if (this.batchFill >= this.batchSize) this.completeBlock();
        }
    }

    process(inputs, outputs, parameters) {
        const input = inputs[0];
        const output = outputs[0];

        // Track input channel count for debugging
        if (input) {
            this.inputChannelCount = input.length;
        }

        if (this.batchMode) {
            this.processBatch(input);
        } else {
            // Pass through audio (for monitoring/debugging)
            if (input && output) {
                for (let channel = 0; channel < input.length; channel++) {
                    if (input[channel] && output[channel]) {
                        output[channel].set(input[channel]);
                    }
                }
            }

            // Process audio data if we have input
            if (input && input[0] && input[0].length > 0) {
                const samples = input[0];
                this.totalSamplesReceived += samples.length;

                // Count non-zero samples for debugging
                for (let i = 0; i < samples.length; i++) {
                    if (Math.abs(samples[i]) > 0.00001) {
                        this.nonZeroSamplesReceived++;
                    }
                }

                // Calculate RMS for debugging
                const rms = this.calculateRMS(samples);

                // Post audio data to main thread
                this.port.postMessage({
                    type: 'audioData',
                    data: samples.slice(), // Copy the Float32Array
                    timestamp: currentTime,
                    frameCount: this.frameCount++,
                    rms: rms,
                    isSpeech: false // Deprecated: VAD is now handled on the backend via SileroVADProcessor
                });
            }

            // Periodic debug log
            if (currentTime - this.lastDebugLog >= this.debugLogInterval) {
                console.log('[Worklet] Audio stats:', {
                    totalSamples: this.totalSamplesReceived,
                    nonZeroSamples: this.nonZeroSamplesReceived,
                    inputChannels: this.inputChannelCount,
                    frames: this.frameCount,
                    hasInput: !!(input && input[0]),
                    inputLength: input && input[0] ? input[0].length : 0
                });
                this.lastDebugLog = currentTime;
            }
        }

        // Periodic heartbeat
        if (currentTime - this.lastHeartbeat >= this.heartbeatInterval) {
            this.port.postMessage({
                type: 'heartbeat',
                timestamp: currentTime,
                frameCount: this.frameCount
            });
            this.lastHeartbeat = currentTime;
        }

        return true; // Keep processor alive
    }
}

registerProcessor('translator-audio-processor', TranslatorAudioProcessor);
`;

/**
 * Playback AudioWorklet (runs in the 48 kHz output context).
 *
 * Ring buffer of Float32 mono samples (capacity `capacityMs`, default 10 s).
 * Port messages in:
 *   {type:"pcm", buffer}  Float32 samples (ArrayBuffer) appended to the ring;
 *                         on overflow the OLDEST samples are dropped.
 *   {type:"flush"}        drop everything queued.
 * Output starts once `jitterGuardMs` (default 120) is buffered, or once data
 * has sat idle for `tailStartMs` (default 100) so short tails still play.
 * On running dry it outputs silence, goes back to waiting and posts
 *   {type:"underrun", underruns}   (this also fires at the natural end of speech)
 * and every 250 ms
 *   {type:"level", queuedMs, playing, underruns, droppedFrames}.
 *
 * Exported so tests can evaluate the exact shipped source.
 */
export const PLAYBACK_WORKLET_CODE = `
class TranslatorPlaybackProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const o = (options && options.processorOptions) || {};
        this.capacity = Math.max(1, Math.round((sampleRate * (o.capacityMs || 10000)) / 1000));
        this.guardFrames = Math.round((sampleRate * (o.jitterGuardMs !== undefined ? o.jitterGuardMs : 120)) / 1000);
        this.tailStartSec = (o.tailStartMs !== undefined ? o.tailStartMs : 100) / 1000;
        this.ring = new Float32Array(this.capacity);
        this.readPos = 0;
        this.writePos = 0;
        this.size = 0;
        this.playing = false;
        this.lastAppendTime = currentTime;
        this.lastLevelAt = currentTime;
        this.underruns = 0;
        this.droppedFrames = 0;

        this.port.onmessage = (event) => {
            const m = event.data;
            if (!m) return;
            if (m.type === 'pcm' && m.buffer) {
                this.append(new Float32Array(m.buffer));
            } else if (m.type === 'flush') {
                this.readPos = 0;
                this.writePos = 0;
                this.size = 0;
                this.playing = false;
            }
        };
    }

    append(samples) {
        const cap = this.capacity;
        if (samples.length === 0) return;
        if (samples.length > cap) {
            this.droppedFrames += samples.length - cap;
            samples = samples.subarray(samples.length - cap);
        }
        const n = samples.length;
        const free = cap - this.size;
        if (n > free) {
            // Overflow: discard the oldest queued samples to make room.
            const drop = n - free;
            this.readPos = (this.readPos + drop) % cap;
            this.size -= drop;
            this.droppedFrames += drop;
        }
        const first = Math.min(n, cap - this.writePos);
        this.ring.set(samples.subarray(0, first), this.writePos);
        if (n > first) this.ring.set(samples.subarray(first), 0);
        this.writePos = (this.writePos + n) % cap;
        this.size += n;
        this.lastAppendTime = currentTime;
    }

    process(inputs, outputs, parameters) {
        const out = outputs[0];
        if (!out || !out[0]) return true;
        const ch = out[0];
        const need = ch.length;
        const cap = this.capacity;

        if (!this.playing && this.size > 0) {
            if (this.size >= this.guardFrames || currentTime - this.lastAppendTime >= this.tailStartSec) {
                this.playing = true;
            }
        }

        if (this.playing) {
            const n = Math.min(this.size, need);
            const first = Math.min(n, cap - this.readPos);
            if (first > 0) ch.set(this.ring.subarray(this.readPos, this.readPos + first), 0);
            if (n > first) ch.set(this.ring.subarray(0, n - first), first);
            this.readPos = (this.readPos + n) % cap;
            this.size -= n;
            if (n < need) {
                ch.fill(0, n);
                this.playing = false;
                this.underruns++;
                this.port.postMessage({ type: 'underrun', underruns: this.underruns });
            }
        } else {
            ch.fill(0);
        }

        for (let c = 1; c < out.length; c++) {
            out[c].set(ch);
        }

        if (currentTime - this.lastLevelAt >= 0.25) {
            this.port.postMessage({
                type: 'level',
                queuedMs: (this.size / sampleRate) * 1000,
                playing: this.playing,
                underruns: this.underruns,
                droppedFrames: this.droppedFrames
            });
            this.lastLevelAt = currentTime;
        }

        return true;
    }
}

registerProcessor('translator-playback-processor', TranslatorPlaybackProcessor);
`;

/**
 * Health status of the audio infrastructure.
 */
export interface AudioHealth {
  /** Worst of the capture and output context states. */
  contextState: "suspended" | "running" | "closed";
  captureActive: boolean;
  outputActive: boolean;
  /** State of the 48 kHz output context; undefined when it does not exist (legacy fallback). */
  outputContextState?: "suspended" | "running" | "closed";
  /** True while the browser's /media WebSocket is open. */
  mediaConnected?: boolean;
  playback: {
    trackPublished: boolean;
    trackMuted: boolean;
    destinationActive: boolean;
    /** Kept for compatibility: ring mode reports 1 while audio is queued, else 0. */
    queueLength: number;
    /** Audio queued in the playback ring (ms). Undefined in the legacy fallback. */
    queuedMs?: number;
    /** queuedMs > 0 in ring mode. */
    isPlaying: boolean;
    /** Ring underruns / natural drains since start. */
    underruns?: number;
    mediaConnected?: boolean;
  };
}

/**
 * Options for AudioManager.
 */
export interface AudioManagerOptions {
  /**
   * When true, bot.js creates one capture worklet per remote participant that
   * streams 100 ms Int16 blocks over the /media WebSocket (speaker-open /
   * speaker-close / speaker-language control messages included), and nothing is
   * connected to the shared capture worklet. When false (default) the legacy
   * shared capture worklet + registerAudioFrameCallback() path is used.
   * The integrator passes `true` for the cascade engine.
   */
  perSpeakerCapture?: boolean;
  /** Override the media WebSocket port (defaults to config.botPagePort). Mostly for tests. */
  mediaPort?: number;
}

/** How long initialize() waits for the /media WebSocket to open before continuing. */
const MEDIA_CONNECT_WAIT_MS = 5000;

type CtxState = "suspended" | "running" | "closed";

/**
 * Audio Manager class.
 * Manages AudioContext, worklets, and MediaStream nodes in the browser.
 */
export class AudioManager {
  private config: AgentConfig;
  private page: Page;
  private initialized: boolean = false;
  private readonly perSpeakerCapture: boolean;
  private readonly mediaPort: number;

  constructor(
    config: AgentConfig,
    page: Page,
    options: AudioManagerOptions = {},
  ) {
    this.config = config;
    this.page = page;
    this.perSpeakerCapture = options.perSpeakerCapture === true;
    this.mediaPort = options.mediaPort ?? config.botPagePort;
  }

  /** True when per-speaker capture over /media is enabled. */
  isPerSpeakerCapture(): boolean {
    return this.perSpeakerCapture;
  }

  /**
   * Initializes the audio infrastructure in the browser.
   */
  async initialize(): Promise<void> {
    logger.info("Initializing audio infrastructure", {
      perSpeakerCapture: this.perSpeakerCapture,
      mediaPort: this.mediaPort,
    });

    // Pass VAD configuration to the browser
    const vadConfig = {
      rmsThreshold: this.config.vadRmsThreshold || 0.01,
      vadSmoothingFrames: this.config.vadSmoothingFrames || 3,
      hangoverMs: this.config.captureHangoverMs ?? 2500,
    };

    const result = await this.page.evaluate(
      async (
        workletCode: string,
        playbackWorkletCode: string,
        heartbeatIntervalMs: number,
        vadOptions: {
          rmsThreshold: number;
          vadSmoothingFrames: number;
          hangoverMs: number;
        },
        opts: {
          perSpeakerCapture: boolean;
          mediaPort: number;
          mediaConnectWaitMs: number;
        },
      ) => {
        const w = window as any;

        // Create global object to hold references (GC prevention)
        w.__translatorAudio = {
          audioContext: null,
          captureWorklet: null,
          mediaStreamDestination: null,
          captureSource: null,
          analyser: null,
          lastHeartbeat: Date.now(),
          heartbeatIntervalMs: heartbeatIntervalMs,
          // Phase 3: Audio frame callback for chunk aggregation (legacy path)
          audioFrameCallback: null,
          // Phase 7.2
          perSpeakerCapture: opts.perSpeakerCapture,
          vadRmsThreshold: vadOptions.rmsThreshold,
          captureHangoverMs: vadOptions.hangoverMs,
          outputContext: null,
          playbackWorklet: null,
          silentSink: null,
          outputError: null,
          media: null,
          mediaClosedByUs: false,
          mediaReconnectTimer: null,
          mediaDroppedFrames: 0,
          playbackStats: {
            queuedMs: 0,
            playing: false,
            underruns: 0,
            framesDropped: 0,
            framesReceived: 0,
            lastLevelAt: 0,
          },
          sendCapture: null,
          sendControl: null,
          pushPlayback: null,
          flushPlayback: null,
        };
        if (!w.__speakerNodes) {
          w.__speakerNodes = new Map();
        }

        const audio = w.__translatorAudio;

        // Step 1: Create the 16 kHz capture AudioContext
        audio.audioContext = new AudioContext({ sampleRate: 16000 });
        console.log(
          "[AudioManager] AudioContext created, state:",
          audio.audioContext.state,
        );

        // Step 2: Resume if suspended
        if (audio.audioContext.state === "suspended") {
          console.log("[AudioManager] Attempting to resume AudioContext");
          await audio.audioContext.resume();
          console.log(
            "[AudioManager] AudioContext resumed, state:",
            audio.audioContext.state,
          );
        }

        // Step 3: Create the 48 kHz output context, its MediaStreamDestination
        // (the agent's "microphone") and the playback worklet. If anything here
        // fails we fall back to the old single-context design so the agent can
        // still publish audio (band-limited to 8 kHz).
        try {
          audio.outputContext = new AudioContext({ sampleRate: 48000 });
          console.log(
            "[AudioManager] Output AudioContext created, state:",
            audio.outputContext.state,
            "sampleRate:",
            audio.outputContext.sampleRate,
          );
          if (audio.outputContext.state === "suspended") {
            await audio.outputContext.resume();
          }

          audio.mediaStreamDestination =
            audio.outputContext.createMediaStreamDestination();

          const playbackBlob = new Blob([playbackWorkletCode], {
            type: "application/javascript",
          });
          await audio.outputContext.audioWorklet.addModule(
            URL.createObjectURL(playbackBlob),
          );

          audio.playbackWorklet = new AudioWorkletNode(
            audio.outputContext,
            "translator-playback-processor",
            {
              numberOfInputs: 0,
              numberOfOutputs: 1,
              outputChannelCount: [1],
              processorOptions: { capacityMs: 10000, jitterGuardMs: 120 },
            },
          );
          audio.playbackWorklet.port.onmessage = (event: MessageEvent) => {
            const m = event.data;
            if (!m) return;
            const st = audio.playbackStats;
            if (m.type === "level") {
              st.queuedMs = m.queuedMs;
              st.playing = m.playing;
              st.underruns = m.underruns;
              st.framesDropped = m.droppedFrames;
              st.lastLevelAt = Date.now();
            } else if (m.type === "underrun") {
              st.underruns = m.underruns;
            }
          };
          audio.playbackWorklet.connect(audio.mediaStreamDestination);
          console.log(
            "[AudioManager] MediaStreamDestination + playback worklet ready (48 kHz)",
          );
        } catch (e) {
          console.error(
            "[AudioManager] Output context setup failed, falling back to 16 kHz output:",
            e,
          );
          audio.outputError = String(e);
          try {
            if (audio.playbackWorklet) audio.playbackWorklet.disconnect();
          } catch (_) {
            /* ignore */
          }
          try {
            if (audio.outputContext) audio.outputContext.close();
          } catch (_) {
            /* ignore */
          }
          audio.playbackWorklet = null;
          audio.outputContext = null;
          audio.mediaStreamDestination =
            audio.audioContext.createMediaStreamDestination();
        }

        // Step 4: Load capture worklet (inline via blob URL)
        const captureWorkletBlob = new Blob([workletCode], {
          type: "application/javascript",
        });
        const captureWorkletUrl = URL.createObjectURL(captureWorkletBlob);
        await audio.audioContext.audioWorklet.addModule(captureWorkletUrl);
        console.log("[AudioManager] Capture AudioWorklet module loaded");

        // Step 5: Create the shared capture worklet node with VAD parameters.
        // Legacy mode: every participant connects here.
        // Per-speaker mode: nothing connects here; it is the input-less
        // heartbeat worklet that HeartbeatMonitor listens to.
        audio.captureWorklet = new AudioWorkletNode(
          audio.audioContext,
          "translator-audio-processor",
          {
            processorOptions: vadOptions,
          },
        );
        console.log(
          "[AudioManager] Capture AudioWorkletNode created with VAD",
          vadOptions,
        );

        if (opts.perSpeakerCapture) {
          // A silent sink guarantees the graph pulls the (input-less) heartbeat
          // worklet and the per-speaker nodes even though they have no audible output.
          audio.silentSink = audio.audioContext.createGain();
          audio.silentSink.gain.value = 0;
          audio.silentSink.connect(audio.audioContext.destination);
          audio.captureWorklet.connect(audio.silentSink);
        }

        // Step 6: Set up message listener for heartbeat and audio data
        audio.captureWorklet.port.onmessage = (event: MessageEvent) => {
          if (event.data.type === "heartbeat") {
            audio.lastHeartbeat = Date.now();
            // Dispatch custom event for the monitor
            window.dispatchEvent(
              new CustomEvent("translatorHeartbeat", {
                detail: event.data,
              }),
            );
          } else if (event.data.type === "audioData") {
            // Phase 3: Call the audio frame callback if registered (legacy path)
            if (audio.audioFrameCallback) {
              audio.audioFrameCallback({
                samples: Array.from(event.data.data), // Convert Float32Array to regular array for transfer
                timestamp: event.data.timestamp,
                frameCount: event.data.frameCount,
                rms: event.data.rms,
                isSpeech: event.data.isSpeech,
              });
            }
            // Also dispatch event for backward compatibility
            window.dispatchEvent(
              new CustomEvent("translatorAudioData", {
                detail: event.data,
              }),
            );
          }
        };

        // Step 7: Analyser for monitoring (optional but useful for debugging)
        audio.analyser = audio.audioContext.createAnalyser();
        audio.analyser.fftSize = 256;

        // Step 8: Media WebSocket (capture frames out, playback frames in).
        const HEADER = 9;
        const mediaUrl = "ws://127.0.0.1:" + opts.mediaPort + "/media";
        const MAX_BUFFERED_BYTES = 1024 * 1024;
        let backoffMs = 250;

        audio.sendCapture = (speakerId: string, pcm: ArrayBuffer): boolean => {
          const ws: WebSocket | null = audio.media;
          if (
            !ws ||
            ws.readyState !== 1 ||
            ws.bufferedAmount > MAX_BUFFERED_BYTES
          ) {
            audio.mediaDroppedFrames++;
            return false;
          }
          const frame = new Uint8Array(HEADER + pcm.byteLength);
          frame[0] = 1; // capture
          for (let i = 0; i < 8; i++) {
            frame[1 + i] =
              i < speakerId.length ? speakerId.charCodeAt(i) & 0x7f : 0x20;
          }
          frame.set(new Uint8Array(pcm), HEADER);
          ws.send(frame.buffer);
          return true;
        };

        audio.sendControl = (msg: object): boolean => {
          const ws: WebSocket | null = audio.media;
          if (!ws || ws.readyState !== 1) return false;
          ws.send(JSON.stringify(msg));
          return true;
        };

        audio.pushPlayback = (samples: Float32Array): boolean => {
          const node = audio.playbackWorklet;
          if (!node || samples.length === 0) return false;
          audio.playbackStats.framesReceived += samples.length;
          node.port.postMessage({ type: "pcm", buffer: samples.buffer }, [
            samples.buffer,
          ]);
          return true;
        };

        audio.flushPlayback = (): void => {
          const node = audio.playbackWorklet;
          if (node) node.port.postMessage({ type: "flush" });
          audio.playbackStats.queuedMs = 0;
        };

        const onMediaMessage = (ev: MessageEvent) => {
          const data = ev.data;
          if (typeof data === "string") {
            try {
              const msg = JSON.parse(data);
              if (msg && msg.type === "flush") audio.flushPlayback();
            } catch (_) {
              /* ignore malformed control message */
            }
            return;
          }
          if (!(data instanceof ArrayBuffer) || data.byteLength <= HEADER) {
            return;
          }
          const view = new DataView(data);
          if (view.getUint8(0) !== 2) return; // playback frames only
          const frames = (data.byteLength - HEADER) >> 1;
          const f32 = new Float32Array(frames);
          for (let i = 0; i < frames; i++) {
            f32[i] = view.getInt16(HEADER + i * 2, true) / 32768;
          }
          audio.pushPlayback(f32);
        };

        const announceSpeakers = (ws: WebSocket) => {
          // After a (re)connect the server knows no speakers: re-announce ours.
          const nodes: Map<string, unknown> | undefined = w.__speakerNodes;
          if (!nodes) return;
          nodes.forEach((_node, id) => {
            const language =
              (w.__participantLanguages && w.__participantLanguages.get(id)) ||
              "";
            ws.send(
              JSON.stringify({
                type: "speaker-open",
                speakerId: id,
                language: language,
              }),
            );
          });
        };

        const scheduleReconnect = () => {
          if (audio.mediaClosedByUs) return;
          if (audio.mediaReconnectTimer) clearTimeout(audio.mediaReconnectTimer);
          audio.mediaReconnectTimer = setTimeout(connectMedia, backoffMs);
          backoffMs = Math.min(backoffMs * 2, 5000);
        };

        const connectMedia = () => {
          audio.mediaReconnectTimer = null;
          if (audio.mediaClosedByUs) return;
          let ws: WebSocket;
          try {
            ws = new WebSocket(mediaUrl);
          } catch (e) {
            console.warn("[AudioManager] Media WebSocket creation failed:", e);
            scheduleReconnect();
            return;
          }
          ws.binaryType = "arraybuffer";
          audio.media = ws;
          ws.onopen = () => {
            backoffMs = 250;
            console.log("[AudioManager] Media WebSocket open");
            announceSpeakers(ws);
          };
          ws.onmessage = onMediaMessage;
          ws.onerror = () => {
            /* onclose follows */
          };
          ws.onclose = () => {
            if (audio.media === ws) audio.media = null;
            if (!audio.mediaClosedByUs) {
              console.warn("[AudioManager] Media WebSocket closed, retrying");
            }
            scheduleReconnect();
          };
        };

        connectMedia();

        // Wait (bounded) for the first open so speaker-open messages are not lost.
        await new Promise<void>((resolve) => {
          const t0 = Date.now();
          const check = () => {
            if (audio.media && audio.media.readyState === 1) return resolve();
            if (Date.now() - t0 > opts.mediaConnectWaitMs) {
              console.warn(
                "[AudioManager] Media WebSocket not open yet; continuing (will keep retrying)",
              );
              return resolve();
            }
            setTimeout(check, 50);
          };
          check();
        });

        console.log(
          "[AudioManager] Audio infrastructure initialized successfully",
        );
        return {
          outputContext: !!audio.outputContext,
          outputError: audio.outputError as string | null,
          mediaConnected: !!(audio.media && audio.media.readyState === 1),
        };
      },
      AUDIO_WORKLET_CODE,
      PLAYBACK_WORKLET_CODE,
      this.config.workletHeartbeatIntervalMs,
      vadConfig,
      {
        perSpeakerCapture: this.perSpeakerCapture,
        mediaPort: this.mediaPort,
        mediaConnectWaitMs: MEDIA_CONNECT_WAIT_MS,
      },
    );

    this.initialized = true;
    logger.info("Audio infrastructure initialized", result);
    if (!result.outputContext) {
      logger.error(
        "48 kHz output context unavailable; falling back to 16 kHz output",
        { error: result.outputError },
      );
    }
    if (!result.mediaConnected) {
      logger.warn("Media WebSocket not connected yet (browser keeps retrying)");
    }

    // Verify AudioContext state
    await this.verifyAudioContext();
  }

  /**
   * Registers a callback function for audio frames (Phase 3).
   * The callback is called in the browser context via page.exposeFunction().
   *
   * Legacy path (shared capture worklet + AudioBridge). Not used with
   * `perSpeakerCapture`; to be removed once the legacy engine is gone.
   */
  async registerAudioFrameCallback(callbackName: string): Promise<void> {
    logger.info("Registering audio frame callback", { callbackName });

    await this.page.evaluate((cbName: string) => {
      const audio = (window as any).__translatorAudio;
      if (audio) {
        // The callback function is exposed by Node.js via page.exposeFunction()
        audio.audioFrameCallback = (window as any)[cbName];
        console.log("[AudioManager] Audio frame callback registered:", cbName);
      }
    }, callbackName);
  }

  /**
   * Connects all existing participants' audio to the capture worklet
   * (legacy) or to per-speaker capture nodes (perSpeakerCapture).
   * Legacy: call AFTER registerAudioFrameCallback(). Per-speaker: call after
   * initialize() (the media socket is already open, so speaker-open messages
   * are delivered).
   */
  async connectExistingParticipants(): Promise<{
    connected: number;
    skipped: number;
    errors: number;
  }> {
    logger.info("Connecting existing participants audio");

    const result = await this.page.evaluate(() => {
      // Call the function exposed by bot.js
      if (typeof (window as any).connectAllParticipantAudio === "function") {
        return (window as any).connectAllParticipantAudio();
      } else {
        console.error(
          "[AudioManager] connectAllParticipantAudio not available",
        );
        return {
          success: false,
          error: "Function not available",
          connected: 0,
          skipped: 0,
          errors: 0,
        };
      }
    });

    logger.info("Existing participants connected", result);
    return result;
  }

  /**
   * Verifies and potentially resumes the AudioContexts (capture and output).
   */
  private async verifyAudioContext(): Promise<void> {
    const contexts: Array<"audioContext" | "outputContext"> = [
      "audioContext",
      "outputContext",
    ];

    for (const name of contexts) {
      const state = await this.page.evaluate((ctxName: string) => {
        const audio = (window as any).__translatorAudio;
        return audio?.[ctxName]?.state || "closed";
      }, name);

      logger.info("AudioContext state verified", { context: name, state });

      if (state !== "suspended") continue;

      logger.warn("AudioContext is suspended, attempting resume with backoff", {
        context: name,
      });

      let resumed = false;
      for (let i = 0; i < this.config.audioContextResumeRetries; i++) {
        await this.page.evaluate(async (ctxName: string) => {
          const audio = (window as any).__translatorAudio;
          if (audio?.[ctxName]?.state === "suspended") {
            await audio[ctxName].resume();
          }
        }, name);

        const newState = await this.page.evaluate((ctxName: string) => {
          return (window as any).__translatorAudio?.[ctxName]?.state;
        }, name);

        if (newState === "running") {
          logger.info("AudioContext resumed successfully", {
            context: name,
            attempt: i + 1,
          });
          resumed = true;
          break;
        }

        // Exponential backoff
        const delay = this.config.audioContextResumeBackoffMs * Math.pow(2, i);
        logger.debug("Waiting before retry", { delay, attempt: i + 1 });
        await new Promise((r) => setTimeout(r, delay));
      }

      if (!resumed) {
        logger.error("Failed to resume AudioContext after retries", {
          context: name,
        });
      }
    }
  }

  /**
   * Publishes the translated audio track to the Jitsi conference (Phase 5).
   *
   * Calls the browser-side publishTranslatedAudioTrack() which:
   * 1. Overrides getUserMedia to return MediaStreamDestination's stream
   * 2. Creates a JitsiLocalTrack via JitsiMeetJS.createLocalTracks()
   * 3. Adds the track to the room via room.addTrack()
   *
   * Must be called after initialize() and after the room is joined.
   */
  async publishLocalTrack(): Promise<void> {
    logger.info("Publishing local audio track for translated audio");

    const result = await this.page.evaluate(async () => {
      if (typeof (window as any).publishTranslatedAudioTrack === "function") {
        return await (window as any).publishTranslatedAudioTrack();
      }
      return {
        success: false,
        error: "publishTranslatedAudioTrack not available",
      };
    });

    if (result.success) {
      logger.info("Local audio track published successfully");
    } else {
      logger.error("Failed to publish local audio track", {
        error: result.error,
      });
      throw new Error(`Failed to publish local audio track: ${result.error}`);
    }
  }

  /**
   * Plays TTS MP3 audio by passing a URL to the browser (Phase 5, legacy engine).
   *
   * The audio is pre-stored in BotPageServer and the browser fetches the binary
   * MP3 directly via HTTP from localhost. When the 48 kHz output path exists the
   * browser decodes it (resampling to 48 kHz) and pushes the samples into the
   * same playback ring the cascade engine uses, so both engines share one output
   * path. If the output context is unavailable it falls back to the old
   * AudioBufferSourceNode queue.
   */
  async playMp3AudioFromUrl(audioUrl: string): Promise<void> {
    logger.debug("Sending audio URL to browser for playback", { audioUrl });

    const result = await this.page.evaluate(async (url: string) => {
      if (typeof (window as any).playTranslatedAudioFromUrl === "function") {
        return await (window as any).playTranslatedAudioFromUrl(url);
      }
      return {
        success: false,
        error: "playTranslatedAudioFromUrl not available",
      };
    }, audioUrl);

    if (result.success) {
      logger.info("MP3 audio fetched and queued for playback", {
        duration: result.duration?.toFixed(2) + "s",
        path: result.path,
      });
    } else {
      logger.error("Failed to play MP3 audio from URL", {
        error: result.error,
      });
      throw new Error(`Failed to play MP3 audio: ${result.error}`);
    }
  }

  /**
   * Gets the playback health status from the browser (Phase 5).
   */
  async getPlaybackHealth(): Promise<AudioHealth["playback"]> {
    const empty: AudioHealth["playback"] = {
      trackPublished: false,
      trackMuted: true,
      destinationActive: false,
      queueLength: 0,
      queuedMs: 0,
      isPlaying: false,
    };
    if (!this.initialized) {
      return empty;
    }

    return await this.page.evaluate((fallback: AudioHealth["playback"]) => {
      if (typeof (window as any).getPlaybackHealth === "function") {
        return (window as any).getPlaybackHealth();
      }
      return fallback;
    }, empty);
  }

  /**
   * Reinitializes the audio infrastructure (called on heartbeat timeout).
   */
  async reinitialize(): Promise<void> {
    logger.info("Reinitializing audio infrastructure");

    await this.cleanup();
    await this.initialize();

    logger.info("Audio infrastructure reinitialized");
  }

  /**
   * Gets the current health status.
   */
  async getHealth(): Promise<AudioHealth> {
    if (!this.initialized) {
      return {
        contextState: "closed",
        captureActive: false,
        outputActive: false,
        playback: {
          trackPublished: false,
          trackMuted: true,
          destinationActive: false,
          queueLength: 0,
          queuedMs: 0,
          isPlaying: false,
        },
      };
    }

    const [audioState, playbackHealth] = await Promise.all([
      this.page.evaluate(() => {
        const audio = (window as any).__translatorAudio;
        return {
          contextState: (audio?.audioContext?.state || "closed") as CtxState,
          outputContextState: (audio?.outputContext?.state ?? null) as CtxState | null,
          captureActive: !!audio?.captureWorklet,
          outputActive: !!audio?.mediaStreamDestination,
          mediaConnected: !!(audio?.media && audio.media.readyState === 1),
        };
      }),
      this.getPlaybackHealth(),
    ]);

    // The agent is only as healthy as its worst context.
    let contextState: CtxState = audioState.contextState;
    if (
      contextState === "running" &&
      audioState.outputContextState &&
      audioState.outputContextState !== "running"
    ) {
      contextState = audioState.outputContextState;
    }

    return {
      contextState,
      outputContextState: audioState.outputContextState ?? undefined,
      captureActive: audioState.captureActive,
      outputActive: audioState.outputActive,
      mediaConnected: audioState.mediaConnected,
      playback: playbackHealth,
    };
  }

  /**
   * Cleans up audio resources: closes the media socket, per-speaker nodes,
   * stale participant sources and both AudioContexts.
   */
  async cleanup(): Promise<void> {
    logger.info("Cleaning up audio infrastructure");

    await this.page.evaluate(() => {
      const w = window as any;
      const audio = w.__translatorAudio;
      if (audio) {
        // Stop reconnecting and close the media socket first.
        audio.mediaClosedByUs = true;
        if (audio.mediaReconnectTimer) {
          clearTimeout(audio.mediaReconnectTimer);
          audio.mediaReconnectTimer = null;
        }
        if (audio.media) {
          try {
            audio.media.onclose = null;
            audio.media.onmessage = null;
            audio.media.close();
          } catch (_) {
            /* ignore */
          }
          audio.media = null;
        }

        // Per-speaker capture nodes (owned by bot.js, tied to this context).
        if (w.__speakerNodes) {
          w.__speakerNodes.forEach((node: AudioWorkletNode) => {
            try {
              node.port.onmessage = null;
              node.disconnect();
            } catch (_) {
              /* ignore */
            }
          });
          w.__speakerNodes.clear();
        }
        // Sources/elements belong to the old context; clearing them lets
        // connectExistingParticipants() rebuild them after reinitialize().
        if (w.__audioSources) {
          w.__audioSources.forEach((source: AudioNode) => {
            try {
              source.disconnect();
            } catch (_) {
              /* ignore */
            }
          });
          w.__audioSources.clear();
        }
        if (w.__audioElements) {
          w.__audioElements.forEach((el: HTMLAudioElement) => {
            try {
              el.pause();
              el.srcObject = null;
              el.remove();
            } catch (_) {
              /* ignore */
            }
          });
          w.__audioElements.clear();
        }

        if (audio.captureWorklet) {
          audio.captureWorklet.disconnect();
        }
        if (audio.playbackWorklet) {
          try {
            audio.playbackWorklet.port.onmessage = null;
            audio.playbackWorklet.disconnect();
          } catch (_) {
            /* ignore */
          }
        }
        if (audio.silentSink) {
          try {
            audio.silentSink.disconnect();
          } catch (_) {
            /* ignore */
          }
        }
        if (audio.remoteSources) {
          audio.remoteSources.forEach((source: AudioNode) =>
            source.disconnect(),
          );
        }
        if (audio.audioContext) {
          audio.audioContext.close();
        }
        if (audio.outputContext) {
          audio.outputContext.close();
        }
        w.__translatorAudio = null;
      }
    });

    this.initialized = false;
    logger.info("Audio infrastructure cleaned up");
  }
}
