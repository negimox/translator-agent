/**
 * Builds the capture-gate replay fixture (docs/2026-11-14-capture-gate-commit-fix-plan.md, Task 7):
 * three English sentences separated by a 6 s and a 22 s pause of quiet room noise.
 * Speech is synthesised with ElevenLabs TTS (a few hundred characters of quota).
 *
 *   npx ts-node scripts/make-gate-fixture.ts [--out debug_chunks/gate-fixture.wav]
 */
import * as fs from "fs";
import * as path from "path";
import { loadConfig } from "../src/config";
import { pickVoice } from "../src/providers/elevenlabs/config";

process.env.JITSI_DOMAIN = process.env.JITSI_DOMAIN || "replay.local";
process.env.ROOM_NAME = process.env.ROOM_NAME || "replay";

const SENTENCES = [
  "Good morning, I have had a bad headache for three days.",
  "The pain gets worse in the evening, and I cannot sleep well.",
  "I am also feeling a little dizzy when I stand up.",
];
const PAUSES_S = [6, 22];
const RATE = 16000;

function roomNoise(seconds: number): Buffer {
  const n = Math.round(seconds * RATE);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round((Math.random() - 0.5) * 60), i * 2); // about -60 dBFS
  return b;
}

async function synth(text: string, voiceId: string, key: string, baseUrl: string): Promise<Buffer> {
  const res = await fetch(`${baseUrl}/text-to-speech/${voiceId}?output_format=pcm_16000`, {
    method: "POST",
    headers: { "xi-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({ text, model_id: "eleven_multilingual_v2" }),
  });
  if (!res.ok) throw new Error(`TTS failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main(): Promise<void> {
  const config = loadConfig();
  const outArg = process.argv.indexOf("--out");
  const out = outArg >= 0 ? process.argv[outArg + 1] : path.join("debug_chunks", "gate-fixture.wav");
  const voice = pickVoice("en", "fixture");
  const parts: Buffer[] = [roomNoise(0.5)];
  for (let i = 0; i < SENTENCES.length; i++) {
    parts.push(await synth(SENTENCES[i], voice.voiceId, config.elevenLabsApiKey, config.elevenLabsBaseUrl));
    parts.push(roomNoise(i < PAUSES_S.length ? PAUSES_S[i] : 12));
  }
  const pcm = Buffer.concat(parts);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.concat([h, pcm]));
  console.log(`wrote ${out} (${(pcm.length / 2 / RATE).toFixed(1)} s)`);
}

main().catch((e) => {
  console.error(String(e?.message ?? e));
  process.exit(1);
});
