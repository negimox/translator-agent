/**
 * Chooses the translation engine for an agent (Phase 7.2).
 *
 *  - ENGINE=legacy  -> the existing mixed-stream TranslationPipeline.
 *  - ENGINE=cascade -> an EngineFactory (one engine per speaker) plus the
 *    shared rate limiter objects, which SpeakerSessionManager needs for
 *    updateRateLimit().
 *
 * Like createTranslationPipeline, this is free of Chrome so it is unit-testable.
 */

import { AgentConfig } from "../config";
import { buildCascadeEngine } from "../engine/cascade/CascadeEngine";
import type { EngineFactory } from "../engine/types";
import {
  CircuitBreaker,
  DEFAULT_PIPELINE_CONFIG,
  TokenBucket,
  TokenWaitQueue,
  TranslationPipeline,
} from "../mizan";
import { ProviderFactory } from "../providers";
import { createTranslationPipeline } from "./createTranslationPipeline";

export type CreateEngineResult =
  | { kind: "legacy"; pipeline: TranslationPipeline }
  | {
      kind: "cascade";
      factory: EngineFactory;
      tokenBucket: TokenBucket;
      tokenWaitQueue: TokenWaitQueue;
    }
  | { error: string };

export function createEngineFactory(
  config: AgentConfig,
  getFactory: () => ProviderFactory,
): CreateEngineResult {
  if (config.engine !== "cascade") {
    const result = createTranslationPipeline(config, getFactory);
    return "pipeline" in result
      ? { kind: "legacy", pipeline: result.pipeline }
      : result;
  }

  if (!config.elevenLabsApiKey) {
    return {
      error: "ELEVENLABS_API_KEY not set - realtime STT and TTS unavailable",
    };
  }

  try {
    const providerFactory = getFactory();
    // Surface missing translation credentials now rather than on first segment.
    providerFactory.getTranslationProvider();

    const tokenBucket = new TokenBucket({
      capacity: config.tokenBucketCapacity,
      refillRate: config.tokenBucketRefillRate,
    });
    const tokenWaitQueue = new TokenWaitQueue(tokenBucket, {
      maxPending: config.maxPendingSegments,
      maxWaitMs: DEFAULT_PIPELINE_CONFIG.maxTokenWaitMs,
    });
    const circuitBreaker = new CircuitBreaker({
      errorThreshold: config.circuitBreakerErrorThreshold,
      errorWindowMs: config.circuitBreakerWindowMs,
      openTimeoutMs: config.circuitBreakerOpenTimeoutMs,
    });
    const deps = {
      config,
      providerFactory,
      tokenBucket,
      tokenWaitQueue,
      circuitBreaker,
    };
    return {
      kind: "cascade",
      factory: (ctx) => buildCascadeEngine(ctx, deps),
      tokenBucket,
      tokenWaitQueue,
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
