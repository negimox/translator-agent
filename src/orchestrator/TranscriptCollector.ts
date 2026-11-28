/**
 * Transcript Collector (recording option C-lite)
 *
 * Builds a multilingual meeting transcript from the segments the agents
 * already produce: each agent sends (speaker, original text, translation,
 * timestamps) over IPC for every segment it translates. Nothing extra is sent
 * to STT, MT or TTS, so the transcript costs no credits.
 *
 * In "recorded" mode (default) a transcript covers exactly the time Jibri is
 * in the room: it opens when the recorder joins and is written out when the
 * recorder leaves (or the room is destroyed), after a short grace period for
 * late segments. Segments are appended to a JSONL file as they arrive, so a
 * crash or restart loses nothing; leftovers are finalized on the next start.
 *
 * Output, next to each other in transcriptDir (mode 0700, files 0600):
 *   <room>_<YYYY-MM-DD-HH-MM-SS>.transcript.json  utterances + raw segments
 *   <room>_<YYYY-MM-DD-HH-MM-SS>.transcript.txt   readable, per utterance
 * The timestamp is the recording start (UTC), matching Jibri's file naming.
 * Transcript text is never logged.
 */

import * as fs from "fs";
import * as path from "path";
import { createLogger } from "../logger";
import { AgentTranscriptEvent, MIXED_SPEAKER_PREFIX } from "./types";

const logger = createLogger("TranscriptCollector");

/** Segments of the same speaker this close together are the same speech. */
const MATCH_SLACK_MS = 1500;
const PARTIAL_DIR = ".partial";
const PARTIAL_SUFFIX = ".segments.jsonl";
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type TranscriptsMode = "off" | "recorded" | "always";

export interface TranscriptCollectorOptions {
  mode: TranscriptsMode;
  dir: string;
  retentionDays: number;
  finalizeGraceMs: number;
  uploadUrl?: string;
  now?: () => number;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** The parts of ConferenceTracker the collector needs. */
export interface TranscriptRoomInfo {
  on(event: "recorder-joined", l: (e: RecorderJoinedEvent) => void): unknown;
  on(event: "recorder-left", l: (e: RecorderLeftEvent) => void): unknown;
  on(event: "room-destroyed", l: (e: { roomName: string }) => void): unknown;
  removeListener(event: string, l: (...args: any[]) => void): unknown;
  findByEndpointId(
    roomName: string,
    endpointId: string,
  ): { displayName?: string; spokenLanguage: string | null } | undefined;
}

/** The part of AgentManager the collector needs. */
export interface TranscriptSource {
  on(event: "agent-transcript", l: (e: AgentTranscriptEvent) => void): unknown;
  removeListener(event: string, l: (...args: any[]) => void): unknown;
}

export interface RecorderJoinedEvent {
  roomName: string;
  occupantJid: string;
  joinedAt: number;
}

export interface RecorderLeftEvent {
  roomName: string;
  occupantJid: string;
  leftAt: number;
}

/** One translated segment as stored in the JSONL file. */
export interface StoredSegment {
  agentId: string;
  targetLanguage: string;
  speakerId: string;
  speakerName: string | null;
  sourceLanguage: string | null;
  source: string;
  target: string;
  speechStartMs: number | null;
  sttCommitMs: number | null;
  receivedAt: number;
}

export interface TranscriptUtterance {
  /** Seconds from the recording start. */
  start: number;
  end: number;
  startedAt: string;
  speakerId: string;
  speaker: string | null;
  language: string | null;
  text: string;
  translations: Record<string, string>;
}

export interface TranscriptDocument {
  version: 1;
  room: string;
  startedAt: string;
  endedAt: string;
  reason: "recording" | "meeting";
  complete: boolean;
  machineGenerated: true;
  notice: string;
  languages: string[];
  speakers: Array<{ speakerId: string; name: string | null; language: string | null }>;
  utterances: TranscriptUtterance[];
  segments: StoredSegment[];
}

interface Session {
  roomName: string;
  startedAt: number;
  endedAt: number | null;
  reason: "recording" | "meeting";
  baseName: string;
  partialPath: string;
  segmentCount: number;
  finalizeTimer: NodeJS.Timeout | null;
}

const NOTICE =
  "Machine-generated transcript and translations (speech-to-text and " +
  "machine translation). Not reviewed; may contain errors. The recording " +
  "is the record of what was said.";

/** Keeps room names safe to use in a file name. */
export function safeFileStem(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned.slice(0, 120) || "room";
}

/** UTC "YYYY-MM-DD-HH-MM-SS", the timestamp style Jibri uses in file names. */
export function fileTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())}`
  );
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/**
 * Merges per-agent segments into utterances. In a room with N languages each
 * speaker is transcribed by N-1 agents (one per target language), so the same
 * speech arrives several times with different translations. Segments of the
 * same speaker whose time ranges overlap (within MATCH_SLACK_MS) and that add
 * a translation the utterance lacks are folded into one utterance. Segment
 * boundaries can differ between agents; nothing is dropped, and the raw
 * segments stay in the JSON for exact reconstruction.
 */
export function buildUtterances(
  segments: StoredSegment[],
  recordingStartMs: number,
): TranscriptUtterance[] {
  const startOf = (s: StoredSegment) =>
    s.speechStartMs ?? s.sttCommitMs ?? s.receivedAt;
  const endOf = (s: StoredSegment) => s.sttCommitMs ?? s.receivedAt;
  const sorted = [...segments].sort((a, b) => startOf(a) - startOf(b));

  interface Work {
    speakerId: string;
    speaker: string | null;
    language: string | null;
    startMs: number;
    endMs: number;
    text: string;
    translations: Record<string, string>;
  }
  const work: Work[] = [];
  const bySpeaker = new Map<string, Work[]>();

  for (const seg of sorted) {
    const start = startOf(seg);
    const end = Math.max(endOf(seg), start);
    const mine = bySpeaker.get(seg.speakerId) || [];
    let match: Work | undefined;
    for (let i = mine.length - 1; i >= 0 && i >= mine.length - 10; i--) {
      const u = mine[i];
      if (seg.targetLanguage in u.translations) continue;
      if (start <= u.endMs + MATCH_SLACK_MS && end >= u.startMs - MATCH_SLACK_MS) {
        match = u;
        break;
      }
    }
    if (match) {
      match.translations[seg.targetLanguage] = seg.target;
      match.startMs = Math.min(match.startMs, start);
      match.endMs = Math.max(match.endMs, end);
      if (!match.text && seg.source) match.text = seg.source;
      if (!match.speaker && seg.speakerName) match.speaker = seg.speakerName;
      if (!match.language && seg.sourceLanguage) match.language = seg.sourceLanguage;
      continue;
    }
    const u: Work = {
      speakerId: seg.speakerId,
      speaker: seg.speakerName,
      language: seg.sourceLanguage,
      startMs: start,
      endMs: end,
      text: seg.source,
      translations: { [seg.targetLanguage]: seg.target },
    };
    work.push(u);
    mine.push(u);
    bySpeaker.set(seg.speakerId, mine);
  }

  return work
    .sort((a, b) => a.startMs - b.startMs)
    .map((u) => ({
      start: Math.round(((u.startMs - recordingStartMs) / 1000) * 10) / 10,
      end: Math.round(((u.endMs - recordingStartMs) / 1000) * 10) / 10,
      startedAt: new Date(u.startMs).toISOString(),
      speakerId: u.speakerId,
      speaker: u.speaker,
      language: u.language,
      text: u.text,
      translations: u.translations,
    }));
}

export function buildTranscript(
  roomName: string,
  startedAt: number,
  endedAt: number,
  reason: "recording" | "meeting",
  segments: StoredSegment[],
  complete: boolean,
): TranscriptDocument {
  const utterances = buildUtterances(segments, startedAt);
  const languages = new Set<string>();
  const speakers = new Map<string, { speakerId: string; name: string | null; language: string | null }>();
  for (const s of segments) {
    languages.add(s.targetLanguage);
    if (s.sourceLanguage) languages.add(s.sourceLanguage);
    const known = speakers.get(s.speakerId);
    if (!known) {
      speakers.set(s.speakerId, {
        speakerId: s.speakerId,
        name: s.speakerName,
        language: s.sourceLanguage,
      });
    } else {
      known.name = known.name || s.speakerName;
      known.language = known.language || s.sourceLanguage;
    }
  }
  return {
    version: 1,
    room: roomName,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    reason,
    complete,
    machineGenerated: true,
    notice: NOTICE,
    languages: Array.from(languages).sort(),
    speakers: Array.from(speakers.values()),
    utterances,
    segments,
  };
}

export function renderTranscriptText(doc: TranscriptDocument): string {
  const lines: string[] = [];
  lines.push(`Meeting ${doc.room} - transcript`);
  lines.push(
    `${doc.reason === "recording" ? "Recording" : "Meeting"} ${doc.startedAt} to ${doc.endedAt} (UTC)` +
      (doc.complete ? "" : " - INCOMPLETE (recovered after a restart)"),
  );
  lines.push(`Languages: ${doc.languages.join(", ") || "-"}`);
  lines.push(doc.notice);
  lines.push("");
  for (const u of doc.utterances) {
    const who =
      u.speaker ||
      (u.speakerId.startsWith(MIXED_SPEAKER_PREFIX) ? "Speaker" : u.speakerId);
    lines.push(`[${clock(u.start)}] ${who}${u.language ? ` (${u.language})` : ""}: ${u.text}`);
    for (const [lang, text] of Object.entries(u.translations).sort()) {
      lines.push(`        -> ${lang}: ${text}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export class TranscriptCollector {
  private opts: Required<Omit<TranscriptCollectorOptions, "uploadUrl" | "fetchImpl">> &
    Pick<TranscriptCollectorOptions, "uploadUrl" | "fetchImpl">;
  private rooms: TranscriptRoomInfo;
  private source: TranscriptSource;
  private sessions: Map<string, Session> = new Map();
  private sweepTimer: NodeJS.Timeout | null = null;
  private written: string[] = [];

  private onRecorderJoinedBound = (e: RecorderJoinedEvent) => this.onRecorderJoined(e);
  private onRecorderLeftBound = (e: RecorderLeftEvent) => this.onRecorderLeft(e);
  private onRoomDestroyedBound = (e: { roomName: string }) => this.onRoomDestroyed(e);
  private onSegmentBound = (e: AgentTranscriptEvent) => this.onSegment(e);

  constructor(
    options: TranscriptCollectorOptions,
    rooms: TranscriptRoomInfo,
    source: TranscriptSource,
  ) {
    this.opts = { now: () => Date.now(), ...options };
    this.rooms = rooms;
    this.source = source;
  }

  start(): void {
    if (this.opts.mode === "off") {
      logger.info("Transcripts disabled (TRANSCRIPTS=off)");
      return;
    }
    fs.mkdirSync(path.join(this.opts.dir, PARTIAL_DIR), {
      recursive: true,
      mode: 0o700,
    });
    this.recoverPartials();
    this.sweep();
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();

    this.rooms.on("recorder-joined", this.onRecorderJoinedBound);
    this.rooms.on("recorder-left", this.onRecorderLeftBound);
    this.rooms.on("room-destroyed", this.onRoomDestroyedBound);
    this.source.on("agent-transcript", this.onSegmentBound);
    logger.info("TranscriptCollector started", {
      mode: this.opts.mode,
      dir: this.opts.dir,
      retentionDays: this.opts.retentionDays,
      upload: Boolean(this.opts.uploadUrl),
    });
  }

  /** Writes out every open transcript (used on orchestrator shutdown). */
  async stop(): Promise<void> {
    this.rooms.removeListener("recorder-joined", this.onRecorderJoinedBound);
    this.rooms.removeListener("recorder-left", this.onRecorderLeftBound);
    this.rooms.removeListener("room-destroyed", this.onRoomDestroyedBound);
    this.source.removeListener("agent-transcript", this.onSegmentBound);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const roomName of Array.from(this.sessions.keys())) {
      await this.finalize(roomName);
    }
  }

  /** Counts only (no text), for /api/status. */
  getStatus(): Record<string, unknown> {
    return {
      mode: this.opts.mode,
      openSessions: Array.from(this.sessions.values()).map((s) => ({
        roomName: s.roomName,
        startedAt: new Date(s.startedAt).toISOString(),
        segments: s.segmentCount,
        ending: s.endedAt !== null,
      })),
      written: this.written.length,
    };
  }

  private onRecorderJoined(e: RecorderJoinedEvent): void {
    if (this.opts.mode !== "recorded") return;
    const existing = this.sessions.get(e.roomName);
    if (existing && existing.endedAt === null) return; // duplicate event
    if (existing) void this.finalize(e.roomName); // previous recording ended
    this.openSession(e.roomName, e.joinedAt || this.opts.now(), "recording");
  }

  private onRecorderLeft(e: RecorderLeftEvent): void {
    this.scheduleFinalize(e.roomName, e.leftAt || this.opts.now());
  }

  private onRoomDestroyed(e: { roomName: string }): void {
    this.scheduleFinalize(e.roomName, this.opts.now());
  }

  private onSegment(e: AgentTranscriptEvent): void {
    let session = this.sessions.get(e.roomName);
    if (!session) {
      if (this.opts.mode !== "always") return;
      session = this.openSession(e.roomName, this.opts.now(), "meeting");
    }
    const receivedAt = this.opts.now();
    if (session.endedAt !== null && receivedAt > session.endedAt + this.opts.finalizeGraceMs) {
      return;
    }
    const who = this.rooms.findByEndpointId(e.roomName, e.speakerId);
    const stored: StoredSegment = {
      agentId: e.agentId,
      targetLanguage: e.targetLanguage,
      speakerId: e.speakerId,
      speakerName: who?.displayName || null,
      sourceLanguage: e.sourceLanguage || who?.spokenLanguage || null,
      source: e.source,
      target: e.target,
      speechStartMs: e.speechStartMs,
      sttCommitMs: e.sttCommitMs,
      receivedAt,
    };
    try {
      fs.appendFileSync(session.partialPath, JSON.stringify(stored) + "\n", {
        mode: 0o600,
      });
      session.segmentCount++;
    } catch (err) {
      logger.error("Failed to store transcript segment", {
        roomName: e.roomName,
        error: String(err),
      });
    }
  }

  private openSession(
    roomName: string,
    startedAt: number,
    reason: "recording" | "meeting",
  ): Session {
    const baseName = `${safeFileStem(roomName)}_${fileTimestamp(startedAt)}`;
    const session: Session = {
      roomName,
      startedAt,
      endedAt: null,
      reason,
      baseName,
      partialPath: path.join(this.opts.dir, PARTIAL_DIR, baseName + PARTIAL_SUFFIX),
      segmentCount: 0,
      finalizeTimer: null,
    };
    // Header line so a recovered file knows its room and start time.
    fs.writeFileSync(
      session.partialPath,
      JSON.stringify({ header: true, roomName, startedAt, reason }) + "\n",
      { mode: 0o600, flag: "a" },
    );
    this.sessions.set(roomName, session);
    logger.info("Transcript started", { roomName, reason, file: baseName });
    return session;
  }

  private scheduleFinalize(roomName: string, endedAt: number): void {
    const session = this.sessions.get(roomName);
    if (!session || session.endedAt !== null) return;
    session.endedAt = endedAt;
    session.finalizeTimer = setTimeout(
      () => void this.finalize(roomName),
      this.opts.finalizeGraceMs,
    );
    session.finalizeTimer.unref?.();
  }

  private async finalize(roomName: string): Promise<void> {
    const session = this.sessions.get(roomName);
    if (!session) return;
    this.sessions.delete(roomName);
    if (session.finalizeTimer) clearTimeout(session.finalizeTimer);
    const endedAt = session.endedAt ?? this.opts.now();
    await this.writeOut(
      session.partialPath,
      roomName,
      session.startedAt,
      endedAt,
      session.reason,
      true,
    );
  }

  private async writeOut(
    partialPath: string,
    roomName: string,
    startedAt: number,
    endedAt: number,
    reason: "recording" | "meeting",
    complete: boolean,
  ): Promise<void> {
    try {
      const segments = readSegments(partialPath);
      if (segments.length === 0) {
        fs.rmSync(partialPath, { force: true });
        logger.info("Transcript had no segments, nothing written", { roomName });
        return;
      }
      const doc = buildTranscript(roomName, startedAt, endedAt, reason, segments, complete);
      const base = path.join(
        this.opts.dir,
        path.basename(partialPath, PARTIAL_SUFFIX),
      );
      const jsonPath = `${base}.transcript.json`;
      const txtPath = `${base}.transcript.txt`;
      fs.writeFileSync(jsonPath, JSON.stringify(doc, null, 2), { mode: 0o600 });
      fs.writeFileSync(txtPath, renderTranscriptText(doc), { mode: 0o600 });
      fs.rmSync(partialPath, { force: true });
      this.written.push(path.basename(base));
      logger.info("Transcript written", {
        roomName,
        file: path.basename(base),
        utterances: doc.utterances.length,
        segments: segments.length,
        complete,
      });
      if (this.opts.uploadUrl) {
        await this.upload(txtPath);
        await this.upload(jsonPath);
      }
    } catch (err) {
      logger.error("Failed to write transcript", { roomName, error: String(err) });
    }
  }

  /** Multipart POST (field "file"), three tries with backoff; keeps the file. */
  private async upload(filePath: string): Promise<boolean> {
    const fetchImpl = this.opts.fetchImpl || fetch;
    const name = path.basename(filePath);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const form = new FormData();
        const type = name.endsWith(".json") ? "application/json" : "text/plain";
        form.append("file", new Blob([fs.readFileSync(filePath)], { type }), name);
        const res = await fetchImpl(this.opts.uploadUrl!, { method: "POST", body: form });
        if (res.ok) {
          logger.info("Transcript uploaded", { file: name, status: res.status });
          return true;
        }
        logger.warn("Transcript upload rejected", { file: name, status: res.status, attempt });
        if (res.status >= 400 && res.status < 500) return false;
      } catch (err) {
        logger.warn("Transcript upload failed", { file: name, attempt, error: String(err) });
      }
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
    return false;
  }

  /** Finalizes JSONL files left by a crash or restart, marked incomplete. */
  private recoverPartials(): void {
    const dir = path.join(this.opts.dir, PARTIAL_DIR);
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(PARTIAL_SUFFIX)) continue;
      const full = path.join(dir, file);
      const header = readHeader(full);
      const roomName = header?.roomName || file.replace(PARTIAL_SUFFIX, "");
      const startedAt = header?.startedAt || fs.statSync(full).mtimeMs;
      const endedAt = fs.statSync(full).mtimeMs;
      logger.warn("Recovering transcript left by a restart", { file });
      void this.writeOut(full, roomName, startedAt, endedAt, header?.reason || "recording", false);
    }
  }

  /** Deletes transcripts older than retentionDays. */
  private sweep(): void {
    const cutoff = this.opts.now() - this.opts.retentionDays * 24 * 3600 * 1000;
    for (const dir of [this.opts.dir, path.join(this.opts.dir, PARTIAL_DIR)]) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!/\.transcript\.(json|txt)$|\.segments\.jsonl$/.test(file)) continue;
        const full = path.join(dir, file);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { force: true });
            logger.info("Transcript deleted after retention period", { file });
          }
        } catch {
          /* already gone */
        }
      }
    }
  }
}

function readSegments(file: string): StoredSegment[] {
  const out: StoredSegment[] = [];
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && !obj.header && typeof obj.source === "string") out.push(obj);
    } catch {
      /* torn last line after a crash */
    }
  }
  return out;
}

function readHeader(
  file: string,
): { roomName: string; startedAt: number; reason: "recording" | "meeting" } | null {
  try {
    const first = fs.readFileSync(file, "utf8").split("\n", 1)[0];
    const obj = JSON.parse(first);
    return obj && obj.header ? obj : null;
  } catch {
    return null;
  }
}
