/**
 * Renders one medical sentence per candidate voice through the SAME path the
 * cascade engine uses (dialogue WebSocket, eleven_v4_turbo, pcm_24000) so the
 * voices can be compared by ear. Costs ~0.11 credits per character.
 *
 *   npx ts-node scripts/render-voice-candidates.ts [--out docs/probe/voices]
 *
 * Also prints each voice's metadata (name, labels incl. gender) from
 * GET /v1/voices/{id}; never prints the API key.
 */
import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
dotenv.config({ path: path.resolve(__dirname, "../.env") });

import { openDialogueStream } from "../src/providers/elevenlabs/ElevenLabsDialogueTTS";

const SENTENCES: Record<string, string> = {
  en: "How long have you had this headache? Do you have any allergies to medication?",
  hi: "आपको यह सिरदर्द कब से हो रहा है? क्या आपको किसी दवा से एलर्जी है?",
  ar: "منذ متى وأنت تعاني من هذا الصداع؟ هل لديك حساسية من أي دواء؟",
  ur: "آپ کو یہ سر درد کب سے ہو رہا ہے؟ کیا آپ کو کسی دوا سے الرجی ہے؟",
};

interface Candidate {
  lang: string;
  tag: string;
  voiceId: string;
}

const CANDIDATES: Candidate[] = [
  { lang: "ar", tag: "candidate", voiceId: "6cFz1T5FQxQS8Xk88qQi" },
  { lang: "ar", tag: "current-default", voiceId: "JBFqnCBsd6RMkjVDRZzb" },
  { lang: "ur", tag: "candidate", voiceId: "GnmcdQ5D9NktfEwK2h3j" },
  { lang: "ur", tag: "current-default", voiceId: "UT6USLtoAlXHj5k4sOLY" },
  { lang: "hi", tag: "candidate", voiceId: "k7nOSUCadIEwB6fdJmbw" },
  { lang: "hi", tag: "current-default", voiceId: "UT6USLtoAlXHj5k4sOLY" },
  { lang: "en", tag: "candidate", voiceId: "zs057lc0shdaAFXkm2Fm" },
  { lang: "en", tag: "current-default", voiceId: "CwhRBWXzGAHq8TQ4Fs17" },
];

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

async function voiceMeta(apiKey: string, baseUrl: string, id: string): Promise<string> {
  try {
    const r = await fetch(`${baseUrl}/voices/${id}`, { headers: { "xi-api-key": apiKey } });
    if (!r.ok) return `metadata HTTP ${r.status}`;
    const v: any = await r.json();
    const labels = v.labels ? JSON.stringify(v.labels) : "";
    return `${v.name ?? "?"} | ${v.category ?? "?"} | ${labels}`;
  } catch (e) {
    return `metadata error: ${(e as Error).message}`;
  }
}

async function render(apiKey: string, baseUrl: string, c: Candidate, outDir: string): Promise<void> {
  const stream = await openDialogueStream({
    apiKey,
    baseUrl,
    model: "eleven_v4_turbo",
    voiceId: c.voiceId,
    outputFormat: "pcm_24000",
    language: c.lang,
  });
  const chunks: Buffer[] = [];
  let first = 0;
  const t0 = Date.now();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for audio")), 20000);
    stream.on("audio", (pcm) => {
      if (!first) first = Date.now() - t0;
      chunks.push(pcm);
    });
    stream.on("drained", () => {
      clearTimeout(timer);
      resolve();
    });
    stream.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    stream.write(SENTENCES[c.lang]);
    stream.flush({ endOfTurn: true });
  });
  stream.close();
  const pcm = Buffer.concat(chunks);
  if (pcm.length === 0) throw new Error("no audio received (empty render)");
  const file = path.join(outDir, `${c.lang}-${c.tag}-${c.voiceId.slice(0, 6)}.wav`);
  writeWav(file, pcm, 24000);
  console.log(`  OK  ${file}  first-audio ${first}ms  ${(pcm.length / 2 / 24000).toFixed(1)}s`);
}

async function main(): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY || "";
  const baseUrl = process.env.ELEVENLABS_BASE_URL || "https://api.elevenlabs.io/v1";
  if (!apiKey) throw new Error("ELEVENLABS_API_KEY not set");
  const i = process.argv.indexOf("--out");
  const outDir = i >= 0 ? process.argv[i + 1] : path.resolve(__dirname, "../docs/probe/voices");
  fs.mkdirSync(outDir, { recursive: true });

  for (const c of CANDIDATES) {
    console.log(`${c.lang} ${c.tag} ${c.voiceId}: ${await voiceMeta(apiKey, baseUrl, c.voiceId)}`);
    try {
      await new Promise((r) => setTimeout(r, 1500));
      await render(apiKey, baseUrl, c, outDir);
    } catch (e) {
      console.log(`  FAIL ${(e as Error).message}`);
    }
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
