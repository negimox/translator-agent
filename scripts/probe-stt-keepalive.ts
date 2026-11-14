/**
 * Task 5 probe (docs/2026-11-14-capture-gate-commit-fix-plan.md): does the
 * ElevenLabs live STT socket stay open when a silent 100 ms block is sent every
 * few seconds, and when does it close without them?
 *
 * Two sessions run side by side: A sends 5 s of speech and then nothing; B sends
 * the same speech and then one 100 ms block of zeros every 5 s. Both are watched
 * for `--watch-s` seconds (default 40). Costs about 11 s of STT audio.
 *
 *   npx ts-node scripts/probe-stt-keepalive.ts [--audio debug_chunks/gate-fixture.wav] [--watch-s 40]
 */
import * as fs from "fs";
import * as path from "path";

process.env.JITSI_DOMAIN = process.env.JITSI_DOMAIN || "probe.local";
process.env.ROOM_NAME = process.env.ROOM_NAME || "probe";

import { loadConfig } from "../src/config";
import { ElevenLabsLiveSTT } from "../src/providers/elevenlabs/ElevenLabsLiveSTT";

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const BLOCK = 3200; // 100 ms of 16 kHz Int16

async function run(label: string, pcm: Buffer, keepAliveMs: number, watchS: number, apiKey: string, baseUrl: string) {
  const t0 = Date.now();
  const at = () => (Date.now() - t0) / 1000;
  const stt = new ElevenLabsLiveSTT({
    apiKey,
    baseUrl,
    languageCode: "en",
    maxReconnectAttempts: 0,
    maxCommitIntervalMs: 0,
    logger: quiet,
  });
  const events: string[] = [];
  let closedAt: number | null = null;
  stt.on("partial", (p) => events.push(`${at().toFixed(1)}s partial ${JSON.stringify(p.text)}`));
  stt.on("committed", (c) => events.push(`${at().toFixed(1)}s committed ${JSON.stringify(c.text)}`));
  stt.on("error", (e) => events.push(`${at().toFixed(1)}s error ${String(e?.message ?? e).slice(0, 80)}`));
  stt.on("close", () => {
    if (closedAt === null) closedAt = at();
  });
  await stt.connect();
  for (let o = 0; o < pcm.length; o += BLOCK) {
    stt.sendAudio(pcm.subarray(o, o + BLOCK));
    await new Promise((r) => setTimeout(r, 100));
  }
  const speechEnd = at();
  let lastKeepAlive = Date.now();
  while (at() - speechEnd < watchS && closedAt === null) {
    await new Promise((r) => setTimeout(r, 250));
    if (keepAliveMs > 0 && Date.now() - lastKeepAlive >= keepAliveMs) {
      stt.sendAudio(Buffer.alloc(BLOCK));
      lastKeepAlive = Date.now();
    }
  }
  stt.disconnect();
  return {
    label,
    keepAliveMs,
    speechEndS: +speechEnd.toFixed(1),
    closedAfterSpeechS: closedAt === null ? null : +(closedAt - speechEnd).toFixed(1),
    events,
  };
}

async function main() {
  const config = loadConfig();
  const file = arg("audio", path.join("debug_chunks", "gate-fixture.wav"));
  const watchS = Number(arg("watch-s", "40"));
  const wav = fs.readFileSync(file);
  const pcm = wav.subarray(44, 44 + 16000 * 2 * 5); // first 5 s: one sentence
  const [a, b] = await Promise.all([
    run("A: no keep-alive", pcm, 0, watchS, config.elevenLabsApiKey, config.elevenLabsBaseUrl),
    run("B: 100 ms silence every 5 s", pcm, 5000, watchS, config.elevenLabsApiKey, config.elevenLabsBaseUrl),
  ]);
  for (const r of [a, b]) {
    console.log(`\n${r.label}`);
    console.log(
      r.closedAfterSpeechS === null
        ? `  stayed open for the whole ${watchS} s watch after the audio ended`
        : `  server closed the socket ${r.closedAfterSpeechS} s after the last audio`,
    );
    for (const e of r.events) console.log(`  ${e}`);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  },
);
