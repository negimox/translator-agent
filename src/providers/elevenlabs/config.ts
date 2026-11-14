/**
 * ElevenLabs Configuration (Phase 7.1)
 *
 * Voice mappings, model selection, and API configuration
 * for ElevenLabs STT and TTS services.
 */

import { VoiceConfig } from "../types";

/**
 * Converts the REST base URL (e.g. https://api.elevenlabs.io/v1) plus a path
 * into a WebSocket URL. ws:// and wss:// bases pass through, so tests can point
 * at a local server.
 */
export function toWebSocketUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * ElevenLabs API endpoints.
 */
export const ELEVENLABS_API = {
  BASE_URL: "https://api.elevenlabs.io/v1",
  STT_ENDPOINT: "/speech-to-text",
  TTS_ENDPOINT: "/text-to-speech",
  VOICES_ENDPOINT: "/voices",
  USER_ENDPOINT: "/user",
};

/**
 * ElevenLabs TTS models.
 */
export const ELEVENLABS_MODELS = {
  /** Best quality for Urdu and 70+ languages */
  ELEVEN_V3: "eleven_v3",
  /** Low latency (~75ms), 32 languages - NO Urdu */
  ELEVEN_FLASH_V2_5: "eleven_flash_v2_5",
  /** Standard quality, 29 languages - NO Urdu */
  ELEVEN_MULTILINGUAL_V2: "eleven_multilingual_v2",
  /** Fast turbo model */
  ELEVEN_TURBO_V2_5: "eleven_turbo_v2_5",
  /**
   * Most expressive real-time model (~100 ms median, 90+ languages incl. Hindi,
   * Arabic, Urdu). Served over the Text-to-Dialogue WebSocket, one voice per
   * connection. Availability on the account is verified by the Task 0A probe.
   */
  ELEVEN_V4_TURBO: "eleven_v4_turbo",
  /**
   * Conversational variant of v3 for the Text-to-Dialogue WebSocket
   * (exactly one voice per connection). Alternative if v4 turbo is unavailable.
   */
  ELEVEN_V3_CONVERSATIONAL: "eleven_v3_conversational",
} as const;

/**
 * ElevenLabs STT models.
 */
export const ELEVENLABS_STT_MODELS = {
  /** Batch STT model - 90+ languages */
  SCRIBE_V2: "scribe_v2",
  /** Realtime WebSocket STT - ~150ms latency */
  SCRIBE_V2_REALTIME: "scribe_v2_realtime",
  /** Realtime STT with turn prediction and multilang mode (raw WebSocket only) */
  SCRIBE_V3_LIVE: "scribe_v3_live",
} as const;

/**
 * Voice pools per language (voice IDs from the April 2026 elevenlabs_voices.json analysis).
 *
 * Each language maps to a POOL: `pickVoice(lang, speakerId)` hashes the speaker
 * id into it so a speaker keeps one voice for the whole meeting and two speakers
 * of the same language get different voices once a pool has 2+ entries.
 * `getVoiceConfig(lang)` returns the first entry (legacy engine behaviour).
 *
 * To add a voice, append a VoiceConfig to the language's array, or set the
 * ELEVENLABS_VOICES env var to JSON, e.g.
 *   {"ar":[{"voiceId":"...","name":"X","gender":"male"},{"voiceId":"..."}]}
 * (an env entry replaces that language's pool; `model` defaults to the
 * language's first built-in entry or eleven_v3).
 *
 * Notes:
 * - Sarah (EXAVITQu4vr4xnSDxMaL): verified for Arabic, also has Hindi; used as the fallback voice
 * - Nichalia (acCWxmzPBgXdHwA63uzP): multi-language voice (18 langs), Hindi verified
 * - No Urdu-verified voices - must use eleven_v3 model
 */
const DEFAULT_VOICE_POOLS: Record<string, VoiceConfig[]> = {
  // Arabic - Ahmed (deep, calm, modern standard Arabic; professional voice)
  ar: [
    {
      voiceId: "6cFz1T5FQxQS8Xk88qQi",
      model: ELEVENLABS_MODELS.ELEVEN_MULTILINGUAL_V2,
      verified: false,
      name: "Ahmed",
      gender: "male",
    },
  ],

  // Urdu - Kamran M (young, standard Urdu; professional voice)
  ur: [
    {
      voiceId: "GnmcdQ5D9NktfEwK2h3j",
      model: ELEVENLABS_MODELS.ELEVEN_V3,
      verified: false,
      name: "Kamran M",
      gender: "male",
    },
  ],

  // English - Jeremy (American, professional narrator voice)
  en: [
    {
      voiceId: "btaSeNTVh1pGx4pjFzub",
      model: ELEVENLABS_MODELS.ELEVEN_FLASH_V2_5,
      verified: true,
      name: "Jeremy B.",
      gender: "male",
    },
  ],

  // Hindi - Shared Library voice ZjaFChlI14QPkGSR18mK (replaced Ahmed, k7nOSUCadIEwB6fdJmbw).
  // Name and gender are unknown (not in this account's library); the TTS
  // endpoint accepts it directly.
  hi: [
    {
      voiceId: "ZjaFChlI14QPkGSR18mK",
      model: ELEVENLABS_MODELS.ELEVEN_FLASH_V2_5,
      verified: false,
      name: "Hindi (ZjaFChlI)",
    },
  ],
};

/**
 * Parses an `ELEVENLABS_VOICES` JSON override into pools merged over `base`.
 * Accepts `{ lang: VoiceConfig | VoiceConfig[] }`; entries need only `voiceId`.
 * Invalid JSON or invalid entries are ignored (returns `base` untouched for
 * invalid JSON) so a typo never prevents startup.
 */
export function parseVoicesOverride(
  json: string | undefined,
  base: Record<string, VoiceConfig[]> = DEFAULT_VOICE_POOLS,
): Record<string, VoiceConfig[]> {
  const result: Record<string, VoiceConfig[]> = { ...base };
  if (!json || !json.trim()) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return result;

  for (const [lang, raw] of Object.entries(parsed as Record<string, unknown>)) {
    const defaultModel = base[lang]?.[0]?.model ?? ELEVENLABS_MODELS.ELEVEN_V3;
    const entries = Array.isArray(raw) ? raw : [raw];
    const pool: VoiceConfig[] = [];
    for (const e of entries) {
      if (!e || typeof e !== "object") continue;
      const v = e as Partial<VoiceConfig>;
      if (typeof v.voiceId !== "string" || !v.voiceId) continue;
      pool.push({
        voiceId: v.voiceId,
        model: typeof v.model === "string" && v.model ? v.model : defaultModel,
        verified: v.verified === true,
        ...(typeof v.name === "string" ? { name: v.name } : {}),
        ...(v.gender === "male" ||
        v.gender === "female" ||
        v.gender === "neutral"
          ? { gender: v.gender }
          : {}),
      });
    }
    if (pool.length > 0) result[lang] = pool;
  }
  return result;
}

/** Voice pools per language, with the optional `ELEVENLABS_VOICES` env override applied. */
export const ELEVENLABS_VOICES: Record<string, VoiceConfig[]> =
  parseVoicesOverride(process.env.ELEVENLABS_VOICES);

/** Fallback for languages without a pool: Sarah on eleven_v3 (broadest language support). */
const FALLBACK_VOICE: VoiceConfig = {
  voiceId: "EXAVITQu4vr4xnSDxMaL",
  model: ELEVENLABS_MODELS.ELEVEN_V3,
  verified: false,
  name: "Sarah (fallback)",
  gender: "female",
};

/**
 * Gets the primary (first pool entry) voice configuration for a language.
 * Falls back to eleven_v3 with Sarah voice for unsupported languages.
 */
export function getVoiceConfig(language: string): VoiceConfig {
  return ELEVENLABS_VOICES[language]?.[0] ?? FALLBACK_VOICE;
}

/** FNV-1a 32-bit hash: stable across runs and platforms. */
function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Picks a voice for a speaker from the language's pool. The same
 * (language, speakerId) always yields the same voice; different speakers
 * spread across the pool.
 */
export function pickVoice(
  language: string,
  speakerId: string,
  pools: Record<string, VoiceConfig[]> = ELEVENLABS_VOICES,
): VoiceConfig {
  const pool = pools[language];
  if (!pool || pool.length === 0) return FALLBACK_VOICE;
  return pool[hashString(speakerId) % pool.length];
}

/**
 * Selects the TTS model based on target language.
 * - Urdu requires eleven_v3 (only model with Urdu support)
 * - Arabic uses multilingual_v2 (verified quality)
 * - Other languages use flash for lowest latency
 */
export function selectTTSModel(targetLanguage: string): string {
  switch (targetLanguage) {
    case "ur":
      return ELEVENLABS_MODELS.ELEVEN_V3;
    case "ar":
      return ELEVENLABS_MODELS.ELEVEN_MULTILINGUAL_V2;
    default:
      return ELEVENLABS_MODELS.ELEVEN_FLASH_V2_5;
  }
}

/**
 * Supported languages for ElevenLabs STT (Scribe v2).
 * Scribe v2 supports 90+ languages including:
 */
export const ELEVENLABS_STT_LANGUAGES = [
  "en", // English
  "hi", // Hindi
  "ar", // Arabic
  "ur", // Urdu
  "es", // Spanish
  "fr", // French
  "de", // German
  "it", // Italian
  "pt", // Portuguese
  "ru", // Russian
  "ja", // Japanese
  "ko", // Korean
  "zh", // Chinese
  "nl", // Dutch
  "pl", // Polish
  "tr", // Turkish
  "vi", // Vietnamese
  "th", // Thai
  "id", // Indonesian
  "ms", // Malay
  "ta", // Tamil
  "te", // Telugu
  "bn", // Bengali
  "gu", // Gujarati
  "mr", // Marathi
  "pa", // Punjabi
  // ... and many more
];

/**
 * Supported languages for ElevenLabs TTS.
 * eleven_v3 supports 70+ languages.
 * eleven_flash_v2_5 supports 32 languages (NO Urdu).
 */
export const ELEVENLABS_TTS_LANGUAGES = [
  "en", // English
  "hi", // Hindi
  "ar", // Arabic
  "ur", // Urdu (eleven_v3 only)
  "es", // Spanish
  "fr", // French
  "de", // German
  "it", // Italian
  "pt", // Portuguese
  "ru", // Russian
  "ja", // Japanese
  "ko", // Korean
  "zh", // Chinese
  "nl", // Dutch
  "pl", // Polish
  "tr", // Turkish
  "vi", // Vietnamese
  "th", // Thai
  "id", // Indonesian
  "ta", // Tamil
  // ... and many more
];

/**
 * ElevenLabs rate limits (Creator Plan - $22/mo).
 */
export const ELEVENLABS_RATE_LIMITS = {
  /** TTS concurrent requests (v2/v3 models) */
  TTS_CONCURRENCY_V2_V3: 5,
  /** TTS concurrent requests (Flash model) */
  TTS_CONCURRENCY_FLASH: 10,
  /** STT concurrent requests (batch) */
  STT_CONCURRENCY: 20,
  /** Realtime (WebSocket) STT concurrent sessions */
  STT_REALTIME_CONCURRENCY: 15,
  /** Monthly credits */
  MONTHLY_CREDITS: 100_000,
};

/**
 * Default ElevenLabs configuration.
 */
export interface ElevenLabsConfig {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export const DEFAULT_ELEVENLABS_CONFIG: Omit<ElevenLabsConfig, "apiKey"> = {
  baseUrl: ELEVENLABS_API.BASE_URL,
  timeoutMs: 30000,
};
