/**
 * Segmenter (Phase 7.2, Task 6)
 *
 * Decides WHAT text goes to the translator and WHEN, from the stream of STT
 * partials and committed transcripts of ONE speaker. Pure logic: no I/O, with
 * an injectable clock so timers are testable.
 *
 *  1. Turn commit: a committed transcript emits whatever part of the turn was
 *     not already emitted early, with `final: true`.
 *  2. Early clause emission: while partials keep arriving, a clause that is
 *     identical across the last N partials, ends at a clause boundary and is
 *     long enough is emitted early with `final: false`.
 *  3. Fragment merge: a short, unterminated commit is held for a moment and
 *     prepended to the next commit.
 *  4. Noise filter: fillers and stutters are dropped.
 *  5. Revision safety: if the commit contradicts what was emitted early, the
 *     whole committed text is emitted with `revisedFrom` set.
 *
 * Note: a final segment may carry `text: ""` when everything of the turn was
 * already emitted early; consumers should then just flush/close the turn.
 */

import { EventEmitter } from "events";

export interface Segment {
  /** Unique per emitted segment. */
  segmentId: string;
  /** Same for all segments of one STT turn (early clauses + final). */
  turnId: string;
  /** Text to translate (only the part not yet emitted). May be "" on a final segment. */
  text: string;
  /** True when this completes the turn. */
  final: boolean;
  /** Set when committed text diverged from text emitted early. */
  revisedFrom?: string;
  /** Time of first partial/committed of the turn (clock.now() domain). */
  speechStartMs: number;
  /** Time of the committed transcript (final segments). */
  commitMs?: number;
}

export interface SegmenterClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

export interface SegmenterOptions {
  /** Declared source language, "" if unknown (used for filler lists). */
  language: string;
  stablePartials?: number;
  minClauseWords?: number;
  minSegmentWords?: number;
  fragmentHoldMs?: number;
  clock?: SegmenterClock;
}

export const DEFAULT_STABLE_PARTIALS = 3;
export const DEFAULT_MIN_CLAUSE_WORDS = 6;
export const DEFAULT_MIN_SEGMENT_WORDS = 3;
export const DEFAULT_FRAGMENT_HOLD_MS = 700;

/** Fillers copied from TranslationPipeline.handleCommittedTranscript (legacy path keeps its own). */
const EN_FILLERS = [
  "yeah", "um", "uh", "okay", "ok", "hmm", "hm", "ah", "oh", "right",
  "so", "like", "well", "mhm", "mm", "mh",
];
/** Hesitation sounds only; affirmatives are kept in the new languages. */
const FILLERS_BY_LANG: Record<string, string[]> = {
  en: EN_FILLERS,
  hi: ["हम्म", "हम", "हूँ", "हूं", "उम", "अं", "अअ", "आह", "ओह", "हाँ", "हां", "अच्छा", "ठीक", "तो"],
  ar: ["اه", "آه", "امم", "ام", "همم", "اوه", "أوه", "ايه", "إيه", "طيب"],
  ur: ["ہمم", "ام", "اں", "آہ", "اوہ", "اچھا", "تو"],
};

const LANG_ALIASES: Record<string, string> = {
  hin: "hi", eng: "en", urd: "ur", ara: "ar",
};

function normLang(code: string | undefined): string {
  const c = (code || "").toLowerCase().split(/[-_]/)[0];
  return LANG_ALIASES[c] || c;
}

/** Clause boundary: , . ? ! ، ؟ । ۔ (token must be followed by a space) or ؛ (anywhere). */
const CLAUSE_END = /[.?!,،؟।۔]["'”’)\]»]*$/u;
const SEMI_END = /؛["'”’)\]»]*$/u;
const TERMINAL_END = /[.?!؟।۔…]["'”’)\]»]*$/u;

const PUNCT_STRIP = /[\p{P}\p{S}ـً-ٰٟ]/gu;

let segmentCounter = 0;
let turnCounter = 0;

function normWord(w: string): string {
  return w.toLowerCase().replace(PUNCT_STRIP, "");
}

function tokenize(text: string): string[] {
  return text.split(/\s+/).filter((w) => w.length > 0);
}

function isClauseBoundaryToken(tok: string, unconfirmed: boolean): boolean {
  if (SEMI_END.test(tok)) return true;
  // Punctuation must be confirmed by a following space (i.e. a following token).
  return CLAUSE_END.test(tok) && !unconfirmed;
}

/**
 * Removes stutters: truncated starts like "م-م-م-م-" / "wh-" are dropped and
 * "I-I-I" collapses to "I".
 */
export function stripStutters(text: string): string {
  const out: string[] = [];
  for (const tok of tokenize(text)) {
    const core = tok.replace(/[.,،?!؟।۔…;؛"'”’)\]»]+$/u, "");
    if (/^[\p{L}\p{M}]{1,3}(?:-[\p{L}\p{M}]{1,3})*-$/u.test(core)) continue; // truncated: "wh-", "م-م-م-"
    const rep = /^([\p{L}\p{M}]{1,3})(?:-\1)+$/iu.exec(core); // "I-I-I"
    if (rep) {
      out.push(rep[1] + tok.slice(core.length));
      continue;
    }
    out.push(tok);
  }
  return out.join(" ");
}

interface Held {
  text: string;
  turnId: string;
  speechStartMs: number;
  commitMs: number;
  timer: unknown;
}

interface Turn {
  turnId: string;
  speechStartMs: number;
  partials: string[][];
  emittedTokens: string[];
}

export class Segmenter extends EventEmitter {
  private readonly language: string;
  private readonly stablePartials: number;
  private readonly minClauseWords: number;
  private readonly minSegmentWords: number;
  private readonly fragmentHoldMs: number;
  private readonly clock: SegmenterClock;

  private turn: Turn | null = null;
  private held: Held | null = null;
  private disposed = false;

  constructor(opts: SegmenterOptions) {
    super();
    this.language = normLang(opts.language);
    this.stablePartials = Math.max(1, opts.stablePartials ?? DEFAULT_STABLE_PARTIALS);
    this.minClauseWords = opts.minClauseWords ?? DEFAULT_MIN_CLAUSE_WORDS;
    this.minSegmentWords = opts.minSegmentWords ?? DEFAULT_MIN_SEGMENT_WORDS;
    this.fragmentHoldMs = opts.fragmentHoldMs ?? DEFAULT_FRAGMENT_HOLD_MS;
    this.clock = opts.clock ?? {
      now: () => Date.now(),
      setTimeout: (fn, ms) => {
        const h = setTimeout(fn, ms);
        (h as { unref?: () => void }).unref?.();
        return h;
      },
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
  }

  // ---------------------------------------------------------------- inputs

  onPartial(text: string): void {
    if (this.disposed) return;
    const tokens = tokenize(text || "");
    if (tokens.length === 0) return;

    const turn = this.ensureTurn();
    turn.partials.push(tokens);
    if (turn.partials.length > this.stablePartials) turn.partials.shift();
    if (turn.partials.length < this.stablePartials) return;

    this.tryEarlyEmit(turn);
  }

  onCommitted(
    text: string,
    meta?: { language?: string; startMs?: number; endMs?: number },
  ): void {
    if (this.disposed) return;
    const now = this.clock.now();
    const turn = this.turn ?? this.newTurnObject();
    this.turn = null; // the turn ends here whatever happens below

    const cleaned = stripStutters((text || "").trim());
    const committedTokens = tokenize(cleaned);

    // --- Turn that already emitted clauses early: emit the remainder as final.
    if (turn.emittedTokens.length > 0) {
      const { remainder, revisedFrom } = this.diff(turn.emittedTokens, committedTokens);
      let out = remainder;
      if (!revisedFrom && this.isNoise(out, meta?.language)) out = "";
      this.emitSegment({
        turnId: turn.turnId,
        text: out,
        final: true,
        revisedFrom,
        speechStartMs: turn.speechStartMs,
        commitMs: now,
      });
      return;
    }

    // --- Nothing emitted yet for this turn.
    if (committedTokens.length === 0 || this.isNoise(cleaned, meta?.language)) {
      return; // noise: dropped (any held fragment keeps its own timer)
    }

    const held = this.takeHeld();
    const isShort =
      committedTokens.length < this.minSegmentWords && !TERMINAL_END.test(cleaned);

    if (isShort && !held) {
      this.hold({
        text: cleaned,
        turnId: turn.turnId,
        speechStartMs: turn.speechStartMs,
        commitMs: now,
        timer: undefined,
      });
      return;
    }

    this.emitSegment({
      turnId: turn.turnId,
      text: held ? `${held.text} ${cleaned}` : cleaned,
      final: true,
      speechStartMs: held ? Math.min(held.speechStartMs, turn.speechStartMs) : turn.speechStartMs,
      commitMs: now,
    });
  }

  /** Emits any held fragment now (used on stop). */
  flush(): void {
    if (this.disposed) return;
    this.flushHeld();
  }

  /** Clears timers; no more events afterwards. */
  dispose(): void {
    this.disposed = true;
    if (this.held) {
      this.clock.clearTimeout(this.held.timer);
      this.held = null;
    }
    this.turn = null;
    this.removeAllListeners();
  }

  // -------------------------------------------------------------- internals

  private newTurnObject(): Turn {
    return {
      turnId: `turn_${++turnCounter}`,
      speechStartMs: this.clock.now(),
      partials: [],
      emittedTokens: [],
    };
  }

  private ensureTurn(): Turn {
    if (!this.turn) this.turn = this.newTurnObject();
    return this.turn;
  }

  private tryEarlyEmit(turn: Turn): void {
    const parts = turn.partials;
    const minLen = Math.min(...parts.map((p) => p.length));

    // Longest common token prefix across the last N partials.
    let common = 0;
    while (common < minLen && parts.every((p) => p[common] === parts[0][common])) common++;

    const already = turn.emittedTokens.length;
    if (common <= already) return;

    // The stable prefix must still agree with what was already emitted.
    if (already > 0 && !this.prefixMatches(turn.emittedTokens, parts[0])) return;

    for (let i = common - 1; i >= already; i--) {
      const tok = parts[0][i];
      // A punctuation mark counts only if every partial has a following token.
      const lastInSome = parts.some((p) => i >= p.length - 1);
      if (!isClauseBoundaryToken(tok, lastInSome)) continue;
      if (i + 1 - already < this.minClauseWords) return; // earlier boundaries are shorter still
      const clause = parts[0].slice(already, i + 1).join(" ");
      turn.emittedTokens = parts[0].slice(0, i + 1);
      const held = this.takeHeld();
      this.emitSegment({
        turnId: turn.turnId,
        text: held ? `${held.text} ${clause}` : clause,
        final: false,
        speechStartMs: held
          ? Math.min(held.speechStartMs, turn.speechStartMs)
          : turn.speechStartMs,
      });
      return;
    }
  }

  /** True when `emitted` is a (punctuation/case-insensitive) word prefix of `tokens`. */
  private prefixMatches(emitted: string[], tokens: string[]): boolean {
    if (tokens.length < emitted.length) return false;
    for (let i = 0; i < emitted.length; i++) {
      if (normWord(emitted[i]) !== normWord(tokens[i])) return false;
    }
    return true;
  }

  private diff(
    emitted: string[],
    committed: string[],
  ): { remainder: string; revisedFrom?: string } {
    if (this.prefixMatches(emitted, committed)) {
      return { remainder: committed.slice(emitted.length).join(" ") };
    }
    return { remainder: committed.join(" "), revisedFrom: emitted.join(" ") };
  }

  private isNoise(text: string, commitLang?: string): boolean {
    const words = tokenize(text);
    if (words.length === 0) return true;
    const norm = words.map(normWord).filter((w) => w.length > 0);
    if (norm.length === 0) return true; // punctuation only

    // Repeated single token ("the the the the"); single repeated letter ("ااا", "mmm").
    if (norm.length >= 4 && norm.every((w) => w === norm[0])) return true;
    if (norm.length === 1 && norm[0].length <= 1) return true;
    const isElongated = (w: string) => w.length >= 2 && /^(.)\1+$/u.test(w);

    if (words.length < 3) {
      const fillers = this.fillerSet(commitLang);
      if (norm.every((w) => fillers.has(w) || isElongated(w))) return true;
    }
    return false;
  }

  private fillerSet(commitLang?: string): Set<string> {
    const set = new Set<string>(EN_FILLERS);
    for (const lang of [this.language, normLang(commitLang)]) {
      for (const f of FILLERS_BY_LANG[lang] || []) set.add(normWord(f));
    }
    return set;
  }

  private takeHeld(): Held | null {
    const h = this.held;
    if (!h) return null;
    this.clock.clearTimeout(h.timer);
    this.held = null;
    return h;
  }

  private hold(h: Held): void {
    h.timer = this.clock.setTimeout(() => this.flushHeld(), this.fragmentHoldMs);
    this.held = h;
  }

  private flushHeld(): void {
    const h = this.takeHeld();
    if (!h) return;
    this.emitSegment({
      turnId: h.turnId,
      text: h.text,
      final: true,
      speechStartMs: h.speechStartMs,
      commitMs: h.commitMs,
    });
  }

  private emitSegment(s: Omit<Segment, "segmentId">): void {
    if (this.disposed) return;
    const seg: Segment = { segmentId: `seg_${++segmentCounter}`, ...s };
    if (seg.revisedFrom === undefined) delete seg.revisedFrom;
    if (seg.commitMs === undefined) delete seg.commitMs;
    this.emit("segment", seg);
  }
}
