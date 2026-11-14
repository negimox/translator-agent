import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUDIO_WORKLET_CODE,
  AudioManager,
  PLAYBACK_WORKLET_CODE,
} from "../src/audio/AudioContextManager";

const config: any = {
  workletHeartbeatIntervalMs: 300,
  vadRmsThreshold: 0.02,
  vadSmoothingFrames: 3,
  captureHangoverMs: 1800,
  botPagePort: 4321,
  audioContextResumeRetries: 1,
  audioContextResumeBackoffMs: 1,
};

/** Fake puppeteer page: records evaluate() calls and answers by call shape. */
function fakePage(answers: { state?: any; playback?: any } = {}) {
  const calls: Array<{ fn: Function; args: unknown[] }> = [];
  const page: any = {
    async evaluate(fn: Function, ...args: unknown[]) {
      calls.push({ fn, args });
      const src = fn.toString();
      if (src.includes("workletCode")) {
        return { outputContext: true, outputError: null, mediaConnected: true };
      }
      if (src.includes("outputContextState")) {
        return (
          answers.state ?? {
            contextState: "running",
            outputContextState: "running",
            captureActive: true,
            outputActive: true,
            mediaConnected: true,
          }
        );
      }
      if (src.includes("getPlaybackHealth")) {
        return answers.playback ?? { queueLength: 0, queuedMs: 0, isPlaying: false };
      }
      return "running"; // context state probes in verifyAudioContext
    },
  };
  return { page, calls };
}

test("initialize passes both worklet sources, port from config.botPagePort and the capture mode", async () => {
  const { page, calls } = fakePage();
  const manager = new AudioManager(config, page, { perSpeakerCapture: true });
  assert.equal(manager.isPerSpeakerCapture(), true);
  await manager.initialize();

  const init = calls.find((c) => c.args[0] === AUDIO_WORKLET_CODE)!;
  assert.ok(init, "initialize evaluate was called");
  assert.equal(init.args[1], PLAYBACK_WORKLET_CODE);
  assert.equal(init.args[2], 300);
  assert.deepEqual(init.args[3], {
    rmsThreshold: 0.02,
    vadSmoothingFrames: 3,
    hangoverMs: 1800,
  });
  const opts = init.args[4] as any;
  assert.equal(opts.perSpeakerCapture, true);
  assert.equal(opts.mediaPort, 4321);
});

test("legacy construction (config, page) keeps perSpeakerCapture off", async () => {
  const { page, calls } = fakePage();
  const manager = new AudioManager(config, page);
  assert.equal(manager.isPerSpeakerCapture(), false);
  await manager.initialize();
  const init = calls.find((c) => c.args[0] === AUDIO_WORKLET_CODE)!;
  assert.equal((init.args[4] as any).perSpeakerCapture, false);
});

test("getHealth reports the output context when it is not running", async () => {
  const { page } = fakePage({
    state: {
      contextState: "running",
      outputContextState: "suspended",
      captureActive: true,
      outputActive: true,
      mediaConnected: true,
    },
  });
  const manager = new AudioManager(config, page);
  await manager.initialize();
  const health = await manager.getHealth();
  assert.equal(health.contextState, "suspended");
  assert.equal(health.outputContextState, "suspended");
  assert.equal(health.mediaConnected, true);
});

test("getHealth is healthy when both contexts run, and keeps queueLength populated", async () => {
  const { page } = fakePage({
    playback: { queueLength: 1, queuedMs: 640, isPlaying: true },
  });
  const manager = new AudioManager(config, page);
  await manager.initialize();
  const health = await manager.getHealth();
  assert.equal(health.contextState, "running");
  assert.equal(health.playback.queuedMs, 640);
  assert.equal(health.playback.queueLength, 1);
  assert.equal(health.playback.isPlaying, true);
});

test("before initialize the health snapshot is closed with queueLength 0", async () => {
  const { page } = fakePage();
  const manager = new AudioManager(config, page);
  const health = await manager.getHealth();
  assert.equal(health.contextState, "closed");
  assert.equal(health.playback.queueLength, 0);
  assert.equal(health.playback.queuedMs, 0);
});
