/**
 * MediaAudioBridge - adapts a MediaSocket to the AudioBridge-style event API.
 *
 * Replaces the page.exposeFunction/JSON-over-CDP capture path: per-speaker
 * 16 kHz Int16 PCM already arrives as Buffers on the media WebSocket, so this
 * class only re-emits it, tagged with the speaker.
 *
 * Events:
 * - `audio_chunk`     { speakerId: string, pcm16: Buffer }   (16 kHz mono Int16 LE, ~100 ms)
 * - `speaker_open`    { speakerId: string, language: string }
 * - `speaker_close`   { speakerId: string }
 * - `speaker_language` { speakerId: string, language: string }
 *
 * Nothing is emitted before start() or after stop().
 */

import { EventEmitter } from "events";
import { createLogger } from "../logger";
import type { MediaSocket } from "../server/BotPageServer";

const logger = createLogger("MediaAudioBridge");

export interface MediaAudioChunk {
  speakerId: string;
  pcm16: Buffer;
}

export class MediaAudioBridge extends EventEmitter {
  private running = false;
  private chunksReceived = 0;
  private bytesReceived = 0;

  private readonly onCapture = (speakerId: string, pcm16: Buffer): void => {
    this.chunksReceived++;
    this.bytesReceived += pcm16.length;
    this.emit("audio_chunk", { speakerId, pcm16 } as MediaAudioChunk);
  };
  private readonly onOpen = (speakerId: string, language: string): void => {
    this.emit("speaker_open", { speakerId, language });
  };
  private readonly onClose = (speakerId: string): void => {
    this.emit("speaker_close", { speakerId });
  };
  private readonly onLanguage = (speakerId: string, language: string): void => {
    this.emit("speaker_language", { speakerId, language });
  };

  constructor(private readonly media: MediaSocket) {
    super();
  }

  /** Starts forwarding. Idempotent. */
  async start(): Promise<void> {
    if (this.running) {
      logger.warn("MediaAudioBridge already running");
      return;
    }
    this.running = true;
    this.media.on("capture", this.onCapture);
    this.media.on("speaker-open", this.onOpen);
    this.media.on("speaker-close", this.onClose);
    this.media.on("speaker-language", this.onLanguage);
    logger.info("MediaAudioBridge started");
  }

  /** Stops forwarding. Idempotent. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.media.off("capture", this.onCapture);
    this.media.off("speaker-open", this.onOpen);
    this.media.off("speaker-close", this.onClose);
    this.media.off("speaker-language", this.onLanguage);
    logger.info("MediaAudioBridge stopped", {
      chunksReceived: this.chunksReceived,
      bytesReceived: this.bytesReceived,
    });
  }

  isRunning(): boolean {
    return this.running;
  }

  getStats(): { chunksReceived: number; bytesReceived: number } {
    return {
      chunksReceived: this.chunksReceived,
      bytesReceived: this.bytesReceived,
    };
  }
}
