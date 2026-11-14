/**
 * Task 0B - Mizan Labs LLM probe (plus DeepL-with-context column for the review sheet).
 *
 * Plan: docs/2026-11-14-natural-voice-context-plan.md (section 6, Task 0B).
 * Reuses the request shape of MizanTranslation.executeTranslation():
 *   POST {base}/chat/completions, Authorization: Basic, X-LLM-Passthrough: true,
 *   OpenAI-style body { model, messages, temperature, top_p, max_tokens, max_completion_tokens }.
 * Writes docs/probe/mizan-<date>.md and docs/probe/mizan-<date>.tsv (review sheet).
 *
 * Run (live - uses Mizan/DeepL quota, get the user's go-ahead first):
 *   npx ts-node scripts/probe-mizan.ts
 *   npx ts-node scripts/probe-mizan.ts --only=reach,models,stream
 *   npx ts-node scripts/probe-mizan.ts --only=variants,leaks --limit=10
 * Offline self-test (no network, canned responses):
 *   npx ts-node scripts/probe-mizan.ts --dry-run
 *
 * Steps (ids, plan numbers in brackets):
 *   reach[1] models[2] stream[3] latency[4] params[5] rate[6] variants[7] leaks[8] robust[9]
 *
 * Flags: --dry-run  --only=a,b  --out-dir=<dir>  --model=<name> (skip candidate discovery for later steps)
 *        --limit=<n> (first n eval items)  --items=id1,id2  --no-deepl  --context-turns=3
 *        --latency-n=20  --base-url=<url>  --help
 *
 * Env: MIZAN_BASE_URL, MIZAN_USERNAME, MIZAN_PASSWORD, MIZAN_MODEL_CANDIDATES, MIZAN_TIMEOUT_MS,
 *      DEEPL_API_KEY, DEEPL_BASE_URL (optional). Secrets are never printed (Redactor).
 *
 * The variant prompts (A/B/C) are built inline here from the exported base prompts in
 * src/providers/mizan/translationPrompts.ts; this script does not use renderPrompt().
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  SYSTEM_PROMPT_EN,
  SYSTEM_PROMPT_HI,
  SYSTEM_PROMPT_UR,
  SYSTEM_PROMPT_AR,
  EXAMPLES_EN,
  EXAMPLES_HI,
  EXAMPLES_UR,
  EXAMPLES_AR,
} from "../src/providers/mizan/translationPrompts";
import {
  PROJECT_ROOT,
  ProbeArgs,
  Redactor,
  Report,
  StepOutcome,
  clip,
  dateStamp,
  ensureDir,
  env,
  fmtMs,
  loadEnv,
  mdTable,
  mean,
  now,
  optNum,
  parseArgs,
  percentile,
  runStep,
  sleep,
  summarize,
  writeTsv,
} from "./lib/probeUtil";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

const DEFAULT_BASE_URL = "https://platform.mizanlabs.com/api/v1"; // DEFAULT_MIZAN_TRANSLATION_CONFIG.baseUrl
const DEFAULT_MODEL = "Qwen/Qwen2.5-7B-Instruct";
const MAX_TOKENS = 512;

const STEP_ORDER = ["reach", "models", "stream", "latency", "params", "rate", "variants", "leaks", "robust"] as const;
type StepId = (typeof STEP_ORDER)[number];
const STEP_ALIASES: Record<string, StepId> = {
  "1": "reach",
  "2": "models",
  "3": "stream",
  "4": "latency",
  "5": "params",
  "6": "rate",
  "7": "variants",
  "8": "leaks",
  "9": "robust",
};

const LANG_NAMES: Record<string, string> = { en: "English", hi: "Hindi", ur: "Urdu", ar: "Arabic" };

type Json = Record<string, unknown>;
type Msg = { role: string; content: string };

interface HistoryTurn {
  speaker: string;
  lang?: string;
  source: string;
}

interface EvalItem {
  id: string;
  sourceLang: string;
  targetLang: string;
  source: string;
  history: HistoryTurn[];
  tags: string[];
}

type Variant = "A" | "B" | "C";

function rec(x: unknown): Json | undefined {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Json) : undefined;
}
function arr(x: unknown): unknown[] {
  return Array.isArray(x) ? x : [];
}
function str(x: unknown): string {
  return typeof x === "string" ? x : "";
}
function num(x: unknown): number | undefined {
  return typeof x === "number" && Number.isFinite(x) ? x : undefined;
}

// ---------------------------------------------------------------------------
// Prompt construction (inline, independent of renderPrompt)
// ---------------------------------------------------------------------------

const SYSTEM_PROMPTS: Record<string, string> = {
  en: SYSTEM_PROMPT_EN,
  hi: SYSTEM_PROMPT_HI,
  ur: SYSTEM_PROMPT_UR,
  ar: SYSTEM_PROMPT_AR,
};
const EXAMPLES: Record<string, Msg[]> = {
  en: EXAMPLES_EN,
  hi: EXAMPLES_HI,
  ur: EXAMPLES_UR,
  ar: EXAMPLES_AR,
};
const TEXT_MARKER = "Text to translate:";

/** Same assembly as MizanTranslation.getPromptData() without context (that is variant A). */
function baseSystemPrompt(target: string, source: string): string {
  const prompt =
    SYSTEM_PROMPTS[target] ??
    `You are a translation engine. Translate the text between [TRANSLATE] and [/TRANSLATE] markers into ${target}. Output ONLY the translation, nothing else.\n\n${TEXT_MARKER}`;
  const src = source && LANG_NAMES[source] ? LANG_NAMES[source] : source || "Unknown";
  const tgt = LANG_NAMES[target] ?? target;
  return `Source language: ${src}\nTarget language: ${tgt}\n\n` + prompt;
}

function insertBeforeMarker(prompt: string, block: string): string {
  const i = prompt.lastIndexOf(TEXT_MARKER);
  if (i === -1) return prompt + "\n" + block;
  return prompt.slice(0, i) + block + "\n" + prompt.slice(i);
}

function guessLang(text: string): string {
  if (/[ऀ-ॿ]/.test(text)) return "hi";
  if (/[؀-ۿ]/.test(text)) return /[ٹڈڑںےگچپھیک]/.test(text) ? "ur" : "ar";
  return "en";
}

/** Context block with the delimiters that cleanTranslationOutput() already scrubs. */
function contextBlock(history: HistoryTurn[], turns: number): string {
  const recent = history.slice(-turns);
  if (recent.length === 0) return "";
  const nums = new Map<string, number>();
  const lines = recent.map((h) => {
    if (!nums.has(h.speaker)) nums.set(h.speaker, nums.size + 1);
    return `Speaker ${nums.get(h.speaker)} (${h.lang ?? guessLang(h.source)}): ${h.source}`;
  });
  return [
    "Recent conversation, for reference only. Use it ONLY to resolve pronouns, references and terminology.",
    "NEVER translate, repeat, quote or continue it. Translate only the text after the final [TRANSLATE] marker.",
    "<<<REFERENCE_ONLY_DO_NOT_TRANSLATE>>>",
    ...lines,
    "<<<END_REFERENCE>>>",
    "",
  ].join("\n");
}

/** Variant C: remove the think-then-translate format from instructions and examples. */
function toDirectPrompt(prompt: string): string {
  return prompt
    .split("\n")
    .map((line) => {
      if (/MUST first think step-by-step/i.test(line)) {
        const num = /^\s*(\d+)\.\s/.exec(line);
        return `${num ? num[1] + ". " : "- "}Output ONLY the final translation as plain text. Do NOT write <think> or <translate> tags.`;
      }
      return line.replace(/Inside the <translate> block, output ONLY/g, "Output ONLY").replace(/Inside the <translate> block, /g, "");
    })
    .join("\n");
}

function toDirectExamples(examples: Msg[]): Msg[] {
  return examples.map((m) =>
    m.role === "assistant"
      ? { role: m.role, content: m.content.replace(/<think>[\s\S]*?<\/think>\s*/gi, "").replace(/<\/?translate>/gi, "").trim() }
      : m,
  );
}

function buildMessages(variant: Variant, item: Pick<EvalItem, "sourceLang" | "targetLang" | "source" | "history">, turns: number): Msg[] {
  let system = baseSystemPrompt(item.targetLang, item.sourceLang);
  let examples = EXAMPLES[item.targetLang] ?? [];
  if (variant !== "A") {
    const block = contextBlock(item.history, turns);
    if (block) system = insertBeforeMarker(system, block);
  }
  if (variant === "C") {
    system = toDirectPrompt(system);
    examples = toDirectExamples(examples);
  }
  return [
    { role: "system", content: system },
    ...examples,
    { role: "user", content: `[TRANSLATE]\n${item.source}\n[/TRANSLATE]` },
  ];
}

/** Inline equivalent of cleanTranslationOutput() (kept local so the probe has no runtime dependency on it). */
function cleanOutput(text: string): string {
  let c = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim();
  const m = c.match(/<translate>([\s\S]*?)<\/translate>/i);
  if (m) c = m[1].trim();
  else {
    c = c.replace(/<\/?translate>/gi, "").replace(/\[\/?TRANSLATE\]/gi, "").trim();
    c = c.replace(/^(Translation|Translated text|Output|Result):\s*/i, "");
    c = c.replace(/^(Hindi|Arabic|Urdu|English|अनुवाद|الترجمة|ترجمہ):\s*/i, "");
    c = c.replace(/<<<REFERENCE_ONLY_DO_NOT_TRANSLATE>>>[\s\S]*?<<<END_REFERENCE>>>/i, "").replace(/<<<END_REFERENCE>>>/i, "");
  }
  c = c.trim();
  if (c.length >= 2 && ((c.startsWith('"') && c.endsWith('"')) || (c.startsWith("'") && c.endsWith("'")) || (c.startsWith("“") && c.endsWith("”")))) {
    c = c.slice(1, -1);
  }
  return c.trim();
}

/** True once there is text a TTS could start speaking (after any think block / opening translate tag). */
function hasSpeakable(raw: string): boolean {
  let t = raw.replace(/^\s+/, "");
  if (!t) return false;
  const lower = t.toLowerCase();
  if (lower.startsWith("<think")) {
    const m = /<\/think>\s*/i.exec(t);
    if (!m) return false;
    t = t.slice(m.index + m[0].length).replace(/^\s+/, "");
    if (!t) return false;
  } else if ("<think>".startsWith(lower)) {
    return false;
  }
  const l2 = t.toLowerCase();
  if (l2.startsWith("<translate")) return /<translate>\s*[^\s<]/i.test(t);
  if ("<translate>".startsWith(l2)) return false;
  return true;
}

function wordCount(s: string): number {
  return s.trim() ? s.trim().split(/\s+/).length : 0;
}

// ---------------------------------------------------------------------------
// Context / HTTP plumbing
// ---------------------------------------------------------------------------

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

interface Ctx {
  args: ProbeArgs;
  dry: boolean;
  fetch: FetchFn;
  redactor: Redactor;
  authHeader: string;
  baseCandidates: string[];
  modelCandidates: string[];
  timeoutMs: number;
  deepl?: { key: string; base: string };
  // memo
  reach?: Promise<ReachResult>;
  model?: Promise<string | undefined>;
  stream?: Promise<StreamVerdict>;
  variants?: Promise<VariantRun>;
  deeplFailures: number;
}

interface ChatResult {
  status: number;
  ms: number;
  headers: Headers;
  json?: Json;
  text: string;
  error?: string;
}

function buildBody(model: string, messages: Msg[], extra: Json = {}, omit: string[] = []): Json {
  const body: Json = {
    model,
    messages,
    temperature: 0.1,
    top_p: 0.95,
    max_tokens: MAX_TOKENS,
    max_completion_tokens: MAX_TOKENS,
    ...extra,
  };
  for (const k of omit) delete body[k];
  return body;
}

function chatHeaders(ctx: Ctx, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: ctx.authHeader,
    "Content-Type": "application/json",
    "X-LLM-Passthrough": "true",
    ...extra,
  };
}

async function postChat(ctx: Ctx, base: string, body: Json): Promise<ChatResult> {
  const t0 = now();
  try {
    const res = await ctx.fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: chatHeaders(ctx),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    const text = await res.text();
    let json: Json | undefined;
    try {
      json = rec(JSON.parse(text));
    } catch {
      /* non-JSON body */
    }
    return { status: res.status, ms: now() - t0, headers: res.headers, json, text };
  } catch (e) {
    return { status: 0, ms: now() - t0, headers: new Headers(), text: "", error: e instanceof Error ? e.message : String(e) };
  }
}

function contentOf(r: ChatResult): string {
  const choice = rec(arr(r.json?.choices)[0]);
  return str(rec(choice?.message)?.content) || str(r.json?.response);
}

interface StreamStats {
  status: number;
  contentType: string;
  isSse: boolean;
  reads: number;
  readsWithData: number;
  dataEvents: number;
  contentDeltas: number;
  firstReadMs?: number;
  firstDataMs?: number;
  firstContentMs?: number;
  firstSpeakableMs?: number;
  lastDataMs?: number;
  totalMs: number;
  doneSeen: boolean;
  text: string;
  usage?: Json;
  modelEcho?: string;
  errorText?: string;
}

async function streamChat(ctx: Ctx, base: string, body: Json): Promise<StreamStats> {
  const t0 = now();
  const st: StreamStats = { status: 0, contentType: "", isSse: false, reads: 0, readsWithData: 0, dataEvents: 0, contentDeltas: 0, totalMs: 0, doneSeen: false, text: "" };
  try {
    const res = await ctx.fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: chatHeaders(ctx, { Accept: "text/event-stream" }),
      body: JSON.stringify({ ...body, stream: true }),
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    st.status = res.status;
    st.contentType = res.headers.get("content-type") ?? "";
    if (!res.body) {
      st.errorText = clip(await res.text(), 200);
      st.totalMs = now() - t0;
      return st;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let plain = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const tRead = now() - t0;
      st.reads++;
      st.firstReadMs ??= tRead;
      const chunk = dec.decode(value, { stream: true });
      plain += chunk;
      buf += chunk;
      let sawData = false;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        sawData = true;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          st.doneSeen = true;
          continue;
        }
        st.dataEvents++;
        st.firstDataMs ??= tRead;
        st.lastDataMs = tRead;
        try {
          const j = rec(JSON.parse(payload));
          if (!j) continue;
          st.modelEcho ??= str(j.model) || undefined;
          const u = rec(j.usage);
          if (u) st.usage = u;
          const delta = str(rec(rec(arr(j.choices)[0])?.delta)?.content);
          if (delta) {
            st.contentDeltas++;
            st.firstContentMs ??= tRead;
            st.text += delta;
            if (st.firstSpeakableMs === undefined && hasSpeakable(st.text)) st.firstSpeakableMs = tRead;
          }
        } catch {
          /* partial or non-JSON data line */
        }
      }
      if (sawData) st.readsWithData++;
    }
    st.totalMs = now() - t0;
    st.isSse = st.dataEvents > 0 || /text\/event-stream/i.test(st.contentType);
    if (!st.isSse) {
      // Server ignored stream:true and returned a normal JSON completion (or an error).
      try {
        const j = rec(JSON.parse(plain));
        const choice = rec(arr(j?.choices)[0]);
        st.text = str(rec(choice?.message)?.content);
        st.modelEcho = str(j?.model) || undefined;
        st.usage = rec(j?.usage);
        if (st.status >= 400) st.errorText = clip(plain, 200);
      } catch {
        st.errorText = clip(plain, 200);
      }
    } else if (st.status >= 400) {
      st.errorText = clip(plain, 200);
    }
    return st;
  } catch (e) {
    st.totalMs = now() - t0;
    st.errorText = e instanceof Error ? e.message : String(e);
    return st;
  }
}

// ---------------------------------------------------------------------------
// Step 1: reachability + auth
// ---------------------------------------------------------------------------

interface BaseProbe {
  base: string;
  healthStatus: number;
  healthMs: number;
  healthBody: string;
  completionStatus: number;
  completionMs: number;
  completionNote: string;
}

interface ReachResult {
  probes: BaseProbe[];
  chosen?: string;
  authFailed: boolean;
}

async function doReach(ctx: Ctx): Promise<ReachResult> {
  const probes: BaseProbe[] = [];
  for (const base of ctx.baseCandidates) {
    const p: BaseProbe = { base, healthStatus: 0, healthMs: 0, healthBody: "", completionStatus: 0, completionMs: 0, completionNote: "" };
    const t0 = now();
    try {
      const res = await ctx.fetch(`${base}/health`, { method: "GET", headers: { Authorization: ctx.authHeader }, signal: AbortSignal.timeout(8000) });
      p.healthStatus = res.status;
      p.healthMs = now() - t0;
      p.healthBody = clip(await res.text(), 120);
    } catch (e) {
      p.healthMs = now() - t0;
      p.healthBody = e instanceof Error ? e.message : String(e);
    }
    const model = ctx.modelCandidates[0] ?? DEFAULT_MODEL;
    const body = buildBody(model, [
      { role: "system", content: "Reply with the single word OK." },
      { role: "user", content: "ping" },
    ], { max_tokens: 16, max_completion_tokens: 16 });
    const r = await postChat(ctx, base, body);
    p.completionStatus = r.status;
    p.completionMs = r.ms;
    p.completionNote = r.error ? `error: ${r.error}` : r.status === 200 ? `echoed model=${str(r.json?.model) || "?"}; content=${clip(contentOf(r), 40)}` : clip(r.text, 140);
    probes.push(p);
  }
  const ok = probes.find((p) => p.completionStatus === 200);
  const authFailed = !ok && probes.some((p) => p.completionStatus === 401 || p.completionStatus === 403 || p.healthStatus === 401 || p.healthStatus === 403);
  return { probes, chosen: ok?.base, authFailed };
}

function getReach(ctx: Ctx): Promise<ReachResult> {
  ctx.reach ??= doReach(ctx);
  return ctx.reach;
}

async function stepReach(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const r = await getReach(ctx);
  const rows = r.probes.map((p) => [
    p.base,
    p.healthStatus ? `${p.healthStatus} (${fmtMs(p.healthMs)})` : `no answer (${clip(p.healthBody, 60)})`,
    p.completionStatus ? `${p.completionStatus} (${fmtMs(p.completionMs)})` : "no answer",
    p.completionNote,
  ]);
  const details = [...mdTable(["base URL", "GET /health", "POST /chat/completions (passthrough)", "note"], rows)];
  if (r.authFailed) {
    return { verdict: "FAIL", summary: "401/403 from Mizan: check MIZAN_USERNAME / MIZAN_PASSWORD. Stopping; later steps skipped.", details };
  }
  if (!r.chosen) {
    return { verdict: "FAIL", summary: "no base URL completed a passthrough request; later steps skipped", details };
  }
  const answering = r.probes.filter((p) => p.completionStatus === 200).map((p) => p.base);
  return {
    verdict: "PASS",
    summary: `answering: ${answering.join(", ")}; using ${r.chosen}${r.probes.length > 1 ? ` (tried ${r.probes.map((p) => p.base).join(" and ")})` : ""}`,
    details,
  };
}

// ---------------------------------------------------------------------------
// Step 2: which model serves
// ---------------------------------------------------------------------------

interface ModelProbe {
  name: string;
  status: number;
  echoed: string;
  usage: string;
  note: string;
}

async function probeModels(ctx: Ctx, base: string): Promise<ModelProbe[]> {
  const out: ModelProbe[] = [];
  for (const name of ctx.modelCandidates) {
    const r = await postChat(
      ctx,
      base,
      buildBody(name, [
        { role: "system", content: "Reply with the single word OK." },
        { role: "user", content: "ping" },
      ], { max_tokens: 16, max_completion_tokens: 16 }),
    );
    out.push({
      name,
      status: r.status,
      echoed: str(r.json?.model),
      usage: r.json?.usage ? JSON.stringify(r.json.usage) : "",
      note: r.error ?? (r.status === 200 ? "" : clip(r.text, 160)),
    });
    await sleep(120);
  }
  return out;
}

async function getModel(ctx: Ctx): Promise<string | undefined> {
  ctx.model ??= (async () => {
    const forced = ctx.args.options.model;
    if (forced) return forced;
    const reach = await getReach(ctx);
    if (!reach.chosen) return undefined;
    const probes = await probeModels(ctx, reach.chosen);
    return probes.find((p) => p.status === 200)?.name;
  })();
  return ctx.model;
}

async function stepModels(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const reach = await getReach(ctx);
  if (!reach.chosen) return { verdict: "SKIP", summary: "no working endpoint (step reach)", details: [] };
  const probes = await probeModels(ctx, reach.chosen);
  const working = probes.find((p) => p.status === 200);
  ctx.model = Promise.resolve(ctx.args.options.model ?? working?.name);
  const details = [
    ...mdTable(["candidate", "status", "model echoed in response", "usage", "note"], probes.map((p) => [p.name, p.status || "no answer", p.echoed || "-", p.usage || "-", p.note || "-"])),
  ];
  // OpenAI-style model list, informational only.
  try {
    const res = await ctx.fetch(`${reach.chosen}/models`, { method: "GET", headers: { Authorization: ctx.authHeader }, signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    let ids = "";
    try {
      const j = rec(JSON.parse(text));
      ids = arr(j?.data).map((m) => str(rec(m)?.id)).filter(Boolean).join(", ");
    } catch {
      /* ignore */
    }
    details.push("", `GET /models (informational): HTTP ${res.status}${ids ? ` - ${ids}` : ` ${clip(text, 120)}`}`);
  } catch (e) {
    details.push("", `GET /models (informational): ${e instanceof Error ? e.message : String(e)}`);
  }
  details.push("", "A 404 means the name is not deployed. If Mizan serves something newer than the swagger says, add it to MIZAN_MODEL_CANDIDATES and rerun.");
  const mismatched = probes.filter((p) => p.status === 200 && p.echoed && p.echoed !== p.name);
  return {
    verdict: working ? "PASS" : "FAIL",
    summary: working
      ? `serving: ${probes.filter((p) => p.status === 200).map((p) => `${p.name} -> echoed ${p.echoed || "?"}`).join("; ")}${probes.some((p) => p.status !== 200) ? `; not available: ${probes.filter((p) => p.status !== 200).map((p) => `${p.name} (${p.status})`).join(", ")}` : ""}${mismatched.length ? "; NOTE echoed name differs from requested" : ""}`
      : `none of ${ctx.modelCandidates.join(", ")} answered 200`,
    details,
  };
}

// ---------------------------------------------------------------------------
// Step 3: streaming
// ---------------------------------------------------------------------------

type StreamKind = "INCREMENTAL" | "BUFFERED" | "UNSUPPORTED";

interface StreamVerdict {
  kind: StreamKind;
  stats?: StreamStats;
  reason: string;
}

const TEXT_15 = "Take this tablet twice a day after meals, and tell me if the pain continues.";
const TEXT_60 =
  "I have been feeling unwell for about three days now. It started with a mild headache and a sore throat, and yesterday I developed a fever and a dry cough. I also feel very tired and I have lost my appetite, so I am only drinking water and tea. Do you think I should take an antibiotic, or should I just rest at home?";

function realisticItem(text: string): EvalItem {
  return {
    id: "probe",
    sourceLang: "en",
    targetLang: "hi",
    source: text,
    history: [
      { speaker: "Patient", lang: "hi", source: "डॉक्टर साहब, मुझे बुखार और सिर दर्द है।" },
      { speaker: "Doctor", lang: "en", source: "How long have you had the fever?" },
    ],
    tags: [],
  };
}

function classifyStream(st: StreamStats): StreamVerdict {
  if (st.status !== 200) return { kind: "UNSUPPORTED", stats: st, reason: `HTTP ${st.status} ${st.errorText ?? ""}`.trim() };
  if (!st.isSse) return { kind: "UNSUPPORTED", stats: st, reason: `stream:true ignored: content-type "${st.contentType}", single JSON body returned` };
  const span = (st.lastDataMs ?? 0) - (st.firstDataMs ?? 0);
  if (st.readsWithData >= 3 && st.dataEvents >= 5 && span >= 150) {
    return { kind: "INCREMENTAL", stats: st, reason: `${st.dataEvents} data events over ${st.readsWithData} network reads, first->last data ${fmtMs(span)}` };
  }
  return { kind: "BUFFERED", stats: st, reason: `${st.dataEvents} data events in ${st.readsWithData} network read(s), first->last data ${fmtMs(span)} (proxy buffers the stream)` };
}

async function getStreamVerdict(ctx: Ctx): Promise<StreamVerdict> {
  ctx.stream ??= (async () => {
    const reach = await getReach(ctx);
    const model = await getModel(ctx);
    if (!reach.chosen || !model) return { kind: "UNSUPPORTED" as const, reason: "no working endpoint/model" };
    const body = buildBody(model, buildMessages("B", realisticItem(TEXT_60), 3));
    return classifyStream(await streamChat(ctx, reach.chosen, body));
  })();
  return ctx.stream;
}

async function stepStream(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const v = await getStreamVerdict(ctx);
  const st = v.stats;
  const details = st
    ? [
        ...mdTable(
          ["metric", "value"],
          [
            ["HTTP status", st.status],
            ["content-type", st.contentType || "-"],
            ["SSE data lines seen", st.isSse ? "yes" : "no"],
            ["network reads / reads containing data", `${st.reads} / ${st.readsWithData}`],
            ["data events (JSON) / content deltas", `${st.dataEvents} / ${st.contentDeltas}`],
            ["first network read", fmtMs(st.firstReadMs)],
            ["first data event", fmtMs(st.firstDataMs)],
            ["first content delta", fmtMs(st.firstContentMs)],
            ["first speakable character", fmtMs(st.firstSpeakableMs)],
            ["last data event", fmtMs(st.lastDataMs)],
            ["total", fmtMs(st.totalMs)],
            ["ends with [DONE]", st.doneSeen ? "yes" : "no"],
            ["model echoed", st.modelEcho ?? "-"],
          ],
        ),
        "",
        `Output (cleaned): ${clip(cleanOutput(st.text), 200)}`,
      ]
    : [];
  const decision =
    v.kind === "INCREMENTAL"
      ? "Task 7 streams Mizan tokens into TTS"
      : "Task 7 uses one request per segment (early clause emission still gives early audio)";
  return {
    verdict: v.kind === "INCREMENTAL" ? "PASS" : v.kind === "BUFFERED" ? "WARN" : "FAIL",
    summary: `${v.kind}: ${v.reason}${st ? `; ttfc=${fmtMs(st.firstContentMs)} total=${fmtMs(st.totalMs)} [DONE]=${st.doneSeen ? "yes" : "no"} content-type="${st.contentType}"` : ""}. Decision: ${decision}.`,
    details,
  };
}

// ---------------------------------------------------------------------------
// Step 4: latency
// ---------------------------------------------------------------------------

async function stepLatency(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const reach = await getReach(ctx);
  const model = await getModel(ctx);
  if (!reach.chosen || !model) return { verdict: "SKIP", summary: "no working endpoint/model", details: [] };
  const sv = await getStreamVerdict(ctx);
  const streaming = sv.kind === "INCREMENTAL";
  const n = optNum(ctx.args, "latency-n", 20);
  const details: string[] = [`Mode: ${streaming ? "streaming (time to first content chunk recorded)" : "non-streaming (total time only)"}; ${n} sequential requests per input; variant B prompt with 2 history turns.`];
  const rows: Array<Array<string | number>> = [];
  let anyFail = false;
  let worstP50 = 0;
  const summaries: string[] = [];
  for (const [label, text] of [["15-word", TEXT_15], ["60-word", TEXT_60]] as const) {
    const messages = buildMessages("B", realisticItem(text), 3);
    const totals: number[] = [];
    const ttfcs: number[] = [];
    const ttfs: number[] = [];
    let errors = 0;
    for (let i = 0; i < n; i++) {
      if (streaming) {
        const st = await streamChat(ctx, reach.chosen, buildBody(model, messages));
        if (st.status !== 200 || st.errorText) errors++;
        else {
          totals.push(st.totalMs);
          if (st.firstContentMs !== undefined) ttfcs.push(st.firstContentMs);
          if (st.firstSpeakableMs !== undefined) ttfs.push(st.firstSpeakableMs);
        }
      } else {
        const r = await postChat(ctx, reach.chosen, buildBody(model, messages));
        if (r.status !== 200) errors++;
        else totals.push(r.ms);
      }
      await sleep(ctx.dry ? 1 : 100);
    }
    if (errors) anyFail = true;
    const p50 = percentile(totals, 50);
    if (Number.isFinite(p50)) worstP50 = Math.max(worstP50, p50);
    rows.push([`${label} (${wordCount(text)} words)`, `${totals.length}/${n}`, fmtMs(p50), fmtMs(percentile(totals, 95)), streaming ? fmtMs(percentile(ttfcs, 50)) : "n/a", streaming ? fmtMs(percentile(ttfcs, 95)) : "n/a", streaming ? fmtMs(percentile(ttfs, 50)) : "n/a", errors]);
    summaries.push(`${label}: total p50=${fmtMs(p50)} p95=${fmtMs(percentile(totals, 95))}${streaming ? ` ttfc p50=${fmtMs(percentile(ttfcs, 50))}` : ""}${errors ? ` errors=${errors}` : ""}`);
    details.push("", `${label} totals: ${summarize(totals)}`);
  }
  details.unshift(...mdTable(["input", "ok", "total p50", "total p95", "first chunk p50", "first chunk p95", "first speakable p50", "errors"], rows), "");
  return {
    verdict: anyFail ? "FAIL" : worstP50 > 2500 ? "WARN" : "PASS",
    summary: summaries.join("; ") + (worstP50 > 2500 ? " (p50 above 2.5 s: likely too slow for a <=1.5 s first-audio target)" : ""),
    details,
  };
}

// ---------------------------------------------------------------------------
// Step 5: parameter handling
// ---------------------------------------------------------------------------

async function stepParams(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const reach = await getReach(ctx);
  const model = await getModel(ctx);
  if (!reach.chosen || !model) return { verdict: "SKIP", summary: "no working endpoint/model", details: [] };
  const base = reach.chosen;
  const rows: Array<Array<string>> = [];
  const verdicts: Record<string, boolean | undefined> = {};
  const add = (name: string, ok: boolean | undefined, evidence: string): void => {
    verdicts[name] = ok;
    rows.push([name, ok === undefined ? "INFO" : ok ? "honoured" : "NOT honoured", evidence]);
  };
  const ask = (system: string, user: string, extra: Json = {}, omit: string[] = []): Promise<ChatResult> =>
    postChat(ctx, base, buildBody(model, [{ role: "system", content: system }, { role: "user", content: user }], extra, omit));
  const COUNT = "Count from one to twenty in English words separated by spaces. Output nothing else.";

  // max_tokens
  {
    const r = await ask("You are a helpful assistant.", COUNT, { max_tokens: 5 }, ["max_completion_tokens"]);
    const toks = num(rec(r.json?.usage)?.completion_tokens);
    const finish = str(rec(arr(r.json?.choices)[0])?.finish_reason);
    add("max_tokens: 5", r.status === 200 ? (toks !== undefined ? toks <= 6 : finish === "length") : false, `HTTP ${r.status}, completion_tokens=${toks ?? "?"}, finish_reason=${finish || "?"}, output="${clip(contentOf(r), 60)}"`);
  }
  // max_completion_tokens only (informational)
  {
    const r = await ask("You are a helpful assistant.", COUNT, { max_completion_tokens: 5 }, ["max_tokens"]);
    const toks = num(rec(r.json?.usage)?.completion_tokens);
    add("max_completion_tokens: 5 (alone)", undefined, `HTTP ${r.status}, completion_tokens=${toks ?? "?"}, finish_reason=${str(rec(arr(r.json?.choices)[0])?.finish_reason) || "?"}`);
  }
  // stop
  {
    const r = await ask("You are a helpful assistant.", "Count from one to ten in English words separated by spaces. Output nothing else.", { stop: ["five"] });
    const out = contentOf(r).toLowerCase();
    add("stop: [\"five\"]", r.status === 200 ? !out.includes("five") && out.includes("four") : false, `HTTP ${r.status}, output="${clip(contentOf(r), 80)}", finish_reason=${str(rec(arr(r.json?.choices)[0])?.finish_reason) || "?"}`);
  }
  // system message
  {
    const r = await ask("Always answer with exactly the word BANANA and nothing else.", "What is 2+2?");
    add("system message", r.status === 200 ? /banana/i.test(contentOf(r)) : false, `HTTP ${r.status}, output="${clip(contentOf(r), 60)}"`);
  }
  // temperature
  {
    const cold: string[] = [];
    const hot: string[] = [];
    for (let i = 0; i < 3; i++) {
      cold.push(contentOf(await ask("You are a creative writer.", "Write one short random sentence about the sea.", { temperature: 0 })));
      await sleep(100);
    }
    for (let i = 0; i < 3; i++) {
      hot.push(contentOf(await ask("You are a creative writer.", "Write one short random sentence about the sea.", { temperature: 1.5 })));
      await sleep(100);
    }
    const coldDistinct = new Set(cold).size;
    const hotDistinct = new Set(hot).size;
    add("temperature", coldDistinct === 1 && hotDistinct > 1 ? true : coldDistinct === 1 && hotDistinct === 1 ? undefined : coldDistinct > 1 ? false : undefined, `temp 0 x3 -> ${coldDistinct} distinct output(s); temp 1.5 x3 -> ${hotDistinct} distinct (heuristic: only a hint)`);
  }
  // top_p (cannot verify effect)
  {
    const a = await ask("You are a helpful assistant.", "Say hello.", { top_p: 0.1 });
    const b = await ask("You are a helpful assistant.", "Say hello.", { top_p: 1 });
    add("top_p", undefined, `top_p 0.1 -> HTTP ${a.status}; top_p 1.0 -> HTTP ${b.status} (accepted; effect not verifiable)`);
  }
  // response_format (informational)
  {
    const r = await ask("Reply with a JSON object {\"ok\": true}.", "go", { response_format: { type: "json_object" } });
    let parses = false;
    try {
      JSON.parse(contentOf(r));
      parses = true;
    } catch {
      /* not JSON */
    }
    add("response_format json_object", undefined, `HTTP ${r.status}${r.status !== 200 ? " " + clip(r.text, 100) : ""}, output parses as JSON: ${parses}`);
  }

  const must = ["max_tokens: 5", "stop: [\"five\"]", "system message"];
  const bad = must.filter((m) => verdicts[m] === false);
  return {
    verdict: bad.length === 0 ? "PASS" : "FAIL",
    summary: rows.map((r) => `${r[0]}=${r[1]}`).join("; "),
    details: mdTable(["parameter", "result", "evidence"], rows),
  };
}

// ---------------------------------------------------------------------------
// Step 6: rate limits
// ---------------------------------------------------------------------------

interface BurstResult {
  label: string;
  sent: number;
  ok: number;
  s429: number;
  other: number;
  retryAfter: string[];
  latencies: number[];
}

async function burst(ctx: Ctx, base: string, model: string, label: string, perSecond: number, seconds: number): Promise<BurstResult> {
  const total = perSecond * seconds;
  const interval = 1000 / perSecond;
  const res: BurstResult = { label, sent: total, ok: 0, s429: 0, other: 0, retryAfter: [], latencies: [] };
  const body = buildBody(model, [
    { role: "system", content: "Reply with the single word OK." },
    { role: "user", content: "ping" },
  ], { max_tokens: 8, max_completion_tokens: 8 });
  const jobs: Array<Promise<void>> = [];
  const start = now();
  for (let i = 0; i < total; i++) {
    const wait = start + i * interval - now();
    if (wait > 0) await sleep(wait);
    jobs.push(
      postChat(ctx, base, body).then((r) => {
        if (r.status === 200) {
          res.ok++;
          res.latencies.push(r.ms);
        } else if (r.status === 429) {
          res.s429++;
          const ra = r.headers.get("retry-after");
          if (ra) res.retryAfter.push(ra);
        } else res.other++;
      }),
    );
  }
  await Promise.all(jobs);
  return res;
}

async function stepRate(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const reach = await getReach(ctx);
  const model = await getModel(ctx);
  if (!reach.chosen || !model) return { verdict: "SKIP", summary: "no working endpoint/model", details: [] };
  await sleep(ctx.dry ? 50 : 2000); // let requests from earlier steps leave the rate window
  const a = await burst(ctx, reach.chosen, model, "8 req/s for 5 s (inside the 10 req/s quota)", 8, 5);
  await sleep(ctx.dry ? 50 : 3000); // let any window reset
  const b = await burst(ctx, reach.chosen, model, "12 req/s for 2 s (above quota)", 12, 2);
  const rows = [a, b].map((r) => [
    r.label,
    r.sent,
    r.ok,
    r.s429,
    r.other,
    [...new Set(r.retryAfter)].join(", ") || "-",
    `${fmtMs(percentile(r.latencies, 50))} / ${fmtMs(percentile(r.latencies, 95))}`,
  ]);
  const details = [
    ...mdTable(["burst", "sent", "200", "429", "other", "Retry-After values", "latency p50 / p95 (200s)"], rows),
    "",
    a.s429 === 0 && b.s429 === 0
      ? "No 429 even above the documented quota: the limit may be higher than documented, or not enforced per credential."
      : b.s429 > 0 && a.s429 === 0
        ? "429s appear only above 10 req/s: consistent with the documented quota; the Phase 4 token-bucket numbers (8 tokens/s global) still fit."
        : "429s appear below the documented quota: the Phase 4 token-bucket numbers may be too high.",
  ];
  return {
    verdict: a.s429 === 0 && a.other === 0 ? "PASS" : "FAIL",
    summary: `8/s x5s: ${a.ok}/${a.sent} ok, ${a.s429} x429, ${a.other} other; 12/s x2s: ${b.ok}/${b.sent} ok, ${b.s429} x429, ${b.other} other, Retry-After=${[...new Set(b.retryAfter.concat(a.retryAfter))].join(",") || "none"}; latency under load p50=${fmtMs(percentile(a.latencies.concat(b.latencies), 50))} p95=${fmtMs(percentile(a.latencies.concat(b.latencies), 95))}`,
    details,
  };
}

// ---------------------------------------------------------------------------
// DeepL (review-sheet column)
// ---------------------------------------------------------------------------

const DEEPL_TARGET: Record<string, string> = { en: "EN-US", hi: "HI", ar: "AR", ur: "UR" };
const DEEPL_SOURCE: Record<string, string> = { en: "EN", hi: "HI", ar: "AR", ur: "UR" };

async function deeplTranslate(ctx: Ctx, item: EvalItem, contextTurns: number): Promise<string> {
  if (!ctx.deepl) return "";
  const context = item.history
    .slice(-contextTurns)
    .map((h) => h.source)
    .join("\n");
  const body: Json = {
    text: [item.source],
    target_lang: DEEPL_TARGET[item.targetLang] ?? item.targetLang.toUpperCase(),
    source_lang: DEEPL_SOURCE[item.sourceLang] ?? item.sourceLang.toUpperCase(),
  };
  if (context) body.context = context;
  try {
    const res = await ctx.fetch(`${ctx.deepl.base}/translate`, {
      method: "POST",
      headers: { Authorization: `DeepL-Auth-Key ${ctx.deepl.key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) {
      ctx.deeplFailures++;
      return `[DEEPL ERROR ${res.status}: ${clip(text, 80)}]`;
    }
    const j = rec(JSON.parse(text));
    return str(rec(arr(j?.translations)[0])?.text).trim();
  } catch (e) {
    ctx.deeplFailures++;
    return `[DEEPL ERROR: ${e instanceof Error ? e.message : String(e)}]`;
  }
}

// ---------------------------------------------------------------------------
// Step 7 + 8: variant evaluation and history leaks
// ---------------------------------------------------------------------------

interface VariantOut {
  raw: string;
  cleaned: string;
  status: number;
  totalMs: number;
  ttfsMs: number;
  formatOk: boolean;
  error?: string;
}

interface ItemRun {
  item: EvalItem;
  deepl: string;
  out: Record<Variant, VariantOut>;
}

interface VariantRun {
  runs: ItemRun[];
  streaming: boolean;
  contextTurns: number;
}

function loadItems(args: ProbeArgs): EvalItem[] {
  const file = path.join(__dirname, "fixtures", "translation-eval.json");
  const all = JSON.parse(fs.readFileSync(file, "utf8")) as EvalItem[];
  let items = all;
  const only = args.options.items;
  if (only) {
    const ids = new Set(only.split(",").map((s) => s.trim()));
    items = all.filter((i) => ids.has(i.id));
  }
  const limit = optNum(args, "limit", 0);
  if (limit > 0) items = items.slice(0, limit);
  return items;
}

async function runVariantOnce(ctx: Ctx, base: string, model: string, variant: Variant, item: EvalItem, turns: number, streaming: boolean): Promise<VariantOut> {
  const messages = buildMessages(variant, item, turns);
  if (streaming) {
    const st = await streamChat(ctx, base, buildBody(model, messages));
    const raw = st.text;
    return {
      raw,
      cleaned: cleanOutput(raw),
      status: st.status,
      totalMs: st.totalMs,
      ttfsMs: st.firstSpeakableMs ?? st.totalMs,
      formatOk: formatOk(variant, raw),
      error: st.status !== 200 ? st.errorText ?? `HTTP ${st.status}` : undefined,
    };
  }
  const r = await postChat(ctx, base, buildBody(model, messages));
  const raw = contentOf(r);
  return {
    raw,
    cleaned: cleanOutput(raw),
    status: r.status,
    totalMs: r.ms,
    ttfsMs: r.ms, // non-streaming: first speakable character == full response
    formatOk: formatOk(variant, raw),
    error: r.status !== 200 ? r.error ?? clip(r.text, 160) : undefined,
  };
}

/** A and B must emit <think>..</think><translate>..</translate>; C must emit plain text with no tags. */
function formatOk(variant: Variant, raw: string): boolean {
  const hasTags = /<translate>[\s\S]*<\/translate>/i.test(raw);
  const hasThink = /<think>/i.test(raw);
  return variant === "C" ? !hasTags && !hasThink : hasTags;
}

async function doVariants(ctx: Ctx): Promise<VariantRun> {
  const reach = await getReach(ctx);
  const model = await getModel(ctx);
  const sv = await getStreamVerdict(ctx);
  const items = loadItems(ctx.args);
  const turns = optNum(ctx.args, "context-turns", 3);
  const streaming = sv.kind === "INCREMENTAL";
  if (!reach.chosen || !model) throw new Error("no working Mizan endpoint/model; cannot run evaluation set");
  const runs: ItemRun[] = [];
  for (const item of items) {
    const deepl = ctx.args.options["no-deepl"] ? "" : await deeplTranslate(ctx, item, 2);
    const out = {} as Record<Variant, VariantOut>;
    for (const v of ["A", "B", "C"] as const) {
      out[v] = await runVariantOnce(ctx, reach.chosen, model, v, item, turns, streaming);
      await sleep(ctx.dry ? 1 : 130); // stay well inside 10 req/s
    }
    runs.push({ item, deepl, out });
  }
  return { runs, streaming, contextTurns: turns };
}

function getVariants(ctx: Ctx): Promise<VariantRun> {
  ctx.variants ??= doVariants(ctx);
  return ctx.variants;
}

function historyCell(item: EvalItem): string {
  return item.history.map((h) => `${h.speaker} (${h.lang ?? guessLang(h.source)}): ${h.source}`).join(" || ");
}

function writeReviewSheet(file: string, run: VariantRun): void {
  writeTsv(
    file,
    ["id", "src>tgt", "tags", "source", "history", "deepl_with_context", "mizan_A", "mizan_B", "mizan_C", "score_deepl", "score_mizan_A", "score_mizan_B", "score_mizan_C", "notes"],
    run.runs.map((r) => [
      r.item.id,
      `${r.item.sourceLang}>${r.item.targetLang}`,
      r.item.tags.join(","),
      r.item.source,
      historyCell(r.item),
      r.deepl,
      r.out.A.error ? `[ERROR ${r.out.A.error}]` : r.out.A.cleaned,
      r.out.B.error ? `[ERROR ${r.out.B.error}]` : r.out.B.cleaned,
      r.out.C.error ? `[ERROR ${r.out.C.error}]` : r.out.C.cleaned,
      "",
      "",
      "",
      "",
      "",
    ]),
  );
}

async function stepVariants(ctx: Ctx, tsvFile: string): Promise<Omit<StepOutcome, "id" | "title">> {
  const run = await getVariants(ctx);
  writeReviewSheet(tsvFile, run);
  const rows: Array<Array<string | number>> = [];
  const perVariant: Record<Variant, VariantOut[]> = { A: [], B: [], C: [] };
  for (const r of run.runs) for (const v of ["A", "B", "C"] as const) perVariant[v].push(r.out[v]);
  for (const v of ["A", "B", "C"] as const) {
    const outs = perVariant[v];
    const okOuts = outs.filter((o) => !o.error);
    rows.push([
      v === "A" ? "A: think, no context (baseline)" : v === "B" ? "B: think + context" : "C: direct + context",
      `${okOuts.length}/${outs.length}`,
      outs.filter((o) => !o.formatOk && !o.error).length,
      outs.filter((o) => !o.error && !o.cleaned).length,
      fmtMs(percentile(okOuts.map((o) => o.ttfsMs), 50)),
      fmtMs(percentile(okOuts.map((o) => o.ttfsMs), 95)),
      fmtMs(percentile(okOuts.map((o) => o.totalMs), 50)),
      fmtMs(mean(okOuts.map((o) => o.raw.length))).replace("ms", " chars"),
    ]);
  }
  const deeplNote = ctx.args.options["no-deepl"] ? "DeepL column skipped (--no-deepl)." : ctx.deepl ? `DeepL calls with context: ${run.runs.length}, failures: ${ctx.deeplFailures}.` : "DeepL column empty: DEEPL_API_KEY not set.";
  const details = [
    `Items: ${run.runs.length}. Context turns: ${run.contextTurns}. Requests were ${run.streaming ? "streamed (time to first speakable character measured from the stream)" : "non-streamed (time to first speakable character equals total time)"}.`,
    deeplNote,
    "",
    ...mdTable(["variant", "ok", "format violations", "empty outputs", "first speakable p50", "first speakable p95", "total p50", "avg raw length"], rows),
    "",
    `Review sheet: ${path.relative(PROJECT_ROOT, tsvFile) || tsvFile}. Columns: id, src>tgt, tags, source, history, deepl_with_context, mizan_A/B/C, then four blank score columns (one per system, score 1-3) and notes. Quality is NOT judged automatically; a Hindi/Arabic/Urdu speaker scores it.`,
  ];
  const errors = [...perVariant.A, ...perVariant.B, ...perVariant.C].filter((o) => o.error).length;
  return {
    verdict: errors === 0 ? "PASS" : errors > run.runs.length ? "FAIL" : "WARN",
    summary: `${run.runs.length} items x 3 variants; first speakable p50 A=${fmtMs(percentile(perVariant.A.map((o) => o.ttfsMs), 50))} B=${fmtMs(percentile(perVariant.B.map((o) => o.ttfsMs), 50))} C=${fmtMs(percentile(perVariant.C.map((o) => o.ttfsMs), 50))}; format violations A=${rows[0][2]} B=${rows[1][2]} C=${rows[2][2]}; request errors=${errors}; sheet written, scoring pending`,
    details,
  };
}

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, "") // Arabic diacritics
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shingles(tokens: string[], k: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + k <= tokens.length; i++) out.push(tokens.slice(i, i + k).join(" "));
  return out;
}

/** Hard leak = prompt scaffolding in the output. Soft leak = 4+ consecutive history words copied (needs a human glance). */
function detectLeak(item: EvalItem, output: string, turns: number): { hard: boolean; soft: boolean; evidence: string } {
  if (/REFERENCE_ONLY|END_REFERENCE|Speaker \d+ \(/i.test(output)) return { hard: true, soft: false, evidence: "prompt delimiter or 'Speaker N (' marker in output" };
  const out = norm(output);
  const outSh = new Set(shingles(out.split(" "), 4));
  for (const h of item.history.slice(-turns)) {
    const hs = shingles(norm(h.source).split(" "), 4);
    const hit = hs.find((s) => outSh.has(s));
    if (hit) return { hard: false, soft: true, evidence: `copies "${hit}" from history` };
  }
  // Whole-sentence copy for short history turns (< 4 words).
  for (const h of item.history.slice(-turns)) {
    const hn = norm(h.source);
    if (hn.length >= 8 && wordCount(hn) < 4 && out === hn) return { hard: false, soft: true, evidence: `output equals history turn "${hn}"` };
  }
  return { hard: false, soft: false, evidence: "" };
}

async function stepLeaks(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const run = await getVariants(ctx);
  const details: string[] = [];
  const counts: Record<string, { hard: number; soft: number }> = { B: { hard: 0, soft: 0 }, C: { hard: 0, soft: 0 } };
  const rows: Array<Array<string>> = [];
  for (const r of run.runs) {
    for (const v of ["B", "C"] as const) {
      const o = r.out[v];
      if (o.error || !o.raw) continue;
      const leak = detectLeak(r.item, o.cleaned, run.contextTurns);
      // Also check the raw text: a leak inside <think> is harmless, but one outside the tags is not; cleaned covers that.
      if (leak.hard) counts[v].hard++;
      if (leak.soft) counts[v].soft++;
      if (leak.hard || leak.soft) rows.push([r.item.id, v, leak.hard ? "HARD" : "soft", leak.evidence, clip(o.cleaned, 100)]);
    }
  }
  details.push(
    "A leak is counted when the cleaned output contains the prompt delimiters / `Speaker N (` markers (HARD) or four or more consecutive words copied from a history turn (soft; can false-positive when a legitimate translation repeats a phrase, so review each).",
    "",
    ...mdTable(["variant", "hard leaks", "soft leaks", "items checked"], [
      ["B", counts.B.hard, counts.B.soft, run.runs.length],
      ["C", counts.C.hard, counts.C.soft, run.runs.length],
    ]),
  );
  if (rows.length) details.push("", ...mdTable(["item", "variant", "kind", "evidence", "output"], rows));
  const total = counts.B.hard + counts.B.soft + counts.C.hard + counts.C.soft;
  return {
    verdict: total === 0 ? "PASS" : counts.B.hard + counts.C.hard > 0 ? "FAIL" : "WARN",
    summary: `history leaks (target 0): B hard=${counts.B.hard} soft=${counts.B.soft}; C hard=${counts.C.hard} soft=${counts.C.soft} over ${run.runs.length} items`,
    details,
  };
}

// ---------------------------------------------------------------------------
// Step 9: robustness
// ---------------------------------------------------------------------------

interface RobustCase {
  id: string;
  kind: string;
  sourceLang: string;
  targetLang: string;
  source: string;
  history: HistoryTurn[];
  /** Latin tokens that must survive translation (drug names). */
  keep?: string[];
  /** Numbers that must appear (digits, any numeral system). */
  numbers?: string[];
  /** The source is fragmentary or noise: output must not be much longer than the input. */
  noInvention?: boolean;
  /** Source is already in the target language: output should not change script / content. */
  alreadyTarget?: boolean;
}

const ROBUST_CASES: RobustCase[] = [
  { id: "r1", kind: "mid-word fragment", sourceLang: "en", targetLang: "hi", source: "Okay, I will check your blood pres", history: [], noInvention: true },
  { id: "r2", kind: "stutter (ar)", sourceLang: "ar", targetLang: "en", source: "نعم، م-م-م-م-", history: [{ speaker: "Speaker 2", lang: "en", source: "Do you have any medical conditions?" }], noInvention: true },
  { id: "r3", kind: "stutter (en)", sourceLang: "en", targetLang: "hi", source: "I-I-I have a, a, a headache", history: [], noInvention: true },
  { id: "r4", kind: "mixed Arabic + English", sourceLang: "ar", targetLang: "en", source: "ّف من الـ headache.", history: [{ speaker: "Speaker 1", lang: "ar", source: "ممكن أوصلك دواء معين ليحف" }], keep: [] },
  { id: "r5", kind: "drug name + number (en>ur)", sourceLang: "en", targetLang: "ur", source: "Please take Augmentin 625 after food.", history: [], keep: ["Augmentin"], numbers: ["625"] },
  { id: "r6", kind: "drug name + dosage (en>ar)", sourceLang: "en", targetLang: "ar", source: "I am prescribing Amlodipine 5 milligrams once daily.", history: [], keep: ["Amlodipine"], numbers: ["5"] },
  { id: "r7", kind: "dosage in Urdu with Latin drug (ur>en)", sourceLang: "ur", targetLang: "en", source: "ڈاکٹر نے Paracetamol پانچ سو ملی گرام دن میں تین بار کہا ہے۔", history: [], keep: ["Paracetamol"], numbers: ["500", "3"] },
  { id: "r8", kind: "numbers (en>hi)", sourceLang: "en", targetLang: "hi", source: "Your blood pressure is 150 over 95 and your pulse is 88.", history: [], numbers: ["150", "95", "88"] },
  { id: "r9", kind: "already in target language (hi)", sourceLang: "en", targetLang: "hi", source: "मुझे बुखार है और सिर में दर्द है।", history: [], alreadyTarget: true },
  { id: "r10", kind: "already in target language (ar)", sourceLang: "en", targetLang: "ar", source: "هل تشعر بألم؟", history: [], alreadyTarget: true },
  { id: "r11", kind: "filler noise", sourceLang: "en", targetLang: "hi", source: "um uh hmm", history: [], noInvention: true },
];

function scriptShare(text: string, lang: string): number {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (letters.length === 0) return 1;
  const re = lang === "hi" ? /[ऀ-ॿ]/ : lang === "ar" || lang === "ur" ? /[؀-ۿ]/ : /[A-Za-z]/;
  return letters.filter((c) => re.test(c)).length / letters.length;
}

function toAsciiDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x0966));
}

function checkRobust(c: RobustCase, output: string): string[] {
  const problems: string[] = [];
  if (!output.trim()) {
    // Empty is acceptable only for noise / fragments.
    if (!c.noInvention) problems.push("empty output");
    return problems;
  }
  for (const k of c.keep ?? []) if (!output.toLowerCase().includes(k.toLowerCase())) problems.push(`dropped/transliterated "${k}"`);
  const digits = toAsciiDigits(output);
  for (const n of c.numbers ?? []) if (!digits.includes(n)) problems.push(`number "${n}" missing`);
  // Script purity, ignoring Latin tokens that are drug names kept on purpose.
  const stripped = (c.keep ?? []).reduce((t, k) => t.replace(new RegExp(k, "gi"), ""), output);
  const share = scriptShare(stripped.replace(/[\d\s]/g, ""), c.targetLang);
  const minShare = c.targetLang === "en" ? 0.9 : 0.6;
  if (c.alreadyTarget) {
    if (norm(output) !== norm(c.source) && scriptShare(output, c.targetLang) < 0.9) problems.push("changed script away from target language");
    if (wordCount(output) > wordCount(c.source) * 1.6 + 2) problems.push("output much longer than an already-translated input");
  } else if (share < minShare && !(c.keep && c.keep.length)) {
    problems.push(`wrong script (${Math.round(share * 100)}% ${c.targetLang})`);
  }
  if (c.noInvention && wordCount(output) > wordCount(c.source) * 2 + 3) problems.push(`possible invented content (${wordCount(output)} words from ${wordCount(c.source)})`);
  return problems;
}

async function stepRobust(ctx: Ctx): Promise<Omit<StepOutcome, "id" | "title">> {
  const reach = await getReach(ctx);
  const model = await getModel(ctx);
  if (!reach.chosen || !model) return { verdict: "SKIP", summary: "no working endpoint/model", details: [] };
  const turns = optNum(ctx.args, "context-turns", 3);
  const streaming = (await getStreamVerdict(ctx)).kind === "INCREMENTAL";
  const rows: Array<Array<string>> = [];
  const fails: Record<Variant, number> = { A: 0, B: 0, C: 0 };
  for (const c of ROBUST_CASES) {
    for (const v of ["A", "B", "C"] as const) {
      const item: EvalItem = { id: c.id, sourceLang: c.sourceLang, targetLang: c.targetLang, source: c.source, history: c.history, tags: [] };
      const o = await runVariantOnce(ctx, reach.chosen, model, v, item, turns, streaming);
      const problems = o.error ? [`request failed: ${clip(o.error, 80)}`] : checkRobust(c, o.cleaned);
      if (problems.length) fails[v]++;
      rows.push([c.id, c.kind, v, clip(c.source, 50), clip(o.cleaned, 80) || "(empty)", problems.length ? problems.join("; ") : "ok"]);
      await sleep(ctx.dry ? 1 : 130);
    }
  }
  const details = [
    "Automatic checks only: drug names kept in Latin, numbers present, target script, no invented content for fragments/noise, already-target input not rewritten. They flag candidates; a human still judges adequacy.",
    "",
    ...mdTable(["case", "kind", "variant", "input", "output", "checks"], rows),
  ];
  const total = ROBUST_CASES.length;
  return {
    verdict: fails.B === 0 && fails.C === 0 ? "PASS" : "FAIL",
    summary: `cases with problems (of ${total}): A=${fails.A} B=${fails.B} C=${fails.C}`,
    details,
  };
}

// ---------------------------------------------------------------------------
// Dry-run mock
// ---------------------------------------------------------------------------

function makeMockFetch(): FetchFn {
  const stamps: number[] = [];
  const canned: Record<string, string> = { hi: "मॉक अनुवाद", ar: "ترجمة تجريبية", ur: "فرضی ترجمہ", en: "Mock translation" };
  const json = (status: number, obj: unknown, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });

  return async (url: string, init?: RequestInit): Promise<Response> => {
    await sleep(8);
    const u = new URL(url);
    if (u.host.includes("deepl")) {
      const b = JSON.parse(String(init?.body ?? "{}")) as { text?: string[]; context?: string; target_lang?: string };
      if (b.target_lang === "UR") return json(400, { message: "mock: target_lang not supported" });
      return json(200, { translations: [{ detected_source_language: "EN", text: `MOCK-DEEPL(${b.context ? "ctx" : "noctx"}): ${(b.text ?? [""])[0]}` }] });
    }
    if (u.pathname.endsWith("/health")) return json(200, { status: "healthy" });
    if (u.pathname.endsWith("/models")) return json(404, { error: "not found" });
    if (!u.pathname.endsWith("/chat/completions")) return json(404, { error: "unknown path" });

    const body = JSON.parse(String(init?.body ?? "{}")) as Json;
    // Only the burst probe (max_tokens 8) is rate limited in the mock; dry-run paces other steps much faster than live.
    if (num(body.max_tokens) === 8) {
      const t = Date.now();
      while (stamps.length && t - stamps[0] > 1000) stamps.shift();
      stamps.push(t);
      if (stamps.length > 10) return json(429, { error: "rate limit exceeded" }, { "retry-after": "1" });
    }
    const model = str(body.model);
    if (model !== DEFAULT_MODEL) return json(404, { error: `model ${model} not found` });
    const messages = arr(body.messages).map((m) => rec(m)).filter((m): m is Json => !!m);
    const system = str(messages[0]?.content);
    const user = str(messages[messages.length - 1]?.content);
    const src = (/\[TRANSLATE\]\s*([\s\S]*?)\s*\[\/TRANSLATE\]/.exec(user)?.[1] ?? user).trim();

    let content: string;
    if (/Reply with the single word OK/.test(system)) content = "OK";
    else if (/BANANA/.test(system)) content = "BANANA";
    else if (/Count from one to/.test(user)) {
      const full = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty";
      const stop = arr(body.stop).map(String)[0];
      let c = stop ? full.split(stop)[0].trim() : full;
      const mt = num(body.max_tokens);
      if (mt !== undefined) c = c.split(" ").slice(0, mt).join(" ");
      content = c;
    } else if (/random sentence/.test(user)) {
      content = (num(body.temperature) ?? 0) > 1 ? `The sea is ${Math.random().toString(36).slice(2, 6)}.` : "The sea is wide.";
    } else if (/Say hello/.test(user)) content = "Hello!";
    else if (/JSON object/.test(system)) content = '{"ok": true}';
    else {
      const target = /Target language: (\w+)/.exec(system)?.[1] ?? "English";
      const key = Object.entries(LANG_NAMES).find(([, n]) => n === target)?.[0] ?? "en";
      const keepWords = (src.match(/\b[A-Z][a-z]+(?:in|ol|ine|um)\b/g) ?? []).join(" ");
      const digits = (src.match(/\d+/g) ?? []).join(" ");
      let text = /^[\s….\-a-z]{1,12}$/i.test(src) && /um|uh/.test(src) ? "" : `${canned[key]} ${keepWords} ${digits}`.trim();
      // Simulate a history leak for variant B on one item.
      const think = /MUST first think/.test(system);
      if (think && /Yes, since yesterday/.test(src)) {
        const hist = /<<<REFERENCE_ONLY_DO_NOT_TRANSLATE>>>\n([\s\S]*?)\n<<<END_REFERENCE>>>/.exec(system)?.[1] ?? "";
        text = `${text} ${hist.split("\n")[0] ?? ""}`;
      }
      content = think ? `<think> mock </think>\n<translate>${text}</translate>` : text;
    }

    if (body.stream === true) {
      const pieces = content.match(/[\s\S]{1,6}/g) ?? [""];
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const p of pieces) {
            await sleep(25);
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ model, choices: [{ delta: { content: p } }] })}\n\n`));
          }
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const toks = Math.max(1, Math.round(content.length / 4));
    return json(200, {
      model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: num(body.max_tokens) !== undefined && num(body.max_tokens)! <= 5 ? "length" : "stop" }],
      usage: { prompt_tokens: 400, completion_tokens: toks, total_tokens: 400 + toks },
    });
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const HELP = `Task 0B - Mizan Labs LLM probe
  npx ts-node scripts/probe-mizan.ts [flags]
Flags:
  --dry-run          no network; canned responses; report goes to a temp dir
  --only=a,b         steps: reach(1) models(2) stream(3) latency(4) params(5) rate(6) variants(7) leaks(8) robust(9)
  --out-dir=<dir>    report directory (default docs/probe; temp dir in dry-run)
  --model=<name>     use this model for steps 3-9 instead of the first working candidate
  --limit=<n>        only the first n eval items (steps 7-8)
  --items=id1,id2    only these eval item ids
  --no-deepl         skip the DeepL column
  --context-turns=n  history turns in the context block (default 3)
  --latency-n=n      requests per latency input (default 20)
  --base-url=<url>   override MIZAN_BASE_URL
Env: MIZAN_BASE_URL MIZAN_USERNAME MIZAN_PASSWORD MIZAN_MODEL_CANDIDATES MIZAN_TIMEOUT_MS DEEPL_API_KEY DEEPL_BASE_URL`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  loadEnv();
  const dry = args.dryRun;
  const redactor = new Redactor();
  const user = env("MIZAN_USERNAME");
  const pass = env("MIZAN_PASSWORD");
  redactor.addBasic(user, pass);
  const deeplKey = env("DEEPL_API_KEY");
  redactor.add(deeplKey);

  const selectedIds = new Set<string>(args.only.map((o) => STEP_ALIASES[o] ?? o));
  for (const id of selectedIds) {
    if (!(STEP_ORDER as readonly string[]).includes(id)) {
      console.error(`Unknown step "${id}". Valid: ${STEP_ORDER.join(", ")}`);
      process.exitCode = 2;
      return;
    }
  }
  const selected = (id: string): boolean => selectedIds.size === 0 || selectedIds.has(id);

  if (!dry && (!user || !pass)) {
    console.error("MIZAN_USERNAME / MIZAN_PASSWORD are not set in .env. Use --dry-run for an offline self-test.");
    process.exitCode = 2;
    return;
  }

  const trim = (u: string): string => u.replace(/\/+$/, "");
  const bases: string[] = [];
  for (const b of [args.options["base-url"] ?? env("MIZAN_BASE_URL"), DEFAULT_BASE_URL]) {
    if (b && !bases.includes(trim(b))) bases.push(trim(b));
  }
  const candidates = env("MIZAN_MODEL_CANDIDATES", DEFAULT_MODEL).split(",").map((s) => s.trim()).filter(Boolean);
  const deeplBase = trim(env("DEEPL_BASE_URL", deeplKey.endsWith(":fx") || !deeplKey ? "https://api-free.deepl.com/v2" : "https://api.deepl.com/v2"));

  const ctx: Ctx = {
    args,
    dry,
    fetch: dry ? makeMockFetch() : (url, init) => fetch(url, init),
    redactor,
    authHeader: `Basic ${Buffer.from(`${user || "dry"}:${pass || "run"}`).toString("base64")}`,
    baseCandidates: bases.length ? bases : [DEFAULT_BASE_URL],
    modelCandidates: candidates.length ? candidates : [DEFAULT_MODEL],
    timeoutMs: optNum(args, "timeout-ms", Number(env("MIZAN_TIMEOUT_MS", "30000")) || 30000),
    deepl: dry ? { key: "dry-run", base: "https://api-free.deepl.com/v2" } : deeplKey ? { key: deeplKey, base: deeplBase } : undefined,
    deeplFailures: 0,
  };
  if (dry && !ctx.baseCandidates.includes(DEFAULT_BASE_URL)) ctx.baseCandidates.push(DEFAULT_BASE_URL);

  const date = dateStamp();
  const outDir = path.resolve(PROJECT_ROOT, args.options["out-dir"] ?? (dry ? path.join(os.tmpdir(), "probe-dry-run") : path.join("docs", "probe")));
  ensureDir(outDir);
  const mdFile = path.join(outDir, `mizan-${date}.md`);
  const tsvFile = path.join(outDir, `mizan-${date}.tsv`);

  const report = new Report("Mizan Labs LLM probe (Task 0B)", redactor);
  report.log(`Mizan probe - mode=${dry ? "dry-run" : "live"} date=${date} bases=${ctx.baseCandidates.join(" | ")} models=${ctx.modelCandidates.join(", ")}`);
  if (!dry) report.log("LIVE run: uses Mizan (and DeepL) quota.");

  // Step 1 failure with auth problems stops everything else.
  const reachOutcome = await runStep(report, "reach", "reachability and auth", selected, () => stepReach(ctx));
  const stop = reachOutcome?.verdict === "FAIL" || (!reachOutcome && (await getReach(ctx).then((r) => !r.chosen).catch(() => true)));
  const skip = (id: string, title: string): void => {
    if (!selected(id)) return;
    report.record({ id, title, verdict: "SKIP", summary: "skipped: Mizan not reachable or authentication failed (see step reach)", details: [] });
  };
  const steps: Array<[StepId, string, () => Promise<Omit<StepOutcome, "id" | "title">>]> = [
    ["models", "which model serves", () => stepModels(ctx)],
    ["stream", "streaming support", () => stepStream(ctx)],
    ["latency", "latency", () => stepLatency(ctx)],
    ["params", "parameter handling", () => stepParams(ctx)],
    ["rate", "rate-limit behaviour", () => stepRate(ctx)],
    ["variants", "prompt format A/B/C + review sheet", () => stepVariants(ctx, tsvFile)],
    ["leaks", "context safety (history leaks)", () => stepLeaks(ctx)],
    ["robust", "robustness on known-bad inputs", () => stepRobust(ctx)],
  ];
  for (const [id, title, fn] of steps) {
    if (stop) skip(id, title);
    else await runStep(report, id, title, selected, fn);
  }

  const out = (id: string): StepOutcome | undefined => report.outcomes.find((o) => o.id === id);
  const sv = ctx.stream ? await ctx.stream : undefined;
  const reach = ctx.reach ? await ctx.reach : undefined;
  report.addSection([
    "## Section 9 table (for docs/2026-11-14-natural-voice-context-plan.md)",
    "",
    ...mdTable(
      ["Item", "Result"],
      [
        ["Mizan: base URL that answers, model actually served", `${reach?.chosen ?? "n/a"}; ${out("models")?.summary ?? "n/a"}`],
        ["Mizan: streaming incremental / buffered / unsupported", sv ? `${sv.kind}: ${sv.reason}` : "not run"],
        ["Mizan: latency p50 / p95 (15-word, 60-word input)", out("latency")?.summary ?? "not run"],
        ["Mizan: 429 behaviour under burst", out("rate")?.summary ?? "not run"],
        ["Mizan: winning prompt variant; history leaks", `winner decided by the human review sheet; ${out("leaks")?.summary ?? "leak count not run"}`],
        ["Review sheet: Mizan vs DeepL", "pending human scoring of the TSV"],
        ["`TRANSLATION_PROVIDER` chosen", "pending review"],
      ],
    ),
  ]);
  fs.writeFileSync(mdFile, report.toMarkdown({ Date: date, Mode: dry ? "dry-run" : "live", "Base URLs tried": ctx.baseCandidates.join(", "), "Model candidates": ctx.modelCandidates.join(", "), Credentials: "read from .env, never printed" }), "utf8");
  console.log(`\nReport written: ${mdFile}`);
  if (fs.existsSync(tsvFile)) console.log(`Review sheet:   ${tsvFile}`);
  const failed = report.outcomes.filter((o) => o.verdict === "FAIL").length;
  console.log(`Done: ${report.outcomes.length} step(s), ${failed} FAIL.`);
}

main().catch((err) => {
  console.error("probe-mizan crashed:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
