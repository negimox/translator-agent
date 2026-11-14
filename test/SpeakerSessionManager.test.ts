import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { SpeakerSessionManager } from "../src/engine/SpeakerSessionManager";
import { ConversationLog } from "../src/engine/ConversationLog";
import type { EngineContext, SpeechTranslationEngine } from "../src/engine/types";
import { flush } from "./helpers/fakes";

class FakeEngine extends EventEmitter {
  started = false;
  stopped = false;
  frames: Buffer[] = [];
  pending = false;
  failStart: Error | null = null;
  constructor(readonly ctx: EngineContext) {
    super();
  }
  async start() {
    if (this.failStart) throw this.failStart;
    this.started = true;
  }
  pushAudio(b: Buffer) {
    this.frames.push(b);
  }
  async stop() {
    this.stopped = true;
  }
  isHealthy() {
    return true;
  }
  hasPendingWork() {
    return this.pending;
  }
}

class FakeClock {
  t = 0;
  timers: { id: number; at: number; fn: () => void }[] = [];
  private next = 1;
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (h: unknown) => {
    this.timers = this.timers.filter((x) => x.id !== h);
  };
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter((x) => x.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = end;
  }
}

function setup(over: Partial<ConstructorParameters<typeof SpeakerSessionManager>[0]> = {}) {
  const engines: FakeEngine[] = [];
  const clock = new FakeClock();
  let configure: (e: FakeEngine) => void = () => {};
  const mgr = new SpeakerSessionManager({
    factory: (ctx) => {
      const e = new FakeEngine(ctx);
      configure(e);
      engines.push(e);
      return e as unknown as SpeechTranslationEngine;
    },
    targetLanguage: "en",
    conversation: new ConversationLog(),
    maxSessions: 2,
    idleCloseMs: 30000,
    failWindowMs: 30000,
    clock,
    ...over,
  });
  return { mgr, engines, clock, onCreate: (f: (e: FakeEngine) => void) => (configure = f) };
}

const frame = (n = 1) => Buffer.alloc(3200, n);

test("lazy start on first frame; buffered frames flush after start", async () => {
  const { mgr, engines } = setup();
  mgr.openSpeaker("a", "hi");
  assert.equal(engines.length, 0);
  mgr.pushAudio("a", frame(1));
  mgr.pushAudio("a", frame(2));
  assert.equal(engines.length, 1);
  assert.equal(engines[0].ctx.sourceLanguage, "hi");
  assert.equal(engines[0].ctx.targetLanguage, "en");
  assert.equal(engines[0].frames.length, 0); // still starting
  await flush();
  assert.equal(engines[0].frames.length, 2);
  mgr.pushAudio("a", frame(3));
  assert.equal(engines[0].frames.length, 3);
});

test("start buffer is capped at about 2 seconds", async () => {
  const { mgr, engines } = setup();
  mgr.openSpeaker("a", "hi");
  for (let i = 0; i < 40; i++) mgr.pushAudio("a", frame(i)); // 40 x 100ms
  await flush();
  assert.equal(engines[0].frames.length, 20);
  assert.equal(engines[0].frames[19][0], 39); // newest kept
});

test("unknown speaker is ignored", () => {
  const { mgr, engines } = setup();
  mgr.pushAudio("ghost", frame());
  assert.equal(engines.length, 0);
  assert.equal(mgr.getMetrics().unknownSpeakerFrames, 1);
});

test("events are re-emitted with namespaced segment ids", async () => {
  const { mgr, engines } = setup();
  const audio: any[] = [];
  const ends: any[] = [];
  const tr: any[] = [];
  mgr.on("audio", (e) => audio.push(e));
  mgr.on("segment-end", (e) => ends.push(e));
  mgr.on("transcript", (e) => tr.push(e));
  for (const id of ["a", "b"]) {
    mgr.openSpeaker(id, "hi");
    mgr.pushAudio(id, frame());
  }
  await flush();
  engines[0].emit("audio", { segmentId: "s1", pcm: Buffer.from([1]), sampleRate: 24000 });
  engines[1].emit("audio", { segmentId: "s1", pcm: Buffer.from([2]), sampleRate: 24000 });
  engines[0].emit("segment-end", { segmentId: "s1" });
  engines[0].emit("transcript", { segmentId: "s1", source: "x", target: "y" });
  assert.deepEqual(audio.map((a) => a.segmentId), ["a:s1", "b:s1"]);
  assert.equal(audio[0].speakerId, "a");
  assert.equal(audio[0].sampleRate, 24000);
  assert.deepEqual(ends, [{ speakerId: "a", segmentId: "a:s1" }]);
  assert.equal(tr[0].segmentId, "a:s1");
  assert.equal(tr[0].target, "y");
});

test("closeSpeaker stops the engine and forgets the speaker", async () => {
  const { mgr, engines } = setup();
  mgr.openSpeaker("a", "hi");
  mgr.pushAudio("a", frame());
  await flush();
  mgr.closeSpeaker("a");
  assert.equal(engines[0].stopped, true);
  mgr.pushAudio("a", frame());
  assert.equal(engines.length, 1);
});

test("language change recreates the engine; target language just stops it", async () => {
  const { mgr, engines } = setup();
  mgr.openSpeaker("a", "hi");
  mgr.pushAudio("a", frame());
  await flush();
  mgr.setSpeakerLanguage("a", "fr");
  assert.equal(engines[0].stopped, true);
  mgr.pushAudio("a", frame());
  assert.equal(engines.length, 2);
  assert.equal(engines[1].ctx.sourceLanguage, "fr");
  await flush();
  mgr.setSpeakerLanguage("a", "en");
  assert.equal(engines[1].stopped, true);
  mgr.pushAudio("a", frame());
  assert.equal(engines.length, 2);
  assert.equal(mgr.isHealthy(), true);
});

test("idle close after idleCloseMs; a new frame restarts", async () => {
  const { mgr, engines, clock } = setup();
  mgr.openSpeaker("a", "hi");
  mgr.pushAudio("a", frame());
  await flush();
  clock.advance(20000);
  mgr.pushAudio("a", frame()); // activity extends the deadline
  clock.advance(20000);
  assert.equal(engines[0].stopped, false);
  clock.advance(10001);
  assert.equal(engines[0].stopped, true);
  assert.equal(mgr.getMetrics().idleClosedTotal, 1);
  mgr.pushAudio("a", frame());
  assert.equal(engines.length, 2);
});

test("idle close waits while the engine has pending work, then stops once it clears", async () => {
  const { mgr, engines, clock } = setup({ idleGraceMs: 10000 });
  mgr.openSpeaker("a", "hi");
  mgr.pushAudio("a", frame());
  await flush();
  engines[0].pending = true;
  clock.advance(30001); // idle deadline passes, engine still busy
  assert.equal(engines[0].stopped, false);
  clock.advance(5000);
  assert.equal(engines[0].stopped, false);
  engines[0].pending = false;
  clock.advance(1000); // next recheck tick
  assert.equal(engines[0].stopped, true);
  assert.equal(mgr.getMetrics().idleClosedTotal, 1);
});

test("idle close stops anyway once the grace period is exhausted", async () => {
  const { mgr, engines, clock } = setup({ idleGraceMs: 10000 });
  mgr.openSpeaker("a", "hi");
  mgr.pushAudio("a", frame());
  await flush();
  engines[0].pending = true; // never clears
  clock.advance(30001);
  assert.equal(engines[0].stopped, false);
  clock.advance(9000);
  assert.equal(engines[0].stopped, false);
  clock.advance(2000);
  assert.equal(engines[0].stopped, true);
});

test("cap evicts the least recently active engine", async () => {
  const { mgr, engines, clock } = setup({ maxSessions: 2 });
  for (const id of ["a", "b", "c"]) mgr.openSpeaker(id, "hi");
  mgr.pushAudio("a", frame());
  clock.advance(10);
  mgr.pushAudio("b", frame());
  clock.advance(10);
  mgr.pushAudio("a", frame()); // a more recent than b
  clock.advance(10);
  mgr.pushAudio("c", frame());
  await flush();
  assert.equal(engines.length, 3);
  assert.equal(engines[1].stopped, true); // b evicted
  assert.equal(engines[0].stopped, false);
  assert.equal(mgr.getMetrics().evictedTotal, 1);
  assert.equal(mgr.getMetrics().activeEngines, 2);
});

test("failed engine is stopped and recreated on the next frame", async () => {
  const { mgr, engines } = setup();
  const failures: any[] = [];
  mgr.on("failed", (e) => failures.push(e));
  mgr.openSpeaker("a", "hi");
  mgr.pushAudio("a", frame());
  await flush();
  engines[0].emit("failed", new Error("boom"));
  assert.equal(engines[0].stopped, true);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].willRetry, true);
  assert.equal(engines.length, 1); // not recreated until audio arrives
  mgr.pushAudio("a", frame());
  assert.equal(engines.length, 2);
  // events from the dead engine are ignored
  const seen: any[] = [];
  mgr.on("audio", (e) => seen.push(e));
  engines[0].emit("audio", { segmentId: "x", pcm: Buffer.alloc(1), sampleRate: 1 });
  assert.equal(seen.length, 0);
});

test("3 consecutive failures block the speaker for failWindowMs and mark it failed", async () => {
  const { mgr, engines, clock, onCreate } = setup({ failWindowMs: 5000 });
  onCreate((e) => (e.failStart = new Error("no start")));
  const failures: any[] = [];
  mgr.on("failed", (e) => failures.push(e));
  assert.equal(mgr.isHealthy(), true); // nothing yet
  mgr.openSpeaker("a", "hi");
  assert.equal(mgr.isHealthy(), true);
  for (let i = 0; i < 3; i++) {
    mgr.pushAudio("a", frame());
    await flush();
  }
  assert.equal(engines.length, 3);
  assert.deepEqual(failures.map((f) => f.willRetry), [true, true, false]);
  mgr.pushAudio("a", frame()); // blocked
  assert.equal(engines.length, 3);
  assert.equal(mgr.isHealthy(), false);
  assert.equal(mgr.hasFailed(), true);
  clock.advance(5001);
  onCreate(() => {});
  mgr.pushAudio("a", frame()); // block expired -> retry
  assert.equal(engines.length, 4);
  await flush();
  assert.equal(mgr.isHealthy(), true);
});

test("unhealthy only if every speaker failed", async () => {
  const { mgr, engines, onCreate } = setup({ failWindowMs: 5000 });
  mgr.openSpeaker("a", "hi");
  mgr.openSpeaker("b", "fr");
  mgr.pushAudio("b", frame());
  await flush();
  onCreate((e) => (e.failStart = new Error("x")));
  for (let i = 0; i < 3; i++) {
    mgr.pushAudio("a", frame());
    await flush();
  }
  assert.equal(engines.length, 4);
  assert.equal(mgr.isHealthy(), true); // b is fine
});

test("a factory that throws counts as a failure", () => {
  const mgr = new SpeakerSessionManager({
    factory: () => {
      throw new Error("no key");
    },
    targetLanguage: "en",
    conversation: new ConversationLog(),
    maxSessions: 2,
    idleCloseMs: 1000,
    failWindowMs: 1000,
  });
  const failures: any[] = [];
  mgr.on("failed", (e) => failures.push(e));
  mgr.openSpeaker("a", "hi");
  mgr.pushAudio("a", frame());
  assert.equal(failures.length, 1);
  assert.equal(mgr.getMetrics().failedTotal, 1);
});

test("stopAll stops every engine and awaits them", async () => {
  const { mgr, engines } = setup();
  mgr.openSpeaker("a", "hi");
  mgr.openSpeaker("b", "fr");
  mgr.pushAudio("a", frame());
  mgr.pushAudio("b", frame());
  await flush();
  await mgr.stopAll();
  assert.ok(engines.every((e) => e.stopped));
  assert.equal(mgr.getMetrics().sessions, 0);
});

test("updateRateLimit forwards to the bucket and pokes the queue", () => {
  const calls: any[] = [];
  let poked = 0;
  const { mgr } = setup({
    tokenBucket: { updateConfig: (c: number, r: number) => calls.push([c, r]) } as any,
    tokenWaitQueue: { poke: () => poked++ } as any,
  });
  mgr.updateRateLimit(4, 2);
  assert.deepEqual(calls, [[4, 2]]);
  assert.equal(poked, 1);
});
