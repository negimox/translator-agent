# ElevenLabs capability probe (Task 0A)

- Date: 2026-11-14
- Mode: live
- TTS model: eleven_v4_turbo
- STT model: scribe_v3_live
- Credentials: read from .env, never printed

## Summary

| Step | Verdict | Result |
|---|---|---|
| models GET /v1/models | PASS | 11 models listed; eleven_v4_turbo and eleven_v3_conversational present |
| voices voices verified for hi/ar/ur | WARN | account voices verified per language: hi=9 ar=9 ur=0 (missing languages need a library voice added) |
| tts dialogue socket formats and time to first audio | PASS | accepted formats: pcm_48000, pcm_24000, mp3_44100_128; first audio hi/pcm_48000=1138ms ar/pcm_48000=153ms ur/pcm_48000=149ms hi/pcm_24000=141ms ar/pcm_24000=153ms ur/pcm_24000=144ms |
| stt realtime STT turn_prediction / multilang | PASS | turn_prediction+multilang: session ok, 33 partials, 2 commit(s) first 1429ms after speech end; client commit:true accepted alongside turn_prediction |
| credits credits per character / STT minute | INFO | TTS 85 credits / 776 chars = 0.110 per char; STT 4 credits / 0.31 min = 13.1 per min |
| pool dialogue socket concurrency (idle) | INFO | 12/12 concurrent idle dialogue sockets accepted, no refusal seen (limit is above 12 or only enforced when audio is generated) |

## models GET /v1/models - PASS

11 models listed; eleven_v4_turbo and eleven_v3_conversational present

| model_id | name | TTS | languages | model_rates | token_cost_factor |
| --- | --- | --- | --- | --- | --- |
| eleven_v4 | Eleven v4 | yes | 94 | {"character_cost_multiplier":1,"cost_discount_multiplier":1} | 1 |
| eleven_v4_turbo | Eleven v4 Turbo | yes | 94 | {"character_cost_multiplier":0.5,"cost_discount_multiplier":1} | 1 |
| eleven_v3 | Eleven v3 | yes | 74 | {"character_cost_multiplier":1,"cost_discount_multiplier":1} | 1 |
| eleven_v3_conversational | Eleven v3 Conversational | yes | 74 | {"character_cost_multiplier":0.5,"cost_discount_multiplier":1} | 1 |
| eleven_multilingual_v2 | Eleven Multilingual v2 | yes | 29 | {"character_cost_multiplier":1,"cost_discount_multiplier":1} | 1 |
| eleven_flash_v2_5 | Eleven Flash v2.5 | yes | 32 | {"character_cost_multiplier":0.5,"cost_discount_multiplier":1} | 1 |
| eleven_turbo_v2_5 | Eleven Turbo v2.5 | yes | 32 | {"character_cost_multiplier":0.5,"cost_discount_multiplier":1} | 1 |
| eleven_turbo_v2 | Eleven Turbo v2 | yes | 1 | {"character_cost_multiplier":0.5,"cost_discount_multiplier":1} | 1 |
| eleven_flash_v2 | Eleven Flash v2 | yes | 1 | {"character_cost_multiplier":0.5,"cost_discount_multiplier":1} | 1 |
| eleven_english_sts_v2 | Eleven English v2 | no | 1 | {"character_cost_multiplier":1,"cost_discount_multiplier":1} | 1 |
| eleven_multilingual_sts_v2 | Eleven Multilingual v2 | no | 29 | {"character_cost_multiplier":1,"cost_discount_multiplier":1} | 1 |

Wanted TTS models: eleven_v4_turbo=present, eleven_v3_conversational=present
STT models in /v1/models: scribe_v3_live: not listed. STT models are often absent from this endpoint; usability is decided by the stt step, not by this list.

## voices voices verified for hi/ar/ur - WARN

account voices verified per language: hi=9 ar=9 ur=0 (missing languages need a library voice added)

Account voices (/v2/voices): 22

### hi: 9 account voice(s) verified

| voice_id | name | category | verified models / accents |
| --- | --- | --- | --- |
| acCWxmzPBgXdHwA63uzP | Mary - Sweet, Warm, Direct, Neutral American | professional | eleven_multilingual_v2/standard |
| EXAVITQu4vr4xnSDxMaL | Sarah - Mature, Reassuring, Confident | premade | eleven_multilingual_v2/standard |
| JBFqnCBsd6RMkjVDRZzb | George - Warm, Captivating Storyteller | premade | eleven_multilingual_v2/standard |
| N2lVS1w4EtoT3dr4eOWO | Callum - Husky Trickster | premade | eleven_multilingual_v2/standard |
| TX3LPaxmHKxFdv7VOQHJ | Liam - Energetic, Social Media Creator | premade | eleven_multilingual_v2/standard |
| Xb7hH8MSUJpSbSDYk0k2 | Alice - Clear, Engaging Educator | premade | eleven_multilingual_v2/standard |
| cgSgspJ2msm6clMCkdW9 | Jessica - Playful, Bright, Warm | premade | eleven_multilingual_v2/standard |
| iP95p4xoKVk53GoZ742B | Chris - Charming, Down-to-Earth | premade | eleven_multilingual_v2/standard |
| nPczCjzI2devNBz1zQrb | Brian - Deep, Resonant and Comforting | premade | eleven_multilingual_v2/standard |

Library (shared-voices) candidates for hi: 10 shown (not added to the account; add via the website before use)

| voice_id | public_owner_id | name | category |
| --- | --- | --- | --- |
| UQ8yRa4VXzkXzDzxsYzL | f3e541807235996ca0f939bfe6e39aef26e6e0f32969de8b00ac6c56a4be69ae | Dushyant - Calm & Friendly | professional |
| n4jGuG5wrMvqWCjMtnMS | 45ef365bbb91a99efc429df582f616e76815160db7d1930a5b237c160f6da117 | Sunil Narnauliya - Clear, Confident | professional |
| 7jHSwIxCVkDajfoS5Jxz | 5c91983c45f10a73b64df839605ddc0a94188922d943ebb9c4e373480533bc4a | Mahendraa - Monk | professional |
| ersfAjrmSe390RN4j9pI | 7398804d9eaf2f463899a907587c33a390591775784f87857b6d0e1e4e3e66f6 | Malti K - Relatable Best Friend | professional |
| TltOz3rS3FbyFxkuOExm | 495064da886b15e917d06ace837455814cd1f24dc6e733769f4674af26179765 | AK - Young, Calm & Friendly | professional |
| nzAfMLWbcsRz3lvui57b | a4ca55757a0117c72f95c6486e26a548992c9f5018c0bacd59391a8226220b97 | Shivam - Narration | professional |
| 3GWSpjn7tfVISB5tun6E | 61a761dc270d433d9282d5e8d519d23709d407e7045776cf1cbc06df29f04839 | Arjun - Indian Hinglish | professional |
| 1HOIzt2hO741XePPQbU2 | 7398804d9eaf2f463899a907587c33a390591775784f87857b6d0e1e4e3e66f6 | Biju S - Children’s Audiobook Narrator | professional |
| CtvqkcjjyPgth6vnAOCd | ae7fa9b1a278670ca0e8ea9c530f9fdf8838212d54e5b359d9ec97e963a7c538 | Sumit Kumar - Engaging | professional |
| tUnZZFGpTVPChIL6TVwt | 0a947142ba77843e2d283e9ab4178a0a292d0ae406d1e985efda4b4212874dac | Ritesh - Hindi E-learning | professional |

### ar: 9 account voice(s) verified

| voice_id | name | category | verified models / accents |
| --- | --- | --- | --- |
| EXAVITQu4vr4xnSDxMaL | Sarah - Mature, Reassuring, Confident | premade | eleven_multilingual_v2/standard |
| FGY2WhTYpPnrIDTdsKH5 | Laura - Enthusiast, Quirky Attitude | premade | eleven_multilingual_v2/standard |
| JBFqnCBsd6RMkjVDRZzb | George - Warm, Captivating Storyteller | premade | eleven_multilingual_v2/standard |
| Xb7hH8MSUJpSbSDYk0k2 | Alice - Clear, Engaging Educator | premade | eleven_multilingual_v2/standard |
| XrExE9yKIg1WjnnlVkGX | Matilda - Knowledgable, Professional | premade | eleven_multilingual_v2/standard |
| cgSgspJ2msm6clMCkdW9 | Jessica - Playful, Bright, Warm | premade | eleven_multilingual_v2/standard |
| iP95p4xoKVk53GoZ742B | Chris - Charming, Down-to-Earth | premade | eleven_multilingual_v2/standard |
| nPczCjzI2devNBz1zQrb | Brian - Deep, Resonant and Comforting | premade | eleven_multilingual_v2/standard |
| pqHfZKP75CvOlQylNhV4 | Bill - Wise, Mature, Balanced | premade | eleven_multilingual_v2/standard |

Library (shared-voices) candidates for ar: 10 shown (not added to the account; add via the website before use)

| voice_id | public_owner_id | name | category |
| --- | --- | --- | --- |
| SCZYfbwGvfVM6hvmhCiZ | 0900bf6b632ededaf1a45b93c249ae28e9f4850735b3dad502dacf9b8bffb99a | Mohammed Alasmari - Calm | professional |
| VMyn0DPgu8guVu2do2B3 | ec458e05b411d54614bf4b4653aae25b4708a1d9d6c6fbecea061c78f8f7de40 | Moataz Shaker - Deep | professional |
| rxbaPAPBJeXqJ4ABKDEw | 5a5e7e2b9747cc9da7a744c9bf1fa4d64eb14e27dc8c108c4978d8f9e2c38a4e | Brotop - Educational | professional |
| 3CrYxaJgCSwZkjCpp3Ut | 0c68e573852ce1d5d62f16ade1ad66a1e9bb22193ae46397271946465d42828b | Ezz eldeen - Versatile | professional |
| XLs9B3i7c03AkJV2f5tY | cd20ea2fbb3cb05381c8bc384ac1b079f95b8924ed1b516507b1cd04187091f8 | Mahmoud Elzaafrany - Podcast | professional |
| G1S5GeMHqTltMO57mRYa | 83b49427d420c9fffb6cc0b139f3937c3e32e3b9b5e0715dcee4c24eb1235c01 | Anas - Natural Levantine Arabic | professional |
| vRVc2UEclSTO2Z2n6vY5 | b819ee036fa1a139b85e3fc35ea211a505999ead71865a7f0c0af4f17ed5d77b | Suhail Jouaneh -  Warm, Confident | professional |
| XgwA88S7GusfDYlhZ3jt | 3e5a5d2412d5231a6141012d4ce4c5bc94d47f57a928115dc7a6b73c119d1e36 | Lina - Saudi | professional |
| 2aVe3IK7dgUBaUTdfarw | d39b96487f64de4970309fe23d6338fc246a7f34c207caca78ff8e0a92a7b357 | Hala - Adult female, native Arabic | professional |
| M7ScG7ysSmXKnFTwvrS9 | d121380bb32d4dd7a5cebcb8dd4f7eff65da74bf3b1be98bfbd61d8170c1c0b1 | Nanoosha - Formal & Kind | professional |

### ur: 0 account voice(s) verified

| voice_id | name | category | verified models / accents |
| --- | --- | --- | --- |

Library (shared-voices) candidates for ur: 6 shown (not added to the account; add via the website before use)

| voice_id | public_owner_id | name | category |
| --- | --- | --- | --- |
| vH5LP38dcYJ3CIbC2rKX | 6706bd0c1eef369d8d0d422a67ec25b2e0028aed02fa5d04594fce3a9d99f19c | Amjid - Urdu Documentary Narrator | professional |
| L1f58R08RFtEqY28c3BT | 9807482bc8d64c029eb3e350412fb7e1faab80f063134f688aa16c9f115acbea | Naqsh - Documentary | professional |
| GnmcdQ5D9NktfEwK2h3j | 7398804d9eaf2f463899a907587c33a390591775784f87857b6d0e1e4e3e66f6 | Kamran M - Dramatic & Suspenseful | professional |
| hA0RyxVmITMttngSpcOF | 7398804d9eaf2f463899a907587c33a390591775784f87857b6d0e1e4e3e66f6 | Saira - Rich, Poetic Urdu Storyteller | professional |
| o85TqPN3F4P7dWae2paA | 7398804d9eaf2f463899a907587c33a390591775784f87857b6d0e1e4e3e66f6 | Reva - Soothing Urdu AI Companion | professional |
| UT6USLtoAlXHj5k4sOLY | 7398804d9eaf2f463899a907587c33a390591775784f87857b6d0e1e4e3e66f6 | Reva - Warm Urdu Narration  | professional |


## tts dialogue socket formats and time to first audio - PASS

accepted formats: pcm_48000, pcm_24000, mp3_44100_128; first audio hi/pcm_48000=1138ms ar/pcm_48000=153ms ur/pcm_48000=149ms hi/pcm_24000=141ms ar/pcm_24000=153ms ur/pcm_24000=144ms

Model: eleven_v4_turbo. Text sent per session: one sentence (hi=77 chars, ar=69 chars, ur=87 chars).
Time to first audio is measured from sending the text+flush message (connect time shown separately).

| session | audio? | init variant | connect | first audio | audio length | ended | error / close |
| --- | --- | --- | --- | --- | --- | --- | --- |
| eleven_v4_turbo/pcm_48000/hi | yes | voices-first | 137ms | 1138ms | 7.12s | idle-after-audio | close 1005 |
| eleven_v4_turbo/pcm_48000/ar | yes | voices-first | 133ms | 153ms | 6.32s | idle-after-audio | close 1005 |
| eleven_v4_turbo/pcm_48000/ur | yes | voices-first | 134ms | 149ms | 7.60s | idle-after-audio | close 1005 |
| eleven_v4_turbo/pcm_24000/hi | yes | voices-first | 134ms | 141ms | 7.04s | idle-after-audio | close 1005 |
| eleven_v4_turbo/pcm_24000/ar | yes | voices-first | 140ms | 153ms | 6.32s | idle-after-audio | close 1005 |
| eleven_v4_turbo/pcm_24000/ur | yes | voices-first | 142ms | 144ms | 7.52s | idle-after-audio | close 1005 |
| eleven_v4_turbo/mp3_44100_128/hi | yes | voices-first | 130ms | 146ms | 110803B | idle-after-audio | close 1006 |
| eleven_v4_turbo/mp3_44100_128/ar | yes | voices-first | 125ms | 144ms | 104533B | idle-after-audio | close 1005 |
| eleven_v4_turbo/mp3_44100_128/ur | yes | voices-first | 119ms | 149ms | 117072B | idle-after-audio | close 1005 |
| eleven_v4_turbo/pcm_48000/hi + language_code=hi | yes | voices-first | 136ms | 151ms | 6.88s | idle-after-audio | close 1005 |

Message shapes seen (undocumented protocol - recorded verbatim):
- `audio`
- `is_final_audio_for_turn`

language_code=hi query param: accepted (audio received)

## stt realtime STT turn_prediction / multilang - PASS

turn_prediction+multilang: session ok, 33 partials, 2 commit(s) first 1429ms after speech end; client commit:true accepted alongside turn_prediction

Audio: synthesised via eleven_multilingual_v2 pcm_16000 (94 chars; debug_chunks/ had no audio), 9.9 s.

Query (key never included): `model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=turn_prediction&include_timestamps=true&include_language_detection=true&multilang_mode=true`

| session | connected | partials | commits | commit timing | message types | errors / unknown messages |
| --- | --- | --- | --- | --- | --- | --- |
| turn_prediction + multilang_mode (streaming) | yes | 33 | 2 | ct 1429ms after speech end; ct_with_timestamps 1451ms after speech end | session_startedx1, partial_transcriptx33, committed_transcriptx1, committed_transcript_with_timestampsx1 |  |
| turn_prediction + multilang_mode, client commit:true at ~60% | yes | 17 | 2 | ct +389ms after flag; ct_with_timestamps +404ms after flag | session_startedx1, partial_transcriptx17, committed_transcriptx1, committed_transcript_with_timestampsx1 |  |

Commit text (turn_prediction + multilang_mode (streaming)):
- committed_transcript lang=?: Hello. How are you feeling today? ممكن أوصلك دواء معين ليخفف من الهداك؟ Okay. Thank you.
- committed_transcript_with_timestamps lang=ar: Hello. How are you feeling today? ممكن أوصلك دواء معين ليخفف من الهداك؟ Okay. Thank you.

Commit text (turn_prediction + multilang_mode, client commit:true at ~60%):
- committed_transcript lang=?: Hello. How are you feeling today? ممكن أوصلك دواء معين لـ...
- committed_transcript_with_timestamps lang=ar: Hello. How are you feeling today? ممكن أوصلك دواء معين لـ...

Client commit result: client commit:true accepted alongside turn_prediction.

## credits credits per character / STT minute - INFO

TTS 85 credits / 776 chars = 0.110 per char; STT 4 credits / 0.31 min = 13.1 per min

### TTS (dialogue socket)
Characters sent: 776.
Changed subscription fields: {"character_count":85}
Credits used: 85. Credits per character: 0.110.

### STT (realtime)
Audio streamed: 18.3 s (0.31 min; includes pad silence and any test re-sends).
Changed subscription fields: {"character_count":4}
Note: 94 chars were spent synthesising the test clip; the before-snapshot was taken after synthesis, so the delta below is STT only.
Credits used: 4. Credits per STT minute: 13.1.

## pool dialogue socket concurrency (idle) - INFO

12/12 concurrent idle dialogue sockets accepted, no refusal seen (limit is above 12 or only enforced when audio is generated)

Sockets are opened one by one with only the voice-init message and no text, so no credits are used. A refusal here is a real concurrency limit; the absence of one is only a lower bound.

- socket 1: ok
- socket 2: ok
- socket 3: ok
- socket 4: ok
- socket 5: ok
- socket 6: ok
- socket 7: ok
- socket 8: ok
- socket 9: ok
- socket 10: ok
- socket 11: ok
- socket 12: ok

## Section 9 table (for docs/2026-11-14-natural-voice-context-plan.md)

| Item | Result |
| --- | --- |
| `eleven_v4_turbo` usable on Creator | PASS |
| Dialogue socket output formats accepted | pcm_48000, pcm_24000, mp3_44100_128 |
| Dialogue session pool size | 12/12 concurrent idle dialogue sockets accepted, no refusal seen (limit is above 12 or only enforced when audio is generated) |
| `scribe_v3_live` + `turn_prediction` usable | PASS |
| Credits per character (TTS) / per minute (STT) | TTS 85 credits / 776 chars = 0.110 per char; STT 4 credits / 0.31 min = 13.1 per min |
| Voices chosen per language | hi: candidate found (see voices step); ar: candidate found (see voices step); ur: none |

## Task 5 probe: STT socket without audio (2026-11-14, `scripts/probe-stt-keepalive.ts`)

Two live `scribe_v3_live` sessions side by side, each sent the same 5 s English sentence and then watched for 40 s.

| Session | Result |
|---|---|
| A: no further audio | Server closed the socket **15.4 s** after the last audio (replays: 15.5–16.0 s) |
| B: one 100 ms block of zeros every 5 s | **Stayed open for the whole 40 s**; no error, no close |

Side effects worth knowing:

- Turn prediction committed the sentence 1.9 s after speech end in both sessions.
- About 0.3 s after the commit the server emitted a hallucinated partial `"No."` from the trailing room noise. Session B received the same partial again at 15.8 s, from a silent keep-alive block. A forced `commit:true` on such a partial gets no reply (no commit, no error), so it is harmless. The engine therefore counts a commit as "forced" only when the server answers it with a committed transcript.
- Reconnecting after the 15 s close takes about 1.35 s (1 s backoff plus 0.35 s handshake). Audio sent in that window is dropped, so a speaker who resumes 15.4–16.8 s after the last audio loses the start of the utterance. That is what `STT_KEEPALIVE_MS=5000` removes.

## Task 7 local replay (2026-11-14, `scripts/make-gate-fixture.ts` + `scripts/replay-audio.ts`)

Fixture: three sentences, a 6 s and a 22 s pause of -60 dBFS room noise, 48.6 s total. The replay emulates the capture gate (`--gate=false` feeds everything).

| Run | Settings | Result |
|---|---|---|
| Before | `CAPTURE_HANGOVER_MS=600`, `STT_MAX_COMMIT_INTERVAL_MS=0` | 0 commits. Sentence 1 played at 12.9 s, only when sentence 2 started (speech ended 3.2 s). Sentences 2 (second half) and 3 never played. Two 15.5 s socket closes. |
| After | defaults (`2500`, `500`, keep-alive off) | 3 commits, all 4 segments played. Commit 1.7–2.2 s after speech end, first audio about 2.7–3 s after. Two socket closes at about 16 s, reconnect lost nothing here. |
| After + Task 5 | defaults, `STT_KEEPALIVE_MS=5000` | Same segments and timing, **no socket close or reconnect** across the 22 s pause. `commits: 3, forcedCommits: 0`. |

The spurious `"No."` partial triggered three no-op forced commits per run; they produced no transcript.
