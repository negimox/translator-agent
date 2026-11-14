import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import { LegacyEngine, createLegacySingleton } from "../src/engine/LegacyEngine";

class FakePipeline extends EventEmitter {
  submitted: string[] = [];
  started = 0;
  stopped = 0;
  healthy = true;
  onAudio: ((a: ArrayBuffer, id: string) => void) | null = null;
  setOnAudioReady(cb: (a: ArrayBuffer, id: string) => void) {
    this.onAudio = cb;
  }
  async start() {
    this.started++;
  }
  stop() {
    this.stopped++;
  }
  submitAudio(b64: string) {
    this.submitted.push(b64);
  }
  isHealthy() {
    return this.healthy;
  }
  hasFailed() {
    return !this.healthy;
  }
  updateRateLimit() {}
  getMetrics() {
    return {};
  }
}

test("pushAudio forwards base64 to the pipeline; start/stop/health delegate", async () => {
  const p = new FakePipeline();
  const e = new LegacyEngine(p as any);
  await e.start();
  e.pushAudio(Buffer.from([1, 2, 3]));
  assert.deepEqual(p.submitted, [Buffer.from([1, 2, 3]).toString("base64")]);
  assert.equal(p.started, 1);
  assert.equal(e.isHealthy(), true);
  p.healthy = false;
  assert.equal(e.isHealthy(), false);
  await e.stop();
  assert.equal(p.stopped, 1);
});

test("pipeline audio becomes an MP3 audio event with sampleRate 0", () => {
  const p = new FakePipeline();
  const e = new LegacyEngine(p as any);
  const got: any[] = [];
  e.on("audio", (a) => got.push(a));
  const mp3 = new Uint8Array([9, 8, 7]).buffer;
  p.onAudio!(mp3, "sent-1");
  assert.equal(got.length, 1);
  assert.equal(got[0].segmentId, "sent-1");
  assert.equal(got[0].sampleRate, 0);
  assert.deepEqual([...got[0].pcm], [9, 8, 7]);
});

test("stt_disconnected surfaces as failed", () => {
  const p = new FakePipeline();
  const e = new LegacyEngine(p as any);
  const errs: Error[] = [];
  e.on("failed", (err) => errs.push(err));
  p.emit("stt_disconnected");
  assert.equal(errs.length, 1);
});

test("createLegacySingleton returns one engine per pipeline", () => {
  const p = new FakePipeline();
  assert.equal(createLegacySingleton(p as any), createLegacySingleton(p as any));
});
