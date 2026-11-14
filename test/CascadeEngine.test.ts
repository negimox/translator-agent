import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { CascadeEngine, CascadeDeps } from "../src/engine/cascade/CascadeEngine";
import { ConversationLog } from "../src/engine/ConversationLog";
import { TokenBucket } from "../src/mizan/TokenBucket";
import { TokenWaitQueue } from "../src/mizan/TokenWaitQueue";
import { CircuitBreaker } from "../src/mizan/CircuitBreaker";
import { DEFAULT_PIPELINE_CONFIG } from "../src/mizan/TranslationPipeline";
import type { TranslationRequest } from "../src/providers/types";

class FakeSTT extends EventEmitter {
  readonly name = "fake";
  sent = 0;
  async connect() {}
  sendAudio() {
    this.sent++;
  }
  disconnect() {}
}

class FakeTTSStream extends EventEmitter {
  writes: string[] = [];
  flushes: Array<{ endOfTurn?: boolean }> = [];
  closed = false;
  write(t: string) {
    this.writes.push(t);
  }
  flush(o: { endOfTurn?: boolean } = {}) {
    this.flushes.push(o);
    const pcm = Buffer.alloc(4800);
    setImmediate(() => {
      this.emit("audio", pcm, 24000);
      this.emit("drained");
    });
  }
  close() {
    this.closed = true;
  }
}

function setup(overrides: Partial<CascadeDeps> = {}, translateImpl?: (r: TranslationRequest) => string) {
  const stt = new FakeSTT();
  const tts = new FakeTTSStream();
  const requests: TranslationRequest[] = [];
  const translation = {
    name: "fake-tr",
    supportedLanguagePairs: [],
    supportsLanguagePair: () => true,
    checkHealth: async () => ({ healthy: true }),
    translate: async (r: TranslationRequest) => {
      requests.push(r);
      return { text: translateImpl ? translateImpl(r) : `T(${r.text})` };
    },
  };
  const bucket = new TokenBucket({ capacity: 8, refillRate: 8 });
  const config: any = {
    translationProvider: "deepl-with-mizan-fallback",
    stablePartials: 3,
    minClauseWords: 6,
    minSegmentWords: 3,
    fragmentHoldMs: 700,
    maxPendingSegments: 4,
    contextTurns: 3,
    contextMaxAgeMs: 120000,
    logTranscripts: true,
    glossaryPath: "",
  };
  const conversation = new ConversationLog();
  const deps: CascadeDeps = {
    config,
    providerFactory: {} as any,
    tokenBucket: bucket,
    tokenWaitQueue: new TokenWaitQueue(bucket, { maxPending: 12, maxWaitMs: 1000 }),
    circuitBreaker: new CircuitBreaker({
      errorThreshold: DEFAULT_PIPELINE_CONFIG.circuitBreakerErrorThreshold,
      errorWindowMs: 60000,
      openTimeoutMs: 1000,
    }),
    createSTT: () => stt as any,
    openTTS: async () => tts as any,
    translation: translation as any,
    ...overrides,
  };
  const engine = new CascadeEngine(
    { speakerId: "spk1", sourceLanguage: "en", targetLanguage: "hi", conversation },
    deps,
  );
  return { engine, stt, tts, requests, conversation };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test("committed turn is translated, spoken, flushed with endOfTurn, and logged", async () => {
  const { engine, stt, tts, requests, conversation } = setup();
  const audio: string[] = [];
  const ended: string[] = [];
  engine.on("audio", (a) => audio.push(a.segmentId));
  engine.on("segment-end", (s) => ended.push(s.segmentId));
  await engine.start();

  stt.emit("committed", { text: "How are you feeling today?", language: "en" });
  await tick();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].targetLanguage, "hi");
  assert.equal(tts.writes.join(""), "T(How are you feeling today?)");
  assert.deepEqual(tts.flushes, [{ endOfTurn: true }]);
  assert.equal(audio.length, 1);
  assert.deepEqual(ended, audio);
  assert.equal(conversation.size, 1);
  await engine.stop();
});

test("context from the previous turn reaches the translator", async () => {
  const { engine, stt, requests } = setup();
  await engine.start();
  stt.emit("committed", { text: "Do you have any allergies?", language: "en" });
  await tick();
  stt.emit("committed", { text: "Yes, since yesterday evening.", language: "en" });
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].context?.history.length, 1);
  assert.equal(requests[1].context?.history[0].source, "Do you have any allergies?");
  await engine.stop();
});

test("segments of one speaker are processed strictly in order", async () => {
  const order: string[] = [];
  const { engine, stt } = setup({}, (r) => {
    order.push(r.text);
    return r.text;
  });
  await engine.start();
  stt.emit("committed", { text: "First sentence is right here.", language: "en" });
  stt.emit("committed", { text: "Second sentence follows right after.", language: "en" });
  await tick();
  await tick();
  assert.deepEqual(order, [
    "First sentence is right here.",
    "Second sentence follows right after.",
  ]);
  await engine.stop();
});

test("committed text already in the target language is skipped", async () => {
  const { engine, stt, requests } = setup();
  await engine.start();
  stt.emit("committed", { text: "नमस्ते आप कैसे हैं", language: "hin" });
  await tick();
  assert.equal(requests.length, 0);
  await engine.stop();
});

test("early clause then final: only the remainder is translated and the turn is closed once", async () => {
  const { engine, stt, tts, requests } = setup();
  await engine.start();
  const first = "I have had a bad headache for three days,";
  const full = first + " and it gets worse in the evening.";
  for (let i = 0; i < 4; i++) stt.emit("partial", { text: first + " and it", language: "en" });
  await tick();
  stt.emit("committed", { text: full, language: "en" });
  await tick();
  await tick();
  assert.equal(requests.length, 2);
  assert.ok(requests[0].text.startsWith("I have had"));
  assert.ok(!requests[1].text.includes("headache"));
  // early clause keeps the turn open; only the last flush ends it
  assert.deepEqual(tts.flushes.map((f) => f.endOfTurn), [false, true]);
  assert.equal(requests[1].context?.alreadySpoken?.length ? true : false, true);
  await engine.stop();
});

test("a failing translation does not stop later segments", async () => {
  let n = 0;
  const { engine, stt, tts } = setup();
  (engine as any).deps.translation.translate = async (r: TranslationRequest) => {
    if (n++ === 0) throw new Error("boom");
    return { text: "ok " + r.text };
  };
  await engine.start();
  stt.emit("committed", { text: "This first one will fail badly.", language: "en" });
  stt.emit("committed", { text: "This second one should work fine.", language: "en" });
  await tick();
  await tick();
  assert.equal(tts.flushes.length, 1);
  assert.ok(engine.isHealthy());
  await engine.stop();
});

test("three consecutive TTS errors emit failed", async () => {
  const { engine, tts } = setup();
  const failed: Error[] = [];
  engine.on("failed", (e) => failed.push(e));
  await engine.start();
  await (engine as any).ensureTTS();
  for (let i = 0; i < 3; i++) {
    (engine as any).tts = tts;
    tts.emit("error", new Error("tts down"));
  }
  assert.equal(failed.length, 1);
  assert.equal(engine.isHealthy(), false);
});

test("backpressure merges pending segments into one request", async () => {
  const { engine, stt, requests } = setup({}, (r) => r.text);
  (engine as any).deps.config.maxPendingSegments = 2;
  await engine.start();
  // slow the first translation so the rest queue up
  const orig = (engine as any).translation.translate;
  (engine as any).translation.translate = async (r: TranslationRequest) => {
    await new Promise((res) => setTimeout(res, 30));
    return orig(r);
  };
  for (let i = 0; i < 5; i++) {
    stt.emit("committed", { text: `Sentence number ${i} is quite long enough.`, language: "en" });
  }
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(requests.length < 5, `expected merged requests, got ${requests.length}`);
  await engine.stop();
});

/**
 * Fake that honours the ITTSStream invariant: every flush() yields exactly one
 * "drained", in call order. Flushes with text produce audio after `delayMs`;
 * empty flushes drain right after the earlier ones.
 */
class OrderedTTSStream extends EventEmitter {
  writes: string[] = [];
  flushes: Array<{ endOfTurn?: boolean }> = [];
  private hasText = false;
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly delayMs = 15) {
    super();
  }
  write(t: string) {
    this.writes.push(t);
    if (t) this.hasText = true;
  }
  flush(o: { endOfTurn?: boolean } = {}) {
    this.flushes.push(o);
    const withText = this.hasText;
    this.hasText = false;
    this.chain = this.chain.then(async () => {
      if (withText) {
        await new Promise((r) => setTimeout(r, this.delayMs));
        this.emit("audio", Buffer.alloc(4800), 24000);
      }
      this.emit("drained");
    });
  }
  close() {}
}

test("overlapping flushes: each segment's audio and segment-end carry its own id", async () => {
  const tts = new OrderedTTSStream(25);
  const { engine, stt } = setup({ openTTS: async () => tts as any });
  const audio: string[] = [];
  const ended: string[] = [];
  engine.on("audio", (a) => audio.push(a.segmentId));
  engine.on("segment-end", (s) => ended.push(s.segmentId));
  await engine.start();

  stt.emit("committed", { text: "First sentence is right here.", language: "en" });
  stt.emit("committed", { text: "Second sentence follows right after.", language: "en" });
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(tts.flushes.length, 2);
  assert.equal(ended.length, 2);
  assert.notEqual(ended[0], ended[1]);
  assert.deepEqual(audio, ended, "audio is attributed to the segment that produced it");
  assert.equal(engine.hasPendingWork(), false);
  await engine.stop();
});

test("an empty end-of-turn flush does not shift the next segment's bookkeeping", async () => {
  const tts = new OrderedTTSStream(10);
  // The remainder translates to nothing, which closes the turn with an empty flush.
  const { engine, stt } = setup({ openTTS: async () => tts as any }, (r) =>
    r.text.includes("headache") || r.text.includes("Another") ? `T(${r.text})` : "",
  );
  const audio: string[] = [];
  const ended: string[] = [];
  engine.on("audio", (a) => audio.push(a.segmentId));
  engine.on("segment-end", (s) => ended.push(s.segmentId));
  await engine.start();

  const first = "I have had a bad headache for three days,";
  for (let i = 0; i < 4; i++) stt.emit("partial", { text: first + " and it", language: "en" });
  await tick();
  stt.emit("committed", { text: first + " and it gets worse.", language: "en" });
  await new Promise((r) => setTimeout(r, 80));
  stt.emit("committed", { text: "Another sentence comes later.", language: "en" });
  await new Promise((r) => setTimeout(r, 120));

  // flush 1 (early clause), flush 2 (empty end-of-turn), flush 3 (next utterance)
  assert.equal(tts.flushes.length, 3);
  assert.equal(ended.length, 2, "the empty flush has no segment-end of its own");
  assert.deepEqual(audio, ended);
  assert.equal(engine.hasPendingWork(), false);
  await engine.stop();
});

test("hasPendingWork is true while a committed segment is queued or being spoken", async () => {
  const tts = new OrderedTTSStream(40);
  const { engine, stt } = setup({ openTTS: async () => tts as any });
  await engine.start();
  assert.equal(engine.hasPendingWork(), false);
  stt.emit("committed", { text: "First sentence is right here.", language: "en" });
  assert.equal(engine.hasPendingWork(), true); // queued / translating
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(engine.hasPendingWork(), true); // flushed, audio still pending
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(engine.hasPendingWork(), false);
  await engine.stop();
});
