import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { MediaAudioBridge } from "../src/audio/MediaAudioBridge";
import type { MediaSocket } from "../src/server/BotPageServer";

class FakeMedia extends EventEmitter {
  sendPlayback(): void {}
  sendControl(): void {}
  isConnected(): boolean {
    return true;
  }
}

function make() {
  const media = new FakeMedia();
  const bridge = new MediaAudioBridge(media as unknown as MediaSocket);
  return { media, bridge };
}

test("emits audio_chunk with speaker and pcm after start", async () => {
  const { media, bridge } = make();
  const chunks: any[] = [];
  bridge.on("audio_chunk", (c) => chunks.push(c));

  media.emit("capture", "early", Buffer.alloc(4)); // before start: ignored
  await bridge.start();
  const pcm = Buffer.from([1, 0, 2, 0]);
  media.emit("capture", "spk1", pcm);
  media.emit("capture", "spk2", pcm);

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].speakerId, "spk1");
  assert.equal(chunks[0].pcm16, pcm);
  assert.equal(chunks[1].speakerId, "spk2");
  assert.deepEqual(bridge.getStats(), { chunksReceived: 2, bytesReceived: 8 });
});

test("re-emits speaker lifecycle events", async () => {
  const { media, bridge } = make();
  const seen: any[] = [];
  bridge.on("speaker_open", (e) => seen.push(["open", e]));
  bridge.on("speaker_language", (e) => seen.push(["lang", e]));
  bridge.on("speaker_close", (e) => seen.push(["close", e]));
  await bridge.start();

  media.emit("speaker-open", "a", "ar");
  media.emit("speaker-language", "a", "hi");
  media.emit("speaker-close", "a");

  assert.deepEqual(seen, [
    ["open", { speakerId: "a", language: "ar" }],
    ["lang", { speakerId: "a", language: "hi" }],
    ["close", { speakerId: "a" }],
  ]);
});

test("stop detaches from the media socket and is idempotent", async () => {
  const { media, bridge } = make();
  let n = 0;
  bridge.on("audio_chunk", () => n++);
  await bridge.start();
  await bridge.start(); // second start must not double-subscribe
  media.emit("capture", "a", Buffer.alloc(2));
  assert.equal(n, 1);

  await bridge.stop();
  await bridge.stop();
  media.emit("capture", "a", Buffer.alloc(2));
  assert.equal(n, 1);
  assert.equal(media.listenerCount("capture"), 0);
  assert.equal(bridge.isRunning(), false);

  await bridge.start(); // restartable (heartbeat recovery path)
  media.emit("capture", "a", Buffer.alloc(2));
  assert.equal(n, 2);
});
