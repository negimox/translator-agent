import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
import { BotPageServer } from "../src/server/BotPageServer";
import {
  FRAME_HEADER_BYTES,
  FRAME_TYPE_CAPTURE,
  FRAME_TYPE_PLAYBACK,
  decodeFrame,
  encodeFrame,
  isValidSpeakerId,
  packId,
  unpackId,
} from "../src/server/mediaFrames";

function pcmOf(...samples: number[]): Buffer {
  const b = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => b.writeInt16LE(s, i * 2));
  return b;
}

async function startServer(): Promise<BotPageServer> {
  const server = new BotPageServer(0);
  await server.start();
  return server;
}

async function connect(server: BotPageServer): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${server.getPort()}/media`);
  ws.binaryType = "nodebuffer";
  await once(ws, "open");
  return ws;
}

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Frame helpers
// ---------------------------------------------------------------------------

test("frame encode/decode roundtrip", () => {
  const pcm = pcmOf(1, -2, 32767, -32768);
  const frame = encodeFrame(FRAME_TYPE_CAPTURE, "abcd1234", pcm);
  assert.equal(frame.length, FRAME_HEADER_BYTES + pcm.length);
  assert.equal(frame[0], FRAME_TYPE_CAPTURE);
  assert.equal(frame.subarray(1, 9).toString("ascii"), "abcd1234");

  const decoded = decodeFrame(frame)!;
  assert.equal(decoded.type, FRAME_TYPE_CAPTURE);
  assert.equal(decoded.id, "abcd1234");
  assert.deepEqual(decoded.pcm, pcm);
});

test("ids are padded and truncated to 8 bytes", () => {
  assert.equal(packId("ab").toString("ascii"), "ab      ");
  assert.equal(packId("0123456789").toString("ascii"), "01234567");
  assert.equal(unpackId(packId("ab")), "ab");
  assert.equal(unpackId(Buffer.from("ab\0\0\0\0\0\0")), "ab");
  assert.equal(unpackId(packId("")), "");
});

test("playback frames use an all-space id", () => {
  const frame = encodeFrame(FRAME_TYPE_PLAYBACK, "", pcmOf(5, 6));
  assert.equal(frame.subarray(1, 9).toString("ascii"), "        ");
  const decoded = decodeFrame(frame)!;
  assert.equal(decoded.type, FRAME_TYPE_PLAYBACK);
  assert.equal(decoded.id, "");
});

test("decodeFrame rejects short frames and unknown types", () => {
  assert.equal(decodeFrame(Buffer.alloc(4)), null);
  const bad = encodeFrame(FRAME_TYPE_CAPTURE, "a", pcmOf(1));
  bad[0] = 9;
  assert.equal(decodeFrame(bad), null);
});

test("odd trailing byte is dropped; decoded pcm is aligned for Int16Array", () => {
  const raw = Buffer.concat([
    encodeFrame(FRAME_TYPE_CAPTURE, "a", pcmOf(7, 8)),
    Buffer.from([0x55]),
  ]);
  const decoded = decodeFrame(raw)!;
  assert.equal(decoded.pcm.length, 4);
  const view = new Int16Array(
    decoded.pcm.buffer,
    decoded.pcm.byteOffset,
    decoded.pcm.length / 2,
  );
  assert.deepEqual(Array.from(view), [7, 8]);
});

test("isValidSpeakerId", () => {
  assert.equal(isValidSpeakerId("a1b2c3d4"), true);
  assert.equal(isValidSpeakerId(""), false);
  assert.equal(isValidSpeakerId("123456789"), false);
  assert.equal(isValidSpeakerId("a b"), false);
  assert.equal(isValidSpeakerId(5), false);
});

// ---------------------------------------------------------------------------
// MediaSocket over a real WebSocket
// ---------------------------------------------------------------------------

test("server binds to loopback only", async () => {
  const server = await startServer();
  try {
    const addr = (server as any).server.address();
    assert.equal(addr.address, "127.0.0.1");
  } finally {
    await server.stop();
  }
});

test("speaker-open, capture and speaker-close are emitted", async () => {
  const server = await startServer();
  const media = server.getMediaSocket();
  const events: any[] = [];
  media.on("media-connected", () => events.push(["connected"]));
  media.on("speaker-open", (id, lang) => events.push(["open", id, lang]));
  media.on("capture", (id, pcm) => events.push(["capture", id, pcm]));
  media.on("speaker-close", (id) => events.push(["close", id]));
  media.on("media-disconnected", () => events.push(["disconnected"]));

  const ws = await connect(server);
  try {
    ws.send(
      JSON.stringify({ type: "speaker-open", speakerId: "abc12345", language: "ar" }),
    );
    ws.send(encodeFrame(FRAME_TYPE_CAPTURE, "abc12345", pcmOf(1, 2, 3)));
    ws.send(JSON.stringify({ type: "speaker-close", speakerId: "abc12345" }));
    await tick();

    assert.deepEqual(events.slice(0, 2), [
      ["connected"],
      ["open", "abc12345", "ar"],
    ]);
    assert.equal(events[2][0], "capture");
    assert.equal(events[2][1], "abc12345");
    assert.deepEqual(events[2][2], pcmOf(1, 2, 3));
    assert.deepEqual(events[3], ["close", "abc12345"]);
    assert.equal(media.stats.captureFrames, 1);
  } finally {
    ws.close();
    await server.stop();
  }
});

test("capture from an unknown speaker is dropped", async () => {
  const server = await startServer();
  const media = server.getMediaSocket();
  let captures = 0;
  media.on("capture", () => captures++);
  const ws = await connect(server);
  try {
    ws.send(encodeFrame(FRAME_TYPE_CAPTURE, "ghost001", pcmOf(1, 2)));
    await tick();
    assert.equal(captures, 0);
    assert.equal(media.stats.droppedUnknownSpeaker, 1);

    // After an open the same speaker flows.
    ws.send(JSON.stringify({ type: "speaker-open", speakerId: "ghost001", language: "" }));
    ws.send(encodeFrame(FRAME_TYPE_CAPTURE, "ghost001", pcmOf(1, 2)));
    await tick();
    assert.equal(captures, 1);

    // After a close it is dropped again (no implicit re-open).
    ws.send(JSON.stringify({ type: "speaker-close", speakerId: "ghost001" }));
    ws.send(encodeFrame(FRAME_TYPE_CAPTURE, "ghost001", pcmOf(1, 2)));
    await tick();
    assert.equal(captures, 1);
    assert.equal(media.stats.droppedUnknownSpeaker, 2);
  } finally {
    ws.close();
    await server.stop();
  }
});

test("speaker-language updates open speakers and is ignored for unknown ones", async () => {
  const server = await startServer();
  const media = server.getMediaSocket();
  const langs: any[] = [];
  media.on("speaker-language", (id, lang) => langs.push([id, lang]));
  const ws = await connect(server);
  try {
    ws.send(JSON.stringify({ type: "speaker-language", speakerId: "nobody01", language: "hi" }));
    ws.send(JSON.stringify({ type: "speaker-open", speakerId: "a1", language: "ar" }));
    ws.send(JSON.stringify({ type: "speaker-language", speakerId: "a1", language: "ur" }));
    await tick();
    assert.deepEqual(langs, [["a1", "ur"]]);
    assert.equal(media.getOpenSpeakers().get("a1"), "ur");
  } finally {
    ws.close();
    await server.stop();
  }
});

test("malformed control messages and capture frames are ignored", async () => {
  const server = await startServer();
  const media = server.getMediaSocket();
  const seen: any[] = [];
  media.on("speaker-open", (id) => seen.push(id));
  const ws = await connect(server);
  try {
    ws.send("not json");
    ws.send(JSON.stringify({ type: "speaker-open", speakerId: "waytoolongid" }));
    ws.send(JSON.stringify({ type: "speaker-open" }));
    ws.send(Buffer.from([1, 2, 3]));
    await tick();
    assert.deepEqual(seen, []);
    assert.ok(media.stats.droppedMalformed >= 4);
    assert.equal(media.isConnected(), true);
  } finally {
    ws.close();
    await server.stop();
  }
});

test("client disconnect closes its speakers then emits media-disconnected", async () => {
  const server = await startServer();
  const media = server.getMediaSocket();
  const events: string[] = [];
  media.on("speaker-close", (id) => events.push("close:" + id));
  media.on("media-disconnected", () => events.push("disconnected"));
  const ws = await connect(server);
  try {
    ws.send(JSON.stringify({ type: "speaker-open", speakerId: "s1", language: "" }));
    ws.send(JSON.stringify({ type: "speaker-open", speakerId: "s2", language: "" }));
    await tick();
    ws.close();
    await tick(80);
    assert.deepEqual(events, ["close:s1", "close:s2", "disconnected"]);
    assert.equal(media.isConnected(), false);
  } finally {
    await server.stop();
  }
});

test("a new client replaces the old one", async () => {
  const server = await startServer();
  const media = server.getMediaSocket();
  const events: string[] = [];
  media.on("media-connected", () => events.push("connected"));
  media.on("media-disconnected", () => events.push("disconnected"));
  media.on("speaker-close", (id) => events.push("close:" + id));
  media.on("capture", (id) => events.push("capture:" + id));

  const first = await connect(server);
  first.send(JSON.stringify({ type: "speaker-open", speakerId: "old1", language: "" }));
  await tick();
  const firstClosed = once(first, "close");

  const second = await connect(server);
  try {
    await firstClosed; // old client was closed by the server
    await tick();
    assert.deepEqual(events, ["connected", "close:old1", "disconnected", "connected"]);

    // Old speaker state is gone: the new client must re-announce.
    second.send(encodeFrame(FRAME_TYPE_CAPTURE, "old1", pcmOf(1, 2)));
    await tick();
    assert.equal(events.includes("capture:old1"), false);
    second.send(JSON.stringify({ type: "speaker-open", speakerId: "old1", language: "" }));
    second.send(encodeFrame(FRAME_TYPE_CAPTURE, "old1", pcmOf(1, 2)));
    await tick();
    assert.equal(events[events.length - 1], "capture:old1");

    // The replaced client closing late must not disturb the new one.
    assert.equal(media.isConnected(), true);
  } finally {
    second.close();
    await server.stop();
  }
});

test("sendPlayback and sendControl reach the client", async () => {
  const server = await startServer();
  const media = server.getMediaSocket();
  const ws = await connect(server);
  try {
    await tick();
    const got: Array<{ data: Buffer; isBinary: boolean }> = [];
    ws.on("message", (data: Buffer, isBinary: boolean) => got.push({ data, isBinary }));

    media.sendPlayback(pcmOf(100, -100, 200));
    media.sendControl({ type: "flush" });
    await tick();

    assert.equal(got.length, 2);
    assert.equal(got[0].isBinary, true);
    const frame = decodeFrame(got[0].data)!;
    assert.equal(frame.type, FRAME_TYPE_PLAYBACK);
    assert.equal(frame.id, "");
    assert.deepEqual(frame.pcm, pcmOf(100, -100, 200));
    assert.equal(got[1].isBinary, false);
    assert.deepEqual(JSON.parse(got[1].data.toString()), { type: "flush" });
  } finally {
    ws.close();
    await server.stop();
  }
});

test("sendPlayback without a client is a counted no-op", async () => {
  const server = await startServer();
  try {
    const media = server.getMediaSocket();
    media.sendPlayback(pcmOf(1, 2));
    media.sendControl({ type: "flush" });
    assert.equal(media.stats.playbackDroppedNoClient, 1);
  } finally {
    await server.stop();
  }
});

test("only /media accepts websocket upgrades", async () => {
  const server = await startServer();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${server.getPort()}/other`);
    const err = await new Promise<Error>((resolve) => ws.on("error", resolve));
    assert.ok(err);
  } finally {
    await server.stop();
  }
});
