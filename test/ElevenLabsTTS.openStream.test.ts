import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { ElevenLabsTTS } from "../src/providers/elevenlabs/ElevenLabsTTS";
import { ELEVENLABS_MODELS } from "../src/providers/elevenlabs/config";

interface Captured {
  url: string;
  body: any;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function startHttp(
  handler: (req: Captured, res: http.ServerResponse, n: number) => void,
): Promise<{ baseUrl: string; calls: Captured[] }> {
  const calls: Captured[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const cap = { url: req.url!, body: JSON.parse(raw || "{}") };
      calls.push(cap);
      handler(cap, res, calls.length);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, calls };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("openStream buffers until flush, requests pcm_24000 and emits aligned PCM then drained", async () => {
  const { baseUrl, calls } = await startHttp((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    // 5 bytes then 3 bytes: the first chunk splits a sample.
    res.write(Buffer.from([1, 0, 2, 0, 3]));
    setTimeout(() => {
      res.end(Buffer.from([0, 4, 0]));
    }, 20);
  });
  const tts = new ElevenLabsTTS({ apiKey: "k", baseUrl });
  const stream = await tts.openStream({ language: "en", voiceId: "v1" });
  const chunks: Array<[number[], number]> = [];
  stream.on("audio", (pcm, sr) => chunks.push([[...pcm], sr]));
  const drained = new Promise<void>((r) => stream.on("drained", () => r()));

  stream.write("Hello ");
  stream.write("world.");
  await sleep(30);
  assert.equal(calls.length, 0); // nothing sent before flush
  stream.flush();
  await drained;

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/text-to-speech\/v1\/stream\?output_format=pcm_24000$/);
  assert.doesNotMatch(calls[0].url, /optimize_streaming_latency/);
  assert.equal(calls[0].body.text, "Hello world.");
  assert.equal("previous_text" in calls[0].body, false);
  assert.ok(chunks.every(([, sr]) => sr === 24000));
  const flat = chunks.flatMap(([b]) => b);
  assert.deepEqual(flat, [1, 0, 2, 0, 3, 0, 4, 0]);
  for (const [b] of chunks) assert.equal(b.length % 2, 0);
  stream.close();
});

test("later flushes carry previous_text (<=300 chars); endOfTurn resets it", async () => {
  const { baseUrl, calls } = await startHttp((_req, res) => {
    res.writeHead(200);
    res.end(Buffer.from([1, 0]));
  });
  const tts = new ElevenLabsTTS({ apiKey: "k", baseUrl });
  const stream = await tts.openStream({ language: "en", voiceId: "v1" });
  const flushAndWait = () =>
    new Promise<void>((r) => {
      stream.once("drained", () => r());
      stream.flush();
    });

  stream.write("First clause.");
  await flushAndWait();
  stream.write("Second clause.");
  await flushAndWait();
  stream.write("y".repeat(400));
  stream.flush({ endOfTurn: true });
  await new Promise<void>((r) => stream.once("drained", () => r()));
  stream.write("New turn.");
  await flushAndWait();

  assert.equal("previous_text" in calls[0].body, false);
  assert.equal(calls[1].body.previous_text, "First clause.");
  assert.equal(calls[2].body.previous_text, "First clause. Second clause.");
  assert.equal("previous_text" in calls[3].body, false); // reset by endOfTurn
  stream.close();
});

test("queued flushes run in order and drained fires once at the end", async () => {
  const { baseUrl, calls } = await startHttp((req, res) => {
    res.writeHead(200);
    setTimeout(() => res.end(Buffer.from([req.body.text.length, 0])), 10);
  });
  const tts = new ElevenLabsTTS({ apiKey: "k", baseUrl });
  const stream = await tts.openStream({ language: "en", voiceId: "v1" });
  const order: number[] = [];
  let drained = 0;
  stream.on("audio", (pcm) => order.push(pcm[0]));
  stream.on("drained", () => drained++);
  stream.write("aaa");
  stream.flush();
  stream.write("bb");
  stream.flush();
  await sleep(200);
  assert.deepEqual(order, [3, 2]);
  assert.equal(drained, 1);
  assert.equal(calls.length, 2);
  stream.close();
});

test("language_code is omitted for eleven_multilingual_v2 and sent for flash", async () => {
  const { baseUrl, calls } = await startHttp((_req, res) => {
    res.writeHead(200);
    res.end(Buffer.from([1, 0]));
  });
  const tts = new ElevenLabsTTS({ apiKey: "k", baseUrl });

  const v2 = await tts.openStream({ language: "ar", voiceId: "v1", model: ELEVENLABS_MODELS.ELEVEN_MULTILINGUAL_V2 });
  v2.write("مرحبا");
  await new Promise<void>((r) => {
    v2.once("drained", () => r());
    v2.flush();
  });
  const flash = await tts.openStream({ language: "en", voiceId: "v1", model: ELEVENLABS_MODELS.ELEVEN_FLASH_V2_5 });
  flash.write("Hi");
  await new Promise<void>((r) => {
    flash.once("drained", () => r());
    flash.flush();
  });

  assert.equal("language_code" in calls[0].body, false);
  assert.equal(calls[1].body.language_code, "en");
  v2.close();
  flash.close();
});

test("an HTTP error emits error and still drains", async () => {
  const { baseUrl } = await startHttp((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ detail: { status: "invalid_api_key" } }));
  });
  const tts = new ElevenLabsTTS({ apiKey: "k", baseUrl });
  const stream = await tts.openStream({ language: "en", voiceId: "v1" });
  const events: string[] = [];
  stream.on("error", (e) => events.push(`error:${(e as any).statusCode}`));
  stream.on("drained", () => events.push("drained"));
  stream.write("Hi");
  stream.flush();
  await sleep(100);
  assert.deepEqual(events, ["error:401", "drained"]);
  stream.close();
});

test("flush with nothing buffered drains immediately; close() prevents further events", async () => {
  const { baseUrl, calls } = await startHttp((_req, res) => {
    res.writeHead(200);
    res.end(Buffer.from([1, 0]));
  });
  const tts = new ElevenLabsTTS({ apiKey: "k", baseUrl });
  const stream = await tts.openStream({ language: "en", voiceId: "v1" });
  let drained = 0;
  stream.on("drained", () => drained++);
  stream.flush();
  await sleep(10);
  assert.equal(drained, 1);
  assert.equal(calls.length, 0);
  stream.close();
  stream.write("late");
  stream.flush();
  await sleep(30);
  assert.equal(calls.length, 0);
  assert.equal(drained, 1);
});
