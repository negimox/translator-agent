/**
 * Task 0A - ElevenLabs capability probe.
 *
 * Plan: docs/2026-11-14-natural-voice-context-plan.md (section 6, Task 0A).
 * Prints a PASS/FAIL report and writes docs/probe/elevenlabs-<date>.md.
 * Changes nothing in the account except consuming a small number of credits
 * (TTS dialogue sessions, one short STT session, optionally one HTTP TTS call to
 * synthesise a test clip when no audio file is available).
 *
 * Run (live, costs credits - get the user's go-ahead first):
 *   npx ts-node scripts/probe-elevenlabs.ts
 *   npx ts-node scripts/probe-elevenlabs.ts --only=models,voices
 *   npx ts-node scripts/probe-elevenlabs.ts --audio=debug_chunks/some.wav
 * Offline self-test (no network, canned responses):
 *   npx ts-node scripts/probe-elevenlabs.ts --dry-run
 *
 * Steps (ids, plan numbers in brackets):
 *   models [1]  GET /v1/models
 *   tts    [2]  dialogue WebSocket: output formats x languages, time to first audio
 *   stt    [3]  realtime STT: scribe_v3_live + turn_prediction + multilang_mode
 *   credits[4]  /v1/user/subscription before/after -> credits per char / per STT minute
 *   voices [5]  voices verified for hi, ar, ur
 *   pool   [6]  extra: how many concurrent dialogue sockets are accepted (idle, no text)
 *
 * Flags: --dry-run  --only=a,b  --out-dir=<dir>  --formats=pcm_48000,pcm_24000,mp3_44100_128
 *        --langs=hi,ar,ur  --tts-model=eleven_v4_turbo  --stt-model=scribe_v3_live
 *        --audio=<wav|raw s16le 16k file>  --pool-max=12  --timeout-ms=20000  --help
 *
 * Every step is wrapped in try/catch; unknown or undocumented behaviour is recorded
 * verbatim (message keys, close codes, error text) and never assumed. Secrets are never
 * printed: all output goes through the Redactor.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "events";
import WebSocket from "ws";
import {
  PROJECT_ROOT,
  ProbeArgs,
  Redactor,
  Report,
  StepOutcome,
  Verdict,
  clip,
  dateStamp,
  ensureDir,
  env,
  fmtMs,
  loadEnv,
  mdTable,
  now,
  optNum,
  parseArgs,
  runStep,
  sleep,
} from "./lib/probeUtil";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STEP_ORDER = ["models", "voices", "tts", "stt", "credits", "pool"] as const;
type StepId = (typeof STEP_ORDER)[number];
const STEP_ALIASES: Record<string, StepId> = {
  "1": "models",
  "2": "tts",
  "3": "stt",
  "4": "credits",
  "5": "voices",
  "6": "pool",
};

const WANTED_TTS_MODELS = ["eleven_v4_turbo", "eleven_v3_conversational"];
const WANTED_STT_MODELS = ["scribe_v3_live"];

const TEST_SENTENCES: Record<string, string> = {
  hi: "नमस्ते, आज आप कैसा महसूस कर रहे हैं? मुझे आशा है कि दवा से आपको आराम मिला है।",
  ar: "مرحباً، كيف تشعر اليوم؟ آمل أن يكون الدواء قد ساعدك على تخفيف الصداع.",
  ur: "السلام علیکم، آج آپ کیسا محسوس کر رہے ہیں؟ مجھے امید ہے کہ دوا سے آپ کو آرام ملا ہو گا۔",
};

const STT_SYNTH_TEXT =
  "Hello, how are you feeling today? ممكن أوصلك دواء معين ليخفف من الـ headache. Okay, thank you.";

const PCM_RATES: Record<string, number> = {
  pcm_8000: 8000,
  pcm_16000: 16000,
  pcm_22050: 22050,
  pcm_24000: 24000,
  pcm_44100: 44100,
  pcm_48000: 48000,
};

// ---------------------------------------------------------------------------
// Network abstraction (real + dry-run mock)
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

interface HttpResult {
  status: number;
  ok: boolean;
  json: Json | undefined;
  text: string;
  bytes?: Buffer;
  ms: number;
}

/** Events: open, message(data: string|Buffer, isBinary), close(code, reason), error(Error), http-error(status, body) */
interface WsLike {
  on(event: string, cb: (...args: any[]) => void): unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
  send(data: string | Buffer): void;
  close(): void;
}

interface Net {
  readonly mode: "live" | "dry-run";
  http(
    method: string,
    pathAndQuery: string,
    opts?: { body?: unknown; binary?: boolean; timeoutMs?: number },
  ): Promise<HttpResult>;
  ws(pathAndQuery: string): WsLike;
}

class WsAdapter extends EventEmitter implements WsLike {
  private readonly sock: WebSocket;

  constructor(url: string, headers: Record<string, string>) {
    super();
    this.sock = new WebSocket(url, { headers, handshakeTimeout: 10000 });
    this.sock.on("open", () => this.emit("open"));
    this.sock.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      const buf = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data as ArrayBuffer);
      this.emit("message", isBinary ? buf : buf.toString("utf8"), isBinary);
    });
    this.sock.on("close", (code: number, reason: Buffer) =>
      this.emit("close", code, reason.toString("utf8")),
    );
    this.sock.on("error", (err: Error) => this.emit("error", err));
    this.sock.on("unexpected-response", (req, res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString("utf8")));
      res.on("end", () => {
        this.emit("http-error", res.statusCode ?? 0, body);
        req.destroy();
      });
    });
  }

  send(data: string | Buffer): void {
    this.sock.send(data);
  }

  close(): void {
    try {
      this.sock.close();
    } catch {
      /* ignore */
    }
    // Do not leave sockets half-open if the server never answers the close frame.
    setTimeout(() => {
      try {
        this.sock.terminate();
      } catch {
        /* ignore */
      }
    }, 1500).unref();
  }
}

class LiveNet implements Net {
  readonly mode = "live" as const;
  private readonly httpBase: string;
  private readonly wsBase: string;

  constructor(
    private readonly apiKey: string,
    baseUrl: string,
  ) {
    const u = new URL(baseUrl);
    this.httpBase = u.origin;
    this.wsBase = (u.protocol === "http:" ? "ws://" : "wss://") + u.host;
  }

  async http(
    method: string,
    pathAndQuery: string,
    opts: { body?: unknown; binary?: boolean; timeoutMs?: number } = {},
  ): Promise<HttpResult> {
    const t0 = now();
    const res = await fetch(this.httpBase + pathAndQuery, {
      method,
      headers: {
        "xi-api-key": this.apiKey,
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
    });
    if (opts.binary) {
      const bytes = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        ok: res.ok,
        json: undefined,
        text: res.ok ? "" : bytes.toString("utf8"),
        bytes,
        ms: now() - t0,
      };
    }
    const text = await res.text();
    let json: Json | undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") json = parsed as Json;
    } catch {
      /* not JSON */
    }
    return { status: res.status, ok: res.ok, json, text, ms: now() - t0 };
  }

  ws(pathAndQuery: string): WsLike {
    return new WsAdapter(this.wsBase + pathAndQuery, { "xi-api-key": this.apiKey });
  }
}

// ----- dry-run mock --------------------------------------------------------

class FakeWs extends EventEmitter implements WsLike {
  private chunkCount = 0;
  private committed = false;
  private closed = false;

  constructor(
    private readonly pathAndQuery: string,
    private readonly mock: MockNet,
  ) {
    super();
    const url = new URL("http://x" + pathAndQuery);
    const fmt = url.searchParams.get("output_format");
    const isDialogue = url.pathname.includes("text-to-dialogue");
    setTimeout(() => {
      if (isDialogue && fmt === "mp3_44100_128") {
        this.emit("http-error", 400, JSON.stringify({ detail: { status: "invalid_output_format", message: "mock: format not supported" } }));
        return;
      }
      if (isDialogue && this.mock.openDialogue >= this.mock.poolLimit) {
        this.emit("open");
        setTimeout(() => this.emit("close", 1008, "mock: concurrency limit reached"), 5);
        return;
      }
      if (isDialogue) this.mock.openDialogue++;
      this.emit("open");
      if (!isDialogue) {
        setTimeout(
          () => this.emit("message", JSON.stringify({ message_type: "session_started", session_id: "mock-session", config: { model_id: url.searchParams.get("model_id") } }), false),
          3,
        );
      }
    }, 3);
  }

  send(data: string | Buffer): void {
    if (this.closed || typeof data !== "string") return;
    let msg: Json;
    try {
      msg = JSON.parse(data) as Json;
    } catch {
      return;
    }
    const isDialogue = this.pathAndQuery.includes("text-to-dialogue");
    if (isDialogue) {
      const inputs = msg.inputs as Array<{ text?: string }> | undefined;
      if (inputs) for (const i of inputs) this.mock.chars += (i.text ?? "").length;
      if (msg.flush === true) {
        const url = new URL("http://x" + this.pathAndQuery);
        const rate = PCM_RATES[url.searchParams.get("output_format") ?? ""] ?? 24000;
        let delay = 12;
        for (let k = 0; k < 3; k++) {
          const pcm = Buffer.alloc(rate * 2 * 0.5); // 0.5 s of silence per message
          setTimeout(() => this.emit("message", JSON.stringify({ audio: pcm.toString("base64"), isFinal: false }), false), delay);
          delay += 15;
        }
        setTimeout(() => this.emit("message", JSON.stringify({ isFinal: true }), false), delay);
      }
      return;
    }
    // STT
    if (msg.message_type === "input_audio_chunk") {
      this.chunkCount++;
      this.mock.sttChunks++;
      if (this.chunkCount % 6 === 0 && !this.committed) {
        this.emit("message", JSON.stringify({ message_type: "partial_transcript", text: "hello how are" }), false);
      }
      if (msg.commit === true || (this.chunkCount >= 40 && !this.committed)) {
        this.committed = true;
        const text = "Hello, how are you feeling today?";
        setTimeout(() => {
          this.emit("message", JSON.stringify({ message_type: "committed_transcript", text }), false);
          this.emit("message", JSON.stringify({ message_type: "committed_transcript_with_timestamps", text, language_code: "eng", words: [] }), false);
        }, 8);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pathAndQuery.includes("text-to-dialogue") && this.mock.openDialogue > 0) this.mock.openDialogue--;
    setTimeout(() => this.emit("close", 1000, "mock closed"), 1);
  }
}

class MockNet implements Net {
  readonly mode = "dry-run" as const;
  chars = 0;
  sttChunks = 0;
  openDialogue = 0;
  poolLimit = 6;

  async http(method: string, pathAndQuery: string, opts: { body?: unknown; binary?: boolean } = {}): Promise<HttpResult> {
    await sleep(2);
    const p = pathAndQuery.split("?")[0];
    const mk = (json: Json): HttpResult => ({ status: 200, ok: true, json, text: JSON.stringify(json), ms: 2 });
    if (p === "/v1/models") {
      return {
        status: 200,
        ok: true,
        ms: 2,
        text: "",
        json: {
          // The real endpoint may return a bare array; stepModels unwraps both shapes.
          models: [
            { model_id: "eleven_multilingual_v2", name: "Multilingual v2", can_do_text_to_speech: true, languages: new Array(29).fill({}) },
            { model_id: "eleven_v4_turbo", name: "Eleven v4 Turbo", can_do_text_to_speech: true, languages: new Array(90).fill({}), model_rates: { character_cost_multiplier: 1 } },
          ],
        },
      };
    }
    if (p === "/v1/user/subscription") {
      return mk({
        tier: "creator",
        character_count: Math.round(10000 + this.chars + this.sttChunks * 3),
        character_limit: 100000,
        voice_slots_used: 3,
      });
    }
    if (p === "/v2/voices" || p === "/v1/voices") {
      return mk({
        voices: [
          { voice_id: "mockvoice0001", name: "Mock Narrator", category: "premade", verified_languages: [{ language: "hi", model_id: "eleven_v4_turbo", accent: "standard" }, { language: "ar", model_id: "eleven_v4_turbo" }] },
          { voice_id: "mockvoice0002", name: "Mock Warm", category: "professional", verified_languages: [{ language: "ur", model_id: "eleven_multilingual_v2" }] },
          { voice_id: "mockvoice0003", name: "Mock Plain", category: "premade", verified_languages: [] },
        ],
      });
    }
    if (p === "/v1/shared-voices") {
      return mk({ voices: [{ voice_id: "sharedmock01", public_owner_id: "owner01", name: "Library Voice", category: "professional", language: "hi" }] });
    }
    if (p.startsWith("/v1/text-to-speech/")) {
      this.chars += String((opts.body as { text?: string } | undefined)?.text ?? "").length;
      const pcm = Buffer.alloc(16000 * 2 * 4); // 4 s silence + faint tone
      for (let i = 0; i < 16000 * 4; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 3000), i * 2);
      return { status: 200, ok: true, json: undefined, text: "", bytes: pcm, ms: 5 };
    }
    return { status: 404, ok: false, json: undefined, text: "mock: unknown path " + p, ms: 1 };
  }

  ws(pathAndQuery: string): WsLike {
    return new FakeWs(pathAndQuery, this);
  }
}

// ---------------------------------------------------------------------------
// Small JSON helpers
// ---------------------------------------------------------------------------

function rec(x: unknown): Json | undefined {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Json) : undefined;
}
function arr(x: unknown): unknown[] {
  return Array.isArray(x) ? x : [];
}
function str(x: unknown): string {
  return typeof x === "string" ? x : "";
}

// ---------------------------------------------------------------------------
// Shared state between steps
// ---------------------------------------------------------------------------

interface SubSnapshot {
  ok: boolean;
  error?: string;
  tier?: string;
  numeric: Record<string, number>;
}

interface State {
  voiceByLang: Record<string, string | undefined>;
  fallbackVoice?: string;
  ttsChars: number;
  ttsSnap?: { before: SubSnapshot; after: SubSnapshot; settled: boolean };
  stt?: { audioSec: number; synthChars: number; before: SubSnapshot; after: SubSnapshot; settled: boolean };
  ttsAcceptedFormats: string[];
}

async function readSubscription(net: Net): Promise<SubSnapshot> {
  try {
    const r = await net.http("GET", "/v1/user/subscription");
    if (!r.ok || !r.json) {
      return { ok: false, error: `HTTP ${r.status} ${clip(r.text, 160)}`, numeric: {} };
    }
    const numeric: Record<string, number> = {};
    for (const [k, v] of Object.entries(r.json)) if (typeof v === "number") numeric[k] = v;
    return { ok: true, tier: str(r.json.tier) || undefined, numeric };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), numeric: {} };
  }
}

function diffNumeric(a: SubSnapshot, b: SubSnapshot): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(b.numeric)) {
    const d = b.numeric[k] - (a.numeric[k] ?? 0);
    if (d !== 0) out[k] = d;
  }
  return out;
}

/** Re-reads the subscription until character_count moves (usage lags by seconds) or attempts run out. */
async function settleSubscription(
  net: Net,
  before: SubSnapshot,
  expectChange: boolean,
  dry: boolean,
): Promise<{ snap: SubSnapshot; settled: boolean }> {
  let snap = await readSubscription(net);
  if (!expectChange || !snap.ok) return { snap, settled: snap.ok };
  for (let i = 0; i < 4; i++) {
    if (Object.keys(diffNumeric(before, snap)).length > 0) return { snap, settled: true };
    await sleep(dry ? 1 : 3000);
    snap = await readSubscription(net);
  }
  return { snap, settled: Object.keys(diffNumeric(before, snap)).length > 0 };
}

// ---------------------------------------------------------------------------
// Dialogue WebSocket session
// ---------------------------------------------------------------------------

type InitVariant = "voices-first" | "inputs-first";

interface DialogueResult {
  label: string;
  lang: string;
  format: string;
  modelId: string;
  variant: InitVariant;
  chars: number;
  opened: boolean;
  httpStatus?: number;
  connectMs?: number;
  firstAudioMs?: number;
  audioBytes: number;
  audioSeconds?: number;
  messageShapes: string[];
  error?: string;
  closeCode?: number;
  closeReason?: string;
  endReason: string;
}

function b64Bytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function runDialogueSession(
  net: Net,
  o: {
    label: string;
    lang: string;
    format: string;
    modelId: string;
    voiceId: string;
    text: string;
    variant: InitVariant;
    timeoutMs: number;
    idleMs: number;
    extraQuery?: string;
  },
): Promise<DialogueResult> {
  return new Promise<DialogueResult>((resolve) => {
    const res: DialogueResult = {
      label: o.label,
      lang: o.lang,
      format: o.format,
      modelId: o.modelId,
      variant: o.variant,
      chars: 0,
      opened: false,
      audioBytes: 0,
      messageShapes: [],
      endReason: "",
    };
    const shapes = new Set<string>();
    let settled = false;
    let tSend = 0;
    let lastAudioAt = 0;

    const query = `model_id=${encodeURIComponent(o.modelId)}&output_format=${encodeURIComponent(o.format)}${o.extraQuery ? "&" + o.extraQuery : ""}`;
    const t0 = now();
    let ws: WsLike;
    try {
      ws = net.ws(`/v1/text-to-dialogue/stream-input?${query}`);
    } catch (e) {
      res.error = e instanceof Error ? e.message : String(e);
      res.endReason = "construct-failed";
      resolve(res);
      return;
    }

    const finish = (why: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(idle);
      res.messageShapes = [...shapes].slice(0, 12);
      res.endReason = why;
      const rate = PCM_RATES[o.format];
      if (rate && res.audioBytes > 0) res.audioSeconds = res.audioBytes / 2 / rate;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(res);
    };
    const timer = setTimeout(() => finish("timeout"), o.timeoutMs);
    const idle = setInterval(() => {
      if (res.audioBytes > 0 && now() - lastAudioAt > o.idleMs) finish("idle-after-audio");
    }, 100);

    const sendJson = (obj: unknown): void => {
      try {
        ws.send(JSON.stringify(obj));
      } catch (e) {
        res.error ??= e instanceof Error ? e.message : String(e);
      }
    };

    ws.on("open", () => {
      res.opened = true;
      res.connectMs = now() - t0;
      void (async () => {
        if (o.variant === "voices-first") {
          sendJson({ voices: [o.voiceId] });
          await sleep(net.mode === "dry-run" ? 1 : 80);
        }
        tSend = now();
        res.chars = o.text.length;
        sendJson({ inputs: [{ text: o.text, voice_id: o.voiceId, new_turn: false }] });
        sendJson({ flush: true });
      })();
    });

    ws.on("message", (data: string | Buffer, isBinary: boolean) => {
      if (isBinary) {
        shapes.add("<binary frame>");
        const n = (data as Buffer).length;
        if (n > 0) {
          res.audioBytes += n;
          lastAudioAt = now();
          res.firstAudioMs ??= tSend ? now() - tSend : undefined;
        }
        return;
      }
      let parsed: Json | undefined;
      try {
        parsed = rec(JSON.parse(data as string));
      } catch {
        shapes.add("<non-JSON text frame>");
        return;
      }
      if (!parsed) return;
      shapes.add(Object.keys(parsed).sort().join(","));
      const audio = str(parsed.audio);
      if (audio) {
        const n = b64Bytes(audio);
        if (n > 0) {
          res.audioBytes += n;
          lastAudioAt = now();
          res.firstAudioMs ??= tSend ? now() - tSend : undefined;
        }
      }
      const isErr = parsed.error !== undefined || parsed.detail !== undefined || parsed.message_type === "error";
      if (isErr) {
        const copy: Json = { ...parsed };
        delete copy.audio;
        res.error ??= clip(JSON.stringify(copy), 300);
      }
      if (parsed.isFinal === true || parsed.is_final === true) setTimeout(() => finish("final"), 50);
    });

    ws.on("http-error", (status: number, body: string) => {
      res.httpStatus = status;
      res.error ??= `HTTP ${status} ${clip(body, 300)}`;
      finish("http-error");
    });
    ws.on("error", (e: Error) => {
      res.error ??= e.message;
      if (!res.opened) finish("error");
    });
    ws.on("close", (code: number, reason: string) => {
      res.closeCode = code;
      res.closeReason = reason || undefined;
      finish("closed");
    });
  });
}

// ---------------------------------------------------------------------------
// STT WebSocket session
// ---------------------------------------------------------------------------

interface SttResult {
  label: string;
  query: string;
  opened: boolean;
  httpStatus?: number;
  sessionStarted: boolean;
  messageTypes: Record<string, number>;
  partials: number;
  commits: Array<{ type: string; text: string; language?: string; msAfterAudioEnd?: number; msAfterCommitFlag?: number }>;
  errors: string[];
  closeCode?: number;
  closeReason?: string;
  endReason: string;
  chunksSent: number;
}

const STT_CHUNK_BYTES = 3200; // 100 ms of 16 kHz Int16

async function runSttSession(
  net: Net,
  o: {
    label: string;
    query: string;
    audio: Buffer;
    mode: "stream" | "client-commit";
    pace: boolean;
    tailMs: number;
    timeoutMs: number;
  },
): Promise<SttResult> {
  const res: SttResult = {
    label: o.label,
    query: o.query,
    opened: false,
    sessionStarted: false,
    messageTypes: {},
    partials: 0,
    commits: [],
    errors: [],
    endReason: "",
    chunksSent: 0,
  };
  let audioEndAt = 0;
  let commitFlagAt = 0;
  let closed = false;
  let httpFailed = false;

  const ws = net.ws(`/v1/speech-to-text/realtime?${o.query}`);
  const opened = new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(false), 12000);
    ws.on("open", () => {
      res.opened = true;
      clearTimeout(t);
      resolve(true);
    });
    ws.on("http-error", (status: number, body: string) => {
      res.httpStatus = status;
      res.errors.push(`HTTP ${status} ${clip(body, 300)}`);
      httpFailed = true;
      clearTimeout(t);
      resolve(false);
    });
    ws.on("error", (e: Error) => {
      res.errors.push(`ws error: ${e.message}`);
      clearTimeout(t);
      resolve(false);
    });
  });
  ws.on("close", (code: number, reason: string) => {
    closed = true;
    res.closeCode = code;
    res.closeReason = reason || undefined;
  });
  ws.on("message", (data: string | Buffer, isBinary: boolean) => {
    if (isBinary) return;
    let m: Json | undefined;
    try {
      m = rec(JSON.parse(data as string));
    } catch {
      return;
    }
    if (!m) return;
    const type = str(m.message_type) || str(m.type) || "<no message_type>";
    res.messageTypes[type] = (res.messageTypes[type] ?? 0) + 1;
    if (type === "session_started") res.sessionStarted = true;
    else if (type === "partial_transcript") res.partials++;
    else if (type.startsWith("committed_transcript")) {
      res.commits.push({
        type,
        text: str(m.text),
        language: str(m.language_code) || undefined,
        msAfterAudioEnd: audioEndAt ? now() - audioEndAt : undefined,
        msAfterCommitFlag: commitFlagAt ? now() - commitFlagAt : undefined,
      });
    } else if (type !== "insufficient_audio_activity") {
      // Anything else is either an error or something undocumented: record it verbatim.
      const copy: Json = { ...m };
      res.errors.push(`${type}: ${clip(JSON.stringify(copy), 250)}`);
    }
  });

  const ok = await opened;
  if (!ok) {
    res.endReason = httpFailed ? "http-error" : "no-open";
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    return res;
  }

  // Give the server a moment to send session_started.
  const startDeadline = now() + 3000;
  while (!res.sessionStarted && now() < startDeadline && !closed) await sleep(50);

  const pcm = o.audio;
  const speechChunks = Math.ceil(pcm.length / STT_CHUNK_BYTES);
  const commitAt = o.mode === "client-commit" ? Math.max(1, Math.floor(speechChunks * 0.6)) : -1;
  const send = (chunk: Buffer, commit: boolean): void => {
    ws.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: chunk.toString("base64"),
        commit,
        sample_rate: 16000,
      }),
    );
    res.chunksSent++;
  };

  try {
    for (let i = 0; i < speechChunks && !closed; i++) {
      const chunk = pcm.subarray(i * STT_CHUNK_BYTES, (i + 1) * STT_CHUNK_BYTES);
      const isCommit = i === commitAt;
      if (isCommit) commitFlagAt = now();
      send(chunk, isCommit);
      if (isCommit) break;
      if (o.pace) await sleep(100);
    }
    audioEndAt = now(); // end of speech; commit latency is measured from here
    if (o.mode === "stream") {
      // 2.5 s of silence so end-of-turn detection has something to work with.
      const silence = Buffer.alloc(STT_CHUNK_BYTES);
      for (let i = 0; i < 25 && !closed; i++) {
        send(silence, false);
        if (o.pace) await sleep(100);
      }
    }
    const deadline = now() + o.tailMs;
    while (now() < deadline && !closed) {
      await sleep(net.mode === "dry-run" ? 5 : 100);
    }
  } catch (e) {
    res.errors.push(`send failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  res.endReason = closed ? "closed" : "tail-elapsed";
  try {
    ws.close();
  } catch {
    /* ignore */
  }
  await sleep(net.mode === "dry-run" ? 2 : 200);
  return res;
}

// ---------------------------------------------------------------------------
// Audio loading (file, debug_chunks/, or synthesised)
// ---------------------------------------------------------------------------

function parseWavOrRaw(buf: Buffer): { pcm16k: Buffer; description: string } {
  if (buf.length > 44 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") {
    let pos = 12;
    let channels = 1;
    let rate = 16000;
    let bits = 16;
    let data: Buffer | undefined;
    while (pos + 8 <= buf.length) {
      const id = buf.toString("ascii", pos, pos + 4);
      const size = buf.readUInt32LE(pos + 4);
      const body = pos + 8;
      if (id === "fmt ") {
        channels = buf.readUInt16LE(body + 2);
        rate = buf.readUInt32LE(body + 4);
        bits = buf.readUInt16LE(body + 14);
      } else if (id === "data") {
        data = buf.subarray(body, Math.min(buf.length, body + size));
        break;
      }
      pos = body + size + (size % 2);
    }
    if (!data) throw new Error("WAV has no data chunk");
    if (bits !== 16) throw new Error(`WAV is ${bits}-bit; only 16-bit PCM is supported`);
    const frames = Math.floor(data.length / (2 * channels));
    const mono = new Int16Array(frames);
    for (let i = 0; i < frames; i++) mono[i] = data.readInt16LE(i * 2 * channels);
    let out = mono;
    if (rate !== 16000) {
      const outLen = Math.floor((frames * 16000) / rate);
      out = new Int16Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const src = (i * rate) / 16000;
        const i0 = Math.floor(src);
        const i1 = Math.min(frames - 1, i0 + 1);
        out[i] = Math.round(mono[i0] + (mono[i1] - mono[i0]) * (src - i0));
      }
    }
    return {
      pcm16k: Buffer.from(out.buffer, out.byteOffset, out.byteLength),
      description: `WAV ${rate} Hz ${channels}ch${rate !== 16000 ? " (resampled to 16 kHz)" : ""}`,
    };
  }
  return { pcm16k: buf, description: "raw s16le assumed 16 kHz mono" };
}

async function loadSttAudio(
  net: Net,
  args: ProbeArgs,
  state: State,
): Promise<{ pcm: Buffer; source: string; synthChars: number }> {
  const explicit = args.options.audio;
  const candidates: string[] = [];
  if (explicit) candidates.push(path.resolve(PROJECT_ROOT, explicit));
  else {
    const dir = path.join(PROJECT_ROOT, "debug_chunks");
    if (fs.existsSync(dir)) {
      const files = fs
        .readdirSync(dir)
        .filter((f) => /\.(wav|pcm|raw)$/i.test(f))
        .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      if (files[0]) candidates.push(path.join(dir, files[0].f));
    }
  }
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const { pcm16k, description } = parseWavOrRaw(fs.readFileSync(file));
      return { pcm: pcm16k, source: `${path.relative(PROJECT_ROOT, file)} (${description})`, synthChars: 0 };
    }
    throw new Error(`audio file not found: ${file}`);
  }
  // Fallback: synthesise a short clip (a few dozen credits) so the STT step can run.
  const voice = state.fallbackVoice ?? Object.values(state.voiceByLang).find(Boolean);
  if (!voice) throw new Error("no audio file in debug_chunks/ and no voice id known to synthesise one (run the voices step or pass --audio)");
  const r = await net.http("POST", `/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=pcm_16000`, {
    body: { text: STT_SYNTH_TEXT, model_id: "eleven_multilingual_v2" },
    binary: true,
    timeoutMs: 60000,
  });
  if (!r.ok || !r.bytes) throw new Error(`could not synthesise test audio: HTTP ${r.status} ${clip(r.text, 200)}`);
  return {
    pcm: r.bytes,
    source: `synthesised via eleven_multilingual_v2 pcm_16000 (${STT_SYNTH_TEXT.length} chars; debug_chunks/ had no audio)`,
    synthChars: STT_SYNTH_TEXT.length,
  };
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

type StepBody = Omit<StepOutcome, "id" | "title">;

async function stepModels(net: Net): Promise<StepBody> {
  const r = await net.http("GET", "/v1/models");
  if (!r.ok) {
    return { verdict: "FAIL", summary: `GET /v1/models -> HTTP ${r.status} ${clip(r.text, 160)}`, details: ["```", clip(r.text, 600), "```"] };
  }
  // The endpoint documents a bare array; tolerate {models:[...]} too.
  let list: unknown[] = [];
  try {
    const parsed: unknown = r.json ?? JSON.parse(r.text);
    list = Array.isArray(parsed) ? parsed : arr(rec(parsed)?.models);
  } catch {
    list = arr(r.json?.models);
  }
  const ids = list.map((m) => str(rec(m)?.model_id)).filter(Boolean);
  const rows = list.map((m) => {
    const o = rec(m) ?? {};
    const rates = rec(o.model_rates);
    return [
      str(o.model_id),
      str(o.name),
      o.can_do_text_to_speech === true ? "yes" : "no",
      String(arr(o.languages).length),
      rates ? JSON.stringify(rates) : "",
      typeof o.token_cost_factor === "number" ? String(o.token_cost_factor) : "",
    ];
  });
  const missing = WANTED_TTS_MODELS.filter((m) => !ids.includes(m));
  const scribeListed = WANTED_STT_MODELS.map((m) => `${m}: ${ids.includes(m) ? "listed" : "not listed"}`);
  const details = [
    ...mdTable(["model_id", "name", "TTS", "languages", "model_rates", "token_cost_factor"], rows),
    "",
    `Wanted TTS models: ${WANTED_TTS_MODELS.map((m) => `${m}=${ids.includes(m) ? "present" : "ABSENT"}`).join(", ")}`,
    `STT models in /v1/models: ${scribeListed.join(", ")}. STT models are often absent from this endpoint; usability is decided by the stt step, not by this list.`,
  ];
  return {
    verdict: missing.length === 0 ? "PASS" : "FAIL",
    summary:
      missing.length === 0
        ? `${ids.length} models listed; ${WANTED_TTS_MODELS.join(" and ")} present`
        : `${ids.length} models listed; missing from list: ${missing.join(", ")} (may still be usable on the socket - see tts step)`,
    details,
  };
}

async function stepVoices(net: Net, state: State, langs: string[]): Promise<StepBody> {
  const details: string[] = [];
  let accountVoices: unknown[] = [];
  let source = "";
  for (const p of ["/v2/voices?page_size=100", "/v1/voices"]) {
    try {
      const r = await net.http("GET", p);
      if (r.ok && r.json) {
        accountVoices = arr(r.json.voices);
        source = p.split("?")[0];
        break;
      }
      details.push(`- ${p} -> HTTP ${r.status} ${clip(r.text, 120)}`);
    } catch (e) {
      details.push(`- ${p} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!source) {
    return { verdict: "FAIL", summary: "could not list account voices", details };
  }
  const verdictBits: string[] = [];
  details.push(`Account voices (${source}): ${accountVoices.length}`, "");
  for (const lang of langs) {
    const matches = accountVoices
      .map((v) => rec(v))
      .filter((v): v is Json => !!v)
      .filter((v) => {
        const verified = arr(v.verified_languages).map((x) => rec(x)).filter((x): x is Json => !!x);
        if (verified.some((x) => str(x.language).toLowerCase() === lang || str(x.locale).toLowerCase().startsWith(lang))) return true;
        const labels = rec(v.labels);
        return str(labels?.language).toLowerCase() === lang;
      });
    state.voiceByLang[lang] = str(matches[0]?.voice_id) || undefined;
    verdictBits.push(`${lang}=${matches.length}`);
    details.push(`### ${lang}: ${matches.length} account voice(s) verified`);
    details.push(
      "",
      ...mdTable(
        ["voice_id", "name", "category", "verified models / accents"],
        matches.slice(0, 15).map((v) => [
          str(v.voice_id),
          str(v.name),
          str(v.category),
          arr(v.verified_languages)
            .map((x) => rec(x))
            .filter((x): x is Json => !!x && str(x.language).toLowerCase() === lang)
            .map((x) => `${str(x.model_id)}${x.accent ? "/" + str(x.accent) : ""}`)
            .join("; "),
        ]),
      ),
    );
    try {
      const lib = await net.http("GET", `/v1/shared-voices?language=${encodeURIComponent(lang)}&page_size=10`);
      if (lib.ok && lib.json) {
        const vs = arr(lib.json.voices).map((v) => rec(v)).filter((v): v is Json => !!v);
        details.push("", `Library (shared-voices) candidates for ${lang}: ${vs.length} shown (not added to the account; add via the website before use)`);
        details.push(
          "",
          ...mdTable(
            ["voice_id", "public_owner_id", "name", "category"],
            vs.map((v) => [str(v.voice_id), str(v.public_owner_id), str(v.name), str(v.category)]),
          ),
        );
      } else {
        details.push("", `Library lookup for ${lang}: HTTP ${lib.status} ${clip(lib.text, 120)}`);
      }
    } catch (e) {
      details.push("", `Library lookup for ${lang} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    details.push("");
  }
  // Any account voice works as a stand-in for the format/latency probes.
  const first = rec(accountVoices[0]);
  state.fallbackVoice = env("ELEVENLABS_PROBE_VOICE_ID") || str(first?.voice_id) || undefined;
  const all = langs.every((l) => state.voiceByLang[l]);
  return {
    verdict: all ? "PASS" : "WARN",
    summary: `account voices verified per language: ${verdictBits.join(" ")}${all ? "" : " (missing languages need a library voice added)"}`,
    details,
  };
}

async function stepTts(
  net: Net,
  args: ProbeArgs,
  state: State,
  langs: string[],
  formats: string[],
  model: string,
): Promise<StepBody> {
  const dry = net.mode === "dry-run";
  const timeoutMs = optNum(args, "timeout-ms", 20000);
  const idleMs = dry ? 40 : 2500;
  const fallbackVoice = state.fallbackVoice ?? env("ELEVENLABS_PROBE_VOICE_ID");
  const before = await readSubscription(net);
  const results: DialogueResult[] = [];
  let anyVoice = false;

  for (const format of formats) {
    for (const lang of langs) {
      const voiceId = state.voiceByLang[lang] ?? fallbackVoice;
      if (!voiceId) continue;
      anyVoice = true;
      const text = TEST_SENTENCES[lang] ?? TEST_SENTENCES.hi;
      const base = { label: `${model}/${format}/${lang}`, lang, format, modelId: model, voiceId, text, timeoutMs, idleMs };
      let r = await runDialogueSession(net, { ...base, variant: "voices-first" });
      state.ttsChars += r.chars;
      results.push(r);
      // If the socket opened but produced nothing and wasn't refused at the handshake,
      // try the alternative init shape (the protocol is not documented in our local docs).
      if (r.audioBytes === 0 && r.opened && !r.httpStatus) {
        r = await runDialogueSession(net, { ...base, label: base.label + " (inputs-first)", variant: "inputs-first" });
        state.ttsChars += r.chars;
        results.push(r);
      }
    }
  }
  if (!anyVoice) {
    return { verdict: "FAIL", summary: "no voice id available (run the voices step, or set ELEVENLABS_PROBE_VOICE_ID)", details: [] };
  }

  // Extra: does the socket take language_code? (plan open question)
  const extra: DialogueResult[] = [];
  const hiVoice = state.voiceByLang.hi ?? fallbackVoice;
  const bestFormat = formats.find((f) => results.some((r) => r.format === f && r.audioBytes > 0));
  if (hiVoice && bestFormat) {
    const r = await runDialogueSession(net, {
      label: `${model}/${bestFormat}/hi + language_code=hi`,
      lang: "hi",
      format: bestFormat,
      modelId: model,
      voiceId: hiVoice,
      text: TEST_SENTENCES.hi,
      variant: results.find((x) => x.format === bestFormat && x.audioBytes > 0)?.variant ?? "voices-first",
      timeoutMs,
      idleMs,
      extraQuery: "language_code=hi",
    });
    state.ttsChars += r.chars;
    extra.push(r);
  }
  // Extra: if the primary model gave no audio at all, try the fallback model from the plan.
  const anyAudio = results.some((r) => r.audioBytes > 0);
  if (!anyAudio && hiVoice) {
    const r = await runDialogueSession(net, {
      label: "FALLBACK eleven_v3_conversational/pcm_24000/hi",
      lang: "hi",
      format: "pcm_24000",
      modelId: "eleven_v3_conversational",
      voiceId: hiVoice,
      text: TEST_SENTENCES.hi,
      variant: "voices-first",
      timeoutMs,
      idleMs,
    });
    state.ttsChars += r.chars;
    extra.push(r);
  }

  const { snap: after, settled } = await settleSubscription(net, before, state.ttsChars > 0, dry);
  state.ttsSnap = { before, after, settled };

  const all = [...results, ...extra];
  const rows = all.map((r) => [
    r.label,
    r.audioBytes > 0 ? "yes" : "NO",
    r.variant,
    fmtMs(r.connectMs),
    fmtMs(r.firstAudioMs),
    r.audioSeconds !== undefined ? r.audioSeconds.toFixed(2) + "s" : r.audioBytes > 0 ? `${r.audioBytes}B` : "",
    r.endReason,
    clip(r.error ?? (r.closeCode !== undefined ? `close ${r.closeCode} ${r.closeReason ?? ""}` : ""), 160),
  ]);
  const details = [
    `Model: ${model}. Text sent per session: one sentence (${Object.entries(TEST_SENTENCES).map(([k, v]) => `${k}=${v.length} chars`).join(", ")}).`,
    "Time to first audio is measured from sending the text+flush message (connect time shown separately).",
    "",
    ...mdTable(["session", "audio?", "init variant", "connect", "first audio", "audio length", "ended", "error / close"], rows),
    "",
    "Message shapes seen (undocumented protocol - recorded verbatim):",
    ...[...new Set(all.flatMap((r) => r.messageShapes))].map((s) => `- \`${s}\``),
  ];
  const accepted = formats.filter((f) => results.some((r) => r.format === f && r.audioBytes > 0));
  state.ttsAcceptedFormats = accepted;
  const rejected = formats.filter((f) => !accepted.includes(f));
  const lc = extra.find((r) => r.label.includes("language_code"));
  if (lc) details.push("", `language_code=hi query param: ${lc.audioBytes > 0 ? "accepted (audio received)" : "no audio - " + (lc.error ?? "unknown")}`);
  if (!settled && state.ttsChars > 0) details.push("", "Note: subscription usage did not change within the polling window; credits may lag (see credits step).");

  const ttfa = results.filter((r) => r.firstAudioMs !== undefined).map((r) => `${r.lang}/${r.format}=${fmtMs(r.firstAudioMs)}`);
  const verdict: Verdict = accepted.length > 0 ? "PASS" : "FAIL";
  return {
    verdict,
    summary:
      accepted.length > 0
        ? `accepted formats: ${accepted.join(", ")}${rejected.length ? `; rejected/no audio: ${rejected.join(", ")}` : ""}; first audio ${ttfa.slice(0, 6).join(" ")}`
        : `no format produced audio on ${model}${extra.some((r) => r.modelId !== model && r.audioBytes > 0) ? " (fallback model eleven_v3_conversational worked)" : ""}`,
    details,
  };
}

function sttQuery(model: string, strategy: "turn_prediction" | "vad", multilang: boolean): string {
  const parts = [
    `model_id=${model}`,
    "audio_format=pcm_16000",
    `commit_strategy=${strategy}`,
    "include_timestamps=true",
    "include_language_detection=true",
  ];
  if (strategy === "vad") parts.push("vad_silence_threshold_secs=0.5");
  if (multilang) parts.push("multilang_mode=true");
  return parts.join("&");
}

async function stepStt(net: Net, args: ProbeArgs, state: State, model: string): Promise<StepBody> {
  const dry = net.mode === "dry-run";
  const audio = await loadSttAudio(net, args, state);
  const audioSec = audio.pcm.length / 2 / 16000;
  const details: string[] = [`Audio: ${audio.source}, ${audioSec.toFixed(1)} s.`];
  const before = await readSubscription(net);
  const common = { audio: audio.pcm, pace: !dry, tailMs: dry ? 80 : 6000, timeoutMs: 30000 };

  const sessions: SttResult[] = [];
  const main = await runSttSession(net, { ...common, label: "turn_prediction + multilang_mode (streaming)", query: sttQuery(model, "turn_prediction", true), mode: "stream" });
  sessions.push(main);
  let streamedSeconds = audioSec + 2.5;

  const mainEstablished = main.opened && (main.sessionStarted || main.chunksSent > 0) && !main.httpStatus;
  const mainCommits = main.commits.length;

  const clientCommit = await runSttSession(net, { ...common, label: "turn_prediction + multilang_mode, client commit:true at ~60%", query: sttQuery(model, "turn_prediction", true), mode: "client-commit" });
  sessions.push(clientCommit);
  streamedSeconds += audioSec * 0.6;

  let vad: SttResult | undefined;
  if (!mainEstablished || mainCommits === 0) {
    vad = await runSttSession(net, { ...common, label: "FALLBACK commit_strategy=vad (0.5 s silence)", query: sttQuery(model, "vad", false), mode: "stream" });
    sessions.push(vad);
    streamedSeconds += audioSec + 2.5;
  }

  const { snap: after, settled } = await settleSubscription(net, before, true, dry);
  state.stt = { audioSec: streamedSeconds, synthChars: audio.synthChars, before, after, settled };

  const rows = sessions.map((s) => [
    s.label,
    s.opened ? (s.sessionStarted ? "yes" : "opened, no session_started") : `NO${s.httpStatus ? " (HTTP " + s.httpStatus + ")" : ""}`,
    String(s.partials),
    String(s.commits.length),
    s.commits.length
      ? s.commits.map((c) => `${c.type.replace("committed_transcript", "ct")}${c.msAfterCommitFlag !== undefined ? " +" + fmtMs(c.msAfterCommitFlag) + " after flag" : c.msAfterAudioEnd !== undefined ? " " + fmtMs(c.msAfterAudioEnd) + " after speech end" : ""}`).join("; ")
      : "",
    Object.entries(s.messageTypes).map(([k, v]) => `${k}x${v}`).join(", "),
    clip(s.errors.join(" | "), 200),
  ]);
  details.push(
    "",
    `Query (key never included): \`${sttQuery(model, "turn_prediction", true)}\``,
    "",
    ...mdTable(["session", "connected", "partials", "commits", "commit timing", "message types", "errors / unknown messages"], rows),
  );
  for (const s of sessions) {
    if (s.commits.length) details.push("", `Commit text (${s.label}):`, ...s.commits.map((c) => `- ${c.type} lang=${c.language ?? "?"}: ${clip(c.text, 200)}`));
  }

  const clientAccepted = clientCommit.commits.length > 0 && clientCommit.errors.length === 0;
  const clientNote = !clientCommit.opened
    ? "client commit: session did not open"
    : clientAccepted
      ? "client commit:true accepted alongside turn_prediction"
      : clientCommit.errors.length
        ? `client commit:true produced errors/unknown messages: ${clip(clientCommit.errors.join(" | "), 160)}`
        : "client commit:true produced no commit within the window (ignored or silently rejected)";
  details.push("", `Client commit result: ${clientNote}.`);
  if (vad) details.push(`VAD fallback: ${vad.opened ? `${vad.commits.length} commit(s), ${vad.partials} partial(s)` : "did not open"}.`);

  const verdict: Verdict = mainEstablished && mainCommits > 0 ? "PASS" : "FAIL";
  return {
    verdict,
    summary: mainEstablished
      ? `turn_prediction+multilang: session ok, ${main.partials} partials, ${mainCommits} commit(s)${main.commits[0]?.msAfterAudioEnd !== undefined ? ` first ${fmtMs(main.commits.find((c) => c.msAfterAudioEnd !== undefined)?.msAfterAudioEnd)} after speech end` : ""}; ${clientNote}`
      : `could not establish ${model} session with turn_prediction+multilang_mode${vad && vad.commits.length ? "; vad fallback works" : ""}: ${clip(main.errors.join(" | "), 160)}`,
    details,
  };
}

function stepCredits(state: State): StepBody {
  const details: string[] = [];
  const lines: string[] = [];
  let verdict: Verdict = "INFO";

  if (state.ttsSnap) {
    const d = diffNumeric(state.ttsSnap.before, state.ttsSnap.after);
    const delta = d.character_count;
    details.push("### TTS (dialogue socket)", `Characters sent: ${state.ttsChars}.`, `Changed subscription fields: ${JSON.stringify(d)}`);
    if (!state.ttsSnap.before.ok || !state.ttsSnap.after.ok) {
      details.push(`Subscription read failed: ${state.ttsSnap.before.error ?? state.ttsSnap.after.error}`);
      lines.push("TTS: subscription unreadable");
      verdict = "WARN";
    } else if (delta !== undefined && state.ttsChars > 0) {
      const ratio = delta / state.ttsChars;
      details.push(`Credits used: ${delta}. Credits per character: ${ratio.toFixed(3)}${state.ttsSnap.settled ? "" : " (not settled - may be low)"}.`);
      lines.push(`TTS ${delta} credits / ${state.ttsChars} chars = ${ratio.toFixed(3)} per char`);
    } else {
      details.push("character_count did not change; usage may lag by minutes. Re-run with --only=credits later and compare manually.");
      lines.push("TTS: no credit change observed");
      verdict = "WARN";
    }
  }
  if (state.stt) {
    const d = diffNumeric(state.stt.before, state.stt.after);
    const delta = d.character_count;
    const minutes = state.stt.audioSec / 60;
    details.push("", "### STT (realtime)", `Audio streamed: ${state.stt.audioSec.toFixed(1)} s (${minutes.toFixed(2)} min; includes pad silence and any test re-sends).`, `Changed subscription fields: ${JSON.stringify(d)}`);
    if (state.stt.synthChars) details.push(`Note: ${state.stt.synthChars} chars were spent synthesising the test clip; the before-snapshot was taken after synthesis, so the delta below is STT only.`);
    if (delta !== undefined && minutes > 0) {
      details.push(`Credits used: ${delta}. Credits per STT minute: ${(delta / minutes).toFixed(1)}${state.stt.settled ? "" : " (not settled)"}.`);
      lines.push(`STT ${delta} credits / ${minutes.toFixed(2)} min = ${(delta / minutes).toFixed(1)} per min`);
    } else {
      details.push("No credit change attributed to STT (STT may be billed on a separate meter, or usage lags).");
      lines.push("STT: no credit change observed");
      if (verdict === "INFO") verdict = "WARN";
    }
  }
  if (!state.ttsSnap && !state.stt) {
    return {
      verdict: "SKIP",
      summary: "credits are derived from the tts and stt steps; run them in the same invocation",
      details: ["Run without --only, or with --only=tts,stt,credits."],
    };
  }
  return { verdict, summary: lines.join("; "), details };
}

async function stepPool(net: Net, state: State, model: string, max: number): Promise<StepBody> {
  const dry = net.mode === "dry-run";
  const voice = state.fallbackVoice ?? Object.values(state.voiceByLang).find(Boolean) ?? env("ELEVENLABS_PROBE_VOICE_ID");
  const sockets: WsLike[] = [];
  const notes: string[] = [];
  let accepted = 0;
  let stoppedBy = "";
  for (let i = 1; i <= max; i++) {
    const outcome = await new Promise<string>((resolve) => {
      const ws = net.ws(`/v1/text-to-dialogue/stream-input?model_id=${encodeURIComponent(model)}&output_format=pcm_24000`);
      let done = false;
      const end = (s: string): void => {
        if (!done) {
          done = true;
          resolve(s);
        }
      };
      ws.on("open", () => {
        sockets.push(ws);
        try {
          ws.send(JSON.stringify({ voices: voice ? [voice] : [] }));
        } catch {
          /* ignore */
        }
        // Wait briefly for a refusal; silence means the slot was granted.
        setTimeout(() => end("ok"), dry ? 30 : 700);
      });
      ws.on("message", (data: string | Buffer, isBinary: boolean) => {
        if (isBinary) return;
        const m = rec(safeJson(data as string));
        if (m && (m.error !== undefined || m.detail !== undefined || m.message_type === "error")) end("error: " + clip(JSON.stringify(m), 200));
      });
      ws.on("close", (code: number, reason: string) => end(`closed ${code} ${reason}`));
      ws.on("http-error", (status: number, body: string) => end(`HTTP ${status} ${clip(body, 200)}`));
      ws.on("error", (e: Error) => end(`ws error: ${e.message}`));
      setTimeout(() => end("timeout"), 12000);
    });
    notes.push(`socket ${i}: ${outcome}`);
    if (outcome === "ok") accepted++;
    else {
      stoppedBy = outcome;
      break;
    }
  }
  for (const s of sockets) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  await sleep(dry ? 5 : 500);
  return {
    verdict: "INFO",
    summary: stoppedBy
      ? `${accepted} concurrent idle dialogue sockets accepted before: ${stoppedBy}`
      : `${accepted}/${max} concurrent idle dialogue sockets accepted, no refusal seen (limit is above ${max} or only enforced when audio is generated)`,
    details: [
      "Sockets are opened one by one with only the voice-init message and no text, so no credits are used. A refusal here is a real concurrency limit; the absence of one is only a lower bound.",
      "",
      ...notes.map((n) => `- ${n}`),
    ],
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const HELP = `Task 0A - ElevenLabs probe
  npx ts-node scripts/probe-elevenlabs.ts [flags]
Flags:
  --dry-run             no network; canned responses, report goes to a temp dir
  --only=a,b            steps: models(1) tts(2) stt(3) credits(4) voices(5) pool(6)
  --out-dir=<dir>       report directory (default docs/probe; temp dir in dry-run)
  --formats=a,b         dialogue output formats (default pcm_48000,pcm_24000,mp3_44100_128)
  --langs=hi,ar,ur      languages for tts/voices
  --tts-model=<id>      default eleven_v4_turbo
  --stt-model=<id>      default scribe_v3_live
  --audio=<file>        STT input (16-bit WAV or raw s16le 16 kHz); default newest in debug_chunks/, else synthesised
  --pool-max=<n>        max idle sockets for the pool step (default 12)
  --timeout-ms=<n>      per dialogue session timeout (default 20000)
Env: ELEVENLABS_API_KEY (required live), ELEVENLABS_BASE_URL (optional), ELEVENLABS_PROBE_VOICE_ID (optional)`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  loadEnv();
  const redactor = new Redactor();
  const apiKey = env("ELEVENLABS_API_KEY");
  redactor.add(apiKey);
  const report = new Report("ElevenLabs capability probe (Task 0A)", redactor);

  const selectedIds = new Set<string>(args.only.map((o) => STEP_ALIASES[o] ?? o));
  for (const id of selectedIds) {
    if (!(STEP_ORDER as readonly string[]).includes(id)) {
      console.error(`Unknown step "${id}". Valid: ${STEP_ORDER.join(", ")}`);
      process.exitCode = 2;
      return;
    }
  }
  const selected = (id: string): boolean => selectedIds.size === 0 || selectedIds.has(id);

  const dry = args.dryRun;
  if (!dry && !apiKey) {
    console.error("ELEVENLABS_API_KEY is not set in .env (not printing anything else). Use --dry-run for an offline self-test.");
    process.exitCode = 2;
    return;
  }
  const net: Net = dry ? new MockNet() : new LiveNet(apiKey, env("ELEVENLABS_BASE_URL", "https://api.elevenlabs.io/v1"));
  const date = dateStamp();
  const outDir = path.resolve(
    PROJECT_ROOT,
    args.options["out-dir"] ?? (dry ? path.join(os.tmpdir(), "probe-dry-run") : path.join("docs", "probe")),
  );

  const langs = (args.options.langs ?? "hi,ar,ur").split(",").map((s) => s.trim()).filter(Boolean);
  const formats = (args.options.formats ?? "pcm_48000,pcm_24000,mp3_44100_128").split(",").map((s) => s.trim()).filter(Boolean);
  const ttsModel = args.options["tts-model"] ?? "eleven_v4_turbo";
  const sttModel = args.options["stt-model"] ?? "scribe_v3_live";
  const poolMax = optNum(args, "pool-max", 12);

  report.log(`ElevenLabs probe - mode=${net.mode} date=${date} steps=${selectedIds.size ? [...selectedIds].join(",") : "all"}`);
  if (!dry) report.log("LIVE run: this consumes a small number of credits.");

  const state: State = { voiceByLang: {}, ttsChars: 0, ttsAcceptedFormats: [] };

  await runStep(report, "models", "GET /v1/models", selected, () => stepModels(net));
  // Voices run before tts/stt so those steps know which voice ids to use, even if voices wasn't selected for output.
  if (selected("voices")) {
    await runStep(report, "voices", "voices verified for hi/ar/ur", selected, () => stepVoices(net, state, langs));
  } else if (selected("tts") || selected("stt") || selected("pool")) {
    // Silent lookup so later steps have a voice id; failures are non-fatal.
    try {
      await stepVoices(net, state, langs);
    } catch (e) {
      report.log(`(voice lookup for later steps failed: ${e instanceof Error ? e.message : String(e)})`);
    }
  }
  await runStep(report, "tts", "dialogue socket formats and time to first audio", selected, () => stepTts(net, args, state, langs, formats, ttsModel));
  await runStep(report, "stt", "realtime STT turn_prediction / multilang", selected, () => stepStt(net, args, state, sttModel));
  await runStep(report, "credits", "credits per character / STT minute", selected, async () => stepCredits(state));
  await runStep(report, "pool", "dialogue socket concurrency (idle)", selected, () => stepPool(net, state, ttsModel, poolMax));

  report.addSection([
    "## Section 9 table (for docs/2026-11-14-natural-voice-context-plan.md)",
    "",
    ...mdTable(
      ["Item", "Result"],
      [
        ["`eleven_v4_turbo` usable on Creator", report.outcomes.find((o) => o.id === "tts")?.verdict ?? "not run"],
        ["Dialogue socket output formats accepted", state.ttsAcceptedFormats.join(", ") || "none / not run"],
        ["Dialogue session pool size", report.outcomes.find((o) => o.id === "pool")?.summary ?? "not run"],
        ["`scribe_v3_live` + `turn_prediction` usable", report.outcomes.find((o) => o.id === "stt")?.verdict ?? "not run"],
        ["Credits per character (TTS) / per minute (STT)", report.outcomes.find((o) => o.id === "credits")?.summary ?? "not run"],
        ["Voices chosen per language", langs.map((l) => `${l}: ${state.voiceByLang[l] ? "candidate found (see voices step)" : "none"}`).join("; ")],
      ],
    ),
  ]);

  ensureDir(outDir);
  const file = path.join(outDir, `elevenlabs-${date}.md`);
  fs.writeFileSync(
    file,
    report.toMarkdown({
      Date: date,
      Mode: net.mode,
      "TTS model": ttsModel,
      "STT model": sttModel,
      Credentials: "read from .env, never printed",
    }),
    "utf8",
  );
  console.log(`\nReport written: ${path.relative(PROJECT_ROOT, file) || file}`);
  const failed = report.outcomes.filter((o) => o.verdict === "FAIL").length;
  console.log(`Done: ${report.outcomes.length} step(s), ${failed} FAIL.`);
}

main().catch((err) => {
  // Last-resort guard; nothing here should contain secrets (messages come from our own code / the network layer).
  console.error("probe-elevenlabs crashed:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
