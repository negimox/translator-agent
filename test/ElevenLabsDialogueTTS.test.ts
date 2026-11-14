import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import {
  ElevenLabsDialogueTTS,
  openDialogueStream,
  pcmSampleRate,
} from "../src/providers/elevenlabs/ElevenLabsDialogueTTS";
import { ITTSStream, ProviderError } from "../src/providers/types";

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

interface TestServer {
  url: string;
  requests: IncomingMessage[];
  sockets: WebSocket[];
  /** Parsed client messages across all connections, in arrival order. */
  received: any[];
  close(): Promise<void>;
}

const servers: TestServer[] = [];
const streams: ITTSStream[] = [];

afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  for (const s of servers.splice(0)) await s.close();
});

async function startServer(
  onMessage?: (ws: WebSocket, msg: any, index: number) => void,
): Promise<TestServer> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const port = (wss.address() as AddressInfo).port;
  const server: TestServer = {
    url: `ws://127.0.0.1:${port}/v1`,
    requests: [],
    sockets: [],
    received: [],
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
  wss.on("connection", (ws, req) => {
    const index = server.sockets.length;
    server.sockets.push(ws);
    server.requests.push(req);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      server.received.push(msg);
      onMessage?.(ws, msg, index);
    });
  });
  servers.push(server);
  return server;
}

async function open(
  server: TestServer,
  extra: Record<string, unknown> = {},
): Promise<ElevenLabsDialogueTTS> {
  const tts = new ElevenLabsDialogueTTS({
    apiKey: "test-key",
    baseUrl: server.url,
    voiceId: "voice-1",
    logger: quietLogger,
    ...extra,
  });
  streams.push(tts);
  await tts.connect();
  return tts;
}

async function waitFor(cond: () => boolean, timeoutMs = 2000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const send = (ws: WebSocket, msg: Record<string, unknown>) => ws.send(JSON.stringify(msg));

// ─── Connection and init ───

test("pcmSampleRate derives the rate from the format string", () => {
  assert.equal(pcmSampleRate("pcm_24000"), 24000);
  assert.equal(pcmSampleRate("pcm_48000"), 48000);
  assert.equal(pcmSampleRate("pcm_16000"), 16000);
  assert.equal(pcmSampleRate("mp3_44100_128"), null);
});

test("connects with model/format query, header auth, and a voices-only first message", async () => {
  const server = await startServer();
  await open(server);
  await waitFor(() => server.received.length === 1);

  const req = server.requests[0];
  assert.equal(req.headers["xi-api-key"], "test-key");
  const url = new URL(req.url!, "http://x");
  assert.equal(url.pathname, "/v1/text-to-dialogue/stream-input");
  assert.equal(url.searchParams.get("model_id"), "eleven_v4_turbo");
  assert.equal(url.searchParams.get("output_format"), "pcm_24000");
  assert.equal(url.searchParams.has("language_code"), false);
  assert.deepEqual(server.received[0], { voices: ["voice-1"] });
});

test("language_code and voice_settings are sent only when requested", async () => {
  const server = await startServer();
  await open(server, {
    language: "hi",
    sendLanguageCode: true,
    voiceSettings: { stability: 0.4 },
    model: "eleven_v3_conversational",
  });
  await waitFor(() => server.received.length === 1);
  const url = new URL(server.requests[0].url!, "http://x");
  assert.equal(url.searchParams.get("language_code"), "hi");
  assert.equal(url.searchParams.get("model_id"), "eleven_v3_conversational");
  assert.deepEqual(server.received[0], { voices: ["voice-1"], voice_settings: { stability: 0.4 } });
});

test("openDialogueStream returns a connected stream", async () => {
  const server = await startServer();
  const stream = await openDialogueStream({
    apiKey: "k",
    baseUrl: server.url,
    voiceId: "v",
    model: "eleven_v4_turbo",
    outputFormat: "pcm_16000",
    language: "ar",
    logger: quietLogger,
  });
  streams.push(stream);
  await waitFor(() => server.received.length === 1);
  assert.deepEqual(server.received[0], { voices: ["v"] });
});

test("a non-PCM output format is rejected with a PCM-required error", async () => {
  const server = await startServer();
  await assert.rejects(
    openDialogueStream({
      apiKey: "k",
      baseUrl: server.url,
      voiceId: "v",
      outputFormat: "mp3_44100_128",
      logger: quietLogger,
    }),
    (e: any) => e instanceof ProviderError && /PCM/.test(e.message),
  );
  assert.equal(server.sockets.length, 0);
});

test("a 401 handshake rejects connect() with a non-retryable ProviderError", async () => {
  const wss = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    verifyClient: (_i, cb) => cb(false, 401, "no"),
  });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const port = (wss.address() as AddressInfo).port;
  const tts = new ElevenLabsDialogueTTS({
    apiKey: "bad",
    baseUrl: `ws://127.0.0.1:${port}/v1`,
    voiceId: "v",
    logger: quietLogger,
  });
  await assert.rejects(tts.connect(), (e: any) => e instanceof ProviderError && e.statusCode === 401 && !e.retryable);
  await new Promise<void>((r) => wss.close(() => r()));
});

// ─── write / flush / new_turn sequencing ───

test("write forwards complete words only; flush sends the held word then flush:true", async () => {
  const server = await startServer();
  const tts = await open(server);
  tts.write("Hello wor");
  tts.write("ld. How");
  tts.flush();
  await waitFor(() => server.received.length === 5);

  const [, a, b, c, d] = server.received;
  assert.deepEqual(a, { inputs: [{ text: "Hello ", voice_id: "voice-1", new_turn: false }] });
  assert.deepEqual(b, { inputs: [{ text: "world. ", voice_id: "voice-1", new_turn: false }] });
  assert.deepEqual(c, { inputs: [{ text: "How", voice_id: "voice-1", new_turn: false }] });
  assert.deepEqual(d, { flush: true });
});

test("flush({endOfTurn}) makes only the next write start a new turn", async () => {
  const server = await startServer();
  const tts = await open(server);
  tts.write("First turn. ");
  tts.flush({ endOfTurn: true });
  tts.write("Second turn. ");
  tts.write("Still second. ");
  tts.flush();
  await waitFor(() => server.received.length === 1 + 2 + 3 + 0);

  const inputs = server.received.filter((m) => m.inputs).map((m) => m.inputs[0]);
  assert.deepEqual(
    inputs.map((i) => [i.text, i.new_turn]),
    [
      ["First turn. ", false],
      ["Second turn. ", true],
      ["Still second. ", false],
    ],
  );
  const order = server.received.slice(1).map((m) => (m.flush ? "flush" : "input"));
  assert.deepEqual(order, ["input", "flush", "input", "input", "flush"]);
});

test("a short reply without trailing space is delivered by flush", async () => {
  const server = await startServer();
  const tts = await open(server);
  await waitFor(() => server.received.length === 1);
  tts.write("جيد.");
  await sleep(30);
  assert.equal(server.received.length, 1); // only the init message: nothing forwarded yet
  tts.flush();
  await waitFor(() => server.received.length === 3);
  assert.equal(server.received[1].inputs[0].text, "جيد.");
  assert.deepEqual(server.received[2], { flush: true });
});

// ─── audio / drained ───

test("audio frames become audio events with the sample rate from the output format", async () => {
  const server = await startServer((ws, msg) => {
    if (msg.flush) {
      send(ws, { audio: b64([1, 0, 2, 0]) });
      send(ws, { audio: b64([3, 0]) });
    }
  });
  for (const [fmt, rate] of [
    ["pcm_24000", 24000],
    ["pcm_48000", 48000],
  ] as const) {
    const tts = await open(server, { outputFormat: fmt, drainIdleMs: 30 });
    const got: Array<[number[], number]> = [];
    tts.on("audio", (pcm: Buffer, sr: number) => got.push([[...pcm], sr]));
    tts.write("hello there. ");
    tts.flush();
    await waitFor(() => got.length === 2);
    assert.deepEqual(got, [
      [[1, 0, 2, 0], rate],
      [[3, 0], rate],
    ]);
    tts.close();
  }
});

test("odd-length audio frames are re-aligned to 2-byte samples", async () => {
  const server = await startServer((ws, msg) => {
    if (msg.flush) {
      send(ws, { audio: b64([1, 0, 2]) });
      send(ws, { audio: b64([0, 3, 0]) });
    }
  });
  const tts = await open(server, { drainIdleMs: 30 });
  const got: number[][] = [];
  tts.on("audio", (pcm: Buffer) => got.push([...pcm]));
  tts.write("hi there. ");
  tts.flush();
  await waitFor(() => got.length === 2);
  assert.deepEqual(got, [[1, 0], [2, 0, 3, 0]]);
});

test("drained fires after the audio goes idle following a flush", async () => {
  const server = await startServer((ws, msg) => {
    if (msg.flush) {
      send(ws, { audio: b64([1, 0]) });
      setTimeout(() => send(ws, { audio: b64([2, 0]) }), 20);
    }
  });
  const tts = await open(server, { drainIdleMs: 60 });
  const events: string[] = [];
  tts.on("audio", () => events.push("audio"));
  tts.on("drained", () => events.push("drained"));
  tts.write("hello there. ");
  tts.flush();
  await waitFor(() => events.includes("drained"));
  assert.deepEqual(events, ["audio", "audio", "drained"]);
});

test("an is_final marker ends the flush immediately", async () => {
  const server = await startServer((ws, msg) => {
    if (msg.flush) {
      send(ws, { audio: b64([1, 0]) });
      send(ws, { is_final: true });
    }
  });
  const tts = await open(server, { drainIdleMs: 10_000, firstAudioTimeoutMs: 10_000 });
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.write("hello there. ");
  tts.flush();
  await waitFor(() => drained === 1, 500, "explicit drained");
  await sleep(50);
  assert.equal(drained, 1);
});

test("is_final_audio_for_turn (observed live) ends the flush immediately", async () => {
  const server = await startServer((ws, msg) => {
    if (msg.flush) {
      send(ws, { audio: b64([1, 0]) });
      send(ws, { is_final_audio_for_turn: true });
    }
  });
  const tts = await open(server, { drainIdleMs: 10_000, firstAudioTimeoutMs: 10_000 });
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.write("hello there. ");
  tts.flush();
  await waitFor(() => drained === 1, 500, "explicit drained");
  await sleep(50);
  assert.equal(drained, 1);
});

test("a flush with no text drains without contacting the server", async () => {
  const server = await startServer();
  const tts = await open(server);
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.flush({ endOfTurn: true });
  await waitFor(() => drained === 1);
  assert.equal(server.received.length, 1); // init only
});

test("no audio after a flush still drains (firstAudioTimeoutMs)", async () => {
  const server = await startServer();
  const tts = await open(server, { firstAudioTimeoutMs: 60 });
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.write("x y. ");
  tts.flush();
  await waitFor(() => drained === 1, 1000);
});

// ─── One "drained" per flush(), in call order ───

test("two overlapping flushes with two markers give two drained, each after its own audio", async () => {
  const flushes: WebSocket[] = [];
  const server = await startServer((ws, msg) => {
    if (msg.flush) flushes.push(ws);
  });
  const tts = await open(server, { drainIdleMs: 10_000, firstAudioTimeoutMs: 10_000 });
  const events: string[] = [];
  tts.on("audio", () => events.push("audio"));
  tts.on("drained", () => events.push("drained"));
  tts.write("first one. ");
  tts.flush();
  tts.write("second one. ");
  tts.flush();
  await waitFor(() => flushes.length === 2);
  const ws = server.sockets[0];
  send(ws, { audio: b64([1, 0]) });
  send(ws, { is_final_audio_for_turn: true });
  send(ws, { audio: b64([2, 0]) });
  send(ws, { is_final_audio_for_turn: true });
  await waitFor(() => events.filter((e) => e === "drained").length === 2);
  assert.deepEqual(events, ["audio", "drained", "audio", "drained"]);
});

test("two overlapping flushes drain twice on the idle timeout", async () => {
  const server = await startServer((ws, msg) => {
    if (msg.flush) send(ws, { audio: b64([1, 0]) });
  });
  const tts = await open(server, { drainIdleMs: 60, firstAudioTimeoutMs: 60 });
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.write("first one. ");
  tts.flush();
  tts.write("second one. ");
  tts.flush();
  await waitFor(() => drained === 2, 1000, "two drained");
  await sleep(150);
  assert.equal(drained, 2);
});

test("an empty end-of-turn flush behind a busy flush drains right after the first marker", async () => {
  const server = await startServer();
  const tts = await open(server, { drainIdleMs: 10_000, firstAudioTimeoutMs: 10_000 });
  const events: string[] = [];
  tts.on("drained", () => events.push("drained"));
  tts.write("hello there. ");
  tts.flush();
  tts.flush({ endOfTurn: true }); // nothing new written: empty flush
  await sleep(30);
  assert.deepEqual(events, [], "empty flush must wait for the earlier flush");
  send(server.sockets[0], { audio: b64([1, 0]) });
  send(server.sockets[0], { is_final_audio_for_turn: true });
  await waitFor(() => events.length === 2);
  assert.deepEqual(events, ["drained", "drained"]);
});

test("an empty flush with nothing outstanding drains once on the next microtask", async () => {
  const server = await startServer();
  const tts = await open(server);
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.flush();
  assert.equal(drained, 0);
  await Promise.resolve();
  assert.equal(drained, 1);
  await sleep(30);
  assert.equal(drained, 1);
});

test("a reconnect with two flushes outstanding drains both", async () => {
  const server = await startServer();
  const tts = await open(server, { reconnectDelayMs: 20, firstAudioTimeoutMs: 10_000 });
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.write("first one. ");
  tts.flush();
  tts.write("second one. ");
  tts.flush();
  await waitFor(() => server.received.length === 5); // init, text, flush, text, flush
  server.sockets[0].close();
  await waitFor(() => drained === 2);
  await sleep(50);
  assert.equal(drained, 2);
});

test("a server error frame emits error and drains waiters, without reconnecting", async () => {
  const server = await startServer((ws, msg) => {
    if (msg.flush) send(ws, { error: "invalid voice" });
  });
  const tts = await open(server, { firstAudioTimeoutMs: 10_000 });
  const errors: Error[] = [];
  let drained = 0;
  tts.on("error", (e: Error) => errors.push(e));
  tts.on("drained", () => drained++);
  tts.write("hello there. ");
  tts.flush();
  await waitFor(() => errors.length === 1);
  assert.match(errors[0].message, /invalid voice/);
  await waitFor(() => drained === 1);
  await sleep(100);
  assert.equal(server.sockets.length, 1);
});

test("close() stops audio events and closes the socket", async () => {
  const server = await startServer();
  const tts = await open(server);
  const got: unknown[] = [];
  tts.on("audio", (pcm: Buffer) => got.push(pcm));
  tts.close();
  await waitFor(() => server.sockets[0].readyState === WebSocket.CLOSED);
  assert.deepEqual(got, []);
  assert.doesNotThrow(() => {
    tts.write("late text ");
    tts.flush();
    tts.close();
  });
});

// ─── keep-alive ───

test("sends keep_alive on the configured interval", async () => {
  const server = await startServer();
  await open(server, { keepAliveMs: 30 });
  await waitFor(() => server.received.filter((m) => m.keep_alive === true).length >= 2, 1000, "2 keep-alives");
});

// ─── reconnect once ───

test("reconnects once after an unexpected close and replays unflushed text", async () => {
  const server = await startServer();
  const tts = await open(server, { reconnectDelayMs: 20 });
  const errors: Error[] = [];
  tts.on("error", (e: Error) => errors.push(e));

  tts.write("unflushed words here ");
  await waitFor(() => server.received.length === 2);
  server.sockets[0].close();
  await waitFor(() => server.sockets.length === 2);
  await waitFor(() => server.received.some((m) => m.voices && server.received.indexOf(m) > 1));

  // Second session: init message first, then the replayed segment.
  const second = server.received.slice(2);
  assert.deepEqual(second[0], { voices: ["voice-1"] });
  await waitFor(() => server.received.length >= 4);
  assert.equal(server.received[3].inputs[0].text, "unflushed words here ");

  // Still usable.
  tts.write("more text. ");
  await waitFor(() => server.received.some((m) => m.inputs?.[0]?.text === "more text. "));
  assert.deepEqual(errors, []);
});

test("writes made while reconnecting are delivered after the new init message", async () => {
  const server = await startServer();
  const tts = await open(server, { reconnectDelayMs: 80 });
  server.sockets[0].close();
  await waitFor(() => (tts as any).reconnecting === true);
  tts.write("during gap ");
  await waitFor(() => server.sockets.length === 2);
  await waitFor(() => server.received.some((m) => m.inputs?.[0]?.text === "during gap "));
  const idxInit = server.received.findIndex((m, i) => i > 0 && m.voices);
  const idxText = server.received.findIndex((m) => m.inputs?.[0]?.text === "during gap ");
  assert.ok(idxInit > 0 && idxText > idxInit);
});

test("a second unexpected close emits error", async () => {
  const server = await startServer();
  const tts = await open(server, { reconnectDelayMs: 10 });
  const errors: Error[] = [];
  tts.on("error", (e: Error) => errors.push(e));
  server.sockets[0].close();
  await waitFor(() => server.sockets.length === 2);
  await waitFor(() => (tts as any).ws !== null && !(tts as any).reconnecting);
  server.sockets[1].close();
  await waitFor(() => errors.length === 1);
  await sleep(100);
  assert.equal(server.sockets.length, 2); // no third attempt
  assert.equal(errors.length, 1);
});

test("a failed reconnect handshake emits error", async () => {
  const server = await startServer();
  const tts = await open(server, { reconnectDelayMs: 10, connectTimeoutMs: 300 });
  const errors: Error[] = [];
  tts.on("error", (e: Error) => errors.push(e));
  await server.close(); // server gone: the socket drops and the reconnect cannot succeed
  await waitFor(() => errors.length === 1, 3000);
});

test("a flush in flight when the socket drops releases its waiter", async () => {
  const server = await startServer();
  const tts = await open(server, { reconnectDelayMs: 20, firstAudioTimeoutMs: 10_000 });
  let drained = 0;
  tts.on("drained", () => drained++);
  tts.write("hello there. ");
  tts.flush();
  await waitFor(() => server.received.length === 3);
  server.sockets[0].close();
  await waitFor(() => drained === 1);
});
