/**
 * Streaming counterpart of cleanTranslationOutput() (Phase 7.2).
 *
 * Fed with raw model deltas, it returns only text that is safe to speak:
 *  - everything inside <think>...</think> is discarded;
 *  - if a <translate> tag is the first thing after any <think> block, only the
 *    text inside <translate>...</translate> is passed through and anything after
 *    </translate> is dropped;
 *  - otherwise (direct variant, or a model ignoring the format) the text is
 *    passed through after the same clean-up cleanTranslationOutput() applies:
 *    label prefixes ("Translation:", "Hindi:" ...), [TRANSLATE] markers, stray
 *    <translate> tags, inline <think> blocks, leaked REFERENCE blocks;
 *  - wrapping quotes and leading/trailing whitespace are trimmed;
 *  - a tag split across two chunks is never emitted: a few characters are held
 *    back at each step until the tag is resolved.
 *
 * Known (deliberate) divergences from cleanTranslationOutput(), all irrelevant
 * for speech: text placed BEFORE a late <translate> tag is spoken in
 * pass-through mode, and an unmatched leading quote is dropped.
 */

type State = "PRE" | "THINK" | "TRANSLATE" | "PASS" | "REF" | "DONE";

const OPEN_THINK = "<think>";
const CLOSE_THINK_RE = /<\/think>/i;
const OPEN_TRANSLATE = "<translate>";
const CLOSE_TRANSLATE = "</translate>";
const CLOSE_TRANSLATE_RE = /<\/translate>/i;
const OPEN_REF = "<<<reference_only_do_not_translate>>>";
const END_REF = "<<<end_reference>>>";
const END_REF_RE = /<<<END_REFERENCE>>>/i;

type PassKind = "strip" | "think" | "ref";
const PASS_TOKENS: Array<{ tok: string; kind: PassKind }> = [
  { tok: OPEN_THINK, kind: "think" },
  { tok: OPEN_TRANSLATE, kind: "strip" },
  { tok: CLOSE_TRANSLATE, kind: "strip" },
  { tok: "[translate]", kind: "strip" },
  { tok: "[/translate]", kind: "strip" },
  { tok: OPEN_REF, kind: "ref" },
  { tok: END_REF, kind: "strip" },
];
const MAX_TOKEN_LEN = Math.max(...PASS_TOKENS.map((t) => t.tok.length));

/** Label prefixes stripped in order, mirroring cleanTranslationOutput(). */
const LABEL_STAGES: Array<{ re: RegExp; labels: string[] }> = [
  {
    re: /^(Translation|Translated text|Output|Result):\s*/i,
    labels: ["translation", "translated text", "output", "result"],
  },
  {
    re: /^(Hindi|Arabic|Urdu|English|अनुवाद|الترجمة|ترجمہ):\s*/i,
    labels: ["hindi", "arabic", "urdu", "english", "अनुवाद", "الترجمة", "ترجمہ"],
  },
];
const MAX_LABEL_COLON_INDEX = 15; // "Translated text".length

const CLOSING_FOR_OPENING: Record<string, string> = {
  '"': '"',
  "'": "'",
  "“": "”",
};

function tailMatches(s: string, tokLower: string, k: number): boolean {
  return s.slice(s.length - k).toLowerCase() === tokLower.slice(0, k);
}

/** Longest suffix of s that is a proper prefix of tok (case-insensitive). */
function partialTailLen(s: string, tokLower: string): number {
  for (let k = Math.min(tokLower.length - 1, s.length); k >= 1; k--) {
    if (tailMatches(s, tokLower, k)) return k;
  }
  return 0;
}

function startsWithTok(s: string, tokLower: string): boolean {
  return s.slice(0, tokLower.length).toLowerCase() === tokLower;
}

export class TranslateTagStream {
  private buf = "";
  private state: State = "PRE";
  private thinkReturn: "PRE" | "PASS" = "PRE";
  private refBuf = "";
  private labelPending = false;
  private labelStage = 0;

  // Output stage (trim + wrapping-quote handling)
  private out = "";
  private leading = true;
  private quoteChecked = false;
  private closeQuote: string | null = null;
  private held = "";

  /** Feeds a raw delta; returns the text that is now safe to speak. */
  push(delta: string): string {
    if (!delta) return "";
    this.buf += delta;
    this.drain(false);
    return this.take();
  }

  /** Flushes whatever is safely held. Call once at end of stream. */
  end(): string {
    this.drain(true);
    // Unterminated pieces that never became a tag are literal text.
    if (this.state === "TRANSLATE" && this.buf) {
      this.emit(this.buf);
      this.buf = "";
    }
    if (this.state === "REF" && this.refBuf) {
      this.emit(this.refBuf);
      this.refBuf = "";
    }
    // Held trailing whitespace / closing quote is dropped (trim semantics).
    this.held = "";
    return this.take();
  }

  // -------------------------------------------------------------------------

  private take(): string {
    const o = this.out;
    this.out = "";
    return o;
  }

  private drain(final: boolean): void {
    for (let guard = 0; guard < 1_000_000; guard++) {
      let more: boolean;
      switch (this.state) {
        case "PRE":
          more = this.stepPre(final);
          break;
        case "THINK":
          more = this.stepThink();
          break;
        case "TRANSLATE":
          more = this.stepTranslate(final);
          break;
        case "PASS":
          more = this.stepPass(final);
          break;
        case "REF":
          more = this.stepRef();
          break;
        default:
          this.buf = "";
          more = false;
      }
      if (!more) return;
    }
  }

  private stepPre(final: boolean): boolean {
    const trimmed = this.buf.replace(/^\s+/, "");
    this.buf = trimmed;
    if (!trimmed) return false;

    if (trimmed[0] !== "<") {
      this.enterPass();
      return true;
    }
    if (startsWithTok(trimmed, OPEN_THINK)) {
      this.buf = trimmed.slice(OPEN_THINK.length);
      this.state = "THINK";
      this.thinkReturn = "PRE";
      return true;
    }
    if (startsWithTok(trimmed, OPEN_TRANSLATE)) {
      this.buf = trimmed.slice(OPEN_TRANSLATE.length);
      this.state = "TRANSLATE";
      return true;
    }
    const low = trimmed.toLowerCase();
    if (!final && (OPEN_THINK.startsWith(low) || OPEN_TRANSLATE.startsWith(low))) {
      return false; // could still become a tag
    }
    this.enterPass();
    return true;
  }

  private enterPass(): void {
    this.state = "PASS";
    this.labelPending = true;
    this.labelStage = 0;
  }

  private stepThink(): boolean {
    const m = CLOSE_THINK_RE.exec(this.buf);
    if (m) {
      this.buf = this.buf.slice(m.index + m[0].length);
      this.state = this.thinkReturn;
      return true;
    }
    // Discard, keeping only a possible partial closing tag.
    const keep = partialTailLen(this.buf, "</think>");
    this.buf = keep ? this.buf.slice(this.buf.length - keep) : "";
    return false;
  }

  private stepTranslate(final: boolean): boolean {
    const m = CLOSE_TRANSLATE_RE.exec(this.buf);
    if (m) {
      this.emit(this.buf.slice(0, m.index));
      this.buf = "";
      this.state = "DONE";
      return false;
    }
    const hold = final ? 0 : partialTailLen(this.buf, CLOSE_TRANSLATE);
    this.emit(this.buf.slice(0, this.buf.length - hold));
    this.buf = hold ? this.buf.slice(this.buf.length - hold) : "";
    return false;
  }

  private stepRef(): boolean {
    this.refBuf += this.buf;
    this.buf = "";
    const m = END_REF_RE.exec(this.refBuf);
    if (m) {
      this.buf = this.refBuf.slice(m.index + m[0].length);
      this.refBuf = "";
      this.state = "PASS";
      return true;
    }
    return false;
  }

  private stepPass(final: boolean): boolean {
    if (this.labelPending && !this.resolveLabel(final)) return false;
    if (this.labelPending) return true; // stage advanced, loop again
    if (!this.buf) return false;

    const i = this.buf.search(/[<[]/);
    if (i < 0) {
      this.emit(this.buf);
      this.buf = "";
      return false;
    }
    if (i > 0) {
      this.emit(this.buf.slice(0, i));
      this.buf = this.buf.slice(i);
    }

    for (const t of PASS_TOKENS) {
      if (startsWithTok(this.buf, t.tok)) {
        this.buf = this.buf.slice(t.tok.length);
        if (t.kind === "think") {
          this.state = "THINK";
          this.thinkReturn = "PASS";
        } else if (t.kind === "ref") {
          this.state = "REF";
          this.refBuf = "<<<REFERENCE_ONLY_DO_NOT_TRANSLATE>>>";
        }
        return true;
      }
    }
    const head = this.buf.slice(0, MAX_TOKEN_LEN).toLowerCase();
    if (!final && PASS_TOKENS.some((t) => t.tok.startsWith(head))) {
      return false; // possible tag split across chunks: wait
    }
    this.emit(this.buf[0]);
    this.buf = this.buf.slice(1);
    return true;
  }

  /**
   * Handles the label-prefix strip at the start of pass-through text.
   * Returns false when more input is needed. When it returns true,
   * `labelPending` tells the caller whether another stage follows.
   */
  private resolveLabel(final: boolean): boolean {
    const s = this.buf.replace(/^\s+/, "");
    this.buf = s;
    if (!s) return false;

    const stage = LABEL_STAGES[this.labelStage];
    const colon = s.indexOf(":");
    let decided = false;
    if (colon >= 0 && colon <= MAX_LABEL_COLON_INDEX) {
      decided = true;
    } else if (s.length > MAX_LABEL_COLON_INDEX + 1) {
      decided = true;
    } else {
      const low = s.toLowerCase();
      decided = final || !stage.labels.some((l) => l.startsWith(low));
    }
    if (!decided) return false;

    const m = stage.re.exec(s);
    if (m) this.buf = s.slice(m[0].length);
    this.labelStage++;
    if (this.labelStage >= LABEL_STAGES.length) this.labelPending = false;
    return true;
  }

  // -------------------------------------------------------------------------
  // Output stage: trim whitespace and drop one pair of wrapping quotes.

  private emit(s: string): void {
    if (!s) return;
    let t = this.held + s;
    this.held = "";

    if (this.leading) {
      t = t.replace(/^\s+/, "");
      if (!t) return;
      if (!this.quoteChecked) {
        this.quoteChecked = true;
        const close = CLOSING_FOR_OPENING[t[0]];
        if (close) {
          this.closeQuote = close;
          t = t.slice(1).replace(/^\s+/, "");
          if (!t) return;
        }
      }
      this.leading = false;
    }

    // Hold back trailing whitespace and (if a quote was opened) one possible
    // closing quote, since more text may follow.
    let j = t.length;
    while (j > 0 && /\s/.test(t[j - 1])) j--;
    if (this.closeQuote && j > 0 && t[j - 1] === this.closeQuote) {
      j--;
      while (j > 0 && /\s/.test(t[j - 1])) j--;
    }
    this.out += t.slice(0, j);
    this.held = t.slice(j);
  }
}
