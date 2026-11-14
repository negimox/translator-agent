import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MizanTranslation } from "../src/providers/mizan/MizanTranslation";
import { translateToStream } from "../src/providers/translateStream";
import type { TranslationRequest } from "../src/providers/types";

type Handler = (req: http.IncomingMessage, body: any, res: http.ServerResponse) => void;

async function withServer<T>(
  handler: Handler,
  fn: (baseUrl: string, seen: Array<{ headers: http.IncomingHttpHeaders; body: any }>) => Promise<T>,
): Promise<T> {
  const seen: Array<{ headers: http.IncomingHttpHeaders; body: any }> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ headers: req.headers, body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const ev = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

const REQ: TranslationRequest = {
  text: "How are you feeling today?",
  sourceLanguage: "en",
  targetLanguage: "hi",
  context: {
    history: [{ speaker: "Speaker 1", source: "Hello doctor" }],
    glossary: { Dolo: "Dolo" },
  },
};

function mizan(baseUrl: string, extra: Record<string, unknown> = {}) {
  return new MizanTranslation({
    username: "u",
    password: "p",
    baseUrl,
    timeoutMs: 5000,
    streaming: true,
    ...extra,
  });
}

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("translateStream is only exposed when streaming is enabled", () => {
  const on = new MizanTranslation({ username: "u", password: "p", streaming: true });
  const off = new MizanTranslation({ username: "u", password: "p" });
  assert.equal(typeof on.translateStream, "function");
  assert.notEqual(typeof off.translateStream, "function");
});

test("incremental: chunks are yielded as they arrive, tags filtered", async () => {
  await withServer(
    async (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(ev("<think>short</think>\n<trans"));
      await sleep(40);
      res.write(ev("late>आपको आज "));
      await sleep(40);
      res.write(ev("कैसा लग रहा है?</tra"));
      await sleep(40);
      res.write(ev("nslate>"));
      res.write("data: [DONE]\n\n");
      res.end();
    },
    async (baseUrl, seen) => {
      const p = mizan(baseUrl);
      const stamps: number[] = [];
      const pieces: string[] = [];
      const t0 = Date.now();
      for await (const piece of p.translateStream!(REQ)) {
        pieces.push(piece);
        stamps.push(Date.now() - t0);
      }
      assert.equal(pieces.join(""), "आपको आज कैसा लग रहा है?");
      assert.ok(pieces.length >= 2, `expected multiple pieces, got ${JSON.stringify(pieces)}`);
      assert.ok(stamps[stamps.length - 1] - stamps[0] >= 30, "pieces should arrive over time");

      // Request shape
      const sent = seen[0];
      assert.equal(sent.body.stream, true);
      assert.equal(sent.body.max_tokens, 512);
      assert.equal(sent.body.model, "Qwen/Qwen2.5-7B-Instruct");
      assert.equal(sent.headers["x-llm-passthrough"], "true");
      assert.equal(sent.headers.accept, "text/event-stream");
      assert.match(String(sent.headers.authorization), /^Basic /);
      assert.match(sent.body.messages[0].content, /Hello doctor/);
      assert.match(sent.body.messages[0].content, /Dolo/);
      const last = sent.body.messages[sent.body.messages.length - 1];
      assert.equal(last.content, "[TRANSLATE]\nHow are you feeling today?\n[/TRANSLATE]");
    },
  );
});

test("buffered: everything arrives in one write, same text", async () => {
  await withServer(
    (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        ev("<think>x</think><translate>नमस्ते") + ev("</translate>") + "data: [DONE]\n\n",
      );
    },
    async (baseUrl) => {
      const out = await collect(mizan(baseUrl).translateStream!(REQ));
      assert.equal(out.join(""), "नमस्ते");
    },
  );
});

test("server ignoring stream:true and returning JSON still works", async () => {
  await withServer(
    (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "<think>r</think><translate>नमस्ते</translate>" } }],
        }),
      );
    },
    async (baseUrl) => {
      const out = await collect(mizan(baseUrl).translateStream!(REQ));
      assert.deepEqual(out, ["नमस्ते"]);
    },
  );
});

test("direct variant streams bare text and sends no think instruction", async () => {
  await withServer(
    (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(ev("आपको ") + ev("आज कैसा लग रहा है?") + "data: [DONE]\n\n");
    },
    async (baseUrl, seen) => {
      const out = await collect(mizan(baseUrl, { promptVariant: "direct" }).translateStream!(REQ));
      assert.equal(out.join(""), "आपको आज कैसा लग रहा है?");
      assert.doesNotMatch(seen[0].body.messages[0].content, /first think step-by-step/);
    },
  );
});

test("404 on the primary model retries with the fallback model before any chunk", async () => {
  await withServer(
    (_req, body, res) => {
      if (body.model === "primary-model") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "model not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(ev("<translate>ठीक है</translate>") + "data: [DONE]\n\n");
    },
    async (baseUrl, seen) => {
      const p = mizan(baseUrl, { modelName: "primary-model", fallbackModelName: "backup-model" });
      const out = await collect(p.translateStream!(REQ));
      assert.equal(out.join(""), "ठीक है");
      assert.deepEqual(
        seen.map((s) => s.body.model),
        ["primary-model", "backup-model"],
      );
    },
  );
});

test("404 without a fallback model rejects", async () => {
  await withServer(
    (_req, _body, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
    },
    async (baseUrl) => {
      await assert.rejects(collect(mizan(baseUrl).translateStream!(REQ)), (e: any) => {
        assert.equal(e.name, "ProviderError");
        assert.equal(e.statusCode, 404);
        return true;
      });
    },
  );
});

test("HTTP 500 rejects before any text", async () => {
  await withServer(
    (_req, _body, res) => {
      res.writeHead(500);
      res.end("oops");
    },
    async (baseUrl) => {
      await assert.rejects(collect(mizan(baseUrl).translateStream!(REQ)), (e: any) => {
        assert.equal(e.statusCode, 500);
        assert.equal(e.retryable, true);
        return true;
      });
    },
  );
});

test("mid-stream connection error: earlier text was yielded, then it throws", async () => {
  await withServer(
    async (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(ev("<translate>आपको आज "));
      await sleep(30);
      res.socket?.destroy();
    },
    async (baseUrl) => {
      const got: string[] = [];
      let error: unknown;
      try {
        for await (const piece of mizan(baseUrl).translateStream!(REQ)) got.push(piece);
      } catch (e) {
        error = e;
      }
      assert.equal(got.join(""), "आपको आज");
      assert.ok(error, "expected an error after the partial text");
      assert.equal((error as any).name, "ProviderError");
    },
  );
});

test("mid-stream error event throws after partial text", async () => {
  await withServer(
    (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(ev("<translate>partial ") + 'data: {"error":"upstream died"}\n\n');
    },
    async (baseUrl) => {
      const got: string[] = [];
      await assert.rejects(
        (async () => {
          for await (const piece of mizan(baseUrl).translateStream!(REQ)) got.push(piece);
        })(),
        /upstream died/,
      );
      assert.equal(got.join(""), "partial");
    },
  );
});

test("stream with only reasoning (no speakable text) throws", async () => {
  await withServer(
    (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(ev("<think>hmm</think>") + "data: [DONE]\n\n");
    },
    async (baseUrl) => {
      await assert.rejects(collect(mizan(baseUrl).translateStream!(REQ)), /no translation text/);
    },
  );
});

test("timeout aborts a stalled stream", async () => {
  await withServer(
    async (_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(ev("<translate>a "));
      await sleep(600);
      res.end();
    },
    async (baseUrl) => {
      await assert.rejects(collect(mizan(baseUrl, { timeoutMs: 150 }).translateStream!(REQ)));
    },
  );
});

test("translateToStream falls back to translate() for providers without translateStream", async () => {
  await withServer(
    (_req, body, res) => {
      assert.equal(body.stream, false);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "<translate>ठीक है</translate>" } }] }));
    },
    async (baseUrl) => {
      const p = new MizanTranslation({ username: "u", password: "p", baseUrl, timeoutMs: 5000 });
      assert.equal(typeof p.translateStream, "undefined");
      assert.deepEqual(await collect(translateToStream(p, REQ)), ["ठीक है"]);
    },
  );
});

test("translateToStream uses translateStream when present", async () => {
  const provider: any = {
    name: "s",
    supportedLanguagePairs: [],
    translate: async () => ({ text: "whole" }),
    translateStream: async function* () {
      yield "a";
      yield "b";
    },
  };
  assert.deepEqual(await collect(translateToStream(provider, REQ)), ["a", "b"]);
});

test("buildRequest is identical for stream and non-stream except the flag", () => {
  const p = new MizanTranslation({ username: "u", password: "p" });
  const a = p.buildRequest(REQ, "m", false);
  const b = p.buildRequest(REQ, "m", true);
  assert.deepEqual({ ...a, stream: true }, b);
  assert.equal(a.max_tokens, 512);
});
