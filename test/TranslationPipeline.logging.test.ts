import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TranslationPipeline,
  SegmentTranslatedInfo,
  SegmentTranscriptInfo,
} from "../src/mizan/TranslationPipeline";
import type { SegmentTimeline } from "../src/engine/types";
import { makeFakeFactory, flush } from "./helpers/fakes";

function setup(extra: Record<string, unknown> = {}) {
  const { factory, stt } = makeFakeFactory({
    translate: async () => ({ text: "यह एक परीक्षण है", detectedSourceLanguage: "EN" }),
  });
  const p = new TranslationPipeline({
    providerFactory: factory,
    targetLanguage: "hi",
    ...extra,
  });
  const translated: SegmentTranslatedInfo[] = [];
  const timelines: SegmentTimeline[] = [];
  const handed: string[] = [];
  p.on("segment_translated", (e: SegmentTranslatedInfo) => translated.push(e));
  p.on("segment_timeline", (e: SegmentTimeline) => timelines.push(e));
  p.setOnAudioReady((_a, id) => handed.push(id));
  return { p, stt, translated, timelines, handed };
}

/** Captures console.log lines (the logger writes info there). */
async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

test("logs one translated line with source/target by default", async () => {
  const { p, stt, translated, handed } = setup();
  await p.start();
  const lines = await captureLogs(async () => {
    stt.emit("committed", { text: "This is a test", language: "eng" });
    await flush();
  });
  assert.equal(translated.length, 1);
  const t = translated[0];
  assert.match(t.segmentId, /^sent_/);
  assert.equal(t.source, "This is a test");
  assert.equal(t.target, "यह एक परीक्षण है");
  assert.equal(t.provider, "fake-translation");
  assert.equal(t.sourceLang, "EN");
  assert.deepEqual(handed, [t.segmentId]);

  const line = lines.find((l) => l.includes("Segment translated"));
  assert.ok(line, "info line logged");
  assert.ok(line!.includes("[INFO]"));
  assert.ok(line!.includes("This is a test"));
  assert.ok(line!.includes(t.segmentId));
  p.stop();
});

test("logTranscripts=false keeps ids/languages/provider but omits the text", async () => {
  const { p, stt, translated } = setup({ logTranscripts: false });
  await p.start();
  const lines = await captureLogs(async () => {
    stt.emit("committed", { text: "Patient has a headache", language: "eng" });
    await flush();
  });
  assert.equal(translated.length, 1);
  assert.equal("source" in translated[0], false);
  assert.equal("target" in translated[0], false);
  assert.equal(translated[0].provider, "fake-translation");
  const all = lines.join("\n");
  assert.ok(all.includes("Segment translated"));
  assert.ok(!all.includes("headache"), "source text must not leak into logs");
  assert.ok(!all.includes("परीक्षण"), "target text must not leak into logs");
  p.stop();
});

test("segment timeline is emitted and logged at playback hand-off, in order", async () => {
  const { p, stt, timelines, translated } = setup();
  await p.start();
  const lines = await captureLogs(async () => {
    stt.emit("committed", { text: "This is a test", language: "eng" });
    await flush();
  });
  assert.equal(timelines.length, 1);
  const tl = timelines[0];
  assert.equal(tl.segmentId, translated[0].segmentId);
  assert.equal(tl.speechStartMs, tl.sttCommitMs);
  assert.ok(tl.firstTargetTokenMs >= tl.sttCommitMs);
  assert.ok(tl.firstAudioByteMs >= tl.firstTargetTokenMs);
  assert.equal(tl.audioDurationMs, 0);
  assert.ok(lines.some((l) => l.includes("Segment timeline") && l.includes(tl.segmentId)));
  p.stop();
});

test("filtered and empty-translation sentences produce no log events", async () => {
  const { factory, stt } = makeFakeFactory({
    translate: async () => ({ text: "   ", detectedSourceLanguage: undefined }),
  });
  const p = new TranslationPipeline({ providerFactory: factory, targetLanguage: "hi" });
  const events: string[] = [];
  p.on("segment_translated", () => events.push("t"));
  p.on("segment_timeline", () => events.push("l"));
  p.on("segment_transcript", () => events.push("s"));
  await p.start();
  stt.emit("committed", { text: "yeah", language: "eng" });
  stt.emit("committed", { text: "This is a test", language: "eng" });
  await flush();
  assert.deepEqual(events, []);
  p.stop();
});

test("segment_transcript carries the text for the transcript even with logTranscripts=false", async () => {
  const { p, stt } = setup({ logTranscripts: false });
  const transcripts: SegmentTranscriptInfo[] = [];
  p.on("segment_transcript", (e: SegmentTranscriptInfo) => transcripts.push(e));
  await p.start();
  const before = Date.now();
  const lines = await captureLogs(async () => {
    stt.emit("committed", { text: "Patient has a headache", language: "eng" });
    stt.emit("committed", { text: "No language from STT" });
    await flush();
  });
  assert.equal(transcripts.length, 2);
  const [t, u] = transcripts;
  assert.match(t.segmentId, /^sent_/);
  assert.equal(t.source, "Patient has a headache");
  assert.equal(t.target, "यह एक परीक्षण है");
  assert.equal(t.sourceLanguage, "en", "STT's eng, normalised");
  assert.ok(t.sttCommitMs >= before);
  assert.equal(u.sourceLanguage, "en", "provider-detected EN when STT gives none");
  const all = lines.join("\n");
  assert.ok(!all.includes("headache"), "source text must not leak into logs");
  assert.ok(!all.includes("परीक्षण"), "target text must not leak into logs");
  p.stop();
});
