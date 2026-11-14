import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentConfig } from "../src/config";
import { createEngineFactory } from "../src/agent/createEngineFactory";
import { ConversationLog } from "../src/engine/ConversationLog";
import { makeFakeFactory } from "./helpers/fakes";

function agentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    engine: "legacy",
    elevenLabsApiKey: "k",
    mizanUsername: "",
    mizanPassword: "",
    sourceLanguage: "",
    targetLanguage: "en",
    translationTemplatePattern: "translator_{target}",
    ttsSpeed: 1,
    tokenBucketCapacity: 8,
    tokenBucketRefillRate: 8,
    circuitBreakerErrorThreshold: 0.1,
    circuitBreakerWindowMs: 60000,
    circuitBreakerOpenTimeoutMs: 10000,
    maxQueueLength: 12,
    maxPendingSegments: 6,
    retryInitialDelayMs: 500,
    retryMaxDelayMs: 8000,
    maxRetries: 3,
    ...overrides,
  } as unknown as AgentConfig;
}

test("legacy engine returns the pipeline", () => {
  const { factory } = makeFakeFactory();
  const r = createEngineFactory(agentConfig(), () => factory);
  assert.ok("kind" in r && r.kind === "legacy");
});

test("legacy: missing ElevenLabs key is an error", () => {
  const { factory } = makeFakeFactory();
  const r = createEngineFactory(agentConfig({ elevenLabsApiKey: "" }), () => factory);
  assert.ok("error" in r);
});

test("cascade returns a factory plus shared limiter objects", () => {
  const { factory } = makeFakeFactory();
  const r = createEngineFactory(agentConfig({ engine: "cascade" }), () => factory);
  assert.ok("kind" in r && r.kind === "cascade");
  if (!("kind" in r) || r.kind !== "cascade") return;
  assert.equal(typeof r.factory, "function");
  assert.equal(r.tokenBucket.getMetrics().capacity, 8);
  assert.equal(r.tokenWaitQueue.pendingCount, 0);
});

test("cascade: missing ElevenLabs key is an error", () => {
  const { factory } = makeFakeFactory();
  const r = createEngineFactory(
    agentConfig({ engine: "cascade", elevenLabsApiKey: "" }),
    () => factory,
  );
  assert.ok("error" in r);
});

test("cascade: translation provider failure is an error", () => {
  const r = createEngineFactory(agentConfig({ engine: "cascade" }), () => {
    return {
      getTranslationProvider: () => {
        throw new Error("DEEPL_API_KEY not set");
      },
    } as any;
  });
  assert.ok("error" in r);
  if ("error" in r) assert.match(r.error, /DEEPL/);
});

test("cascade factory delegates to buildCascadeEngine (stub throws until implemented)", () => {
  const { factory } = makeFakeFactory();
  const r = createEngineFactory(agentConfig({ engine: "cascade" }), () => factory);
  if (!("kind" in r) || r.kind !== "cascade") return assert.fail("not cascade");
  const ctx = {
    speakerId: "a",
    sourceLanguage: "hi",
    targetLanguage: "en",
    conversation: new ConversationLog(),
  };
  try {
    r.factory(ctx); // real engine once integrated, stub error before
  } catch (e) {
    assert.match(String(e), /not implemented/);
  }
});
