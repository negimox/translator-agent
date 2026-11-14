/**
 * Index exports for the audio module.
 *
 * Phase 3 additions:
 * - ChunkAggregator: VAD-driven audio chunking
 * - WavEncoder: Float32 to WAV encoding
 * - AudioBridge: Node.js ↔ Browser audio bridge
 */

// Phase 2 components
export { AudioManager, AudioHealth } from "./AudioContextManager";
export { HeartbeatMonitor } from "./HeartbeatMonitor";

// Phase 3 components

export {
  encodeWav,
  validateWav,
  generateTestTone,
  WavMetadata,
} from "./WavEncoder";
export {
  AudioBridge,
  AudioBridgeConfig,
  DEFAULT_BRIDGE_CONFIG,
} from "./AudioBridge";

// Phase 7.2: media-socket based capture and mixed output
export { MediaAudioBridge, MediaAudioChunk } from "./MediaAudioBridge";
export {
  OutputMixer,
  OutputMixerOptions,
  LinearResampler,
  resampleTo48k,
} from "./OutputMixer";
