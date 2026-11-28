/**
 * Main Translator Agent class.
 * Orchestrates the headless Chrome browser, meeting connection, and audio infrastructure.
 *
 * Phase 3 additions:
 * - AudioBridge for chunk aggregation
 * - VAD-driven audio capture
 * - Debug chunk file saving
 *
 * Phase 4 additions:
 * - TranslationPipeline integration
 * - Mizan API orchestration
 * - Rate limiting and circuit breaker
 * - Adaptive chunking
 */

import { Page } from "puppeteer";
import { AgentConfig, getDisplayName, getMeetingUrl } from "../config";
import { createLogger } from "../logger";
import { ChromeInstance, launchChrome, isChromeLive } from "./ChromeLauncher";
import { AudioManager } from "../audio/AudioContextManager";
import { HeartbeatMonitor } from "../audio/HeartbeatMonitor";
import { AudioBridge } from "../audio/AudioBridge";
import { MediaAudioBridge } from "../audio/MediaAudioBridge";
import { OutputMixer } from "../audio/OutputMixer";
import { ConversationLog } from "../engine/ConversationLog";
import {
  SpeakerSessionManager,
  ManagerTranscriptEvent,
} from "../engine/SpeakerSessionManager";
import { JitsiConnection } from "../meeting/JitsiConnection";
import { BotPageServer } from "../server/BotPageServer";
import { HealthStatus, AgentHealthState } from "../health/HealthChecks";
import { TranslationPipeline } from "../mizan";
import type { SegmentTranscriptInfo } from "../mizan/TranslationPipeline";
import { MIXED_SPEAKER_PREFIX } from "../orchestrator/types";
import { getProviderFactory } from "../providers";
import { createEngineFactory } from "./createEngineFactory";

const logger = createLogger("TranslatorAgent");

/**
 * Agent lifecycle states.
 */
export enum AgentState {
  IDLE = "idle",
  STARTING = "starting",
  CONNECTING = "connecting",
  JOINED = "joined",
  CAPTURING = "capturing", // Phase 3: Added state for audio capture
  TRANSLATING = "translating", // Phase 4: Translation pipeline active
  ERROR = "error",
  STOPPING = "stopping",
  STOPPED = "stopped",
}

/**
 * Main Translator Agent class.
 * Manages the lifecycle of a translator agent that joins a Jitsi meeting.
 */
export class TranslatorAgent {
  private config: AgentConfig;
  private chrome: ChromeInstance | null = null;
  private audioManager: AudioManager | null = null;
  private heartbeatMonitor: HeartbeatMonitor | null = null;
  private audioBridge: AudioBridge | null = null; // Phase 3
  private jitsiConnection: JitsiConnection | null = null;
  private botPageServer: BotPageServer | null = null;
  private state: AgentState = AgentState.IDLE;
  private startTime: Date | null = null;

  // Phase 4: Translation pipeline
  private translationPipeline: TranslationPipeline | null = null;
  // Phase 7.2: cascade engine (per-speaker sessions fed by the media socket)
  private speakerSessions: SpeakerSessionManager | null = null;
  private transcriptListeners: Array<(t: ManagerTranscriptEvent) => void> =
    [];
  private mediaBridge: MediaAudioBridge | null = null;
  private outputMixer: OutputMixer | null = null;
  // Phase 4: Audio output callback
  private onAudioOutputCallback:
    | ((audio: ArrayBuffer, chunkId: string) => void)
    | null = null;

  constructor(config: AgentConfig) {
    this.config = config;
    logger.info("TranslatorAgent created", {
      displayName: getDisplayName(config),
      meetingUrl: getMeetingUrl(config),
    });
  }

  /**
   * Registers a listener for translated segments (source text, translation,
   * speaker, timestamps). Used to build meeting transcripts (C-lite).
   */
  onTranscript(listener: (t: ManagerTranscriptEvent) => void): void {
    this.transcriptListeners.push(listener);
  }

  private notifyTranscript(t: ManagerTranscriptEvent): void {
    for (const listener of this.transcriptListeners) {
      try {
        listener(t);
      } catch (err) {
        logger.warn("Transcript listener failed", { error: String(err) });
      }
    }
  }

  /**
   * Gets the current agent state.
   */
  getState(): AgentState {
    return this.state;
  }

  /**
   * Starts the translator agent.
   * Launches Chrome, connects to the meeting, and initializes audio infrastructure.
   */
  async start(): Promise<void> {
    if (this.state !== AgentState.IDLE && this.state !== AgentState.STOPPED) {
      throw new Error(`Cannot start agent in state: ${this.state}`);
    }

    this.state = AgentState.STARTING;
    this.startTime = new Date();
    logger.info("Starting translator agent");

    try {
      // Step 1: Start bot page server
      logger.info("Step 1: Starting bot page server");
      this.botPageServer = new BotPageServer(this.config.botPagePort);
      await this.botPageServer.start();

      // Step 2: Launch Chrome
      logger.info("Step 2: Launching Chrome");
      this.chrome = await launchChrome(this.config);

      // Step 3: Connect to meeting via bot page
      logger.info("Step 3: Connecting to Jitsi meeting");
      this.state = AgentState.CONNECTING;

      const botPageUrl = this.botPageServer.getBotPageUrl(
        this.config.jitsiDomain,
        this.config.roomName,
        getDisplayName(this.config),
      );
      logger.info("Bot page URL", { botPageUrl });

      this.jitsiConnection = new JitsiConnection(
        this.config,
        this.chrome.page,
        botPageUrl,
      );
      await this.jitsiConnection.connect();

      // Step 4: Initialize audio infrastructure
      logger.info("Step 4: Meeting joined, initializing audio infrastructure");
      this.audioManager = new AudioManager(this.config, this.chrome.page, {
        perSpeakerCapture: this.config.engine === "cascade",
      });
      await this.audioManager.initialize();

      // Step 5: Start heartbeat monitoring
      logger.info("Step 5: Starting heartbeat monitor");
      this.heartbeatMonitor = new HeartbeatMonitor(
        this.config,
        this.chrome.page,
        () => this.handleHeartbeatTimeout(),
      );
      await this.heartbeatMonitor.start();

      this.state = AgentState.JOINED;

      // Step 6 (Phase 3): Initialize audio bridge for chunk aggregation
      logger.info("Step 6: Initializing audio bridge for chunk aggregation");
      await this.initializeAudioBridge();

      this.state = AgentState.CAPTURING;

      // Step 6.5 (Phase 5): Publish local audio track for translated audio
      logger.info(
        "Step 6.5: Publishing local audio track for translated audio",
      );
      try {
        await this.audioManager!.publishLocalTrack();
      } catch (error) {
        logger.error(
          "Failed to publish local audio track - playback will be unavailable",
          { error: String(error) },
        );
        // Non-fatal: continue with capture and translation even if playback fails
      }

      // Step 7 (Phase 4): Initialize translation pipeline
      logger.info("Step 7: Initializing translation pipeline");
      await this.initializeTranslationPipeline();

      this.state = AgentState.TRANSLATING;
      logger.info("Translator agent successfully started and translating", {
        displayName: getDisplayName(this.config),
        meetingUrl: getMeetingUrl(this.config),
        debugMode: this.config.debugMode,
        sourceLanguage: this.config.sourceLanguage,
        targetLanguage: this.config.targetLanguage,
      });
    } catch (error) {
      this.state = AgentState.ERROR;
      logger.error("Failed to start translator agent", {
        error: String(error),
      });
      await this.cleanup();
      throw error;
    }
  }

  /**
   * Phase 3: Initializes the audio bridge for chunk aggregation.
   */
  private async initializeAudioBridge(): Promise<void> {
    if (!this.chrome?.page) {
      throw new Error("Chrome page not available for audio bridge");
    }

    if (this.config.engine === "cascade") {
      await this.initializeCascadeCapture();
      return;
    }

    // Create audio bridge with configuration
    this.audioBridge = new AudioBridge(this.chrome.page, {
      debugMode: this.config.debugMode,
      bufferSizeMs: 100,
    });

    this.audioBridge.on("audio_chunk", (chunk) => this.handleAudioChunk(chunk));

    // Start the bridge (exposes callback to browser)
    await this.audioBridge.start();

    // Register the callback with AudioManager
    await this.audioManager!.registerAudioFrameCallback(
      this.audioBridge.getCallbackName(),
    );

    // Connect existing participants' audio to the capture worklet
    // This must be done AFTER the callback is registered so audio data flows to Node.js
    const connectionResult =
      await this.audioManager!.connectExistingParticipants();
    logger.info("Connected existing participants", connectionResult);

    // Get debug info about audio state
    const debugInfo = await this.chrome!.page.evaluate(() => {
      return (window as any).getAudioDebugInfo
        ? (window as any).getAudioDebugInfo()
        : { error: "Debug function not available" };
    });
    logger.info("Audio debug info after connection", debugInfo);

    logger.info("Audio bridge initialized", {
      callbackName: this.audioBridge.getCallbackName(),
    });
  }

  /**
   * Phase 7.2: builds the speaker sessions and output mixer, then starts the
   * media bridge. Sessions must exist BEFORE existing participants are
   * connected, otherwise their `speaker-open` messages would be missed.
   */
  private async initializeCascadeCapture(): Promise<void> {
    const result = createEngineFactory(this.config, getProviderFactory);
    if ("error" in result) {
      throw new Error(`Translation pipeline unavailable: ${result.error}`);
    }
    if (result.kind !== "cascade") {
      throw new Error("ENGINE=cascade but the engine factory returned legacy");
    }
    const media = this.botPageServer!.getMediaSocket();

    const conversation = new ConversationLog(
      Math.max(50, this.config.contextTurns * 4),
    );
    const sessions = new SpeakerSessionManager({
      factory: result.factory,
      targetLanguage: this.config.targetLanguage,
      conversation,
      maxSessions: this.config.maxSpeakerSessions,
      idleCloseMs: this.config.speakerIdleCloseMs,
      idleGraceMs: this.config.speakerIdleGraceMs,
      failWindowMs: this.config.engineFailWindowMs,
      tokenBucket: result.tokenBucket,
      tokenWaitQueue: result.tokenWaitQueue,
    });
    this.speakerSessions = sessions;

    const mixer = new OutputMixer({
      sink: (pcm) => media.sendPlayback(pcm),
      onFlush: () => media.sendControl({ type: "flush" }),
      maxBacklogMs: this.config.maxOutputBacklogMs,
    });
    this.outputMixer = mixer;
    mixer.on("drop", (d) => logger.warn("Output segment dropped", d));

    sessions.on("audio", (a) =>
      mixer.push(a.segmentId, a.speakerId, a.pcm, a.sampleRate),
    );
    sessions.on("segment-end", (e) => mixer.end(e.segmentId));
    sessions.on("transcript", (t: ManagerTranscriptEvent) => this.notifyTranscript(t));
    sessions.on("failed", (e) =>
      logger.warn("Speaker engine failed", {
        speakerId: e.speakerId,
        error: String(e.error?.message ?? e.error),
        willRetry: e.willRetry,
      }),
    );

    const bridge = new MediaAudioBridge(media);
    this.mediaBridge = bridge;
    bridge.on("speaker_open", ({ speakerId, language }) =>
      sessions.openSpeaker(speakerId, language ?? ""),
    );
    bridge.on("speaker_close", ({ speakerId }) =>
      sessions.closeSpeaker(speakerId),
    );
    bridge.on("speaker_language", ({ speakerId, language }) =>
      sessions.setSpeakerLanguage(speakerId, language ?? ""),
    );
    bridge.on("audio_chunk", ({ speakerId, pcm16 }) =>
      sessions.pushAudio(speakerId, pcm16),
    );
    await bridge.start();

    const connectionResult =
      await this.audioManager!.connectExistingParticipants();
    logger.info("Connected existing participants", connectionResult);
    logger.info("Cascade capture initialized");
  }

  /**
   * Handles a completed audio chunk.
   */
  private handleAudioChunk(chunk: {
    audio_base_64: string;
    timestamp: number;
  }): void {
    if (this.translationPipeline) {
      this.translationPipeline.submitAudio(chunk.audio_base_64);
    }
  }

  /**
   * Phase 4/7.1: Initializes the translation pipeline.
   * Which credentials are required depends on TRANSLATION_PROVIDER; the
   * ProviderFactory validates that. A pipeline that cannot be built is a
   * configuration error, so this throws and start() fails: an agent that
   * joins a meeting but cannot translate would otherwise look healthy.
   */
  private async initializeTranslationPipeline(): Promise<void> {
    if (this.config.engine === "cascade") {
      // Already built in initializeCascadeCapture(); nothing to start here.
      if (!this.speakerSessions) {
        throw new Error("Translation pipeline unavailable: cascade not initialised");
      }
      logger.info("Cascade engine ready", {
        targetLanguage: this.config.targetLanguage,
      });
      return;
    }

    const result = createEngineFactory(this.config, getProviderFactory);
    if ("error" in result) {
      throw new Error(`Translation pipeline unavailable: ${result.error}`);
    }
    if (result.kind !== "legacy") {
      throw new Error("Translation pipeline unavailable: unexpected engine kind");
    }
    this.translationPipeline = result.pipeline;

    // C-lite transcripts. This engine hears everyone mixed into one stream,
    // so a segment has no speaker, only its language.
    this.translationPipeline.on("segment_transcript", (t: SegmentTranscriptInfo) =>
      this.notifyTranscript({
        speakerId: MIXED_SPEAKER_PREFIX + (t.sourceLanguage ?? "unknown"),
        segmentId: t.segmentId,
        source: t.source,
        target: t.target,
        speechStartMs: t.sttCommitMs,
        sttCommitMs: t.sttCommitMs,
        sourceLanguage: t.sourceLanguage ?? undefined,
      }),
    );

    // Set audio output callback (Phase 5: Play translated audio)
    this.translationPipeline.setOnAudioReady(async (audio, chunkId) => {
      logger.info("Playing translated audio", {
        chunkId,
        audioSize: audio.byteLength,
      });

      // Play the MP3 audio via local HTTP (avoids base64 over CDP)
      if (this.audioManager && this.botPageServer) {
        try {
          const audioUrl = this.botPageServer.storeTtsAudio(
            chunkId,
            Buffer.from(audio),
          );
          await this.audioManager.playMp3AudioFromUrl(audioUrl);
          logger.info("Translated audio playback started", { chunkId });
        } catch (error) {
          logger.error("Failed to play translated audio", {
            chunkId,
            error: String(error),
          });
        }
      }

      // Call external callback if registered
      if (this.onAudioOutputCallback) {
        this.onAudioOutputCallback(audio, chunkId);
      }
    });

    // Start the pipeline
    await this.translationPipeline.start();

    logger.info("Translation pipeline initialized", {
      sourceLanguage: this.config.sourceLanguage,
      targetLanguage: this.config.targetLanguage,
    });
  }

  /**
   * Sets a callback for when translated audio is ready (Phase 4+).
   */
  setOnAudioOutputCallback(
    callback: (audio: ArrayBuffer, chunkId: string) => void,
  ): void {
    this.onAudioOutputCallback = callback;
    logger.info("Audio output callback registered");
  }

  /**
   * Handles heartbeat timeout by reinitializing the audio worklet.
   */
  private async handleHeartbeatTimeout(): Promise<void> {
    logger.warn("Heartbeat timeout detected, attempting recovery");

    if (this.audioManager) {
      try {
        await this.audioManager.reinitialize();

        // Re-register audio bridge callback after reinit (legacy only; the
        // cascade media socket reconnects from the page by itself).
        if (this.audioBridge) {
          await this.audioManager.registerAudioFrameCallback(
            this.audioBridge.getCallbackName(),
          );
        }

        // Reconnect existing participants' audio to the new worklet
        const connectionResult =
          await this.audioManager.connectExistingParticipants();
        logger.info(
          "Reconnected existing participants after heartbeat recovery",
          connectionResult,
        );

        logger.info("Audio infrastructure reinitialized successfully");
      } catch (error) {
        logger.error("Failed to reinitialize audio", { error: String(error) });
        // Consider transitioning to ERROR state if recovery fails repeatedly
      }
    }
  }

  /**
   * Stops the translator agent and cleans up resources.
   */
  async stop(): Promise<void> {
    if (
      this.state === AgentState.STOPPED ||
      this.state === AgentState.STOPPING
    ) {
      return;
    }

    this.state = AgentState.STOPPING;
    logger.info("Stopping translator agent");

    await this.cleanup();

    this.state = AgentState.STOPPED;
    logger.info("Translator agent stopped");
  }

  /**
   * Cleans up all resources.
   */
  private async cleanup(): Promise<void> {
    // Phase 7.2: stop speaker sessions before the bridge, like the pipeline
    if (this.speakerSessions) {
      await this.speakerSessions.stopAll();
      this.speakerSessions.removeAllListeners();
      this.speakerSessions = null;
    }
    if (this.outputMixer) {
      this.outputMixer.dispose();
      this.outputMixer = null;
    }
    if (this.mediaBridge) {
      await this.mediaBridge.stop();
      this.mediaBridge = null;
    }

    // Stop translation pipeline (Phase 4)
    if (this.translationPipeline) {
      this.translationPipeline.stop();
      this.translationPipeline = null;
    }

    // Stop audio bridge (Phase 3)
    if (this.audioBridge) {
      await this.audioBridge.stop();
      this.audioBridge = null;
    }

    // Stop heartbeat monitor
    if (this.heartbeatMonitor) {
      this.heartbeatMonitor.stop();
      this.heartbeatMonitor = null;
    }

    // Cleanup audio manager
    if (this.audioManager) {
      await this.audioManager.cleanup();
      this.audioManager = null;
    }

    // Disconnect from meeting
    if (this.jitsiConnection) {
      await this.jitsiConnection.disconnect();
      this.jitsiConnection = null;
    }

    // Close Chrome
    if (this.chrome) {
      await this.chrome.close();
      this.chrome = null;
    }

    // Stop bot page server
    if (this.botPageServer) {
      await this.botPageServer.stop();
      this.botPageServer = null;
    }
  }

  /**
   * Gets the current health status of the agent.
   */
  async getHealth(): Promise<AgentHealthState> {
    const chromeHealthy = this.chrome !== null && isChromeLive(this.chrome);
    const heartbeatHealthy = this.heartbeatMonitor?.isHealthy() ?? false;
    const meetingConnected = this.jitsiConnection?.isConnected() ?? false;

    // Phase 3: Check audio bridge health
    const audioBridgeRunning =
      this.audioBridge !== null || this.mediaBridge !== null;

    const pipelineHealthy = this.speakerSessions
      ? this.speakerSessions.isHealthy()
      : (this.translationPipeline?.isHealthy() ?? false);
    const pipelineFailed = this.speakerSessions
      ? this.speakerSessions.hasFailed()
      : (this.translationPipeline?.hasFailed() ?? false);

    // Query real audio state from browser (async)
    let audioContextState: "suspended" | "running" | "closed" = "closed";
    let captureActive = false;
    let outputActive = false;

    if (this.audioManager) {
      try {
        const audioHealth = await this.audioManager.getHealth();
        audioContextState = audioHealth.contextState;
        captureActive = audioHealth.captureActive && audioBridgeRunning;
        outputActive = audioHealth.outputActive;
      } catch {
        // Browser may not be available — use fallback
        audioContextState = this.audioManager !== null ? "running" : "closed";
        captureActive = this.audioManager !== null && audioBridgeRunning;
        outputActive = this.audioManager !== null;
      }
    }

    const isHealthy =
      chromeHealthy &&
      audioContextState === "running" &&
      heartbeatHealthy &&
      meetingConnected &&
      pipelineHealthy;

    return {
      state: this.state,
      healthy: isHealthy,
      chrome: chromeHealthy,
      audioContext: audioContextState,
      captureActive,
      outputActive,
      heartbeatHealthy,
      meetingConnected,
      pipelineHealthy,
      pipelineFailed,
      uptime: this.startTime
        ? Math.floor((Date.now() - this.startTime.getTime()) / 1000)
        : 0,
    };
  }

  getAudioMetrics(): any {
    return {
      isCapturing: this.audioBridge !== null || this.mediaBridge !== null,
    };
  }

  /**
   * Phase 4: Gets the translation pipeline metrics.
   */
  getPipelineMetrics() {
    if (this.speakerSessions) return this.speakerSessions.getMetrics();
    return this.translationPipeline?.getMetrics() ?? null;
  }

  /**
   * Phase 4: Gets the translation pipeline.
   */
  getTranslationPipeline() {
    return this.translationPipeline;
  }

  /**
   * Phase 7: Updates the rate limit for the translation pipeline's token bucket.
   * Called when the orchestrator adjusts fractional rate limits via IPC.
   */
  updateRateLimit(capacity: number, refillRate: number): void {
    if (this.speakerSessions) {
      this.speakerSessions.updateRateLimit(capacity, refillRate);
      logger.info("Rate limit updated", { capacity, refillRate });
    } else if (this.translationPipeline) {
      this.translationPipeline.updateRateLimit(capacity, refillRate);
      logger.info("Rate limit updated", { capacity, refillRate });
    } else {
      logger.warn("Cannot update rate limit - pipeline not initialized");
    }
  }

  /**
   * Phase 5: Gets async playback health from the browser.
   */
  async getPlaybackHealth(): Promise<{
    trackPublished: boolean;
    trackMuted: boolean;
    destinationActive: boolean;
    queueLength: number;
    isPlaying: boolean;
  } | null> {
    if (!this.audioManager) {
      return null;
    }
    return await this.audioManager.getPlaybackHealth();
  }
}
