import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  TranscriptCollector,
  buildTranscript,
  buildUtterances,
  renderTranscriptText,
  fileTimestamp,
  safeFileStem,
  StoredSegment,
} from "../src/orchestrator/TranscriptCollector";
import type { AgentTranscriptEvent } from "../src/orchestrator/types";

const T0 = Date.UTC(2026, 10, 28, 6, 32, 11);
const ROOM = "1764310000000-clinic";

function seg(over: Partial<StoredSegment>): StoredSegment {
  return {
    agentId: `${ROOM}:en`,
    targetLanguage: "en",
    speakerId: "aaaa1111",
    speakerName: "Dr. Rao",
    sourceLanguage: "hi",
    source: "नमस्ते",
    target: "Hello",
    speechStartMs: T0 + 1000,
    sttCommitMs: T0 + 3000,
    receivedAt: T0 + 3500,
    ...over,
  };
}

test("one speech heard by two agents becomes one utterance with both translations", () => {
  const u = buildUtterances(
    [
      seg({ targetLanguage: "en", target: "Hello doctor" }),
      seg({ agentId: `${ROOM}:ar`, targetLanguage: "ar", target: "مرحبا دكتور", speechStartMs: T0 + 1200, sttCommitMs: T0 + 3400 }),
      seg({ speakerId: "bbbb2222", speakerName: "Patient", sourceLanguage: "en", source: "I have a fever", targetLanguage: "hi", target: "मुझे बुखार है", speechStartMs: T0 + 6000, sttCommitMs: T0 + 8000 }),
    ],
    T0,
  );
  assert.equal(u.length, 2);
  assert.deepEqual(u[0].translations, { en: "Hello doctor", ar: "مرحبا دكتور" });
  assert.equal(u[0].start, 1);
  assert.equal(u[0].speaker, "Dr. Rao");
  assert.equal(u[1].language, "en");
});

test("consecutive sentences of the same speaker stay separate", () => {
  const u = buildUtterances(
    [
      seg({ source: "one", target: "one-en", speechStartMs: T0, sttCommitMs: T0 + 2000 }),
      seg({ source: "two", target: "two-en", speechStartMs: T0 + 5000, sttCommitMs: T0 + 7000 }),
    ],
    T0,
  );
  assert.deepEqual(u.map((x) => x.text), ["one", "two"]);
});

test("file names are safe and use Jibri's timestamp style", () => {
  assert.equal(fileTimestamp(T0), "2026-11-28-06-32-11");
  assert.equal(safeFileStem("../etc/passwd"), "_etc_passwd");
  assert.equal(safeFileStem(ROOM), ROOM);
});

class FakeRooms extends EventEmitter {
  findByEndpointId(_room: string, id: string) {
    return id === "aaaa1111" ? { displayName: "Dr. Rao", spokenLanguage: "hi" } : undefined;
  }
}

function event(over: Partial<AgentTranscriptEvent> = {}): AgentTranscriptEvent {
  return {
    agentId: `${ROOM}:en`,
    roomName: ROOM,
    targetLanguage: "en",
    speakerId: "aaaa1111",
    segmentId: "aaaa1111:s1",
    sourceLanguage: null,
    source: "नमस्ते",
    target: "Hello",
    speechStartMs: T0 + 1000,
    sttCommitMs: T0 + 2000,
    sentAt: T0 + 2100,
    ...over,
  };
}

test("recorded mode writes JSON + text only for the recorded span", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcripts-"));
  const rooms = new FakeRooms();
  const agents = new EventEmitter();
  const c = new TranscriptCollector(
    { mode: "recorded", dir, retentionDays: 14, finalizeGraceMs: 10 },
    rooms as any,
    agents as any,
  );
  c.start();
  agents.emit("agent-transcript", event({ source: "before recording" })); // ignored
  rooms.emit("recorder-joined", { roomName: ROOM, occupantJid: "r@hidden.meet.jitsi/x", joinedAt: T0 });
  agents.emit("agent-transcript", event());
  agents.emit("agent-transcript", event({ agentId: `${ROOM}:ar`, targetLanguage: "ar", target: "مرحبا" }));
  rooms.emit("recorder-left", { roomName: ROOM, occupantJid: "r@hidden.meet.jitsi/x", leftAt: Date.now() });
  await new Promise((r) => setTimeout(r, 60));

  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") || f.endsWith(".txt"));
  assert.deepEqual(files.sort(), [
    `${ROOM}_2026-11-28-06-32-11.transcript.json`,
    `${ROOM}_2026-11-28-06-32-11.transcript.txt`,
  ]);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8"));
  assert.equal(doc.utterances.length, 1);
  assert.deepEqual(doc.utterances[0].translations, { en: "Hello", ar: "مرحبا" });
  assert.equal(doc.utterances[0].speaker, "Dr. Rao");
  assert.equal(doc.utterances[0].language, "hi");
  assert.equal(doc.machineGenerated, true);
  assert.ok(!JSON.stringify(doc).includes("before recording"));
  const mode = fs.statSync(path.join(dir, files[0])).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(dir, ".partial")), []);
  await c.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("off mode stores nothing", async () => {
  const dir = path.join(os.tmpdir(), `transcripts-off-${Date.now()}`);
  const rooms = new FakeRooms();
  const agents = new EventEmitter();
  const c = new TranscriptCollector(
    { mode: "off", dir, retentionDays: 14, finalizeGraceMs: 10 },
    rooms as any,
    agents as any,
  );
  c.start();
  rooms.emit("recorder-joined", { roomName: ROOM, occupantJid: "r", joinedAt: T0 });
  agents.emit("agent-transcript", event());
  await c.stop();
  assert.equal(fs.existsSync(dir), false);
});

test("a transcript left by a crash is recovered as incomplete on start", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcripts-rec-"));
  fs.mkdirSync(path.join(dir, ".partial"));
  const partial = path.join(dir, ".partial", `${ROOM}_2026-11-28-06-32-11.segments.jsonl`);
  fs.writeFileSync(
    partial,
    JSON.stringify({ header: true, roomName: ROOM, startedAt: T0, reason: "recording" }) +
      "\n" + JSON.stringify(seg({})) + "\n" + '{"torn',
  );
  const c = new TranscriptCollector(
    { mode: "recorded", dir, retentionDays: 14, finalizeGraceMs: 10 },
    new FakeRooms() as any,
    new EventEmitter() as any,
  );
  c.start();
  await new Promise((r) => setTimeout(r, 30));
  const doc = JSON.parse(
    fs.readFileSync(path.join(dir, `${ROOM}_2026-11-28-06-32-11.transcript.json`), "utf8"),
  );
  assert.equal(doc.complete, false);
  assert.equal(doc.utterances.length, 1);
  await c.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("legacy-engine segments are told apart by language, never merged across languages", () => {
  const segments = [
    // Hindi speech, translated to English by the en agent
    seg({ speakerId: "mixed:hi", speakerName: null, speechStartMs: T0 + 3000, sttCommitMs: T0 + 3000 }),
    // English speech at almost the same time, translated to Hindi by the hi agent
    seg({ agentId: `${ROOM}:hi`, targetLanguage: "hi", speakerId: "mixed:en", speakerName: null, sourceLanguage: "en", source: "I have a fever", target: "मुझे बुखार है", speechStartMs: T0 + 3400, sttCommitMs: T0 + 3400 }),
  ];
  const u = buildUtterances(segments, T0);
  assert.equal(u.length, 2);
  assert.deepEqual(u.map((x) => Object.keys(x.translations)), [["en"], ["hi"]]);
  const text = renderTranscriptText(buildTranscript(ROOM, T0, T0 + 10_000, "recording", segments, true));
  assert.match(text, /\[00:03\] Speaker \(hi\): नमस्ते/);
  assert.match(text, /\[00:03\] Speaker \(en\): I have a fever/);
  assert.ok(!text.includes("mixed:"));
});
