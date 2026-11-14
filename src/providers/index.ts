/**
 * Provider Module Exports (Phase 7.1)
 *
 * Unified exports for STT, Translation, and TTS providers.
 */

// Types
export {
  IRealtimeSTTProvider,
  ITranslationProvider,
  ITTSProvider,
  ITTSStream,
  TranslationContext,
  STTRequest,
  STTResponse,
  TranslationRequest,
  TranslationResponse,
  TTSRequest,
  TTSResponse,
  ProviderError,
  VoiceConfig,
  ProviderConfig,
} from "./types";

// Factory
export {
  ProviderFactory,
  ProviderFactoryConfig,
  STTProviderType,
  TranslationProviderType,
  TTSProviderType,
  initializeProviderFactory,
  getProviderFactory,
} from "./ProviderFactory";

// ElevenLabs
export { ElevenLabsRealtimeSTT } from "./elevenlabs/ElevenLabsRealtimeSTT";
export { ElevenLabsTTS } from "./elevenlabs/ElevenLabsTTS";
export { ElevenLabsLiveSTT, ElevenLabsLiveSTTOptions } from "./elevenlabs/ElevenLabsLiveSTT";
export {
  ElevenLabsDialogueTTS,
  ElevenLabsDialogueTTSOptions,
  openDialogueStream,
} from "./elevenlabs/ElevenLabsDialogueTTS";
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
} from "./elevenlabs/config";

// Mizan
export {
  MizanTranslation,
  MizanTranslationConfig,
  DEFAULT_MIZAN_TRANSLATION_CONFIG,
} from "./mizan/MizanTranslation";

// DeepL
export {
  DeepLTranslation,
  DeepLTranslationConfig,
  DEFAULT_DEEPL_CONFIG,
} from "./deepl/DeepLTranslation";

// Fallback composite
export { FallbackTranslation } from "./FallbackTranslation";

// Phase 7.2: streaming, context-aware translation
export { translateToStream } from "./translateStream";
export { loadGlossary } from "./glossary";
export { parseSSE } from "./mizan/sse";
export { TranslateTagStream } from "./mizan/TranslateTagStream";
export { renderPrompt, validateTargetScript } from "./mizan/translationPrompts";
export type { PromptVariant, RenderedPrompt } from "./mizan/translationPrompts";
export { cleanTranslationOutput } from "./mizan/MizanTranslation";
export { buildDeepLContext } from "./deepl/DeepLTranslation";
