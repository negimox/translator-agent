import test from "node:test";
import assert from "node:assert/strict";
import { parseSSE } from "../src/providers/mizan/sse";

const enc = new TextEncoder();

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const ev = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

test("yields delta content and stops at [DONE]", async () => {
  const out = await collect(
    parseSSE(streamOf([ev("Hel"), ev("lo"), "data: [DONE]\n\n", ev("ignored")])),
  );
  assert.deepEqual(out, ["Hel", "lo"]);
});

test("tolerates a JSON object split across network chunks", async () => {
  const full = ev("Namaste") + ev(" duniya") + "data: [DONE]\n\n";
  for (let i = 1; i < full.length; i++) {
    const out = await collect(parseSSE(streamOf([full.slice(0, i), full.slice(i)])));
    assert.deepEqual(out.join(""), "Namaste duniya", `split at ${i}`);
  }
});

test("handles multi-byte characters split across chunks", async () => {
  const bytes = enc.encode(ev("नमस्ते") + "data: [DONE]\n\n");
  for (let i = 1; i < bytes.length; i += 3) {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, i));
        c.enqueue(bytes.slice(i));
        c.close();
      },
    });
    assert.equal((await collect(parseSSE(body))).join(""), "नमस्ते", `split at ${i}`);
  }
});

test("accepts CRLF separators, comments, event/id lines and role-only deltas", async () => {
  const body =
    ": keep-alive\r\n\r\n" +
    'event: message\r\nid: 1\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n' +
    'data: {"choices":[{"delta":{"content":"A"}}]}\r\n\r\n' +
    'data:{"choices":[{"delta":{"content":"B"}}]}\r\n\r\n' +
    "data: [DONE]\r\n\r\n";
  assert.deepEqual(await collect(parseSSE(streamOf([body]))), ["A", "B"]);
});

test("flushes a final event lacking the trailing blank line", async () => {
  const body = ev("A") + 'data: {"choices":[{"delta":{"content":"B"}}]}';
  assert.deepEqual(await collect(parseSSE(streamOf([body]))), ["A", "B"]);
});

test("skips malformed JSON events", async () => {
  const body = ev("A") + "data: {not json\n\n" + ev("B");
  assert.deepEqual(await collect(parseSSE(streamOf([body]))), ["A", "B"]);
});

test("throws on an error event", async () => {
  const body = ev("A") + 'data: {"error":{"message":"boom"}}\n\n';
  await assert.rejects(collect(parseSSE(streamOf([body]))), /boom/);
});

test("accepts async iterables of strings", async () => {
  async function* gen() {
    yield ev("x");
    yield "data: [DONE]\n\n";
  }
  assert.deepEqual(await collect(parseSSE(gen())), ["x"]);
});

test("cancels the underlying stream on early exit", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(enc.encode(ev("tick")));
    },
    cancel() {
      cancelled = true;
    },
  });
  for await (const _ of parseSSE(body)) break;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cancelled, true);
});
