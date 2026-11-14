import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { ElevenLabsLiveSTT } from "../src/providers/elevenlabs/ElevenLabsLiveSTT";
import { ProviderError } from "../src/providers/types";

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

interface TestServer {
  url: string;
  requests: IncomingMessage[];
  sockets: WebSocket[];
  /** Parsed JSON messages received from the client, across all connections. */
  received: any[];
  close(): Promise<void>;
}

const servers: TestServer[] = [];
const clients: ElevenLabsLiveSTT[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  for (const s of servers.splice(0)) await s.close();
});

async function startServer(
  opts: {
    verifyClient?: (
      info: { req: IncomingMessage },
      cb: (res: boolean, code?: number, message?: string) => void,
    ) => void;
    onConnection?: (ws: WebSocket, index: number) => void;
  } = {},
): Promise<TestServer> {
  const wss = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    ...(opts.verifyClient ? { verifyClient: opts.verifyClient as any } : {}),
  });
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
    ws.on("message", (raw) => server.received.push(JSON.parse(raw.toString())));
    opts.onConnection?.(ws, index);
  });
  servers.push(server);
  return server;
}

function makeSTT(server: TestServer, config: Record<string, unknown> = {}): ElevenLabsLiveSTT {
  const stt = new ElevenLabsLiveSTT({
    apiKey: "test-key",
    baseUrl: server.url,
    logger: quietLogger,
    reconnectDelayMs: 20,
    ...config,
  });
  clients.push(stt);
  return stt;
}

async function waitFor(cond: () => boolean, timeoutMs = 2000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function query(req: IncomingMessage): URLSearchParams {
  return new URL(req.url!, "http://x").searchParams;
}

function send(ws: WebSocket, msg: Record<string, unknown>): void {
  ws.send(JSON.stringify(msg));
}

// ─── Connection URL and auth ───

test("connects with scribe_v3_live params, header auth, and no language_code when none configured", async () => {
  const server = await startServer();
  const stt = makeSTT(server);
  await stt.connect();
  await waitFor(() => server.requests.length === 1, 2000, "server connection");

  const req = server.requests[0];
  assert.equal(req.headers["xi-api-key"], "test-key");
  assert.equal(new URL(req.url!, "http://x").pathname, "/v1/speech-to-text/realtime");
  const q = query(req);
  assert.equal(q.get("model_id"), "scribe_v3_live");
  assert.equal(q.get("audio_format"), "pcm_16000");
  assert.equal(q.get("commit_strategy"), "turn_prediction");
  assert.equal(q.get("multilang_mode"), "true");
  assert.equal(q.get("include_timestamps"), "true");
  assert.equal(q.get("include_language_detection"), "true");
  assert.equal(q.get("no_verbatim"), "true");
  assert.equal(q.has("language_code"), false);
  assert.equal(q.has("keyterms"), false);
  assert.equal(stt.isConnected(), true);
});

test("passes language_code and repeated keyterms when configured", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { languageCode: "hi", keyterms: ["Metoprolol", "Acme Clinic"] });
  await stt.connect();
  await waitFor(() => server.requests.length === 1);
  const q = query(server.requests[0]);
  assert.equal(q.get("language_code"), "hi");
  assert.deepEqual(q.getAll("keyterms"), ["Metoprolol", "Acme Clinic"]);
});

test("commitStrategy and multilangMode are configurable", async () => {
  const server = await startServer();
  const stt = makeSTT(server, {
    commitStrategy: "vad",
    multilangMode: false,
    vadSilenceThresholdSecs: 0.8,
  });
  await stt.connect();
  await waitFor(() => server.requests.length === 1);
  const q = query(server.requests[0]);
  assert.equal(q.get("commit_strategy"), "vad");
  assert.equal(q.has("multilang_mode"), false);
  assert.equal(q.get("vad_silence_threshold_secs"), "0.8");
});

test("a huge keyterm list is sent as keyterm_library in the first chunk only", async () => {
  const server = await startServer();
  const terms = Array.from({ length: 80 }, (_, i) => `term-${i}`);
  const stt = makeSTT(server, { keyterms: terms });
  await stt.connect();
  await waitFor(() => server.requests.length === 1);
  assert.equal(query(server.requests[0]).has("keyterms"), false);
  stt.sendAudio(Buffer.alloc(8));
  stt.sendAudio(Buffer.alloc(8));
  await waitFor(() => server.received.length === 2);
  assert.deepEqual(server.received[0].keyterm_library, terms);
  assert.equal("keyterm_library" in server.received[1], false);
});

// ─── sendAudio ───

test("sendAudio encodes a Buffer to base64 and passes a base64 string through", async () => {
  const server = await startServer();
  const stt = makeSTT(server);
  await stt.connect();
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0]);
  stt.sendAudio(pcm);
  stt.sendAudio("AQID");
  await waitFor(() => server.received.length === 2);
  assert.deepEqual(server.received[0], {
    message_type: "input_audio_chunk",
    audio_base_64: pcm.toString("base64"),
    commit: false,
    sample_rate: 16000,
  });
  assert.equal(server.received[1].audio_base_64, "AQID");
});

test("sendAudio before connect is a no-op", () => {
  const stt = new ElevenLabsLiveSTT({ apiKey: "k", logger: quietLogger });
  assert.doesNotThrow(() => stt.sendAudio(Buffer.alloc(4)));
});

// ─── Transcripts ───

test("partial transcripts carry language (declared language when the server has none yet)", async () => {
  const server = await startServer({
    onConnection: (ws) => {
      send(ws, { message_type: "partial_transcript", text: "hel", language_code: null });
      send(ws, { message_type: "partial_transcript", text: "hello", language_code: "eng" });
      send(ws, { message_type: "partial_transcript", text: "" });
    },
  });
  const stt = makeSTT(server, { languageCode: "en" });
  const events: unknown[] = [];
  stt.on("partial", (e) => events.push(e));
  await stt.connect();
  await waitFor(() => events.length === 2);
  assert.deepEqual(events, [
    { text: "hel", language: "en" },
    { text: "hello", language: "eng" },
  ]);
});

test("emits committed once, with language and times from the timestamped event", async () => {
  const server = await startServer({
    onConnection: (ws) => {
      send(ws, { message_type: "committed_transcript", text: "hello there" });
      send(ws, {
        message_type: "committed_transcript_with_timestamps",
        text: "hello there",
        language_code: "eng",
        words: [
          { text: "hello", start: 1.25, end: 1.6, type: "word" },
          { text: " ", start: 1.6, end: 1.62, type: "spacing" },
          { text: "there", start: 1.62, end: 2.0004, type: "word" },
        ],
      });
    },
  });
  const stt = makeSTT(server, { timestampedWaitMs: 100 });
  const events: unknown[] = [];
  stt.on("committed", (e) => events.push(e));
  await stt.connect();
  await waitFor(() => events.length === 1);
  assert.deepEqual(events, [{ text: "hello there", language: "eng", startMs: 1250, endMs: 2000 }]);
  await sleep(250); // the fallback timer must not produce a second emit
  assert.equal(events.length, 1);
});

test("plain-only transcript falls back after timestampedWaitMs with the declared language", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "committed_transcript", text: "hello" }),
  });
  const stt = makeSTT(server, { timestampedWaitMs: 120, languageCode: "en" });
  const events: unknown[] = [];
  stt.on("committed", (e) => events.push(e));
  await stt.connect();
  await sleep(50);
  assert.deepEqual(events, []);
  await waitFor(() => events.length === 1);
  assert.deepEqual(events, [{ text: "hello", language: "en" }]);
});

test("late timestamped event after the fallback emit is dropped", async () => {
  let server!: TestServer;
  server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "committed_transcript", text: "hello" }),
  });
  const stt = makeSTT(server, { timestampedWaitMs: 40 });
  const events: unknown[] = [];
  stt.on("committed", (e) => events.push(e));
  await stt.connect();
  await waitFor(() => events.length === 1);
  send(server.sockets[0], {
    message_type: "committed_transcript_with_timestamps",
    text: "hello",
    language_code: "eng",
  });
  await sleep(100);
  assert.deepEqual(events, [{ text: "hello", language: "" }]);
});

test("timestamped event with no pending plain entry is emitted directly, and its late plain twin is dropped", async () => {
  const server = await startServer({
    onConnection: (ws) => {
      send(ws, {
        message_type: "committed_transcript_with_timestamps",
        text: "hi  there",
        language_code: "eng",
      });
      send(ws, { message_type: "committed_transcript", text: "hi there " });
    },
  });
  const stt = makeSTT(server, { timestampedWaitMs: 50 });
  const events: unknown[] = [];
  stt.on("committed", (e) => events.push(e));
  await stt.connect();
  await waitFor(() => events.length === 1);
  await sleep(150);
  assert.deepEqual(events, [{ text: "hi  there", language: "eng" }]);
});

test("disconnect clears the pending fallback timer", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "committed_transcript", text: "hello" }),
  });
  const stt = makeSTT(server, { timestampedWaitMs: 60 });
  const events: unknown[] = [];
  stt.on("committed", (e) => events.push(e));
  await stt.connect();
  await waitFor(() => (stt as any).pendingCommits.length === 1);
  stt.disconnect();
  await sleep(150);
  assert.deepEqual(events, []);
});

test("insufficient_audio_activity is not an error", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "insufficient_audio_activity", error: "silence" }),
  });
  const stt = makeSTT(server);
  const errors: unknown[] = [];
  stt.on("error", (e) => errors.push(e));
  await stt.connect();
  await sleep(80);
  assert.deepEqual(errors, []);
});

// ─── Forced-commit backstop ───

const commitFrames = (server: TestServer) => server.received.filter((m) => m.commit === true);
const pcm = Buffer.alloc(3200, 1);

test("forced commit: an open partial and no audio for maxCommitIntervalMs sends one commit:true", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "partial_transcript", text: "hello" }),
  });
  const stt = makeSTT(server, { maxCommitIntervalMs: 40 });
  await stt.connect();
  await sleep(30); // partial arrives
  stt.sendAudio(pcm);
  await waitFor(() => commitFrames(server).length === 1, 1000, "forced commit");
  await sleep(100);
  assert.equal(commitFrames(server).length, 1);
  // The server never answered: nothing is counted as a forced commit.
  assert.deepEqual(stt.getCommitStats(), { commits: 0, forcedCommits: 0, droppedNoSpeech: 0, droppedLowConfidence: 0 });
});

test("forced commit: the commit that answers it is counted as forced", async () => {
  const server = await startServer({
    onConnection: (ws) => {
      send(ws, { message_type: "partial_transcript", text: "hello" });
      ws.on("message", (raw) => {
        if (JSON.parse(raw.toString()).commit === true) {
          send(ws, { message_type: "committed_transcript", text: "hello there" });
          send(ws, { message_type: "committed_transcript_with_timestamps", text: "hello there", language_code: "eng" });
        }
      });
    },
  });
  const stt = makeSTT(server, { maxCommitIntervalMs: 40, timestampedWaitMs: 20 });
  await stt.connect();
  await sleep(30);
  stt.sendAudio(pcm);
  await waitFor(() => stt.getCommitStats().commits === 1, 1000, "answered commit");
  assert.deepEqual(stt.getCommitStats(), { commits: 1, forcedCommits: 1, droppedNoSpeech: 0, droppedLowConfidence: 0 });
});

test("forced commit: no open partial means no commit frame", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { maxCommitIntervalMs: 30 });
  await stt.connect();
  stt.sendAudio(pcm);
  await sleep(120);
  assert.equal(commitFrames(server).length, 0);
});

test("forced commit: a committed transcript closes the partial, so nothing is forced", async () => {
  const server = await startServer({
    onConnection: (ws) => {
      send(ws, { message_type: "partial_transcript", text: "hello" });
      send(ws, { message_type: "committed_transcript", text: "hello" });
    },
  });
  const stt = makeSTT(server, { maxCommitIntervalMs: 30, timestampedWaitMs: 10 });
  await stt.connect();
  await sleep(40);
  stt.sendAudio(pcm);
  await sleep(120);
  assert.equal(commitFrames(server).length, 0);
});

test("forced commit: a chunk before the timer expires restarts it", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "partial_transcript", text: "hello" }),
  });
  const stt = makeSTT(server, { maxCommitIntervalMs: 80 });
  await stt.connect();
  await sleep(30);
  for (let i = 0; i < 4; i++) {
    stt.sendAudio(pcm);
    await sleep(40); // always inside the 80 ms window
  }
  assert.equal(commitFrames(server).length, 0);
  await waitFor(() => commitFrames(server).length === 1, 1000, "forced commit after last chunk");
});

test("forced commit: maxCommitIntervalMs 0 never sends", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "partial_transcript", text: "hello" }),
  });
  const stt = makeSTT(server, { maxCommitIntervalMs: 0 });
  await stt.connect();
  await sleep(30);
  stt.sendAudio(pcm);
  await sleep(150);
  assert.equal(commitFrames(server).length, 0);
});

// ─── Speech evidence (anti-hallucination) ───

/** 100 ms of a loud 440 Hz-ish tone (RMS about 0.18) and of near-silence (RMS about 0.002). */
const loud = (() => {
  const b = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) b.writeInt16LE(Math.round(8000 * Math.sin(i * 0.17)), i * 2);
  return b;
})();
const hush = (() => {
  const b = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) b.writeInt16LE(i % 2 ? 60 : -60, i * 2);
  return b;
})();
const evidence = { speechRmsThreshold: 0.015, minSpeechMs: 150 };

test("speech evidence: a partial that only follows quiet audio is never force-committed", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "partial_transcript", text: "Hello." }),
  });
  const stt = makeSTT(server, { maxCommitIntervalMs: 40, ...evidence });
  await stt.connect();
  await sleep(30);
  stt.sendAudio(hush);
  stt.sendAudio(hush);
  await sleep(150);
  assert.equal(commitFrames(server).length, 0);
});

test("speech evidence: a partial after loud audio is force-committed", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { maxCommitIntervalMs: 40, ...evidence });
  await stt.connect();
  stt.sendAudio(loud);
  stt.sendAudio(loud);
  send(server.sockets[0], { message_type: "partial_transcript", text: "Hello there." });
  await sleep(10);
  stt.sendAudio(loud); // restarts the commit timer after the partial is open
  await waitFor(() => commitFrames(server).length === 1, 1000, "forced commit");
});

test("speech evidence: a commit with no loud audio since the previous commit is dropped", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { timestampedWaitMs: 20, ...evidence });
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  const ws = server.sockets[0];

  stt.sendAudio(loud);
  stt.sendAudio(loud);
  await sleep(400); // turn prediction commits well after the speech ended
  send(ws, { message_type: "committed_transcript", text: "How are you feeling today?" });
  await waitFor(() => committed.length === 1, 1000, "real commit");

  await sleep(350); // past the evidence margin
  stt.sendAudio(hush); // the silent tail
  stt.sendAudio(hush);
  send(ws, { message_type: "committed_transcript", text: "Hello." });
  await sleep(150);
  assert.deepEqual(committed, ["How are you feeling today?"]);
  assert.deepEqual(stt.getCommitStats(), { commits: 1, forcedCommits: 0, droppedNoSpeech: 1, droppedLowConfidence: 0 });

  stt.sendAudio(loud);
  stt.sendAudio(loud);
  send(ws, { message_type: "committed_transcript", text: "I have a headache." });
  await waitFor(() => committed.length === 2, 1000, "next real commit");
});

test("speech evidence: speech sent just before the commit arrives is credited to the next commit", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { timestampedWaitMs: 20, ...evidence });
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  const ws = server.sockets[0];

  stt.sendAudio(loud);
  stt.sendAudio(loud);
  await sleep(50);
  // The speaker starts again right before the first commit lands.
  stt.sendAudio(loud);
  stt.sendAudio(loud);
  send(ws, { message_type: "committed_transcript", text: "First sentence." });
  await waitFor(() => committed.length === 1, 1000, "first commit");
  send(ws, { message_type: "committed_transcript", text: "Second sentence." });
  await waitFor(() => committed.length === 2, 1000, "second commit");
});

test("speech evidence: disabled by default", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { timestampedWaitMs: 20 });
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  stt.sendAudio(hush);
  send(server.sockets[0], { message_type: "committed_transcript", text: "Hello." });
  await waitFor(() => committed.length === 1, 1000, "commit");
});

// ─── Short-commit confidence floor ───

const word = (text: string, logprob: number | null) => ({ text, type: "word", start: 1, end: 1.4, logprob });
function sendCommit(ws: WebSocket, text: string, words: unknown[] | null) {
  send(ws, { message_type: "committed_transcript", text });
  send(ws, { message_type: "committed_transcript_with_timestamps", text, language_code: "hin", words });
}
const floor = { minShortLogprob: -1.8, timestampedWaitMs: 30 };

test("confidence floor: a short commit with a very low word logprob is dropped", async () => {
  const server = await startServer();
  const stt = makeSTT(server, floor);
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  sendCommit(server.sockets[0], "Hello.", [word("Hello.", -2.84)]);
  await sleep(150);
  assert.deepEqual(committed, []);
  assert.equal(stt.getCommitStats().droppedLowConfidence, 1);
});

test("confidence floor: a short commit with no word data is dropped", async () => {
  const server = await startServer();
  const stt = makeSTT(server, floor);
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  sendCommit(server.sockets[0], "Hello.", null);
  await sleep(150);
  assert.deepEqual(committed, []);
  assert.equal(stt.getCommitStats().droppedLowConfidence, 1);
});

test("confidence floor: short real speech (logprob about -1.3) passes", async () => {
  const server = await startServer();
  const stt = makeSTT(server, floor);
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  sendCommit(server.sockets[0], "खुली।", [word("खुली।", -1.36)]);
  await waitFor(() => committed.length === 1, 1000, "commit");
  assert.equal(stt.getCommitStats().droppedLowConfidence, 0);
});

test("confidence floor: a longer commit is never filtered, however low its logprob", async () => {
  const server = await startServer();
  const stt = makeSTT(server, floor);
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  sendCommit(server.sockets[0], "ला, ला, ला।", [word("ला,", -1.9), word("ला,", -2.1), word("ला।", -1.9)]);
  await waitFor(() => committed.length === 1, 1000, "commit");
});

test("confidence floor: a plain-only fallback commit has nothing to judge and passes", async () => {
  const server = await startServer();
  const stt = makeSTT(server, floor);
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  send(server.sockets[0], { message_type: "committed_transcript", text: "Hello." });
  await waitFor(() => committed.length === 1, 1000, "fallback commit");
});

test("confidence floor: off by default", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { timestampedWaitMs: 30 });
  const committed: string[] = [];
  stt.on("committed", (c) => committed.push(c.text));
  await stt.connect();
  sendCommit(server.sockets[0], "Hello.", [word("Hello.", -2.84)]);
  await waitFor(() => committed.length === 1, 1000, "commit");
});

// ─── Keep-alive ───

const SILENT_B64 = Buffer.alloc(3200).toString("base64");
const silentFrames = (server: TestServer) => server.received.filter((m) => m.audio_base_64 === SILENT_B64);

test("keep-alive: an idle connection gets a silent 100 ms block, not committing", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { keepAliveMs: 80 });
  await stt.connect();
  stt.sendAudio(pcm);
  await waitFor(() => silentFrames(server).length >= 2, 1500, "two keep-alive blocks");
  const f = silentFrames(server)[0];
  assert.equal(f.message_type, "input_audio_chunk");
  assert.equal(f.commit, false);
  assert.equal(f.sample_rate, 16000);
});

test("keep-alive: not sent while real audio keeps flowing", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { keepAliveMs: 100 });
  await stt.connect();
  for (let i = 0; i < 12; i++) {
    stt.sendAudio(pcm);
    await sleep(30);
  }
  assert.equal(silentFrames(server).length, 0);
});

test("keep-alive: nothing before the first real chunk (it must carry the first-chunk extras)", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { keepAliveMs: 60 });
  await stt.connect();
  await sleep(250);
  assert.equal(silentFrames(server).length, 0);
});

test("keep-alive: keepAliveMs 0 never sends, and disconnect stops it", async () => {
  const server = await startServer();
  const off = makeSTT(server, { keepAliveMs: 0 });
  await off.connect();
  off.sendAudio(pcm);
  await sleep(200);
  assert.equal(silentFrames(server).length, 0);

  const on = makeSTT(server, { keepAliveMs: 60 });
  await on.connect();
  on.sendAudio(pcm);
  await waitFor(() => silentFrames(server).length >= 1, 1000, "keep-alive");
  on.disconnect();
  const n = silentFrames(server).length;
  await sleep(250);
  assert.equal(silentFrames(server).length, n);
});

// ─── Errors ───

test("rate_limited emits a retryable ProviderError and the session stays up", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "rate_limited", error: "slow down" }),
  });
  const stt = makeSTT(server);
  const errors: ProviderError[] = [];
  stt.on("error", (e) => errors.push(e));
  await stt.connect();
  await waitFor(() => errors.length === 1);
  assert.ok(errors[0] instanceof ProviderError);
  assert.equal(errors[0].statusCode, 429);
  assert.equal(errors[0].retryable, true);
  assert.equal(stt.isConnected(), true);
});

test("auth_error is non-retryable: error then close, no reconnect", async () => {
  const server = await startServer({
    onConnection: (ws) => {
      send(ws, { message_type: "auth_error", error: "bad key" });
      setTimeout(() => ws.close(), 20);
    },
  });
  const stt = makeSTT(server);
  const errors: ProviderError[] = [];
  let closed = 0;
  stt.on("error", (e) => errors.push(e));
  stt.on("close", () => closed++);
  await stt.connect();
  await waitFor(() => closed === 1);
  assert.equal(errors[0].statusCode, 401);
  assert.equal(errors[0].retryable, false);
  await sleep(150);
  assert.equal(server.sockets.length, 1);
});

test("quota_exceeded maps to non-retryable 429", async () => {
  const server = await startServer({
    onConnection: (ws) => send(ws, { message_type: "quota_exceeded", error: "no credits" }),
  });
  const stt = makeSTT(server);
  const errors: ProviderError[] = [];
  stt.on("error", (e) => errors.push(e));
  await stt.connect();
  await waitFor(() => errors.length === 1);
  assert.equal(errors[0].statusCode, 429);
  assert.equal(errors[0].retryable, false);
});

test("a 401 handshake rejection rejects connect() without reconnecting", async () => {
  const server = await startServer({ verifyClient: (_i, cb) => cb(false, 401, "Unauthorized") });
  const stt = makeSTT(server);
  let attempts = 0;
  const origBuild = (stt as any).buildUrl.bind(stt);
  (stt as any).buildUrl = () => {
    attempts++;
    return origBuild();
  };
  await assert.rejects(stt.connect(), (e: any) => e instanceof ProviderError && e.statusCode === 401);
  await sleep(120);
  assert.equal(attempts, 1);
  assert.equal(stt.isConnected(), false);
});

// ─── Reconnect ───

test("reconnects after a server drop, emits reconnected, and sends previous_text only on the first chunk", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { timestampedWaitMs: 20 });
  let reconnected = 0;
  const committed: unknown[] = [];
  stt.on("reconnected", () => reconnected++);
  stt.on("committed", (e) => committed.push(e));
  await stt.connect();

  stt.sendAudio(Buffer.alloc(4));
  await waitFor(() => server.received.length === 1);
  assert.equal("previous_text" in server.received[0], false); // nothing committed yet
  send(server.sockets[0], {
    message_type: "committed_transcript_with_timestamps",
    text: "x".repeat(80),
    language_code: "eng",
  });
  await waitFor(() => committed.length === 1);

  server.sockets[0].close();
  await waitFor(() => reconnected === 1);
  assert.equal(stt.isConnected(), true);

  server.received.length = 0;
  stt.sendAudio(Buffer.alloc(4));
  stt.sendAudio(Buffer.alloc(4));
  await waitFor(() => server.received.length === 2);
  assert.equal(server.received[0].previous_text, "x".repeat(50));
  assert.equal("previous_text" in server.received[1], false);
});

test("retries after a failed reconnect handshake", async () => {
  let reject = false;
  const server = await startServer({
    verifyClient: (_i, cb) => (reject ? cb(false, 503, "down") : cb(true)),
  });
  const stt = makeSTT(server, { maxReconnectAttempts: 5 });
  let reconnected = 0;
  stt.on("reconnected", () => reconnected++);
  await stt.connect();
  reject = true;
  server.sockets[0].close();
  await sleep(100); // at least one failed attempt
  reject = false;
  await waitFor(() => reconnected === 1, 3000, "reconnected");
  assert.equal(stt.isConnected(), true);
});

test("initial connect failure schedules a retry", async () => {
  let reject = true;
  const server = await startServer({
    verifyClient: (_i, cb) => (reject ? cb(false, 503, "down") : cb(true)),
  });
  const stt = makeSTT(server, { maxReconnectAttempts: 5 });
  await assert.rejects(stt.connect());
  assert.equal(stt.isConnected(), false);
  reject = false;
  await waitFor(() => stt.isConnected(), 3000, "retry connect");
});

test("open-then-close loop gives up after maxReconnectAttempts", async () => {
  const server = await startServer({ onConnection: (ws) => setTimeout(() => ws.close(), 5) });
  const stt = makeSTT(server, { maxReconnectAttempts: 3, reconnectDelayMs: 10 });
  let closed = 0;
  stt.on("close", () => closed++);
  await stt.connect();
  await waitFor(() => closed === 1, 4000, "give up");
  await sleep(150);
  assert.equal(closed, 1);
  assert.equal(server.sockets.length, 1 + 3);
});

test("a session longer than stableSessionMs resets the attempt budget", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { maxReconnectAttempts: 2, reconnectDelayMs: 10, stableSessionMs: 40 });
  let closed = 0;
  let reconnected = 0;
  stt.on("close", () => closed++);
  stt.on("reconnected", () => reconnected++);
  await stt.connect();
  // Four stable sessions in a row would exhaust a budget of 2 if it never reset.
  for (let i = 0; i < 4; i++) {
    await sleep(70);
    server.sockets[server.sockets.length - 1].close();
    await waitFor(() => reconnected === i + 1, 2000, `reconnect ${i + 1}`);
  }
  assert.equal(closed, 0);
  assert.equal(stt.isConnected(), true);
});

test("connect after disconnect re-enables reconnect", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { reconnectDelayMs: 10 });
  await stt.connect();
  stt.disconnect();
  await stt.connect();
  let reconnected = 0;
  stt.on("reconnected", () => reconnected++);
  await waitFor(() => server.sockets.length === 2);
  server.sockets[1].close();
  await waitFor(() => reconnected === 1);
  assert.equal(stt.isConnected(), true);
});

test("disconnect() emits close and does not reconnect", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { reconnectDelayMs: 10 });
  let closed = 0;
  stt.on("close", () => closed++);
  await stt.connect();
  stt.disconnect();
  await waitFor(() => closed === 1);
  await sleep(100);
  assert.equal(server.sockets.length, 1);
  assert.equal(stt.isConnected(), false);
});

// ─── Review-hardened behaviours ported from the SDK-based class ───

test("a connect that finishes after disconnect() is closed, not leaked", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const server = await startServer({ verifyClient: (_i, cb) => void gate.then(() => cb(true)) });
  const stt = makeSTT(server);
  const pending = stt.connect();
  await sleep(30); // handshake is in flight
  stt.disconnect();
  release();
  await pending; // resolves quietly
  await sleep(80);
  assert.equal(stt.isConnected(), false);
  assert.equal(server.sockets.length === 0 || server.sockets.every((s) => s.readyState !== WebSocket.OPEN), true);
});

test("a stale CLOSE from an old socket does not tear down the new one", async () => {
  const server = await startServer();
  const stt = makeSTT(server, { reconnectDelayMs: 10 });
  let reconnected = 0;
  stt.on("reconnected", () => reconnected++);
  await stt.connect();
  const oldWs = (stt as any).ws as WebSocket;
  server.sockets[0].close();
  await waitFor(() => reconnected === 1);
  assert.equal(stt.isConnected(), true);
  oldWs.emit("close"); // late duplicate CLOSE from the dead socket
  await sleep(100);
  assert.equal(stt.isConnected(), true);
  assert.equal(server.sockets.length, 2);
});

test("disconnect() gives a later connect() a fresh reconnect budget", async () => {
  let reject = false;
  const server = await startServer({
    verifyClient: (_i, cb) => (reject ? cb(false, 503, "down") : cb(true)),
  });
  const stt = makeSTT(server, { maxReconnectAttempts: 2, reconnectDelayMs: 60 });
  let closes = 0;
  stt.on("close", () => closes++);
  await stt.connect();
  reject = true;
  server.sockets[0].close();
  await waitFor(() => closes === 1, 3000, "give up");
  stt.disconnect();
  reject = false;
  await stt.connect();
  const before = server.sockets.length;
  reject = true;
  server.sockets[server.sockets.length - 1].close();
  await sleep(30); // must still be retrying, not given up at once
  assert.equal(closes, 1);
  reject = false;
  await waitFor(() => server.sockets.length > before, 3000, "retry accepted");
});
