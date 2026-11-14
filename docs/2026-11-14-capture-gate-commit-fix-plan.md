# Delayed Translation Playback Fix Plan (Phase 7.2.1)

**Goal:** With `ENGINE=cascade`, every utterance is translated and played about 2 s after the speaker stops, instead of waiting until the speaker talks again and then playing several translations in a burst.

**Source of this plan:** the majority result of the independent diagnoses of `logs/meeting_2.log`. Five were requested; three returned a report and two stopped on a usage limit. The three agree on the root cause and on fixes 1–3. Items that come from only one report, or from my own reading of the code, are marked as such.

**Scope:** `translator-agent/` only, cascade engine only. Nothing changes in the Jitsi side (translator-`<lang>` participants, Receiver Audio Subscriptions with Exclude mode, `spokenLanguage` presence, ducking), the orchestrator, webhooks or IPC. The legacy engine is untouched: the capture gate only runs when the worklet is created with a `speakerId`.

**Tech stack:** TypeScript 5, Node 24, `node:test` through `ts-node` (`npm test`), no new dependencies.

---

# Part A — Diagnosis

## A.1 Root cause

The capture worklet stops sending audio 600 ms after the speaker goes quiet. ElevenLabs `turn_prediction` needs about 1.4 s of trailing audio before it commits a turn. The STT session only advances when it receives audio, so the finished utterance stays open until the speaker's next utterance supplies more audio. Translation N therefore plays when utterance N+1 starts, followed straight away by N+1's own translation.

| What | Where | Detail |
|---|---|---|
| Gate hangover is 600 ms | `src/audio/AudioContextManager.ts:81-82` | `processorOptions.hangoverMs`, default 600 |
| Gate posts nothing after the hangover | `src/audio/AudioContextManager.ts:119-146` (`completeBlock`) | Sends only when RMS ≥ threshold or hangover remains |
| The default always applies | `static/bot.js:833-842` (`connectSpeakerNode`) | Passes only `speakerId` and `rmsThreshold` |
| Nothing pads audio downstream | `src/engine/cascade/CascadeEngine.ts:191-194`, `src/providers/elevenlabs/ElevenLabsLiveSTT.ts:299-334` | Chunks are forwarded as they arrive |
| No forced commit | `ElevenLabsLiveSTT.ts:101`, `:627-647`; `CascadeEngine.ts:150-157` | `maxCommitIntervalMs` defaults to 0 and is never set |
| The design assumed otherwise | `docs/2026-11-14-natural-voice-context-plan.md:215` | "600 ms hangover … STT VAD still decides commits" |
| The probe measured otherwise | `docs/probe/elevenlabs-2026-11-14.md:158-159` | Commit 1429 ms after speech end; `commit:true` accepted with `turn_prediction`, about 389 ms |

## A.2 Evidence in `logs/meeting_2.log`

- Every late commit lands 0.2–1.0 s after the next burst of speech, on both agents. Example: the speaker talks 11:01:07.4–11:01:08.8, is silent until 11:01:14.0, and the commit arrives at 11:01:14.960.
- seg_9 reads "और तुम्हारे पैरों का दर्द कैसा है? पैरों": the old question plus the first word of the next utterance, which is the audio that triggered the commit.
- seg_5 and seg_7 contain the same sentence twice: the speaker repeated himself after hearing nothing, and both takes landed in one commit.
- Agent en sent 230 chunks (23 s of audio) in the whole meeting.
- Once a commit exists, first audio follows in 0.3–0.7 s. DeepL took 0.2–0.5 s. The delay is entirely before the commit.

## A.3 Secondary defects

| # | Defect | Where | Effect | Source |
|---|---|---|---|---|
| S1 | One `drained` event for several overlapping flushes | `ElevenLabsDialogueTTS.ts:286-297`; consumed at `CascadeEngine.ts:585-604` | After the first overlap every segment's audio is credited to the previous segment id. `commitToFirstAudioMs` shows 13–17 s, seg_10 never gets a timeline, `segment-end` ids are wrong | 3 of 3 |
| S2 | An empty end-of-turn flush gets no `drained` while another flush is outstanding | `ElevenLabsDialogueTTS.ts:208-216`; `CascadeEngine.ts:484-490` pushes `null` to `flushQueue` | The `null` entry stays in the queue and shifts the bookkeeping the same way as S1 | My reading of the code |
| S3 | The STT server closes the socket after about 15 s without audio | Log line at 11:01:45.325, `timeSinceLastAudioMs:15231` | Reconnect on every long pause; an uncommitted turn is lost | 3 of 3, fix rated optional |
| S4 | The 30 s idle close stops an engine that still has work | `SpeakerSessionManager.ts:429-446`, `CascadeEngine.ts:196-205` | Text waiting in translation or TTS is discarded (seg_10) | 2 of 3 |

**Open point on S1.** One report reads the 13–17 s figures as a real stall: the server may not synthesise a flush sent while the previous one is still generating. The other two read them as bookkeeping only, with playback unaffected. The log has no raw dialogue frames, so neither reading is proven. Task 3 adds the logging that settles it, and Task 3b is the contingency if the stall is real.

## A.4 Alternatives rejected (3 of 3)

- **Remove the gate and stream continuously.** Works, but bills STT for all dead air per speaker per agent, and the idle close relies on `lastAudioAt`.
- **Pad synthetic silence in Node.** Same effect as a longer hangover, with an extra timer and digital silence instead of room tone.
- **`STT_COMMIT_STRATEGY=vad`.** Still needs trailing audio the gate does not send, and loses turn prediction.
- **Manual commit only.** Lowest latency, but splits turns at any pause over about 1 s. Kept as the backstop in Task 2.

---

# Part B — Plan

## B.1 Summary

| Task | Change | Files | Vote |
|---|---|---|---|
| 1 | Capture hangover 600 → 2500 ms, configurable | `config.ts`, `AudioContextManager.ts`, `static/bot.js` | 3 of 3 (2500 ms: 2 of 3) |
| 2 | Forced-commit backstop, 500 ms after the last chunk, only with an open partial | `config.ts`, `CascadeEngine.ts`, `ElevenLabsLiveSTT.ts` | 3 of 3 |
| 3 | One `drained` per `flush()`, in order; dialogue frame logging | `ElevenLabsDialogueTTS.ts` | 3 of 3 (this variant: 2 of 3) |
| 3b | Contingency: serialise flushes | `CascadeEngine.ts` | 1 of 3; only if Task 7 shows a real stall |
| 4 | Idle close waits for pending work | `engine/types.ts`, `CascadeEngine.ts`, `SpeakerSessionManager.ts` | 2 of 3 |
| 5 | Optional: STT keep-alive during pauses, after a probe | `scripts/probe-elevenlabs.ts`, `ElevenLabsLiveSTT.ts` | 1 of 3 proposed it; all rated S3 optional |
| 6 | Documentation | design doc, `.env.example`, `README.md` | — |
| 7 | Validation and deployment | — | — |

Tasks 1 and 2 fix the reported symptom. Task 3 fixes the metrics and segment ids. Tasks 4 and 5 remove two ways a final sentence can be lost.

## B.2 New configuration

| Variable | Default | Meaning |
|---|---|---|
| `CAPTURE_HANGOVER_MS` | `2500` | How long the capture gate keeps sending after the last loud block |
| `STT_MAX_COMMIT_INTERVAL_MS` | `500` | Send `commit:true` this long after the last chunk if a partial is still open. `0` disables |
| `STT_KEEPALIVE_MS` | `0` until Task 5 passes, then `5000` | Send one 100 ms silent block when no audio has been sent for this long. `0` disables |
| `SPEAKER_IDLE_GRACE_MS` | `10000` | Longest the idle close waits for an engine with pending work |

The orchestrator forks agents with `...process.env`, so setting these in the agent container's environment is enough; no orchestrator change.

**Expected timing after Tasks 1 and 2:**

| Case | Speech end → commit |
|---|---|
| Turn prediction commits (normal) | about 1.4 s |
| Turn prediction does not commit | 2.5 s hangover + 0.5 s timer + about 0.4 s = about 3.4 s |

**Cost:** about 1.9 s more billed STT audio per pause. Long silences stay gated.

---

## Task 1 — Raise the capture hangover

**Why:** gives `turn_prediction` real trailing room tone for 1.1 s longer than the measured 1.43 s.

- [ ] **`src/config.ts`**: add `captureHangoverMs: number` to `AgentConfig` next to `vadRmsThreshold`, and load it:

  ```ts
  captureHangoverMs: parseIntEnv(process.env.CAPTURE_HANGOVER_MS, 2500),
  ```

- [ ] **`src/audio/AudioContextManager.ts`, `initialize()` (about line 451)**: add the value to the object passed to the page and store it on `window.__translatorAudio`.

  ```ts
  const vadConfig = {
    rmsThreshold: this.config.vadRmsThreshold || 0.01,
    vadSmoothingFrames: this.config.vadSmoothingFrames || 3,
    hangoverMs: this.config.captureHangoverMs ?? 2500,
  };
  // page.evaluate parameter type gains `hangoverMs: number`
  // ...
  vadRmsThreshold: vadOptions.rmsThreshold,
  captureHangoverMs: vadOptions.hangoverMs,
  ```

- [ ] **Same file, worklet constructor (lines 81-82)**: change the fallback from `600` to `2500`, so a page that does not pass the option still behaves correctly.

- [ ] **`static/bot.js`, `connectSpeakerNode` (about line 837)**:

  ```js
  processorOptions: {
    speakerId: participantId,
    rmsThreshold: audio.vadRmsThreshold,
    hangoverMs: audio.captureHangoverMs,
  },
  ```

- [ ] **`test/AudioWorklets.test.ts`**:
  - Change "speech then 600 ms hangover (6 blocks) then nothing" to pass `hangoverMs: 600` explicitly, so it keeps testing the mechanism.
  - Add "default hangover is 2500 ms (25 blocks)".
  - Keep "renewed speech resets the hangover" with an explicit `hangoverMs`.

- [ ] Check that `SpeakerSessionManager` idle close still works: `lastAudioAt` now advances 1.9 s longer per pause, and 30 s is still far above it. No code change expected.

## Task 2 — Forced-commit backstop

**Why:** turn prediction can decline to commit (trailing "and…", a thinking pause, noise). Without a backstop the turn again waits for the next utterance.

- [ ] **`src/config.ts`**: add `sttMaxCommitIntervalMs: number`:

  ```ts
  sttMaxCommitIntervalMs: parseIntEnv(process.env.STT_MAX_COMMIT_INTERVAL_MS, 500),
  ```

- [ ] **`src/engine/cascade/CascadeEngine.ts:150-157`**: pass it.

  ```ts
  : new ElevenLabsLiveSTT({
      apiKey: config.elevenLabsApiKey,
      baseUrl: config.elevenLabsBaseUrl,
      model: config.sttModel,
      commitStrategy: config.sttCommitStrategy,
      languageCode: this.ctx.sourceLanguage,
      keyterms: config.sttKeyterms,
      maxCommitIntervalMs: config.sttMaxCommitIntervalMs,
    });
  ```

- [ ] **`src/providers/elevenlabs/ElevenLabsLiveSTT.ts`**: fire only when a partial is open. This avoids `commit_throttled` and `insufficient_audio_activity` replies after turn prediction has already committed (suggested by one report; I recommend it).

  ```ts
  private hasOpenPartial = false;

  // case "partial_transcript":
  if (data.text) {
    this.hasOpenPartial = true;
    this.emit("partial", { ... });
  }

  // case "committed_transcript" and "committed_transcript_with_timestamps":
  this.hasOpenPartial = false;

  // close handler, next to clearCommitTimer():
  this.hasOpenPartial = false;
  ```

  ```ts
  private resetCommitTimer(): void {
    if (this.opts.maxCommitIntervalMs <= 0) return;
    this.clearCommitTimer();
    this.commitTimer = setTimeout(() => {
      this.commitTimer = null;
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (!this.hasOpenPartial) return;
      this.log.info("Forced STT commit: no turn-prediction commit after audio stopped", {
        msSinceLastAudio: Date.now() - this.lastAudioSentAt,
      });
      try {
        ws.send(JSON.stringify({
          message_type: "input_audio_chunk",
          audio_base_64: "",
          commit: true,
          sample_rate: SAMPLE_RATE,
        }));
      } catch (err) {
        this.log.debug("Manual commit error", { error: String(err) });
      }
    }, this.opts.maxCommitIntervalMs);
  }
  ```

  The timer restarts on every chunk, and chunks arrive every 100 ms while the gate is open, so it can only fire after the hangover ends.

- [ ] Replace the stale comment at lines 66-70 ("unverified (Task 0A)") with the probe result: `commit:true` is accepted alongside `turn_prediction`.

- [ ] **`test/ElevenLabsLiveSTT.test.ts`**:
  - Open partial, no chunk for `maxCommitIntervalMs` → one frame with `commit: true`.
  - No partial → no commit frame.
  - Partial then committed → no commit frame.
  - A chunk before the timer expires restarts it.
  - `maxCommitIntervalMs: 0` → never sends.

- [ ] The engine's forced-commit count is the health signal for Task 1: log it once per engine stop (`forcedCommits`, `commits`). If more than about a quarter of commits are forced, the hangover is too short for that speaker or language.

## Task 3 — One `drained` per `flush()`, in order

**Invariant after this task:** every call to `ITTSStream.flush()` produces exactly one `drained` event, and events come in call order. `CascadeEngine` already shifts one `flushQueue` entry per event, so it needs no change.

- [ ] **`src/providers/elevenlabs/ElevenLabsDialogueTTS.ts`**: replace the `flushesOutstanding` counter with an ordered list. `true` means the flush sent text and expects audio; `false` is an empty flush.

  ```ts
  private pendingFlushes: boolean[] = [];
  private flushAudioBytes = 0;

  flush(opts?: { endOfTurn?: boolean }): void {
    if (this.closed || this.failed) return;
    if (this.tail) { this.sendText(this.tail); this.tail = ""; }
    if (opts?.endOfTurn) this.nextNewTurn = true;

    if (!this.unflushedText) {
      // No audio will come. Complete in order, after any flush still generating.
      this.pendingFlushes.push(false);
      queueMicrotask(() => this.settleEmptyFlushes());
      return;
    }
    this.unflushedText = false;
    this.segmentText = "";
    this.segmentNewTurn = false;
    this.pendingFlushes.push(true);
    this.sendJson({ flush: true });
    this.armDrainTimer(this.o.firstAudioTimeoutMs);
  }

  /** Emits "drained" for empty flushes at the head of the list. */
  private settleEmptyFlushes(): void {
    while (!this.closed && this.pendingFlushes[0] === false) {
      this.pendingFlushes.shift();
      this.emit("drained");
    }
  }

  private completeFlushes(reason: "marker" | "idle" | "reconnect"): void {
    if (!this.pendingFlushes.includes(true)) return;
    const count =
      reason === "marker" ? 1 : this.pendingFlushes.filter(Boolean).length;
    for (let i = 0; i < count; i++) {
      this.settleEmptyFlushes();
      this.pendingFlushes.shift();
      this.log.debug("Dialogue flush drained", {
        reason,
        audioBytes: this.flushAudioBytes,
        stillOutstanding: this.pendingFlushes.filter(Boolean).length,
      });
      this.flushAudioBytes = 0;
      if (!this.closed) this.emit("drained");
    }
    this.settleEmptyFlushes();
    if (this.pendingFlushes.includes(true)) {
      this.armDrainTimer(this.o.firstAudioTimeoutMs);
    } else if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }
  ```

  Replace the remaining `flushesOutstanding > 0` checks (line 539) with `this.pendingFlushes.includes(true)`, and add `this.flushAudioBytes += chunk.length` where audio is emitted.

- [ ] **Frame logging (settles the open point in A.3).** In `onMessage`, log every non-audio frame at debug level with its keys and the number of outstanding flushes:

  ```ts
  if (typeof msg.audio !== "string" || msg.audio.length === 0) {
    this.log.debug("Dialogue control frame", {
      keys: Object.keys(msg),
      marker: this.isEndOfFlushMarker(msg),
      outstanding: this.pendingFlushes.filter(Boolean).length,
    });
  }
  ```

  Also log each `{flush:true}` sent, with the count outstanding at that moment.

- [ ] **`test/ElevenLabsDialogueTTS.test.ts`**:
  - Two overlapping flushes, two markers → two `drained`, each after its own audio.
  - Two overlapping flushes, idle timeout → two `drained`.
  - Flush with text, then empty flush while the first is outstanding → `drained` twice, the second right after the first marker.
  - Empty flush with nothing outstanding → one `drained` on the next microtask (existing behaviour).
  - Reconnect with two outstanding → two `drained`.

- [ ] **`test/CascadeEngine.test.ts`**: with a fake TTS that follows the invariant, two segments flushed back to back get audio attributed to their own ids, two `segment-end` events with the right ids, and two timelines. Add the end-of-turn case (S2): segment, empty end-of-turn flush, next segment.

### Task 3b — Contingency: serialise flushes

Do this only if the Task 7 logs show that a flush sent while another is outstanding gets no marker or no audio until the next text arrives.

- [ ] In `CascadeEngine.processSegment`, keep translating in parallel but wait for the previous flush's `drained` before the first `tts.write()` of the next segment. Bound the wait by `firstAudioTimeoutMs` so a lost marker cannot block the queue.
- [ ] Add the watchdog from the dissenting report: if `flushQueue` is non-empty and no audio arrives within `firstAudioTimeoutMs` (4000 ms), resend `{flush:true}` once and log it.

## Task 4 — Idle close waits for pending work

- [ ] **`src/engine/types.ts`**: add an optional method to `SpeechTranslationEngine`:

  ```ts
  /** True while committed text is still being translated or spoken. */
  hasPendingWork?(): boolean;
  ```

- [ ] **`src/engine/cascade/CascadeEngine.ts`**: implement it — true when the segment queue is non-empty, a segment is being processed, or `flushQueue` holds a non-null id. `LegacyEngine` does not implement it.

- [ ] **`src/engine/SpeakerSessionManager.ts`, `armIdleTimer` (lines 429-446)**: when the idle period has elapsed and `s.engine.hasPendingWork?.()` is true, re-arm for 1000 ms instead of stopping. Stop anyway once the extra wait exceeds `idleGraceMs` (`SPEAKER_IDLE_GRACE_MS`, default 10000), and log that pending work was dropped.

- [ ] **`test/SpeakerSessionManager.test.ts`**: idle with pending work → not stopped; pending work clears → stopped on the next tick; pending work never clears → stopped after the grace period.

## Task 5 — Optional: STT keep-alive during pauses

After Tasks 1 and 2 every turn is committed within about 3.4 s, so the 15 s server close no longer loses text. What remains is a reconnect in every pause between 15 s and the 30 s idle close. Do this task only if that reconnect shows up as a problem in Task 7, or if you want the logs clean.

- [ ] **Probe first.** Extend `scripts/probe-elevenlabs.ts` with two runs: send 2 s of speech then nothing, and record when the server closes; send 2 s of speech then one 100 ms block of zeros every 5 s for 40 s, and record whether the session stays open and whether any transcript event is produced. Append the result to `docs/probe/elevenlabs-2026-11-14.md`. This uses the ElevenLabs key and a few seconds of STT quota.
- [ ] If the session stays open: add `keepAliveMs` to `ElevenLabsLiveSTT` (config `STT_KEEPALIVE_MS`). A separate interval sends one silent block when `Date.now() - lastAudioSentAt >= keepAliveMs`. It must not restart the commit timer and must not update `lastAudioSentAt`. It is cleared on disconnect, so it ends with the engine at the idle close.
- [ ] If the session still closes: leave `STT_KEEPALIVE_MS=0` and lower the log level of the expected close-and-reconnect from info to debug when `timeSinceLastAudioMs` is above 10 s.

## Task 6 — Documentation

- [ ] `docs/2026-11-14-natural-voice-context-plan.md:215`: replace the 600 ms hangover sentence. State that the hangover must exceed the STT's end-of-turn time (measured 1.43 s), that the default is 2500 ms, and link this document. Add the four variables to its configuration table and "gate starves turn prediction" to its risks.
- [ ] `.env.example` and `README.md`: add the four variables from B.2.
- [ ] `ElevenLabsLiveSTT.ts:66-70`: comment updated in Task 2.

## Task 7 — Validation and deployment

- [ ] `npm test` and `npm run build` pass.
- [ ] **Local replay, if practical:** `scripts/replay-audio.ts` with a fixture that has a 6 s pause between two sentences; the first sentence must commit before the second starts.
- [ ] **Deploy to the EC2 VM.** This needs your permission for the SSH session, per the project rules. Set `ENGINE=cascade` and `LOG_LEVEL=debug` for the test.
- [ ] **Repeat the meeting_2 script** (two people, Hindi and English, short sentences with pauses of 5 s or more) and save the log as `logs/meeting_3.log`.

**Acceptance criteria:**

| # | Check | How to read it from the log |
|---|---|---|
| 1 | Each utterance commits within 2 s of speech end, 3.5 s worst case | "Committed transcript received" time minus the last loud "Audio level from participant" line for that speaker |
| 2 | No commit is triggered by the next utterance | No commit lands within 1 s after a new speech burst that follows a pause over 4 s |
| 3 | No spliced or doubled transcripts | No segment ends with the first word of the next sentence |
| 4 | `commitToFirstAudioMs` under 1.5 s on every segment | Timeline lines |
| 5 | Every segment has a timeline and audio duration plausible for its text | Timeline lines; no 4-word sentence with 3.6 s of audio |
| 6 | Markers match flushes | "Dialogue control frame" lines: one marker per `{flush:true}`. If not, do Task 3b |
| 7 | Forced commits are rare | Under about a quarter of commits |
| 8 | The last sentence before a long silence is spoken | Speak once, stay silent for 40 s |

**Rollback without a code change:** `CAPTURE_HANGOVER_MS=600` and `STT_MAX_COMMIT_INTERVAL_MS=0` restore the current behaviour. `ENGINE=legacy` remains available.

---

# Part C — Risks and follow-ups

| Risk | Mitigation |
|---|---|
| 2500 ms comes from one probe sample; Hindi or Arabic turn prediction may need longer | Task 2 backstop bounds the delay at about 3.4 s; criterion 7 shows if the value is too low; the value is an env var |
| The forced commit splits a turn on a pause longer than 3 s | The Segmenter and conversation context already carry meaning across segments; raise `STT_MAX_COMMIT_INTERVAL_MS` if it is audible |
| The server may not send one marker per overlapping flush | Criterion 6 detects it; Task 3b is ready |
| Extra STT cost of about 1.9 s per pause | Accepted by the majority as far cheaper than continuous streaming |

**Not in this plan:**

- `speechStartMs` is stale on some timelines (seg_4, seg_5 and seg_6 share one value). One report noted it. It only affects the latency metric and should clear up once turns commit on time; check it in `meeting_3.log`.
- Translation quality items from the `meeting_1.log` analysis and the choice of primary translation provider.
