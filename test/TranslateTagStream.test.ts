import test from "node:test";
import assert from "node:assert/strict";
import { TranslateTagStream } from "../src/providers/mizan/TranslateTagStream";
import { cleanTranslationOutput } from "../src/providers/mizan/MizanTranslation";
import { OUTPUT_CASES } from "./helpers/translationOutputCases";

function run(chunks: string[]): { pieces: string[]; text: string } {
  const f = new TranslateTagStream();
  const pieces: string[] = [];
  for (const c of chunks) {
    const o = f.push(c);
    if (o) pieces.push(o);
  }
  const tail = f.end();
  if (tail) pieces.push(tail);
  return { pieces, text: pieces.join("") };
}

function everyChunking(input: string): string[][] {
  const chars = Array.from(input);
  const result: string[][] = [[input], chars];
  // every single split point
  for (let i = 1; i < chars.length; i++) {
    result.push([chars.slice(0, i).join(""), chars.slice(i).join("")]);
  }
  // every two split points for short inputs
  if (chars.length <= 40) {
    for (let i = 1; i < chars.length; i++) {
      for (let j = i + 1; j < chars.length; j++) {
        result.push([
          chars.slice(0, i).join(""),
          chars.slice(i, j).join(""),
          chars.slice(j).join(""),
        ]);
      }
    }
  }
  return result;
}

for (const [input, expected] of OUTPUT_CASES) {
  test(`shared table: clean() == ${JSON.stringify(expected)} for ${JSON.stringify(input)}`, () => {
    assert.equal(cleanTranslationOutput(input), expected);
  });

  test(`shared table: stream matches under every chunking: ${JSON.stringify(input)}`, () => {
    for (const chunks of everyChunking(input)) {
      const { text } = run(chunks);
      assert.equal(text, expected, `chunks=${JSON.stringify(chunks)}`);
    }
  });
}

test("tags split across chunks never leak", () => {
  const input = "<think>reasoning here</think>\n<translate>Hello world</translate>";
  for (const chunks of everyChunking(input).slice(0, 200)) {
    const { pieces } = run(chunks);
    for (const p of pieces) {
      assert.ok(!/[<>]/.test(p), `leaked markup in ${JSON.stringify(p)} for ${JSON.stringify(chunks)}`);
      assert.ok(!/think|translate/i.test(p));
    }
  }
});

test("emits incrementally inside <translate>", () => {
  const { pieces } = run(["<think>x</think><transl", "ate>Hel", "lo wor", "ld</transl", "ate>"]);
  assert.deepEqual(pieces.join(""), "Hello world");
  assert.ok(pieces.length >= 2, "should emit more than one piece");
  assert.equal(pieces[0], "Hel");
});

test("direct output (no tags) streams immediately", () => {
  const f = new TranslateTagStream();
  assert.equal(f.push("नमस्ते, "), "नमस्ते,");
  assert.equal(f.push("आप कैसे हैं?"), " आप कैसे हैं?");
  assert.equal(f.end(), "");
});

test("unterminated <think> yields nothing", () => {
  const { text } = run(["<think>still thinking", " and thinking"]);
  assert.equal(text, "");
});

test("unterminated <translate> yields what was produced", () => {
  const { text } = run(["<translate>Hello ", "wor"]);
  assert.equal(text, "Hello wor");
});

test("text after </translate> is dropped", () => {
  const { text } = run(["<translate>A</translate>", " B C"]);
  assert.equal(text, "A");
});

test("wrapping quotes around streamed output are removed", () => {
  const { text } = run(['"Hel', 'lo"']);
  assert.equal(text, "Hello");
});

test("trailing whitespace is held, not emitted", () => {
  const f = new TranslateTagStream();
  assert.equal(f.push("Hello   "), "Hello");
  assert.equal(f.push("world  "), "   world");
  assert.equal(f.end(), "");
});
