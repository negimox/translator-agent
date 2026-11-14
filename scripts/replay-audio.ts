/**
 * Offline replay (Phase 7.2, Task 10.1).
 *
 * Feeds a recorded 16 kHz mono PCM16 WAV through the real CascadeEngine
 * (live ElevenLabs / DeepL / Mizan calls, so it costs credits) and writes the
 * translated audio plus a transcript/timeline log. Use it to tune
 * STABLE_PARTIALS, MIN_CLAUSE_WORDS, voices and prompts without a meeting.
 *
 *   npx ts-node scripts/replay-audio.ts <in.wav> --source en --target hi [--out out.wav] [--realtime=false] [--gate=false]
 */
import * as fs from "fs";
import * as path from "path";

// loadConfig() requires these; they are irrelevant for a replay.
process.env.JITSI_DOMAIN = process.env.JITSI_DOMAIN || "replay.local";
process.env.ROOM_NAME = process.env.ROOM_NAME || "replay";

import { loadConfig } from "../src/config";
import { initializeProviderFactory, getProviderFactory } from "../src/providers";
import { createEngineFactory } from "../src/agent/createEngineFactory";
import { ConversationLog } from "../src/engine/ConversationLog";

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split("=")[1] : def;
}

function readWavPcm16(file: string): Buffer {
  const b = fs.readFileSync(file);
  if (b.toString("ascii", 0, 4) !== "RIFF") throw new Error("Not a WAV file");
  let off = 12;
  let rate = 0;
  let channels = 0;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === "fmt ") {
      channels = b.readUInt16LE(off + 10);
      rate = b.readUInt32LE(off + 12);
      if (b.readUInt16LE(off + 22) !== 16) throw new Error("Need 16-bit PCM");
    } else if (id === "data") {
      if (rate !== 16000 || channels !== 1) {
        throw new Error(`Need 16 kHz mono, got ${rate} Hz / ${channels} ch`);
      }
      return b.subarray(off + 8, off + 8 + size);
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("No data chunk");
}

function writeWav(file: string, pcm: Buffer, rate: number): void {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, pcm]));
}

async function main(): Promise<void> {
  const input = process.argv[2];
  if (!input || input.startsWith("--")) {
    console.error("usage: replay-audio.ts <in.wav> --source en --target hi [--out out.wav]");
    process.exit(2);
  }
  const source = arg("source", "") as string;
  const target = arg("target", "hi") as string;
  const out = arg("out", path.join("debug_chunks", `replay-${Date.now()}.wav`)) as string;
  const realtime = arg("realtime", "true") !== "false";

  process.env.ENGINE = "cascade";
  const config = loadConfig();
  config.targetLanguage = target;
  initializeProviderFactory({
    elevenlabs: {
      apiKey: config.elevenLabsApiKey,
      baseUrl: config.elevenLabsBaseUrl,
      timeoutMs: config.elevenLabsTimeoutMs,
    },
    mizan: {
      username: config.mizanUsername,
      password: config.mizanPassword,
      baseUrl: config.mizanBaseUrl,
      timeoutMs: config.mizanTimeoutMs,
      templatePattern: config.translationTemplatePattern,
      modelName: config.mizanModelName,
      fallbackModelName: config.mizanFallbackModelName || undefined,
      promptVariant: config.mizanPromptVariant,
      streaming: config.mizanStreaming,
      contextTurns: config.contextTurns,
    },
    deepl: {
      apiKey: config.deepLApiKey,
      baseUrl: config.deepLBaseUrl,
      timeoutMs: config.deepLTimeoutMs,
    },
    translationProvider: config.translationProvider,
  });

  const built = createEngineFactory(config, getProviderFactory);
  if ("error" in built) throw new Error(built.error);
  if (built.kind !== "cascade") throw new Error("expected cascade engine");

  const engine = built.factory({
    speakerId: "replay",
    sourceLanguage: source,
    targetLanguage: target,
    conversation: new ConversationLog(),
  });

  const audio: Buffer[] = [];
  let rate = 24000;
  const t0 = Date.now();
  const stamp = () => `${((Date.now() - t0) / 1000).toFixed(2)}s`;
  engine.on("audio", (a) => {
    audio.push(a.pcm);
    rate = a.sampleRate;
  });
  engine.on("transcript", (t) => console.log(`[${stamp()}] ${t.source}\n          -> ${t.target}`));
  engine.on("timeline" as any, (tl: unknown) => console.log(`[${stamp()}] timeline`, JSON.stringify(tl)));
  engine.on("failed", (e) => console.error("engine failed:", e.message));

  await engine.start();
  const pcm = readWavPcm16(input);
  const frame = 3200; // 100 ms
  // Emulates the per-speaker capture worklet (AudioContextManager.ts): audio is
  // only forwarded while a block is loud and for `captureHangoverMs` afterwards,
  // with one block of pre-roll. `--gate=false` feeds everything (old behaviour).
  const gate = arg("gate", "true") !== "false";
  const hangoverBlocks = Math.ceil(config.captureHangoverMs / 100);
  let hangover = 0;
  let prev: Buffer | null = null;
  let sentBlocks = 0;
  let lastLoudAt = 0;
  let wasLoud = false;
  if (gate) console.log(`capture gate on: threshold ${config.vadRmsThreshold}, hangover ${config.captureHangoverMs} ms`);
  for (let o = 0; o < pcm.length; o += frame) {
    const block = pcm.subarray(o, o + frame);
    if (!gate) {
      engine.pushAudio(block);
      sentBlocks++;
    } else {
      let sum = 0;
      for (let i = 0; i + 1 < block.length; i += 2) {
        const v = block.readInt16LE(i) / 32768;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / Math.max(1, block.length / 2));
      if (rms >= config.vadRmsThreshold) {
        if (hangover === 0 && prev) {
          engine.pushAudio(prev);
          sentBlocks++;
        }
        hangover = hangoverBlocks;
        engine.pushAudio(block);
        sentBlocks++;
        lastLoudAt = Date.now();
        wasLoud = true;
        prev = null;
      } else if (hangover > 0) {
        if (wasLoud) console.log(`[${stamp()}] -- speech ended --`);
        wasLoud = false;
        hangover--;
        engine.pushAudio(block);
        sentBlocks++;
      } else {
        prev = Buffer.from(block);
      }
    }
    if (realtime) await new Promise((r) => setTimeout(r, 100));
  }
  console.log(`[${stamp()}] fed ${(pcm.length / 2 / 16000).toFixed(1)} s, sent ${(sentBlocks / 10).toFixed(1)} s to STT; last loud block at ${((lastLoudAt - t0) / 1000).toFixed(2)}s`);
  // Let the final turn commit, translate and finish speaking.
  await new Promise((r) => setTimeout(r, 8000));
  await engine.stop();

  fs.mkdirSync(path.dirname(out), { recursive: true });
  writeWav(out, Buffer.concat(audio), rate);
  console.log(`wrote ${out} (${rate} Hz, ${(Buffer.concat(audio).length / 2 / rate).toFixed(1)} s)`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
