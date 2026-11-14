import test from "node:test";
import assert from "node:assert/strict";
import { FallbackTranslation } from "../src/providers/FallbackTranslation";
import { translateToStream } from "../src/providers/translateStream";
import type { ITranslationProvider, TranslationRequest } from "../src/providers/types";

const REQ: TranslationRequest = { text: "x", sourceLanguage: "en", targetLanguage: "hi" };

function provider(
  name: string,
  opts: {
    translate?: (r: TranslationRequest) => Promise<{ text: string }>;
    stream?: (r: TranslationRequest) => AsyncIterable<string>;
    supports?: boolean;
  },
): ITranslationProvider & { calls: TranslationRequest[] } {
  const calls: TranslationRequest[] = [];
  const p: any = {
    name,
    calls,
    supportedLanguagePairs: [],
    supportsLanguagePair: () => opts.supports ?? true,
    checkHealth: async () => ({ healthy: true }),
    translate: async (r: TranslationRequest) => {
      calls.push(r);
      if (!opts.translate) throw new Error(`${name} translate failed`);
      return opts.translate(r);
    },
  };
  if (opts.stream) {
    p.translateStream = (r: TranslationRequest) => {
      calls.push(r);
      return opts.stream!(r);
    };
  }
  return p;
}

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const x of it) out.push(x);
  return out;
}

test("primary streams: pieces pass through, secondary untouched", async () => {
  const a = provider("A", {
    stream: async function* () {
      yield "one ";
      yield "two";
    },
  });
  const b = provider("B", { translate: async () => ({ text: "B" }) });
  const out = await collect(new FallbackTranslation(a, b).translateStream(REQ));
  assert.deepEqual(out, ["one ", "two"]);
  assert.equal(b.calls.length, 0);
});

test("primary without translateStream yields its single translate() result", async () => {
  const a = provider("A", { translate: async () => ({ text: "whole" }) });
  const b = provider("B", {});
  assert.deepEqual(await collect(new FallbackTranslation(a, b).translateStream(REQ)), ["whole"]);
});

test("primary fails before first text: secondary stream is used", async () => {
  const a = provider("A", {
    stream: async function* () {
      throw new Error("down");
    },
  });
  const b = provider("B", {
    stream: async function* () {
      yield "from B";
    },
  });
  assert.deepEqual(await collect(new FallbackTranslation(a, b).translateStream(REQ)), ["from B"]);
});

test("primary fails before first text: secondary without stream yields translate() result", async () => {
  const a = provider("A", {}); // translate throws
  const b = provider("B", { translate: async () => ({ text: "B whole" }) });
  const f = new FallbackTranslation(a, b);
  assert.deepEqual(await collect(f.translateStream(REQ)), ["B whole"]);
  assert.equal(f.getMetrics().primaryFailureCount, 1);
  assert.equal(f.getMetrics().secondarySuccessCount, 1);
});

test("mid-stream primary failure ends the segment with partial text, no secondary call", async () => {
  const a = provider("A", {
    stream: async function* () {
      yield "partial ";
      throw new Error("died");
    },
  });
  const b = provider("B", { translate: async () => ({ text: "B" }) });
  const out = await collect(new FallbackTranslation(a, b).translateStream(REQ));
  assert.deepEqual(out, ["partial "]);
  assert.equal(b.calls.length, 0);
});

test("both fail before text: rejects", async () => {
  const a = provider("A", {});
  const b = provider("B", {});
  await assert.rejects(collect(new FallbackTranslation(a, b).translateStream(REQ)), /B translate failed/);
});

test("secondary mid-stream failure ends the segment", async () => {
  const a = provider("A", {});
  const b = provider("B", {
    stream: async function* () {
      yield "b1";
      throw new Error("b died");
    },
  });
  assert.deepEqual(await collect(new FallbackTranslation(a, b).translateStream(REQ)), ["b1"]);
});

test("primary not supporting the pair goes straight to the secondary", async () => {
  const a = provider("A", { supports: false, translate: async () => ({ text: "A" }) });
  const b = provider("B", { translate: async () => ({ text: "B" }) });
  assert.deepEqual(await collect(new FallbackTranslation(a, b).translateStream(REQ)), ["B"]);
  assert.equal(a.calls.length, 0);
});

test("neither supports the pair: ProviderError", async () => {
  const a = provider("A", { supports: false });
  const b = provider("B", { supports: false });
  await assert.rejects(collect(new FallbackTranslation(a, b).translateStream(REQ)), /supports/);
});

test("context is passed through to translate() and translateStream()", async () => {
  const context = { history: [{ speaker: "S", source: "hello" }] };
  const a = provider("A", { translate: async () => ({ text: "A" }) });
  const f = new FallbackTranslation(a, provider("B", {}));
  await f.translate({ ...REQ, context, conversationContext: "legacy" });
  await collect(f.translateStream({ ...REQ, context }));
  assert.deepEqual(a.calls[0].context, context);
  assert.equal(a.calls[0].conversationContext, "legacy");
  assert.deepEqual(a.calls[1].context, context);
});

test("order is configurable: a Mizan-like primary and DeepL-like secondary", async () => {
  const mizanLike = provider("M", {
    stream: async function* () {
      yield "m";
    },
  });
  const deeplLike = provider("D", { translate: async () => ({ text: "d" }) });
  const f = new FallbackTranslation(mizanLike, deeplLike);
  assert.equal(f.name, "M→D");
  assert.deepEqual(await collect(f.translateStream(REQ)), ["m"]);
});

test("translateToStream always works on a FallbackTranslation", async () => {
  const f = new FallbackTranslation(
    provider("A", { translate: async () => ({ text: "a" }) }),
    provider("B", {}),
  );
  assert.equal(typeof f.translateStream, "function");
  assert.deepEqual(await collect(translateToStream(f, REQ)), ["a"]);
});
