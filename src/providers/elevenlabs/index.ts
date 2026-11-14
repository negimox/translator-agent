/**
 * ElevenLabs Module Exports
 */

export { ElevenLabsRealtimeSTT } from "./ElevenLabsRealtimeSTT";
export { ElevenLabsTTS } from "./ElevenLabsTTS";
export { ElevenLabsLiveSTT, ElevenLabsLiveSTTOptions } from "./ElevenLabsLiveSTT";
export {
  ElevenLabsDialogueTTS,
  ElevenLabsDialogueTTSOptions,
  openDialogueStream,
} from "./ElevenLabsDialogueTTS";
export {
  ElevenLabsConfig,
  ELEVENLABS_API,
  ELEVENLABS_MODELS,
  ELEVENLABS_STT_MODELS,
  ELEVENLABS_VOICES,
  ELEVENLABS_STT_LANGUAGES,
  ELEVENLABS_TTS_LANGUAGES,
  ELEVENLABS_RATE_LIMITS,
  getVoiceConfig,
  pickVoice,
  selectTTSModel,
  DEFAULT_ELEVENLABS_CONFIG,
} from "./config";
