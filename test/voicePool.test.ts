import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ELEVENLABS_MODELS,
  ELEVENLABS_RATE_LIMITS,
  ELEVENLABS_VOICES,
  getVoiceConfig,
  parseVoicesOverride,
  pickVoice,
} from "../src/providers/elevenlabs/config";
import { ElevenLabsTTS } from "../src/providers/elevenlabs/ElevenLabsTTS";
import type { VoiceConfig } from "../src/providers/types";

const pool = (n: number): VoiceConfig[] =>
  Array.from({ length: n }, (_, i) => ({
    voiceId: `voice-${i}`,
    model: ELEVENLABS_MODELS.ELEVEN_V3,
    verified: false,
  }));

test("every language entry is a non-empty pool", () => {
  for (const lang of ["ar", "ur", "en", "hi"]) {
    assert.ok(Array.isArray(ELEVENLABS_VOICES[lang]));
    assert.ok(ELEVENLABS_VOICES[lang].length >= 1);
  }
});

test("getVoiceConfig returns the first pool entry for known languages", () => {
  for (const lang of ["ar", "ur", "en", "hi"]) {
    assert.equal(getVoiceConfig(lang), ELEVENLABS_VOICES[lang][0]);
  }
});

test("getVoiceConfig falls back to the eleven_v3 voice for unknown languages", () => {
  const v = getVoiceConfig("xx");
  assert.equal(v.model, ELEVENLABS_MODELS.ELEVEN_V3);
  assert.ok(v.voiceId);
});

test("ElevenLabsTTS.getDefaultVoice still returns a voice id string", () => {
  const tts = new ElevenLabsTTS({ apiKey: "k" });
  assert.equal(tts.getDefaultVoice("en"), ELEVENLABS_VOICES.en[0].voiceId);
  assert.equal(tts.getDefaultVoice("xx"), undefined);
});

test("pickVoice is stable for the same speaker", () => {
  const pools = { en: pool(5) };
  const first = pickVoice("en", "speaker-A", pools);
  for (let i = 0; i < 20; i++) {
    assert.equal(pickVoice("en", "speaker-A", pools), first);
  }
});

test("pickVoice spreads different speakers across the pool", () => {
  const pools = { en: pool(4) };
  const used = new Set<string>();
  for (let i = 0; i < 40; i++) used.add(pickVoice("en", `speaker-${i}`, pools).voiceId);
  assert.equal(used.size, 4);
});

test("pickVoice on a single-voice pool always returns it; unknown language falls back", () => {
  const pools = { en: pool(1) };
  assert.equal(pickVoice("en", "anyone", pools).voiceId, "voice-0");
  assert.equal(pickVoice("zz", "anyone", pools).model, ELEVENLABS_MODELS.ELEVEN_V3);
});

test("pickVoice on the built-in pools returns a pool member", () => {
  assert.ok(ELEVENLABS_VOICES.ar.includes(pickVoice("ar", "someone")));
});

test("parseVoicesOverride replaces a language pool and keeps others", () => {
  const out = parseVoicesOverride(
    JSON.stringify({
      ar: [
        { voiceId: "a1", name: "A", gender: "male" },
        { voiceId: "a2", model: "eleven_v4_turbo", verified: true },
      ],
      de: { voiceId: "d1" },
    }),
  );
  assert.deepEqual(out.ar.map((v) => v.voiceId), ["a1", "a2"]);
  assert.equal(out.ar[0].model, ELEVENLABS_MODELS.ELEVEN_MULTILINGUAL_V2); // inherited from built-in ar
  assert.equal(out.ar[1].model, "eleven_v4_turbo");
  assert.equal(out.ar[1].verified, true);
  assert.equal(out.de[0].model, ELEVENLABS_MODELS.ELEVEN_V3);
  assert.equal(out.en[0].voiceId, ELEVENLABS_VOICES.en[0].voiceId);
});

test("parseVoicesOverride ignores invalid JSON and invalid entries", () => {
  assert.equal(parseVoicesOverride("{not json").en[0].voiceId, ELEVENLABS_VOICES.en[0].voiceId);
  assert.equal(parseVoicesOverride(undefined).hi[0].voiceId, ELEVENLABS_VOICES.hi[0].voiceId);
  const out = parseVoicesOverride(JSON.stringify({ en: [{ name: "no id" }, 7, null] }));
  assert.equal(out.en[0].voiceId, ELEVENLABS_VOICES.en[0].voiceId); // empty pool => keep default
});

test("new models and the realtime STT limit are exposed", () => {
  assert.equal(ELEVENLABS_MODELS.ELEVEN_V4_TURBO, "eleven_v4_turbo");
  assert.equal(ELEVENLABS_MODELS.ELEVEN_V3_CONVERSATIONAL, "eleven_v3_conversational");
  assert.equal(ELEVENLABS_RATE_LIMITS.STT_REALTIME_CONCURRENCY, 15);
});
