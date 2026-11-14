import test from "node:test";
import assert from "node:assert/strict";
import {
  DeepLTranslation,
  buildDeepLContext,
  DEEPL_CONTEXT_MAX_CHARS,
} from "../src/providers/deepl/DeepLTranslation";
import type { TranslationRequest } from "../src/providers/types";

const realFetch = globalThis.fetch;

function mockFetch(): { bodies: any[]; restore: () => void } {
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({ translations: [{ detected_source_language: "EN", text: " नमस्ते " }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  return { bodies, restore: () => (globalThis.fetch = realFetch) };
}

const base: TranslationRequest = { text: "Hello", sourceLanguage: "en", targetLanguage: "hi" };

test("sends last source-language turns as DeepL's context field", async () => {
  const m = mockFetch();
  try {
    const p = new DeepLTranslation({ apiKey: "k:fx" });
    const r = await p.translate({
      ...base,
      context: {
        history: [
          { speaker: "S1", source: "Do you have a fever?", target: "क्या आपको बुखार है?" },
          { speaker: "S2", source: "Yes since yesterday" },
        ],
        alreadySpoken: "जी हाँ",
        glossary: { Dolo: "Dolo" },
      },
    });
    assert.equal(r.text, "नमस्ते");
    assert.equal(m.bodies[0].context, "Do you have a fever? Yes since yesterday");
    assert.deepEqual(m.bodies[0].text, ["Hello"]);
    assert.equal(m.bodies[0].target_lang, "HI");
  } finally {
    m.restore();
  }
});

test("omits context when there is no history", async () => {
  const m = mockFetch();
  try {
    const p = new DeepLTranslation({ apiKey: "k:fx" });
    await p.translate(base);
    await p.translate({ ...base, context: { history: [] } });
    await p.translate({ ...base, context: { history: [{ speaker: "S", source: "   " }] } });
    await p.translate({ ...base, conversationContext: "legacy string is not sent" });
    for (const b of m.bodies) assert.equal("context" in b, false);
  } finally {
    m.restore();
  }
});

test("context is capped, keeping the most recent turns", () => {
  const turns = Array.from({ length: 10 }, (_, i) => ({
    speaker: "S",
    source: `turn ${i} ` + "x".repeat(90),
  }));
  const c = buildDeepLContext({ history: turns })!;
  assert.ok(c.length <= DEEPL_CONTEXT_MAX_CHARS);
  assert.ok(c.includes("turn 9"));
  assert.ok(!c.includes("turn 0"));
});

test("a single over-long turn is truncated from the front", () => {
  const c = buildDeepLContext({ history: [{ speaker: "S", source: "word ".repeat(400) }] })!;
  assert.ok(c.length <= DEEPL_CONTEXT_MAX_CHARS);
  assert.ok(c.length > 0);
});

test("no streaming on DeepL", () => {
  const p = new DeepLTranslation({ apiKey: "k:fx" });
  assert.equal(typeof (p as any).translateStream, "undefined");
});
