/**
 * Evaluates the exact worklet sources shipped in AudioContextManager inside a
 * fake AudioWorkletGlobalScope, so capture batching/gating and the playback
 * ring buffer are tested without a browser.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  AUDIO_WORKLET_CODE,
  PLAYBACK_WORKLET_CODE,
} from "../src/audio/AudioContextManager";

interface Posted {
  m: any;
  transfer?: unknown[];
}

class FakePort {
  posted: Posted[] = [];
  onmessage: ((e: { data: any }) => void) | null = null;
  postMessage(m: any, transfer?: unknown[]): void {
    this.posted.push({ m, transfer });
  }
  /** Simulates the main thread posting to the worklet. */
  deliver(data: any): void {
    this.onmessage?.({ data });
  }
}

function load(code: string, name: string, sampleRate: number) {
  const env = { time: 0 };
  const registry: Record<string, any> = {};
  class AudioWorkletProcessor {
    port = new FakePort();
  }
  const sandbox: any = {
    AudioWorkletProcessor,
    registerProcessor: (n: string, c: any) => (registry[n] = c),
    console: { log() {}, warn() {}, error() {} },
    sampleRate,
    Math,
    Int16Array,
    Float32Array,
    Object,
  };
  Object.defineProperty(sandbox, "currentTime", { get: () => env.time });
  vm.runInNewContext(code, sandbox);
  const Ctor = registry[name];
  assert.ok(Ctor, `${name} registered`);
  return {
    env,
    create: (processorOptions: any = {}) =>
      new Ctor({ processorOptions }) as any,
  };
}

// ---------------------------------------------------------------------------
// Capture worklet
// ---------------------------------------------------------------------------

const QUANTUM = 128;

/** Feeds `blocks` x 100 ms (1600 samples) of constant amplitude, in 128-sample quanta. */
function feed(proc: any, env: { time: number }, samples: number, amp: number) {
  let left = samples;
  while (left > 0) {
    const n = Math.min(QUANTUM, left);
    const frame = new Float32Array(n).fill(amp);
    proc.process([[frame]], [[new Float32Array(n)]], {});
    env.time += n / 16000;
    left -= n;
  }
}

const pcmPosts = (proc: any) =>
  proc.port.posted.filter((p: Posted) => p.m.type === "pcm");

test("per-speaker: a loud 100 ms block is posted as a transferable Int16 buffer", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "abc12345", rmsThreshold: 0.01 });
  feed(proc, env, 1600, 0.5);

  const posts = pcmPosts(proc);
  assert.equal(posts.length, 1);
  const buf: ArrayBuffer = posts[0].m.buffer;
  assert.equal(buf.byteLength, 3200);
  assert.ok(posts[0].transfer && posts[0].transfer.length === 1);
  assert.ok(posts[0].transfer![0] === buf, "buffer is passed as a transferable");
  const view = new Int16Array(buf);
  assert.equal(view[0], Math.trunc(0.5 * 32767));
  assert.equal(view[1599], Math.trunc(0.5 * 32767));
});

test("per-speaker: batching is independent of the 128-sample quantum", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a", rmsThreshold: 0.01 });
  feed(proc, env, 1664, 0.5); // 13 quanta = 1 block + 64 samples carried
  assert.equal(pcmPosts(proc).length, 1);
  feed(proc, env, 1536, 0.5); // completes the second block
  assert.equal(pcmPosts(proc).length, 2);
  for (const p of pcmPosts(proc)) assert.equal(p.m.buffer.byteLength, 3200);
});

test("per-speaker: silence sends nothing", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a", rmsThreshold: 0.01 });
  feed(proc, env, 1600 * 20, 0.0005);
  assert.equal(pcmPosts(proc).length, 0);
});

test("per-speaker: speech then 600 ms hangover (6 blocks) then nothing", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a", rmsThreshold: 0.01, hangoverMs: 600 });
  feed(proc, env, 1600, 0.3); // 1 voiced
  feed(proc, env, 1600 * 10, 0); // 10 silent
  assert.equal(pcmPosts(proc).length, 1 + 6);
  feed(proc, env, 1600 * 5, 0);
  assert.equal(pcmPosts(proc).length, 1 + 6);
});

test("per-speaker: default hangover is 2500 ms (25 blocks)", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a", rmsThreshold: 0.01 });
  feed(proc, env, 1600, 0.3); // 1 voiced
  feed(proc, env, 1600 * 40, 0); // 40 silent
  assert.equal(pcmPosts(proc).length, 1 + 25);
  feed(proc, env, 1600 * 5, 0);
  assert.equal(pcmPosts(proc).length, 1 + 25);
});

test("per-speaker: renewed speech resets the hangover", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a", rmsThreshold: 0.01, hangoverMs: 600 });
  feed(proc, env, 1600, 0.3);
  feed(proc, env, 1600 * 4, 0); // 4 of 6 hangover blocks
  feed(proc, env, 1600, 0.3); // voiced again
  feed(proc, env, 1600 * 10, 0);
  assert.equal(pcmPosts(proc).length, 1 + 4 + 1 + 6);
});

test("per-speaker: one block of pre-roll is sent when speech starts after silence", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a", rmsThreshold: 0.01 });
  feed(proc, env, 1600, 0.002); // quiet block (dropped, kept as pre-roll)
  feed(proc, env, 1600, 0.3); // speech starts
  const posts = pcmPosts(proc);
  assert.equal(posts.length, 2);
  assert.equal(new Int16Array(posts[0].m.buffer)[0], Math.trunc(0.002 * 32767));
  assert.equal(new Int16Array(posts[1].m.buffer)[0], Math.trunc(0.3 * 32767));
});

test("per-speaker: samples are clamped and NaN becomes 0", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a", rmsThreshold: 0.01 });
  const frame = new Float32Array(QUANTUM).fill(2);
  frame[1] = -2;
  frame[2] = NaN;
  proc.process([[frame]], [[new Float32Array(QUANTUM)]], {});
  feed(proc, env, 1600 - QUANTUM, 2);
  const view = new Int16Array(pcmPosts(proc)[0].m.buffer);
  assert.equal(view[0], 32767);
  assert.equal(view[1], -32768);
  assert.equal(view[2], 0);
});

test("per-speaker: heartbeat still posted, no audioData, no pass-through", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ speakerId: "a" });
  const out = new Float32Array(QUANTUM);
  proc.process([[new Float32Array(QUANTUM).fill(0.5)]], [[out]], {});
  env.time = 0.31;
  proc.process([[new Float32Array(QUANTUM)]], [[out]], {});
  const types = proc.port.posted.map((p: Posted) => p.m.type);
  assert.ok(types.includes("heartbeat"));
  assert.ok(!types.includes("audioData"));
  assert.equal(out[0], 0);
});

test("heartbeat worklet without input still beats (HeartbeatMonitor contract)", () => {
  const { env, create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ rmsThreshold: 0.015, vadSmoothingFrames: 3 });
  assert.equal(proc.process([[]], [[new Float32Array(QUANTUM)]], {}), true);
  assert.equal(proc.port.posted.length, 0);
  env.time = 0.3;
  proc.process([[]], [[new Float32Array(QUANTUM)]], {});
  assert.deepEqual(
    proc.port.posted.map((p: Posted) => p.m.type),
    ["heartbeat"],
  );
});

test("legacy mode (no speakerId) is unchanged: audioData per frame + pass-through", () => {
  const { create } = load(AUDIO_WORKLET_CODE, "translator-audio-processor", 16000);
  const proc = create({ rmsThreshold: 0.01 });
  const input = new Float32Array(QUANTUM).fill(0.25);
  const out = new Float32Array(QUANTUM);
  proc.process([[input]], [[out]], {});
  assert.equal(out[5], 0.25);
  const msg = proc.port.posted[0].m;
  assert.equal(msg.type, "audioData");
  assert.equal(msg.data.length, QUANTUM);
  assert.equal(msg.frameCount, 0);
  assert.equal(pcmPosts(proc).length, 0);
});

// ---------------------------------------------------------------------------
// Playback worklet
// ---------------------------------------------------------------------------

const SR = 48000;

function ramp(start: number, n: number): Float32Array {
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = (start + i) / 100000;
  return f;
}

function pull(proc: any, env: { time: number }, quanta = 1): Float32Array {
  const out = new Float32Array(QUANTUM * quanta);
  for (let q = 0; q < quanta; q++) {
    const ch = new Float32Array(QUANTUM);
    proc.process([], [[ch]], {});
    out.set(ch, q * QUANTUM);
    env.time += QUANTUM / SR;
  }
  return out;
}

function pb() {
  const { env, create } = load(PLAYBACK_WORKLET_CODE, "translator-playback-processor", SR);
  return { env, create };
}

test("playback: waits for the 120 ms jitter guard, then plays in order", () => {
  const { env, create } = pb();
  const proc = create();
  proc.port.deliver({ type: "pcm", buffer: ramp(1, 4000).buffer }); // ~83 ms < 120 ms
  assert.deepEqual(Array.from(pull(proc, env)), new Array(QUANTUM).fill(0));

  proc.port.deliver({ type: "pcm", buffer: ramp(4001, 4000).buffer }); // now 8000 >= 5760
  const out = pull(proc, env, 2);
  const expected = ramp(1, 2 * QUANTUM);
  assert.deepEqual(Array.from(out), Array.from(expected));
});

test("playback: a short tail still plays after the idle window", () => {
  const { env, create } = pb();
  const proc = create();
  proc.port.deliver({ type: "pcm", buffer: ramp(1, 1000).buffer }); // 21 ms
  assert.equal(pull(proc, env)[0], 0, "held back by the guard");
  env.time += 0.11; // > tailStartMs (100 ms)
  const out = pull(proc, env);
  assert.equal(out[0], ramp(1, 1)[0]);
});

test("playback: draining reports an underrun, outputs silence and re-arms the guard", () => {
  const { env, create } = pb();
  const proc = create();
  proc.port.deliver({ type: "pcm", buffer: ramp(1, 6000).buffer });
  pull(proc, env, 60); // 7680 > 6000 -> runs dry
  const underruns = proc.port.posted.filter((p: Posted) => p.m.type === "underrun");
  assert.equal(underruns.length, 1);
  assert.equal(underruns[0].m.underruns, 1);
  // Subsequent quanta are silence, and no further underruns are spammed.
  assert.deepEqual(Array.from(pull(proc, env)), new Array(QUANTUM).fill(0));
  assert.equal(
    proc.port.posted.filter((p: Posted) => p.m.type === "underrun").length,
    1,
  );
});

test("playback: partial last quantum is zero padded", () => {
  const { env, create } = pb();
  const proc = create({ jitterGuardMs: 0 });
  proc.port.deliver({ type: "pcm", buffer: ramp(1, 200).buffer });
  const out = pull(proc, env, 2);
  assert.equal(out[199], ramp(200, 1)[0]);
  assert.equal(out[200], 0);
  assert.equal(out[255], 0);
});

test("playback: flush drops queued audio", () => {
  const { env, create } = pb();
  const proc = create();
  proc.port.deliver({ type: "pcm", buffer: ramp(1, 8000).buffer });
  pull(proc, env);
  proc.port.deliver({ type: "flush" });
  assert.deepEqual(Array.from(pull(proc, env)), new Array(QUANTUM).fill(0));
  // New audio after a flush starts from its own beginning.
  proc.port.deliver({ type: "pcm", buffer: ramp(50000, 8000).buffer });
  assert.equal(pull(proc, env)[0], ramp(50000, 1)[0]);
});

test("playback: overflow drops the oldest samples and keeps the newest", () => {
  const { env, create } = pb();
  const proc = create({ capacityMs: 10, jitterGuardMs: 0 }); // 480 frames
  proc.port.deliver({ type: "pcm", buffer: ramp(0, 300).buffer });
  proc.port.deliver({ type: "pcm", buffer: ramp(300, 300).buffer }); // 600 > 480
  const out = pull(proc, env, 4); // 512 frames
  // Oldest 120 dropped: stream resumes at sample 120.
  assert.deepEqual(Array.from(out.subarray(0, 480)), Array.from(ramp(120, 480)));
  assert.equal(out[480], 0);
  proc.port.posted.length = 0;
  env.time += 0.3;
  pull(proc, env);
  const level = proc.port.posted.find((p: Posted) => p.m.type === "level");
  assert.equal(level!.m.droppedFrames, 120);
});

test("playback: ring wrap-around keeps the stream contiguous", () => {
  const { env, create } = pb();
  const proc = create({ capacityMs: 20, jitterGuardMs: 0 }); // 960 frames
  const got: number[] = [];
  let next = 1;
  for (let round = 0; round < 12; round++) {
    proc.port.deliver({ type: "pcm", buffer: ramp(next, 300).buffer });
    next += 300;
    got.push(...Array.from(pull(proc, env, 2)));
  }
  // 3600 samples went through a 960-frame ring (several wraps), nothing lost
  // or reordered: the first 12 x 256 outputs are samples 1..3072.
  assert.equal(got.length, 12 * 256);
  const expected = Array.from(ramp(1, 12 * 256));
  assert.deepEqual(got, expected);
});

test("playback: level report every 250 ms", () => {
  const { env, create } = pb();
  const proc = create();
  proc.port.deliver({ type: "pcm", buffer: ramp(1, SR).buffer }); // 1 s queued
  pull(proc, env);
  env.time = 0.3;
  pull(proc, env);
  const level = proc.port.posted.find((p: Posted) => p.m.type === "level")!;
  assert.ok(level.m.queuedMs > 900 && level.m.queuedMs <= 1000);
  assert.equal(level.m.playing, true);
});

test("playback: mono output is copied to extra channels", () => {
  const { env, create } = pb();
  const proc = create({ jitterGuardMs: 0 });
  proc.port.deliver({ type: "pcm", buffer: ramp(1, 256).buffer });
  const c0 = new Float32Array(QUANTUM);
  const c1 = new Float32Array(QUANTUM);
  proc.process([], [[c0, c1]], {});
  assert.deepEqual(Array.from(c1), Array.from(c0));
  assert.ok(c1[0] !== 0);
  env.time += 0.001;
});
