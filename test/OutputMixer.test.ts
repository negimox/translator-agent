import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LinearResampler,
  OutputMixer,
  OutputMixerClock,
  resampleTo48k,
} from "../src/audio/OutputMixer";

class FakeClock implements OutputMixerClock {
  t = 1_000;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  private nextId = 1;
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  /** Advances time, firing due timers in order. */
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter((x) => x.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x.id !== due.id);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = target;
  }
  pending(): number {
    return this.timers.length;
  }
}

/** 48 kHz buffer of `ms` milliseconds filled with a constant sample value. */
function pcm48(ms: number, value = 1000): Buffer {
  const n = Math.round((ms / 1000) * 48000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(value, i * 2);
  return b;
}
function pcm24(ms: number, value = 1000): Buffer {
  const n = Math.round((ms / 1000) * 24000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(value, i * 2);
  return b;
}
function samples(b: Buffer): number[] {
  const out: number[] = [];
  for (let i = 0; i < b.length; i += 2) out.push(b.readInt16LE(i));
  return out;
}

function setup(opts: Partial<ConstructorParameters<typeof OutputMixer>[0]> = {}) {
  const clock = new FakeClock();
  const sent: Buffer[] = [];
  const mixer = new OutputMixer({
    sink: (b) => sent.push(b),
    clock,
    leadMs: 0,
    ...opts,
  });
  return { clock, sent, mixer };
}

// ----- resampling -----------------------------------------------------------

test("24 kHz is upsampled to exactly twice the samples", () => {
  const input = pcm24(100); // 2400 samples
  const out = resampleTo48k(input, 24000);
  assert.equal(out.length, input.length * 2);
});

test("48 kHz passes through unchanged", () => {
  const input = pcm48(50);
  assert.equal(resampleTo48k(input, 48000), input);
});

test("linear x2 interpolates midpoints and keeps continuity across chunks", () => {
  const rs = new LinearResampler(24000, 48000);
  const a = Buffer.alloc(6);
  [0, 100, 200].forEach((v, i) => a.writeInt16LE(v, i * 2));
  const b = Buffer.alloc(4);
  [300, 400].forEach((v, i) => b.writeInt16LE(v, i * 2));
  const out = [...samples(rs.process(a)), ...samples(rs.process(b))];
  // The seed (first sample duplicated) delays the signal by one input sample;
  // the stream is exactly 2x long and seamless across the chunk boundary
  // (200 -> 250 -> 300 is a straight line through the boundary).
  assert.deepEqual(out, [0, 0, 0, 50, 100, 150, 200, 250, 300, 350]);
});

test("generic resampling keeps the overall length ratio (22.05 kHz)", () => {
  const rs = new LinearResampler(22050, 48000);
  const n = 22050; // 1 s
  const buf = Buffer.alloc(n * 2);
  let total = 0;
  for (let i = 0; i < n; i += 2205) {
    total += rs.process(buf.subarray(i * 2, (i + 2205) * 2)).length / 2;
  }
  assert.ok(Math.abs(total - 48000) <= 2, `got ${total}`);
});

test("resampler clamps instead of wrapping", () => {
  const rs = new LinearResampler(24000, 48000);
  const b = Buffer.alloc(4);
  b.writeInt16LE(32767, 0);
  b.writeInt16LE(-32768, 2);
  for (const v of samples(rs.process(b))) assert.ok(v >= -32768 && v <= 32767);
});

// ----- mixer ---------------------------------------------------------------

test("24 kHz audio reaches the sink at 48 kHz", () => {
  const { mixer, sent } = setup();
  mixer.push("s1", "spkA", pcm24(100), 24000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, pcm48(100).length);
});

test("chunks of the current segment are forwarded immediately", () => {
  const { mixer, sent } = setup();
  mixer.push("s1", "A", pcm48(100), 48000);
  mixer.push("s1", "A", pcm48(100), 48000);
  assert.equal(sent.length, 2);
});

test("one segment at a time: the second waits for end() and for playback time", () => {
  const { mixer, sent, clock } = setup();
  mixer.push("s1", "A", pcm48(1000), 48000);
  mixer.push("s2", "B", pcm48(500), 48000);
  assert.equal(sent.length, 1, "s2 must not start while s1 is current");

  // s1 not ended yet: even after its duration elapses s2 stays queued.
  clock.advance(1500);
  assert.equal(sent.length, 1);

  mixer.end("s1"); // audio already elapsed -> s2 starts now
  assert.equal(sent.length, 2);
  assert.equal(sent[1].length, pcm48(500).length);
});

test("end() before the audio has played keeps the next segment waiting", () => {
  const { mixer, sent, clock } = setup();
  mixer.push("s1", "A", pcm48(1000), 48000);
  mixer.end("s1");
  mixer.push("s2", "B", pcm48(300), 48000);
  mixer.end("s2");
  assert.equal(sent.length, 1);

  clock.advance(999);
  assert.equal(sent.length, 1);
  clock.advance(1);
  assert.equal(sent.length, 2, "starts exactly when s1's duration has elapsed");
});

test("leadMs starts the next segment before the previous one drains", () => {
  const { mixer, sent, clock } = setup({ leadMs: 200 });
  mixer.push("s1", "A", pcm48(1000), 48000);
  mixer.end("s1");
  mixer.push("s2", "B", pcm48(300), 48000);
  clock.advance(799);
  assert.equal(sent.length, 1);
  clock.advance(1);
  assert.equal(sent.length, 2);
});

test("segments play in order of first push, not of end()", () => {
  const { mixer, sent, clock } = setup();
  mixer.push("first", "A", pcm48(200, 111), 48000);
  clock.advance(10);
  mixer.push("second", "B", pcm48(200, 222), 48000);
  clock.advance(10);
  mixer.push("third", "C", pcm48(200, 333), 48000);
  // end in reverse order
  mixer.end("third");
  mixer.end("second");
  mixer.end("first");

  clock.advance(5000);
  const firstSamples = sent.map((b) => b.readInt16LE(0));
  assert.deepEqual(firstSamples, [111, 222, 333]);
});

test("a segment that starts later but is pushed earlier-while-idle still waits its turn", () => {
  const { mixer, sent, clock } = setup();
  mixer.push("a", "A", pcm48(100, 1), 48000);
  mixer.end("a");
  clock.advance(100);
  mixer.push("b", "B", pcm48(100, 2), 48000);
  // a already finished playing -> b starts immediately
  assert.equal(sent.length, 2);
});

test("backlog over the cap drops the oldest unstarted segment and logs it", () => {
  const drops: any[] = [];
  const { mixer, sent, clock } = setup({ maxBacklogMs: 1000 });
  mixer.on("drop", (d) => drops.push(d));

  mixer.push("head", "A", pcm48(500), 48000); // current
  mixer.push("q1", "B", pcm48(600), 48000); // queued 600
  clock.advance(1);
  mixer.push("q2", "C", pcm48(600), 48000); // queued 1200 > 1000 -> drop q1
  assert.equal(drops.length, 1);
  assert.equal(drops[0].segmentId, "q1");
  assert.equal(drops[0].speakerId, "B");
  assert.equal(drops[0].reason, "backlog");

  // Late audio / end for the dropped segment is ignored and does not resurrect it.
  mixer.push("q1", "B", pcm48(600), 48000);
  mixer.end("q1");
  assert.equal(mixer.getStats().queuedSegments, 1);

  mixer.end("head");
  mixer.end("q2");
  clock.advance(5000);
  const first = sent.map((b) => b.length);
  assert.deepEqual(first, [pcm48(500).length, pcm48(600).length]);
});

test("the newest segment is never dropped even if it alone exceeds the cap", () => {
  const drops: any[] = [];
  const { mixer } = setup({ maxBacklogMs: 500 });
  mixer.on("drop", (d) => drops.push(d));
  mixer.push("head", "A", pcm48(100), 48000);
  mixer.push("big", "B", pcm48(2000), 48000);
  assert.equal(drops.length, 0);
  assert.equal(mixer.getStats().queuedSegments, 1);
});

test("in-flight audio is capped by maxAheadMs and released as time passes", () => {
  const { mixer, sent, clock } = setup({ maxAheadMs: 1000 });
  for (let i = 0; i < 10; i++) mixer.push("long", "A", pcm48(500), 48000);
  // 500 ms chunks: sends while ahead <= 1000 -> chunks at ahead 0, 500, 1000 = 3
  assert.equal(sent.length, 3);
  clock.advance(500);
  assert.equal(sent.length, 4);
  clock.advance(5000);
  assert.equal(sent.length, 10);
});

test("a head segment that never ends is force-finished after the idle timeout", () => {
  const ends: any[] = [];
  const { mixer, sent, clock } = setup({ idleTimeoutMs: 2000 });
  mixer.on("segment-end", (e) => ends.push(e));
  mixer.push("stuck", "A", pcm48(100), 48000);
  mixer.push("next", "B", pcm48(100), 48000);
  mixer.end("next");
  assert.equal(sent.length, 1);
  clock.advance(1999);
  assert.equal(sent.length, 1);
  clock.advance(1);
  assert.equal(ends[0].segmentId, "stuck");
  assert.equal(ends[0].forced, true);
  assert.equal(sent.length, 2);
});

test("flush drops everything, calls onFlush and ignores late audio", () => {
  let flushed = 0;
  const { mixer, sent, clock } = setup({ onFlush: () => flushed++ });
  mixer.push("a", "A", pcm48(500), 48000);
  mixer.push("b", "B", pcm48(500), 48000);
  mixer.flush();
  assert.equal(flushed, 1);
  assert.equal(mixer.getStats().queuedSegments, 0);
  assert.equal(mixer.getStats().currentSegmentId, null);
  mixer.push("a", "A", pcm48(500), 48000); // late chunk of a flushed segment
  mixer.push("c", "C", pcm48(100), 48000); // new segment starts immediately
  assert.equal(sent.length, 2);
  assert.equal(sent[1].length, pcm48(100).length);
  clock.advance(10_000);
});

test("dispose clears timers and ignores further input", () => {
  const { mixer, sent, clock } = setup();
  mixer.push("a", "A", pcm48(500), 48000);
  mixer.end("a");
  mixer.push("b", "B", pcm48(500), 48000);
  assert.equal(clock.pending(), 1);
  mixer.dispose();
  assert.equal(clock.pending(), 0);
  mixer.push("c", "C", pcm48(500), 48000);
  clock.advance(10_000);
  assert.equal(sent.length, 1);
});

test("odd-length chunks keep their trailing byte for the next push", () => {
  const { mixer, sent } = setup();
  const full = pcm48(10);
  mixer.push("s", "A", full.subarray(0, 101), 48000);
  mixer.push("s", "A", full.subarray(101), 48000);
  const total = sent.reduce((n, b) => n + b.length, 0);
  assert.equal(total, full.length);
});

test("sink errors do not break the mixer", () => {
  const clock = new FakeClock();
  let calls = 0;
  const mixer = new OutputMixer({
    sink: () => {
      calls++;
      throw new Error("socket gone");
    },
    clock,
    leadMs: 0,
  });
  mixer.push("a", "A", pcm48(100), 48000);
  mixer.push("a", "A", pcm48(100), 48000);
  assert.equal(calls, 2);
});
