# Phase 7.2 — Natural Voice, Context-Aware Translation, Full Streaming

Date: 2026-11-14
Scope: `translator-agent/` only. No changes to `jitsi-meet`, JVB, Prosody or the orchestrator's spawn logic.
Status: Tasks 0–9 implemented behind `ENGINE=cascade` (default still `legacy`); Task 10 validation, switch-over and clean-up pending live testing. DeepL is the primary translation provider.

---

## 1. Goals

| # | Problem today | Target |
|---|---|---|
| G1 | Translated voice sounds flat and robotic | Expressive real-time voice, continuous across sentences, full-band audio |
| G2 | Translation loses the speaker's intent | Translator sees the conversation and whole clauses, never isolated fragments |
| G3 | Only STT streams; everything after it is request/response | Audio and text stream end to end: capture → STT → translation → TTS → published track |
| G4 | One mixed audio stream per agent | One pipeline per source speaker |
| G5 | Engine is hard-wired | One "audio in, audio out" interface so Gemini Live Translate can be added later as a second engine |

Non-goals: voice cloning of participants, changing the subscription/ducking model, replacing headless Chrome, barge-in handling.

---

## 2. What stays exactly as it is

These were verified against the plan and the code and are not touched:

- **Phase 1 / 6 / 6.5 (client):** `translation/middleware.ts`, `setAudioSubscriptionMode` with Exclude lists, `spokenLanguage` presence property, ducking to 15%.
- **Phase 2:** Chrome launch flags, bot page, `JitsiConnection`, health server.
- **Phase 5 publish path:** `overrideGetUserMedia()` → `JitsiMeetJS.createLocalTracks()` → `room.addTrack()`. Only the node feeding the `MediaStreamDestination` changes.
- **Phase 6.5 (bot):** `updateBotAudioSubscription()`, `isTranslatorParticipant()`, `isSameLanguageParticipant()`. The new per-speaker capture reuses these same checks.
- **Phase 7:** webhooks, `ConferenceTracker`, `SpawnController`, `AgentManager`, watchdog, `agent-ready` and `rate-limit-update` IPC. `AgentManager` already forwards `...process.env` to children, so new env vars reach agents without code changes.
- **Agent identity:** still one `translator-<lang>` participant per target language, publishing one track.

---

## 3. Findings that shape the design

From the code:

1. **Output is band-limited to 8 kHz.** `AudioContextManager.initialize()` creates a single `new AudioContext({ sampleRate: 16000 })` and the published `MediaStreamDestination` belongs to it. TTS is requested as `mp3_44100_128` and then resampled down to 16 kHz on decode. This alone removes most of the "air" from any voice, whatever the TTS model.
2. **Capture is mixed.** Every non-excluded participant is connected to the same `captureWorklet`, so one STT session hears everyone.
3. **Capture transport is JSON over CDP.** Each 128-sample frame is converted with `Array.from()` and sent through `page.exposeFunction` (about 125 calls per second), then rebuilt with `Object.values()` in `AudioBridge`.
4. **Silence is streamed to STT for the whole meeting.** `AudioBridge` forwards every frame.
5. **Translation is context-free.** `TranslationPipeline` sets `useConversationContext: false` and nothing enables it. DeepL's `context` parameter is not sent.
6. **TTS is isolated per sentence.** `ElevenLabsTTS.synthesize()` sends no `previous_text`; `synthesizeStream()` is never called.
7. **Translated text is never logged**, so quality cannot be reviewed from logs.
8. **`BotPageServer` listens on all interfaces** (`app.listen(port)`), exposing `/tts/:id` beyond localhost.

From the current ElevenLabs docs (the local `ElevenLabs_Documentation.md` predates these):

9. **`scribe_v3_live`** succeeds `scribe_v2_realtime`. It adds `commit_strategy=turn_prediction` (commit when the model predicts the speaker finished) and `multilang_mode=true` (mid-sentence language switches kept in their own script). The docs state the official SDKs do not support these yet, so a raw WebSocket client is needed.
10. **`eleven_v4_turbo`** is described as the most expressive real-time model: about 100 ms median latency, 90+ languages including Hindi, Arabic and Urdu. It is served over the **Text to Dialogue WebSocket** (`wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input`), one voice per connection, 20 s inactivity timeout with `keep_alive`.
11. **Creator plan concurrency:** 15 realtime STT sessions, 10 Flash, 5 Multilingual v2. Dialogue WebSocket sessions come from a separate pool whose size is not documented.

Not verified, resolved in Task 0: whether `eleven_v4_turbo` and `scribe_v3_live` are enabled on the Creator plan, their credit cost, whether the dialogue WebSocket accepts PCM output formats and `language_code`, and the dialogue session pool size.

---

## 4. Target architecture

```
Browser (bot page)                         Node (agent)
──────────────────                         ────────────
participant A track ─► worklet(A) ─┐
participant B track ─► worklet(B) ─┼─ binary WS /media ─► MediaSocket
                                   │   (Int16 PCM 16 kHz,     │
                                   │    tagged by speaker)    ▼
                                   │                  SpeakerSessionManager
                                   │                   ├─ session(A) ─► SpeechTranslationEngine
                                   │                   └─ session(B) ─► SpeechTranslationEngine
                                   │                                        │
                                   │                 CascadeEngine (this plan):
                                   │                  STT (scribe_v3_live, turn prediction)
                                   │                   → Segmenter (clause-level)
                                   │                   → streaming LLM translation + context
                                   │                   → streaming TTS (eleven_v4_turbo)
                                   │                                        │
playback worklet (48 kHz ctx) ◄────┴─ binary WS /media ◄─ OutputMixer (one speaker at a time)
        │
        ▼
MediaStreamDestination (48 kHz) ─► JitsiLocalTrack ─► JVB ─► subscribers
```

One `SpeechTranslationEngine` instance per source speaker. A future `GeminiLiveEngine` implements the same interface and replaces only the box labelled `CascadeEngine`.

---

## 5. Decisions needed from you

| # | Decision | Recommendation |
|---|---|---|
| D1 | LLM for translation | **Decided: Mizan Labs** (no Claude). Uses the existing OpenAI-compatible passthrough on `POST /chat/completions` with the `X-LLM-Passthrough` header. The swagger names the model as `Qwen/Qwen2.5-7B-Instruct`. |
| D2 | Which provider is primary | **Open until Task 0B.** Mizan (with context) and DeepL (with context) are both kept; the probe produces a side-by-side sheet for you to judge. `TRANSLATION_PROVIDER` then becomes `mizan-with-deepl-fallback` or stays `deepl-with-mizan-fallback`. |
| D3 | Voices | **Agreed.** One voice pool per language in `ELEVENLABS_VOICES`; each speaker gets a stable voice from the pool. You pick the voice IDs after Task 0A lists what your account has for hi/ar/ur. |
| D4 | Mizan translation | **Decided: kept**, and upgraded (streaming, context, new prompts) in Task 7. |

A caution on D1/D2: you previously rated Mizan's translations poorly, and the model is a small one. Two things change in this plan that should help it — it will receive whole clauses instead of fragments (the earlier `docs/analysis.md` named fragments as the main cause of its hallucinations), and it will see the conversation. Whether that is enough is exactly what Task 0B measures before anything depends on it.

Implementation can start on Tasks 1–4 without the open decision.

---

## 6. Tasks

Each task is independently shippable behind `ENGINE=legacy|cascade` (default `legacy` until Task 10). Existing tests keep passing at every step.

### Task 0 — Capability probes (no production code)

**Why:** several design choices depend on account-level facts the docs do not state. Two scripts, both run manually, both read credentials from `.env` and never print them.

#### Task 0A — ElevenLabs

**Add** `scripts/probe-elevenlabs.ts` (prints a report, changes nothing):

1. `GET /v1/models` → confirm `eleven_v4_turbo`, `eleven_v3_conversational`, `scribe_v3_live` are usable on this key.
2. Open the dialogue WebSocket with `model_id=eleven_v4_turbo` and try `output_format=pcm_48000`, then `pcm_24000`, then `mp3_44100_128`; record which are accepted and the time to first audio for a Hindi, an Arabic and an Urdu sentence.
3. Open the realtime STT socket with `model_id=scribe_v3_live&commit_strategy=turn_prediction&multilang_mode=true`; feed a file from `debug_chunks/`; record whether commits arrive and whether a client `commit: true` is also accepted in that mode.
4. Read `/v1/user/subscription` before and after to derive credits per character and per STT minute.
5. List voices verified for `hi`, `ar`, `ur`.

#### Task 0B — Mizan Labs LLM

**Add** `scripts/probe-mizan.ts`. It reuses the request shape from `MizanTranslation.executeTranslation()` (Basic auth, `X-LLM-Passthrough: true`, OpenAI-style body) and writes its results to `docs/probe/mizan-<date>.md` plus a TSV for review.

Steps, in order — each prints PASS/FAIL and the numbers:

1. **Reachability and auth.** `GET /health` on `MIZAN_BASE_URL` (your `.env` uses the `:15455` host; the code default does not — the script reports which one answers). Then one minimal passthrough completion. Stop here on 401/403.
2. **Which model actually serves.** Send the same request with each name in `MIZAN_MODEL_CANDIDATES` (default: `Qwen/Qwen2.5-7B-Instruct`). Record status, the `model` field echoed in the response, and `usage`. A 404 tells us a name is not deployed. If Mizan has deployed something newer than the swagger says, add it to the list and rerun.
3. **Streaming support.** Send `stream: true`. Record the response `content-type`, whether `data:` chunks arrive incrementally (timestamp of first chunk vs last chunk) or in one burst at the end (meaning the Mizan proxy buffers), and whether the stream ends with `[DONE]`. This decides whether Task 7 streams tokens or works per segment.
4. **Latency.** 20 sequential requests with a realistic prompt and a 15-word input: time to first chunk (if streaming), total time, p50/p95. Repeat with a 60-word input.
5. **Parameter handling.** Check that `temperature`, `top_p`, `max_tokens`, `stop`, and a `system` message are honoured (e.g. `max_tokens: 5` truncates; a `stop` sequence stops). Check whether `response_format` is accepted — informational only.
6. **Rate-limit behaviour.** A controlled burst: 8 requests/second for 5 seconds (inside the documented 10 req/s quota), then 12/second for 2 seconds. Record any 429, the `Retry-After` header, and latency under concurrency. This confirms the Phase 4 token-bucket numbers still fit.
7. **Prompt format A/B.** Today's prompts force `<think>…</think><translate>…</translate>`. Run the evaluation set (below) under three variants and record quality inputs and time to first *speakable* character:
   - A: current think-then-translate prompt, no context (baseline — what you rated poorly);
   - B: think-then-translate with the new context block;
   - C: translate-only (no think block) with the new context block.
8. **Context safety.** For variants B and C, count outputs that contain any text from the supplied history (the "history leaking" failure that led to context being switched off). Target: zero.
9. **Robustness.** Feed the known bad inputs: a mid-word fragment, a stutter, mixed Arabic+English ("ّف من الـ headache"), a drug name, numbers and a dosage, an input already in the target language. Record whether the output invents content, drops the drug name, or changes script.

**Evaluation set** (`scripts/fixtures/translation-eval.json`, built once): about 40 items — every committed transcript from `meeting_32.log` (ar↔en) with its preceding two turns as history, plus hand-written en↔hi and en↔ur medical exchanges covering pronoun reference to the previous turn, politeness level, a question answered with a short reply ("Yes, since yesterday"), a dosage, and code-switching.

**Review sheet:** for each item the TSV has: source, history, DeepL output (with `context`), Mizan A, Mizan B, Mizan C, and a blank score column. You (or a Hindi/Arabic/Urdu speaker) score 1–3. I cannot judge Hindi, Arabic or Urdu naturalness reliably from here, so this human pass is the deciding input for D2.

**What the results decide:**

| Result | Consequence |
|---|---|
| Streaming works, chunks incremental | Task 7 streams Mizan tokens into TTS |
| Streaming buffered or unsupported | Task 7 uses one request per segment; early clause emission (Task 6) still gives early audio |
| Variant C scores ≈ B | Use C: no think block, faster first word, simpler stream filter |
| Only B is acceptable | Keep the think block; the stream filter discards it; budget its latency |
| Mizan (best variant) ≥ DeepL on the sheet | `TRANSLATION_PROVIDER=mizan-with-deepl-fallback` |
| Mizan below DeepL | Keep `deepl-with-mizan-fallback`; DeepL gets `context`; Mizan stays as fallback and for pairs DeepL handles badly |
| History leaks > 0 | Reduce `CONTEXT_TURNS`, tighten the delimiter rules, rerun; if it persists, context is sent to DeepL only |

**Exit:** a short table committed to this doc (section 9). ElevenLabs fallbacks if something is unavailable:

| Unavailable | Fallback |
|---|---|
| `eleven_v4_turbo` | `eleven_v3_conversational` on the same socket; else `eleven_multilingual_v2` (hi/ar) over HTTP stream with `previous_text`, `eleven_v3` for Urdu |
| PCM on dialogue socket | request MP3 and decode in the browser with a `MediaSource`-free path: per-flush `decodeAudioData` into the playback ring (adds ~50–100 ms) |
| `turn_prediction` | `commit_strategy=vad` with `vad_silence_threshold_secs=0.5`; the Segmenter (Task 6) still merges fragments |

---

### Task 1 — Observability first

**Why:** you cannot tune what the log does not show.

**Change `src/mizan/TranslationPipeline.ts`** (legacy path, so today's behaviour is measurable too):

- After translation, log one `info` line: `{ segmentId, speakerId, sourceLang, source, target, provider }`.
- Record a timeline per segment and log it when playback is handed off:

```ts
interface SegmentTimeline {
  segmentId: string;
  speechStartMs: number;     // first audio of the segment
  sttCommitMs: number;
  firstTargetTokenMs: number;
  firstAudioByteMs: number;
  audioDurationMs: number;
}
```

- Gate the source/target text behind `LOG_TRANSCRIPTS=true` (default true in dev). These are medical conversations; production can switch it off.

**Add** `test/TranslationPipeline.logging.test.ts` using the existing fakes in `test/helpers/fakes.ts`.

---

### Task 2 — Media socket and per-speaker capture

**Why:** G4, and it removes the JSON-over-CDP transport and the silence streaming.

**`src/server/BotPageServer.ts`**

- Bind to loopback: `this.app.listen(this.port, "127.0.0.1", …)`.
- Attach a `ws` `WebSocketServer` to the same HTTP server at path `/media` (`ws` is already a dependency). Expose it as an `EventEmitter`:

```ts
export interface MediaSocket {
  on(e: "capture", l: (speakerId: string, pcm16: Buffer) => void): this;
  on(e: "speaker-open" | "speaker-close", l: (speakerId: string) => void): this;
  sendPlayback(pcm: Buffer): void;        // Task 3
  sendControl(msg: object): void;          // JSON text frame
}
```

- Frame format (binary, little endian): `byte 0` = type (`1` capture, `2` playback), `bytes 1–8` = ASCII participant id (Jitsi endpoint ids are 8 hex chars), rest = Int16 PCM.

**`src/audio/AudioContextManager.ts`**

- Extend `TranslatorAudioProcessor` with `processorOptions.speakerId` and move batching into the worklet: accumulate 1,600 samples (100 ms at 16 kHz), convert to Int16 there, and `postMessage` the `ArrayBuffer` as a transferable. No more `Array.from`.
- Add an energy gate in the worklet: compute RMS per 100 ms block; send while above `vadRmsThreshold` and for a hangover afterwards, otherwise send nothing. The STT still decides commits, but it only advances when it receives audio, so the hangover must exceed the STT's end-of-turn time (measured 1.43 s; see `docs/probe/elevenlabs-2026-11-14.md`). The default is `CAPTURE_HANGOVER_MS=2500`; the original 600 ms left every utterance uncommitted until the speaker talked again (fix: `docs/2026-11-14-capture-gate-commit-fix-plan.md`).
- Keep one input-less instance as the **heartbeat worklet** so `HeartbeatMonitor` is unchanged.
- In `initialize()`, open `new WebSocket("ws://127.0.0.1:<port>/media")` with `binaryType = "arraybuffer"` and store it on `window.__translatorAudio.media`.
- Remove `registerAudioFrameCallback()` and the `audioFrameCallback` branch once Task 4 lands.

**`static/bot.js` → `handleAudioTrackAdded()` / `connectToWorklet()`**

Keep everything up to and including the muted `<audio>` element (Chrome bug 40094084 workaround). Replace the shared connection:

```js
// before
source.connect(audio.captureWorklet);

// after
const node = new AudioWorkletNode(audio.audioContext, "translator-audio-processor", {
  processorOptions: { speakerId: participantId, rmsThreshold: audio.vadRmsThreshold },
});
node.port.onmessage = (e) => {
  if (e.data.type === "pcm") audio.media.send(frame(1, participantId, e.data.buffer));
};
source.connect(node);
window.__speakerNodes.set(participantId, node);
audio.media.send(JSON.stringify({ type: "speaker-open", speakerId: participantId,
  language: window.__participantLanguages?.get(participantId) || "" }));
```

- `disconnectParticipantAudio()` also disconnects the node and sends `speaker-close`.
- The `PARTICIPANT_PROPERTY_CHANGED` handler sends `{ type: "speaker-language", speakerId, language }` so Node always knows each speaker's declared language.
- The exclusion checks at the top of `handleAudioTrackAdded()` are unchanged, so translators and same-language speakers never get a node.

**`src/audio/AudioBridge.ts`** becomes a thin adapter over `MediaSocket` (kept so `TranslatorAgent.initializeAudioBridge()` and the heartbeat recovery path keep their shape). It emits `audio_chunk` with `{ speakerId, pcm16: Buffer }`.

**Tests:** `test/MediaSocket.test.ts` (frame encode/decode, unknown speaker, close), `test/AudioBridge.test.ts`.

**Check in a call:** log shows one `speaker-open` per non-excluded participant; no frames while nobody talks.

---

### Task 3 — Full-band streamed playback

**Why:** G1 (finding 1) and G3.

**`src/audio/AudioContextManager.ts` → `initialize()`**

- Add a second context: `audio.outputContext = new AudioContext({ sampleRate: 48000 })`, resumed with the same retry logic as the capture context.
- Create `audio.mediaStreamDestination` from **`outputContext`** instead of the 16 kHz context. `overrideGetUserMedia()` and `publishTranslatedAudioTrack()` read `audio.mediaStreamDestination` and need no change.
- Load a second worklet, `translator-playback-processor`, connected to the destination:

```js
class TranslatorPlaybackProcessor extends AudioWorkletProcessor {
  // ring buffer of Float32 at 48 kHz, ~10 s capacity
  // port message {type:"pcm", buffer}: append
  // port message {type:"flush"}: drop everything queued (speaker switch / stale audio)
  // process(): starts output only once >= 120 ms is buffered (jitter guard),
  //            outputs silence on underrun and reports {type:"underrun"}
  //            reports {type:"level", queuedMs} every 250 ms
}
```

- `getHealth()` also checks `outputContext.state`; `cleanup()` closes both contexts.

**`static/bot.js`**

- `media.onmessage` for type-2 binary frames: convert Int16 → Float32, post to the playback worklet.
- `getPlaybackHealth()`: `queueLength` becomes `queuedMs`, `isPlaying` is `queuedMs > 0`.
- Delete `playTranslatedAudioFromUrl`, `queueAudioPlayback`, `playNext`, `MAX_PLAYBACK_QUEUE` when `ENGINE=legacy` is removed (Task 10). Until then the legacy path decodes its MP3 and pushes the samples into the same ring, so both engines share one output path.

**New `src/audio/OutputMixer.ts`** (Node)

One agent publishes one track but may be translating several speakers. The mixer serialises them:

```ts
class OutputMixer {
  /** Engines call this as audio arrives; chunks are queued per segment. */
  push(segmentId: string, speakerId: string, pcm: Buffer, sampleRate: number): void;
  end(segmentId: string): void;
  // Plays one segment at a time, in order of speechStartMs.
  // If the queue behind the current segment exceeds MAX_OUTPUT_BACKLOG_MS (default 8000),
  // drops the oldest unstarted segment and logs it.
  // Resamples to 48 kHz when the engine delivers 24 kHz (linear ×2 is sufficient).
}
```

**`src/agent/TranslatorAgent.ts`:** `setOnAudioReady` callback is replaced by wiring `OutputMixer` → `mediaSocket.sendPlayback()`. `BotPageServer.storeTtsAudio()` and `/tts/:id` are removed with the legacy engine.

**Tests:** `test/OutputMixer.test.ts` (ordering, backlog drop, resample length).

**Check in a call:** published track spectrum extends past 8 kHz; no gaps between consecutive sentences.

---

### Task 4 — Engine interface and speaker sessions

**Why:** G5; isolates everything provider-specific.

**New `src/engine/types.ts`**

```ts
export interface EngineContext {
  speakerId: string;
  /** Declared spokenLanguage from presence; "" if unknown. */
  sourceLanguage: string;
  targetLanguage: string;
  /** Shared across all speakers of this agent: the conversation so far. */
  conversation: ConversationLog;
}

export interface SpeechTranslationEngine {
  start(): Promise<void>;
  /** 16 kHz mono Int16 PCM, ~100 ms per call. */
  pushAudio(pcm16: Buffer): void;
  stop(): Promise<void>;
  on(e: "audio", l: (a: { segmentId: string; pcm: Buffer; sampleRate: number }) => void): this;
  on(e: "segment-end", l: (s: { segmentId: string }) => void): this;
  on(e: "transcript", l: (t: { segmentId: string; source: string; target: string }) => void): this;
  on(e: "failed", l: (err: Error) => void): this;
  isHealthy(): boolean;
}

export type EngineFactory = (ctx: EngineContext) => SpeechTranslationEngine;
```

**New `src/engine/SpeakerSessionManager.ts`**

- Creates an engine on `speaker-open`, routes `capture` frames by `speakerId`, stops it on `speaker-close`.
- Lazy start: the engine is started on the first audio frame and stopped after `SPEAKER_IDLE_CLOSE_MS` (default 30 000) without audio. Because of the worklet's energy gate, an idle speaker costs nothing.
- Caps concurrent engines at `MAX_SPEAKER_SESSIONS` (default 4). JVB already forwards only the loudest speakers (`loudest.num-loudest = 2`), so this is a safety net; when the cap is hit the least recently active engine is stopped.
- On `speaker-language` change: stop and recreate that speaker's engine with the new `sourceLanguage`; if the new language equals the agent's target, just stop it (the bot will also disconnect the node).
- `isHealthy()` / `hasFailed()`: unhealthy only if every engine start has failed for `ENGINE_FAIL_WINDOW_MS`. This replaces `TranslationPipeline.isHealthy()` in `TranslatorAgent.getHealth()`, keeping the `pipelineHealthy` / `pipelineFailed` fields the watchdog reads.
- `updateRateLimit(capacity, refillRate)`: forwards to the shared `TokenBucket` so the existing `rate-limit-update` IPC still works.

**New `src/engine/ConversationLog.ts`** — replaces `src/mizan/ConversationContext.ts` for the new engine: an ordered list of `{ speakerId, sourceLang, source, target, at }` shared by all speakers of the agent, with `recent(n, maxAgeMs)`.

**`src/agent/createTranslationPipeline.ts`** → `createEngineFactory(config, getFactory)`: returns the legacy adapter or the cascade factory depending on `config.engine`. The existing error-return shape is kept so `test/createTranslationPipeline.test.ts` and `TranslatorAgent.pipeline.test.ts` only need renames.

**Legacy adapter `src/engine/LegacyEngine.ts`:** wraps today's `TranslationPipeline` (mixed stream fed from all speakers) so `ENGINE=legacy` behaves exactly as now.

**Tests:** `test/SpeakerSessionManager.test.ts` (open/close, idle close, cap eviction, language change, health).

---

### Task 5 — STT on `scribe_v3_live`

**Why:** G2 (fewer fragments at the source) and code-switching.

**New `src/providers/elevenlabs/ElevenLabsLiveSTT.ts`** implementing `IRealtimeSTTProvider`, using `ws` directly because the SDK does not expose the new parameters. `ElevenLabsRealtimeSTT.ts` stays for the legacy engine.

Connection:

```
wss://api.elevenlabs.io/v1/speech-to-text/realtime
  ?model_id=scribe_v3_live
  &audio_format=pcm_16000
  &commit_strategy=turn_prediction
  &multilang_mode=true
  &include_timestamps=true
  &include_language_detection=true
  &no_verbatim=true
  &language_code=<speaker's declared language, omitted if unknown>
  &keyterms=<from STT_KEYTERMS, e.g. drug and clinic names>
header: xi-api-key
```

Send: `{ message_type: "input_audio_chunk", audio_base_64, commit: false, sample_rate: 16000 }`, with `previous_text` (≤ 50 chars) only on the first chunk after a (re)connect.

Receive and map:

| Server message | Emits |
|---|---|
| `partial_transcript` | `partial { text }` |
| `committed_transcript_with_timestamps` | `committed { text, language: language_code ?? declared, startMs, endMs }` |
| `committed_transcript` | ignored when timestamps are on (it is the twin of the above); a 1 s fallback timer emits it if the twin never arrives — same rule as the existing class |
| `insufficient_audio_activity` | debug log only |
| `auth_error`, `quota_exceeded`, `session_time_limit_exceeded`, … | `error` with a non-retryable/retryable `ProviderError` as today |

Port from `ElevenLabsRealtimeSTT.ts` unchanged: reconnect with backoff and the stable-session budget reset, the stale-socket `CLOSE` guard, `disconnect()` during handshake. Port its test file as `test/ElevenLabsLiveSTT.test.ts` against a local `ws` server.

**`src/providers/types.ts`:** `IRealtimeSTTProvider.sendAudio` accepts `Buffer` as well as base64; `committed` payload gains optional `startMs` / `endMs`.

**Language handling changes:** with one session per speaker and `language_code` pinned to the declared language, the two same-language guards in `TranslationPipeline.handleCommittedTranscript()` are no longer needed in the cascade engine. One guard remains: if STT reports a language equal to the agent's target for a whole segment, skip it (covers a speaker who declared the wrong language).

---

### Task 6 — Segmenter

**Why:** G2 and latency. It decides *what text* goes to the translator and *when*.

**New `src/engine/cascade/Segmenter.ts`** (pure logic, no I/O, fully unit-testable)

Inputs: `partial(text)`, `committed(text)`. Output: `emit({ segmentId, text, final })`.

Rules:

1. **Turn commit:** on `committed`, emit the part of the text not yet emitted, `final: true`.
2. **Early clause emission for long turns:** while partials keep arriving, take the longest prefix that (a) ends at a clause boundary (`. ? ! ،  ؟ । ,` followed by a space, or `؛`), (b) has been identical in the last `STABLE_PARTIALS` (default 3) partials, and (c) is at least `MIN_CLAUSE_WORDS` (default 6) words beyond what was already emitted. Emit it with `final: false`. This is what lets a 30-second monologue start being translated after its first sentence.
3. **Fragment merge:** a committed text with fewer than `MIN_SEGMENT_WORDS` (default 3) words that does not end in terminal punctuation is held for `FRAGMENT_HOLD_MS` (default 700) and prepended to the next commit from the same speaker. This fixes the `"I'll switch"` / `"over to WhatsApp."` case from `meeting_32.log`.
4. **Noise filter:** drop segments that are only fillers or stutters. Move the existing `FILLERS` set here and add per-language lists (`hi`, `ar`, `ur`) plus a repeated-single-token check (catches `"م-م-م-م-"`).
5. **Revision safety:** if a committed text does not start with what was emitted early, emit the whole committed text with `revisedFrom: <emitted>`; the translator (Task 7) is told what was already spoken and continues from there instead of repeating it.

**Tests:** `test/Segmenter.test.ts`, with the real transcripts from `meeting_32.log` as fixtures.

---

### Task 7 — Streaming, context-aware translation

**Why:** G2 and G3.

**`src/providers/types.ts`**

```ts
export interface TranslationContext {
  /** Recent turns from all speakers, oldest first. */
  history: Array<{ speaker: string; source: string; target?: string }>;
  /** Target text already spoken for the current turn (early clauses). */
  alreadySpoken?: string;
  glossary?: Record<string, string>;
}

export interface ITranslationProvider {
  // existing members unchanged
  /** Yields target-language text as it is produced. */
  translateStream?(req: TranslationRequest & { context?: TranslationContext }):
    AsyncIterable<string>;
}
```

**`src/providers/mizan/MizanTranslation.ts`** (existing class, extended — no new vendor, no new dependency)

1. **Extract the request builder.** Move the body construction out of `executeTranslation()` into `buildRequest(req, modelName, stream)` so the streaming and non-streaming paths send identical prompts:

```ts
private buildRequest(req: TranslationRequest & { context?: TranslationContext },
                     modelName: string, stream: boolean) {
  const prompt = renderPrompt(req.targetLanguage, req.sourceLanguage, req.context, this.config.promptVariant);
  return {
    model: modelName,
    messages: [
      { role: "system", content: prompt.system },
      ...prompt.examples,
      { role: "user", content: `[TRANSLATE]\n${req.text}\n[/TRANSLATE]` },
    ],
    temperature: 0.1,
    top_p: 0.95,
    max_tokens: 512,          // a spoken clause never needs 2048; bounds a runaway reply
    stream,
  };
}
```

2. **Add `translateStream()`** (only used if Task 0B step 3 shows incremental chunks):

```ts
async *translateStream(req): AsyncIterable<string> {
  const res = await fetch(url, { method: "POST", headers: { Authorization: this.authHeader,
      "Content-Type": "application/json", Accept: "text/event-stream", "X-LLM-Passthrough": "true" },
    body: JSON.stringify(this.buildRequest(req, this.config.modelName, true)),
    signal: AbortSignal.timeout(this.config.timeoutMs) });
  if (!res.ok || !res.body) throw await this.createError(res, this.config.modelName);

  const filter = new TranslateTagStream();          // see 3
  for await (const delta of parseSSE(res.body)) {   // yields choices[0].delta.content
    const speakable = filter.push(delta);
    if (speakable) yield speakable;
  }
  const tail = filter.end();
  if (tail) yield tail;
}
```

   - `parseSSE` (new, `src/providers/mizan/sse.ts`): splits on blank lines, reads `data:` lines, stops at `[DONE]`, tolerates a JSON object split across network chunks.
   - The 404 → `fallbackModelName` retry stays, applied before the first chunk is yielded.
   - If the probe shows buffering, `translateStream` is simply not registered and the engine uses `translate()`.

3. **`TranslateTagStream`** (new, `src/providers/mizan/TranslateTagStream.ts`): the streaming counterpart of `cleanTranslationOutput()`. It is a small state machine over the incoming characters:
   - discards everything inside `<think>…</think>`;
   - passes through only what is inside `<translate>…</translate>`, holding back a few characters at each step so a tag split across two chunks is never spoken;
   - if no `<translate>` tag appears at all (variant C, or the model ignoring the format), passes text through after stripping the same label prefixes and markers `cleanTranslationOutput()` strips;
   - `end()` flushes what is safely held.
   `cleanTranslationOutput()` remains for the non-streaming path; a shared test table feeds both so they cannot drift apart.

4. **Prompts — `src/providers/mizan/translationPrompts.ts`.** Add `renderPrompt(target, source, context, variant)`:
   - Keep the four per-language system prompts as the base; they already carry the medical register and script rules.
   - **Remove the fragment instructions' side effects.** The current prompts and few-shot examples teach "translate fragments literally, do not complete". With the Segmenter (Task 6) the model receives whole clauses, so add one example per language of a *complete* clause that depends on the previous turn, and keep one fragment example as a safety net.
   - **Context block.** Rendered inside the system prompt using the existing `<<<REFERENCE_ONLY_DO_NOT_TRANSLATE>>>` / `<<<END_REFERENCE>>>` delimiters that `cleanTranslationOutput()` already scrubs: up to `CONTEXT_TURNS` lines of `Speaker N (lang): source` followed by `Already said in this turn: <alreadySpoken>` when present. For a 7B model the default is `CONTEXT_TURNS=3`.
   - **Glossary.** Rendered as "Keep these terms exactly: …" (drug and clinic names).
   - **Variant switch.** `MIZAN_PROMPT_VARIANT=think|direct` selects whether the `<think>` instruction and the think-style examples are included, so the Task 0B winner is a config value, not a code change.
   - **Resolve the loanword conflict** noted in `docs/analysis.md`: the Hindi prompt tells the model to keep English loanwords in Latin script while a validation step strips them. Keep the prompt rule and make the script check allow Latin tokens that also appear in the source text or the glossary.

5. **Templates on the Mizan platform.** The passthrough path does not use the server-side `translator_<lang>` templates. `scripts/update-templates.ts` is left as is; the plan does not depend on it.

**`src/providers/deepl/DeepLTranslation.ts`:** accept `context` and send the last few *source-language* turns as DeepL's `context` field. No streaming; `translateStream` is absent, so the engine yields its single result.

**`src/providers/FallbackTranslation.ts`:**
- Make the order configurable instead of fixed DeepL→Mizan (constructor already takes `primary`, `secondary`).
- Pass `context` through `translate()`.
- Add `translateStream`: if the primary fails **before yielding any text**, switch to the secondary; if it fails mid-stream, end the segment with what was produced and log it.

**`src/providers/ProviderFactory.ts` + `src/config.ts`:** `TRANSLATION_PROVIDER` gains `mizan-with-deepl-fallback` next to the existing three values; new fields `mizanModelName`, `mizanFallbackModelName`, `mizanPromptVariant`, `mizanStreaming`, `contextTurns`, `contextMaxAgeMs`, `glossaryPath`. `MizanTranslationConfig.modelName` is already configurable in the class but not wired from env; wire it.

**Rate limiting.** This is where the Phase 4 limiter matters again, because Mizan has a documented 10 req/s quota shared by all agents:
- One token per Mizan request through the existing `TokenWaitQueue` (it was three per sentence when Mizan did STT, translation and TTS). Add `PIPELINE_TOKEN_COSTS.SEGMENT = 1` beside `MIZAN_TOKEN_COSTS`; `computePerAgentRateLimit` keeps flooring at one unit, and the orchestrator's `rate-limit-update` IPC keeps splitting the global 8 tokens/s across agents.
- DeepL requests do not consume Mizan tokens.
- The circuit breaker wraps the primary translation call as today; when it opens, the engine goes straight to the fallback provider instead of dropping the segment.

**Tests:** `test/TranslateTagStream.test.ts` (tags split across chunks, missing tags, unterminated think, shared table with `cleanTranslationOutput`), `test/mizanSse.test.ts`, `test/MizanTranslation.stream.test.ts` against a local HTTP server (incremental, buffered, 404 → fallback model, mid-stream error), `test/renderPrompt.test.ts` (context block, glossary, variant), `test/FallbackTranslation.stream.test.ts`.

---

### Task 8 — Streaming TTS

**Why:** G1 and G3.

**`src/providers/types.ts`**

```ts
export interface ITTSStream {
  /** Send text as it arrives from the translator. */
  write(text: string): void;
  /** End of the current segment: force out buffered audio. */
  flush(opts?: { endOfTurn?: boolean }): void;
  close(): void;
  on(e: "audio", l: (pcm: Buffer, sampleRate: number) => void): this;
  on(e: "drained", l: () => void): this;   // all audio for the last flush delivered
  on(e: "error", l: (err: Error) => void): this;
}
export interface ITTSProvider {
  // existing members unchanged
  openStream?(opts: { language: string; voiceId: string }): Promise<ITTSStream>;
}
```

**New `src/providers/elevenlabs/ElevenLabsDialogueTTS.ts`**

- Connect: `wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?model_id=<TTS_MODEL>&output_format=<from Task 0>` with `xi-api-key` header.
- First message: `{ voices: [voiceId] }` (v4 Turbo allows exactly one voice per connection — which matches one stream per speaker).
- `write(text)` → `{ inputs: [{ text, voice_id, new_turn: false }] }`. Text is forwarded at word boundaries, not token by token.
- `flush({ endOfTurn })` → `{ flush: true }`; when `endOfTurn`, the next `write` sets `new_turn: true` so prosody resets between turns but carries across clauses of the same turn. This is the continuity that today's per-sentence REST calls lack.
- The server buffers until about 40 characters / 8 words, so short replies ("جيد.") always need the `flush`.
- Keep-alive: send `{ keep_alive: true }` every 10 s while the speaker's engine is open; the engine's idle close (Task 4) ends the connection.
- Incoming `{ audio }` → base64-decode → `audio` event; `{ error }` → `error`.
- Reconnect once on unexpected close; a second failure emits `error` and the engine falls back.

**`src/providers/elevenlabs/ElevenLabsTTS.ts`** (fallback path, also used if Task 0 rules out the dialogue socket)

- Implement `openStream` on top of the HTTP stream endpoint: buffer `write()` text until `flush()`, then call `/v1/text-to-speech/{voice}/stream` with `output_format=pcm_24000`, `previous_text` = the last ≤ 300 characters spoken by this stream, and yield chunks as they arrive. Remove the deprecated `optimize_streaming_latency` query parameter.
- Stop sending `language_code` for `eleven_multilingual_v2` (documented as unsupported there).

**`src/providers/elevenlabs/config.ts`**

- Add `ELEVEN_V4_TURBO`, `ELEVEN_V3_CONVERSATIONAL` to `ELEVENLABS_MODELS`.
- `ELEVENLABS_VOICES` becomes `Record<lang, VoiceConfig[]>` (a pool). `pickVoice(lang, speakerId)` hashes the speaker id into the pool so a speaker keeps the same voice for the meeting and two speakers of the same language get different voices when the pool allows.
- Fix the stale comments (the `en` entry is labelled "River" but configured as Roger; `ar` says George).
- Update `ELEVENLABS_RATE_LIMITS` with the realtime STT limit of 15.

**Tests:** `test/ElevenLabsDialogueTTS.test.ts` against a local `ws` server (init message, write/flush/new_turn sequencing, keep-alive, reconnect), `test/voicePool.test.ts`.

---

### Task 9 — `CascadeEngine`: wiring it together

**New `src/engine/cascade/CascadeEngine.ts`** implements `SpeechTranslationEngine`:

```
pushAudio ─► ElevenLabsLiveSTT ─ partial/committed ─► Segmenter
Segmenter.emit(segment) ─► queue (strictly ordered per speaker)
  for each segment:
    tokens = await tokenWaitQueue.acquire(SEGMENT)
    ctx = { history: conversation.recent(), alreadySpoken, glossary }
    for await (chunk of translation.translateStream({ text, sourceLanguage, targetLanguage, context: ctx }))
        tts.write(chunk); target += chunk
    tts.flush({ endOfTurn: segment.final })
    conversation.add({ speakerId, source: segment.text, target })
    emit("transcript", …)
tts "audio" ─► emit("audio", { segmentId, pcm, sampleRate })
tts "drained" ─► emit("segment-end")
```

Details:

- **Pre-warm:** on the first `partial` of a turn, open the TTS stream if it is not open, so connection setup overlaps with the speaker still talking.
- **Ordering:** segments of one speaker are processed strictly in sequence; different speakers run in parallel and are serialised later by `OutputMixer`.
- **Backpressure:** if more than `MAX_PENDING_SEGMENTS` (default 4) are waiting for one speaker, merge them into one translation request (cheaper and more coherent than dropping).
- **Failure isolation:** a failed segment logs, records a circuit-breaker failure and moves on; three consecutive TTS stream errors emit `failed` for that speaker, and `SpeakerSessionManager` recreates the engine with the fallback TTS.
- **Timeline:** fills the `SegmentTimeline` from Task 1 so every segment logs speech start → commit → first token → first audio.

**`src/agent/TranslatorAgent.ts`**

- `initializeAudioBridge()`: route `audio_chunk` to `speakerSessions.pushAudio(speakerId, pcm16)` instead of `translationPipeline.submitAudio()`.
- `initializeTranslationPipeline()`: build `SpeakerSessionManager` with the factory from `createEngineFactory`, connect its `audio` / `segment-end` events to `OutputMixer`.
- `handleHeartbeatTimeout()`: after `audioManager.reinitialize()`, the media socket reconnects from the page; `connectExistingParticipants()` recreates per-speaker nodes (existing call, unchanged).
- `cleanup()`: stop sessions before the bridge, as the pipeline is stopped today.
- `getHealth()`, `updateRateLimit()`, `getPipelineMetrics()` delegate to `SpeakerSessionManager`.

**Tests:** `test/CascadeEngine.test.ts` with fake STT/translation/TTS: ordering, early clause then final, merge under backpressure, failure isolation, timeline completeness.

---

### Task 10 — Validation, switch-over, clean-up

1. **Offline replay:** `scripts/replay-audio.ts` feeds recorded WAVs through `CascadeEngine` and writes the translated audio plus the transcript/timeline log. Use it to tune `STABLE_PARTIALS`, `MIN_CLAUSE_WORDS`, voices and the system prompt without a meeting.
2. **Live A/B:** same two-speaker script as `meeting_32`, once with `ENGINE=legacy` and once with `ENGINE=cascade`, for en↔hi and en↔ar; then a three-person, three-language room.
3. **Acceptance** (section 8).
4. Flip the default to `ENGINE=cascade`. After one clean week remove: `LegacyEngine`, `TranslationPipeline.ts`, `ConversationContext.ts`, `ElevenLabsRealtimeSTT.ts`, `/tts/:id`, the MP3 playback functions in `bot.js`, unused Phase 3/4 env vars (`TARGET_CHUNK_DURATION_MS`, `MAX_IN_FLIGHT`, `ADAPTIVE_*`, `TTS_VOICE`), and the stray `test_*.js` / `parse_*.js` files in the agent root.
5. Docs: rewrite `README.md` (it still describes Phase 3 chunking and Mizan STT), update `.env.example`, add a "Phase 7.2" section to `docs/jitsi_live_audio_translation_plan.md`, and remove the Mizan password from that file.

---

### Task 11 (later, optional) — `GeminiLiveEngine`

Same interface, one Gemini Live session per speaker: `pushAudio` → `realtimeInput.audio` (16 kHz PCM, already the format), `serverContent.modelTurn` audio (24 kHz PCM) → `audio` event, `outputTranscription` → `transcript`, session resumption handle + `goAway` renewal as in `gemini-live-translate-livekit/src/lib/translation-bridge.ts`. Tasks 2, 3 and 4 are everything it needs from this plan; `ENGINE=gemini` then allows a direct comparison on the same call.

---

## 7. Configuration added

| Env var | Default | Purpose |
|---|---|---|
| `ENGINE` | `legacy` → `cascade` after Task 10 | Engine selection |
| `LOG_TRANSCRIPTS` | `true` | Log source/target text per segment |
| `MAX_SPEAKER_SESSIONS` | `4` | Concurrent speaker engines per agent |
| `SPEAKER_IDLE_CLOSE_MS` | `30000` | Close a speaker's engine after silence |
| `MAX_OUTPUT_BACKLOG_MS` | `8000` | Drop oldest queued segment beyond this |
| `STT_MODEL` | `scribe_v3_live` | Realtime STT model |
| `STT_COMMIT_STRATEGY` | `turn_prediction` | `turn_prediction` or `vad` |
| `STT_KEYTERMS` | empty | Comma-separated bias terms |
| `CAPTURE_HANGOVER_MS` | `2500` | How long the capture gate keeps sending after the last loud block. Must exceed the STT end-of-turn time |
| `STT_MAX_COMMIT_INTERVAL_MS` | `500` | Send `commit:true` this long after the last chunk if a partial is still open; `0` disables |
| `STT_MIN_SHORT_LOGPROB` | `-1.8` | Short (1-2 word) commits need this mean word log-probability, else dropped as noise; `0` disables |
| `STT_MIN_SPEECH_MS` | `150` | Speech-level audio required between commits; commits without it are dropped as hallucinations, `0` disables |
| `STT_KEEPALIVE_MS` | `10000` | Silent 100 ms block sent when no audio was sent for this long, keeping the STT socket open across pauses; `0` disables |
| `SPEAKER_IDLE_GRACE_MS` | `10000` | Longest the idle close waits for an engine with pending translation or speech |
| `TRANSLATION_PROVIDER` | set after Task 0B | Adds `mizan-with-deepl-fallback`; existing `deepl`, `mizan`, `deepl-with-mizan-fallback` remain |
| `MIZAN_MODEL` | `Qwen/Qwen2.5-7B-Instruct` | Model name sent on the passthrough |
| `MIZAN_FALLBACK_MODEL` | empty | Retried once on 404 |
| `MIZAN_MODEL_CANDIDATES` | same as `MIZAN_MODEL` | Probe only: names to try |
| `MIZAN_PROMPT_VARIANT` | from Task 0B | `think` or `direct` |
| `MIZAN_STREAMING` | from Task 0B | `true` only if chunks arrive incrementally |
| `CONTEXT_TURNS` / `CONTEXT_MAX_AGE_MS` | `3` / `120000` | Conversation context window |
| `GLOSSARY_PATH` | empty | Optional JSON glossary per target language |
| `TTS_MODEL` | `eleven_v4_turbo` | Streaming TTS model |
| `TTS_OUTPUT_FORMAT` | from Task 0 | PCM rate for the dialogue socket |
| `ELEVENLABS_VOICES` | built-in pools | JSON: language → list of voice ids |
| `STABLE_PARTIALS`, `MIN_CLAUSE_WORDS`, `MIN_SEGMENT_WORDS`, `FRAGMENT_HOLD_MS` | `3`, `6`, `3`, `700` | Segmenter tuning |

The orchestrator needs none of these itself; they pass through to agents via the existing `...process.env`.

**Capacity note:** each agent holds one realtime STT session per *active* speaker it translates. In a room with L languages a speaker is transcribed by L−1 agents. With the Creator limit of 15 sessions and lazy start/idle close, a 3-language room with 2 people talking at once uses 4. Sharing one STT session per speaker across agents (moving STT into the orchestrator) is the scaling step after this plan, not part of it.

---

## 8. Acceptance criteria

| Area | Check |
|---|---|
| Voice | Published track carries energy above 8 kHz. Blind listen by you on en→hi and en→ar: new engine preferred over legacy. Consecutive clauses of one turn play without a gap or prosody reset. |
| Context | The `meeting_32` fragments (`"I'll switch"` / `"over to WhatsApp."`, the split word before "headache") arrive as one translated sentence. Stutter-only segments are not spoken. A pronoun referring to the previous turn is translated correctly in a scripted test. |
| Streaming | First translated audio starts ≤ 1.5 s after a turn commit for short turns (median, from the timeline log). In a 20 s monologue, translated audio starts before the speaker finishes. |
| Speakers | Two people of different source languages speaking in turn are both translated, each with a distinct stable voice; overlapping speech produces two complete translations in sequence, none lost unless the backlog cap is hit (logged). |
| Previous phases | No self-echo; translators never capture each other; language switch mid-call re-routes within the existing grace behaviour; orchestrator spawn/terminate, watchdog health and `rate-limit-update` behave as before. |
| Cost | No STT audio is sent while nobody speaks (verified by chunk counters). |
| Tests | `npm test` green, including the new suites. |

---

## 9. Task 0 results

_ElevenLabs probe run 2026-11-14 (full report: `docs/probe/elevenlabs-2026-11-14.md`). Mizan probe not yet run._

| Item | Result |
|---|---|
| `eleven_v4_turbo` usable on Creator | **Yes** (listed, 94 languages, character cost multiplier 0.5) |
| Dialogue socket output formats accepted | `pcm_48000`, `pcm_24000`, `mp3_44100_128`; `language_code` query param accepted. Server sends `audio` and `is_final_audio_for_turn` frames. |
| Dialogue session pool size | ≥ 12 concurrent idle sockets accepted; real limit unknown (may only apply while generating) |
| `scribe_v3_live` + `turn_prediction` usable | **Yes**, with `multilang_mode`; client `commit:true` is accepted alongside it. Commit arrived ~1.4 s after speech end on the test clip (~0.4 s after a client commit). |
| Credits per character (TTS) / per minute (STT) | TTS 0.11 credits/char (85 credits / 776 chars); STT ≈ 13 credits/min (small sample) |
| Time to first audio hi / ar / ur | ~140–150 ms each at `pcm_24000` (one 1.1 s outlier on the first hi/pcm_48000 connection, likely cold start) |
| Voices chosen per language | **Pending your choice.** Account has 9 verified hi, 9 ar, 0 ur voices (all multilingual_v2 premades). Native hi/ar/ur voices exist in the library but must be added to the account on the website first. |
| Mizan: base URL that answers, model actually served | |
| Mizan: streaming incremental / buffered / unsupported | |
| Mizan: latency p50 / p95 (15-word, 60-word input) | |
| Mizan: 429 behaviour under burst | |
| Mizan: winning prompt variant; history leaks | |
| Review sheet: Mizan vs DeepL (who scored, result) | |
| `TRANSLATION_PROVIDER` chosen | |

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| New ElevenLabs models not on the Creator plan, or too expensive | Task 0 runs first; fallbacks listed there keep every other task valid |
| Mizan's model is small and was previously judged poor | Task 0B review sheet decides primary vs fallback before anything depends on it; it now gets whole clauses and context; DeepL with `context` remains available as primary |
| Mizan passthrough does not stream | Per-segment requests; early clause emission still gives early audio; outputs are one clause long, so the cost is small |
| Mizan latency or 429s under load | Shared token bucket (1 token per request), circuit breaker routes to DeepL instead of dropping |
| LLM adds, answers, or leaks the history instead of translating | Delimited reference block, output filter, leak count in Task 0B, replay fixtures in Task 10 |
| Early clause emission translates text STT later revises | Stability requirement (3 identical partials) plus the revision rule in the Segmenter |
| More moving parts per agent | Per-speaker failure isolation; `ENGINE=legacy` remains one env var away until Task 10 |
| Capture gate starves turn prediction (hangover shorter than the STT end-of-turn time, so commits wait for the next utterance) | `CAPTURE_HANGOVER_MS=2500` plus the forced-commit backstop (`STT_MAX_COMMIT_INTERVAL_MS`); a forced-commit share above about a quarter means the hangover is too short for that speaker or language |
| Transcript logging of medical conversations | `LOG_TRANSCRIPTS` switch; off in production |
