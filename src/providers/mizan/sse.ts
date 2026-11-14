/**
 * Minimal Server-Sent-Events parser for OpenAI-compatible chat completion
 * streams (Phase 7.2).
 *
 * - Splits events on blank lines (LF, CRLF or CR), reads `data:` lines.
 * - Stops at the `[DONE]` sentinel.
 * - Tolerates events (and JSON objects) split across network chunks.
 * - Yields `choices[0].delta.content` strings only; empty deltas, role-only
 *   deltas, comments and unparseable events are skipped.
 * - A `{"error": ...}` payload throws.
 */

export type SSEBody =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array | string>;

function isReadableStream(body: SSEBody): body is ReadableStream<Uint8Array> {
  return typeof (body as ReadableStream<Uint8Array>).getReader === "function";
}

/** Extracts the content delta of one decoded SSE `data` payload. */
function extractDelta(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choice = (payload as { choices?: unknown[] }).choices?.[0] as
    | {
        delta?: { content?: unknown };
        text?: unknown;
        message?: { content?: unknown };
      }
    | undefined;
  if (!choice) return "";
  const v = choice.delta?.content ?? choice.text ?? choice.message?.content;
  return typeof v === "string" ? v : "";
}

/**
 * Parses an SSE byte stream and yields the content deltas.
 */
export async function* parseSSE(body: SSEBody): AsyncGenerator<string, void, undefined> {
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let done = false;

  /** Handles one raw event; returns the delta ("" for none) or null for [DONE]. */
  const handleEvent = (raw: string): string | null => {
    const dataLines: string[] = [];
    for (const line of raw.split(/\r\n|\n|\r/)) {
      if (line.startsWith("data:")) {
        const v = line.slice(5);
        dataLines.push(v.startsWith(" ") ? v.slice(1) : v);
      }
    }
    if (dataLines.length === 0) return "";
    const data = dataLines.join("\n").trim();
    if (data === "[DONE]") return null;
    if (!data) return "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return ""; // not JSON (keep-alive text etc.)
    }
    const err = (parsed as { error?: unknown } | null)?.error;
    if (err) {
      const msg =
        typeof err === "string"
          ? err
          : ((err as { message?: string }).message ?? JSON.stringify(err));
      throw new Error(`SSE error event: ${msg}`);
    }
    return extractDelta(parsed);
  };

  const chunks: AsyncIterable<Uint8Array | string> = isReadableStream(body)
    ? readerToIterable(body)
    : body;

  for await (const chunk of chunks) {
    buf +=
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });

    for (;;) {
      const m = /\r\n\r\n|\n\n|\r\r/.exec(buf);
      if (!m) break;
      const raw = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const delta = handleEvent(raw);
      if (delta === null) {
        done = true;
        break;
      }
      if (delta) yield delta;
    }
    if (done) return;
  }

  // Stream ended without a trailing blank line: flush the remainder.
  buf += decoder.decode();
  if (buf.trim()) {
    const delta = handleEvent(buf);
    if (delta) yield delta;
  }
}

/** Adapts a WHATWG reader into an async iterable that cancels on early exit. */
async function* readerToIterable(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    // Cancelling after normal completion is a no-op; on early exit or error
    // it releases the socket.
    reader.cancel().catch(() => undefined);
  }
}
