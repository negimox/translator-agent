/**
 * Bot Page Server - serves the static bot HTML page.
 *
 * Puppeteer navigates to this local server to load the bot page
 * which then uses lib-jitsi-meet to connect to Jitsi.
 *
 * Phase 5: Also serves TTS audio buffers via /tts/:id endpoint,
 * allowing the browser to fetch binary audio directly instead of
 * receiving base64-encoded data over CDP.
 */

import express, { Express } from "express";
import { EventEmitter } from "events";
import { IncomingMessage, Server } from "http";
import { Duplex } from "stream";
import path from "path";
import { RawData, WebSocket, WebSocketServer } from "ws";
import { createLogger } from "../logger";
import {
  FRAME_TYPE_CAPTURE,
  FRAME_TYPE_PLAYBACK,
  decodeFrame,
  encodeFrame,
  isValidSpeakerId,
} from "./mediaFrames";

const logger = createLogger("BotPageServer");

/** How long to keep unretrieved TTS audio before cleanup (ms). */
const TTS_BUFFER_TTL_MS = 30_000;

/** Path of the browser <-> agent media WebSocket. */
export const MEDIA_SOCKET_PATH = "/media";

/** Largest accepted WebSocket message from the browser (capture frames are ~3.3 KB). */
const MEDIA_MAX_PAYLOAD_BYTES = 1024 * 1024;

/**
 * Control message from the browser describing a speaker (JSON text frame).
 * `language` is the participant's declared spokenLanguage, "" when unknown.
 */
export interface SpeakerControlMessage {
  type: "speaker-open" | "speaker-close" | "speaker-language";
  speakerId: string;
  language?: string;
}

/**
 * Typed view of the media socket the rest of the agent depends on.
 *
 * Events:
 * - `capture(speakerId, pcm16)`     16 kHz mono Int16 LE, ~100 ms per call
 * - `speaker-open(speakerId, language)`   language is "" when unknown
 * - `speaker-close(speakerId)`
 * - `speaker-language(speakerId, language)`
 * - `media-connected()` / `media-disconnected()`   browser client came / went
 *
 * When the browser client disconnects, `speaker-close` is emitted for every
 * speaker that was open (the browser re-announces them on reconnect).
 */
export interface MediaSocket extends EventEmitter {
  on(
    event: "capture",
    listener: (speakerId: string, pcm16: Buffer) => void,
  ): this;
  on(
    event: "speaker-open" | "speaker-language",
    listener: (speakerId: string, language: string) => void,
  ): this;
  on(event: "speaker-close", listener: (speakerId: string) => void): this;
  on(
    event: "media-connected" | "media-disconnected",
    listener: () => void,
  ): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this;

  /** Sends 48 kHz mono Int16 LE PCM to the browser playback ring. Dropped when no client. */
  sendPlayback(pcm: Buffer): void;
  /** Sends a JSON text frame to the browser (e.g. `{type:"flush"}`). Dropped when no client. */
  sendControl(msg: object): void;
  /** True while a browser client is connected. */
  isConnected(): boolean;
}

/** Counters useful for logs and tests. */
export interface MediaSocketStats {
  captureFrames: number;
  captureBytes: number;
  droppedUnknownSpeaker: number;
  droppedMalformed: number;
  playbackFrames: number;
  playbackDroppedNoClient: number;
}

/**
 * Concrete MediaSocket backed by a `ws` WebSocketServer.
 *
 * One browser client at a time: a new connection replaces (and closes) the old one.
 * Attach to an http.Server with `attach(server)`; only `/media` upgrades are handled.
 */
export class MediaSocketServer extends EventEmitter implements MediaSocket {
  private wss: WebSocketServer | null = null;
  private client: WebSocket | null = null;
  /** Open speakers of the current client: speakerId -> declared language. */
  private speakers: Map<string, string> = new Map();
  private upgradeHandler:
    | ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)
    | null = null;
  private attachedTo: Server | null = null;
  private loggedUnknownSpeakers: Set<string> = new Set();

  readonly stats: MediaSocketStats = {
    captureFrames: 0,
    captureBytes: 0,
    droppedUnknownSpeaker: 0,
    droppedMalformed: 0,
    playbackFrames: 0,
    playbackDroppedNoClient: 0,
  };

  /** Hooks `/media` upgrades of `server` into this socket. */
  attach(server: Server): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MEDIA_MAX_PAYLOAD_BYTES,
    });
    this.wss.on("connection", (ws) => this.onConnection(ws));

    this.upgradeHandler = (req, socket, head) => {
      let pathname = "";
      try {
        pathname = new URL(req.url || "/", "http://localhost").pathname;
      } catch {
        // fallthrough: rejected below
      }
      if (pathname !== MEDIA_SOCKET_PATH || !this.wss) {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss!.emit("connection", ws, req);
      });
    };
    server.on("upgrade", this.upgradeHandler);
    this.attachedTo = server;
  }

  /** Closes the client and the WebSocket server. */
  async close(): Promise<void> {
    if (this.attachedTo && this.upgradeHandler) {
      this.attachedTo.off("upgrade", this.upgradeHandler);
    }
    this.upgradeHandler = null;
    this.attachedTo = null;

    const old = this.client;
    if (old) {
      this.dropClient(old, "server-closed");
      try {
        old.terminate();
      } catch {
        // ignore
      }
    }
    const wss = this.wss;
    this.wss = null;
    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }

  isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  /** Speakers currently announced by the browser (id -> language). */
  getOpenSpeakers(): Map<string, string> {
    return new Map(this.speakers);
  }

  sendPlayback(pcm: Buffer): void {
    const ws = this.client;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.stats.playbackDroppedNoClient++;
      return;
    }
    if (pcm.length < 2) return;
    this.stats.playbackFrames++;
    ws.send(encodeFrame(FRAME_TYPE_PLAYBACK, "", pcm), { binary: true });
  }

  sendControl(msg: object): void {
    const ws = this.client;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(msg));
  }

  private onConnection(ws: WebSocket): void {
    // Single client: replace the previous one.
    const previous = this.client;
    if (previous) {
      logger.warn("Media socket client replaced by a new connection");
      this.dropClient(previous, "replaced");
      try {
        previous.close(1000, "replaced");
      } catch {
        // ignore
      }
      // Make sure a half-dead socket cannot linger.
      setTimeout(() => {
        try {
          previous.terminate();
        } catch {
          // ignore
        }
      }, 1000).unref();
    }

    this.client = ws;
    logger.info("Media socket client connected");

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (this.client !== ws) return; // stale client
      if (isBinary) {
        this.onBinary(data);
      } else {
        this.onText(data.toString());
      }
    });
    ws.on("close", () => {
      if (this.client === ws) this.dropClient(ws, "closed");
    });
    ws.on("error", (err) => {
      logger.warn("Media socket client error", { error: String(err) });
    });

    this.emit("media-connected");
  }

  /** Forgets `ws` (if it is the current client) and closes its speakers. */
  private dropClient(ws: WebSocket, reason: string): void {
    if (this.client !== ws) return;
    this.client = null;
    const open = Array.from(this.speakers.keys());
    this.speakers.clear();
    this.loggedUnknownSpeakers.clear();
    logger.info("Media socket client disconnected", {
      reason,
      openSpeakers: open.length,
    });
    for (const speakerId of open) {
      this.emit("speaker-close", speakerId);
    }
    this.emit("media-disconnected");
  }

  private toBuffer(data: RawData): Buffer {
    if (Buffer.isBuffer(data)) return data;
    if (Array.isArray(data)) return Buffer.concat(data);
    return Buffer.from(data as ArrayBuffer);
  }

  private onBinary(data: RawData): void {
    const frame = decodeFrame(this.toBuffer(data));
    if (!frame || frame.type !== FRAME_TYPE_CAPTURE || frame.id === "") {
      this.stats.droppedMalformed++;
      return;
    }
    if (!this.speakers.has(frame.id)) {
      // Capture without a prior speaker-open (race after close, or a bug).
      this.stats.droppedUnknownSpeaker++;
      if (!this.loggedUnknownSpeakers.has(frame.id)) {
        this.loggedUnknownSpeakers.add(frame.id);
        logger.warn("Dropping capture frames from unknown speaker", {
          speakerId: frame.id,
        });
      }
      return;
    }
    this.stats.captureFrames++;
    this.stats.captureBytes += frame.pcm.length;
    this.emit("capture", frame.id, frame.pcm);
  }

  private onText(text: string): void {
    let msg: Partial<SpeakerControlMessage> | null = null;
    try {
      msg = JSON.parse(text);
    } catch {
      this.stats.droppedMalformed++;
      return;
    }
    if (!msg || typeof msg !== "object" || !isValidSpeakerId(msg.speakerId)) {
      this.stats.droppedMalformed++;
      return;
    }
    const speakerId = msg.speakerId;
    const language = typeof msg.language === "string" ? msg.language : "";

    switch (msg.type) {
      case "speaker-open": {
        const wasOpen = this.speakers.has(speakerId);
        this.speakers.set(speakerId, language);
        this.loggedUnknownSpeakers.delete(speakerId);
        if (wasOpen) {
          // Duplicate open (e.g. re-announce): treat as a language update only.
          this.emit("speaker-language", speakerId, language);
        } else {
          this.emit("speaker-open", speakerId, language);
        }
        break;
      }
      case "speaker-close":
        if (this.speakers.delete(speakerId)) {
          this.emit("speaker-close", speakerId);
        }
        break;
      case "speaker-language":
        if (!this.speakers.has(speakerId)) {
          // No capture node for this participant (e.g. same-language): the
          // language will be carried by its speaker-open when it appears.
          break;
        }
        this.speakers.set(speakerId, language);
        this.emit("speaker-language", speakerId, language);
        break;
      default:
        this.stats.droppedMalformed++;
    }
  }
}

/**
 * Bot Page Server that serves static files for the translator bot and hosts
 * the `/media` WebSocket (see MediaSocket). Binds to loopback only.
 */
export class BotPageServer {
  private app: Express;
  private server: Server | null = null;
  private port: number;
  private mediaSocket: MediaSocketServer = new MediaSocketServer();

  /** Phase 5: In-memory store for TTS audio buffers, keyed by chunk ID. */
  private ttsBuffers: Map<string, { buffer: Buffer; timeout: NodeJS.Timeout }> =
    new Map();

  constructor(port: number = 3001) {
    this.port = port;
    this.app = express();
    this.setupRoutes();
  }

  /**
   * Set up routes for serving static files.
   */
  private setupRoutes(): void {
    // Serve static files from the 'static' directory
    const staticPath = path.join(__dirname, "../../static");
    logger.debug("Serving static files from", { path: staticPath });

    this.app.use(express.static(staticPath));

    // Health check endpoint
    this.app.get("/health", (req, res) => {
      res.json({ status: "ok" });
    });

    // Phase 5: Serve TTS audio buffers for browser-side playback.
    // The browser fetches this URL to get binary MP3 directly,
    // avoiding base64 encode/decode over the CDP WebSocket.
    this.app.get("/tts/:id", (req, res) => {
      const entry = this.ttsBuffers.get(req.params.id);
      if (!entry) {
        res.status(404).send("Not found");
        return;
      }
      // Clean up immediately after serving (one-time fetch)
      clearTimeout(entry.timeout);
      this.ttsBuffers.delete(req.params.id);

      res.set("Content-Type", "audio/mpeg");
      res.send(entry.buffer);
    });
  }

  /**
   * Phase 5: Stores TTS audio for the browser to fetch via /tts/:id.
   * Returns the localhost URL the browser should fetch.
   * Audio is automatically cleaned up after TTL if not fetched.
   */
  storeTtsAudio(id: string, buffer: Buffer): string {
    // Clean up previous entry with same ID if exists
    const existing = this.ttsBuffers.get(id);
    if (existing) {
      clearTimeout(existing.timeout);
    }

    const timeout = setTimeout(() => {
      this.ttsBuffers.delete(id);
    }, TTS_BUFFER_TTL_MS);

    this.ttsBuffers.set(id, { buffer, timeout });
    return `http://127.0.0.1:${this.port}/tts/${id}`;
  }

  /**
   * Start the server.
   */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        // Loopback only: /tts/:id and /media must not be reachable from the network.
        this.server = this.app.listen(this.port, "127.0.0.1", () => {
          const address = this.server?.address();
          if (address && typeof address === "object") {
            this.port = address.port; // resolves port 0 (ephemeral) for tests
          }
          logger.info("Bot page server started", { port: this.port });
          resolve();
        });
        this.mediaSocket.attach(this.server);

        this.server.on("error", (error) => {
          logger.error("Bot page server error", { error: String(error) });
          reject(error);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Stop the server.
   */
  async stop(): Promise<void> {
    // Clear all pending TTS buffer timeouts
    for (const [, entry] of this.ttsBuffers) {
      clearTimeout(entry.timeout);
    }
    this.ttsBuffers.clear();

    await this.mediaSocket.close();

    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => {
          logger.info("Bot page server stopped");
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  /**
   * Get the URL for the bot page with parameters.
   */
  getBotPageUrl(domain: string, roomName: string, displayName: string): string {
    const params = new URLSearchParams({
      domain,
      room: roomName,
      displayName,
    });
    return `http://127.0.0.1:${this.port}/bot.html?${params.toString()}`;
  }

  /**
   * The media WebSocket (`/media`). Available before start() so listeners can
   * be attached early; it begins accepting clients once start() has run.
   */
  getMediaSocket(): MediaSocketServer {
    return this.mediaSocket;
  }

  /**
   * Get the server port.
   */
  getPort(): number {
    return this.port;
  }
}
