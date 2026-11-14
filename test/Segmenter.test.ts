import { test } from "node:test";
import assert from "node:assert/strict";
import { Segmenter, Segment, SegmenterClock } from "../src/engine/cascade/Segmenter";

// Fixtures are real committed transcripts from logs/meeting_32.log.
const FIX = {
  switchA: "I'll switch", // log: "Okay, let's end the meeting here. I'll switch"
  switchB: "over to WhatsApp.",
  splitWord: "ّف من الـ headache.",
  stutter: "نعم، م-م-م-م-",
  arClause:
    "جميل جدًا. الترجمة جيدة جدًا جدًا جدًا، ولكن هناك بعض التأخير في الوقت.",
  enLong:
    "That's good to hear. No, I do not have any spec- medical conditions, but I have a bit of fever.",
  enThree: "I'm also doing good. The weather here is nice. It's sunny and there's a cold breeze here.",
  fine: "نعم، صوتك مسموع.",
};

class FakeClock implements SegmenterClock {
  t = 1_000;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private next = 1;
  now() { return this.t; }
  setTimeout(fn: () => void, ms: number) {
    const id = this.next++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(h: unknown) { this.timers.delete(h as number); }
  get pending() { return this.timers.size; }
  advance(ms: number) {
    this.t += ms;
    for (const [id, tm] of [...this.timers]) {
      if (tm.at <= this.t) {
        this.timers.delete(id);
        tm.fn();
      }
    }
  }
}

function make(opts: Partial<ConstructorParameters<typeof Segmenter>[0]> = {}) {
  const clock = new FakeClock();
  const seg = new Segmenter({ language: "", clock, ...opts });
  const out: Segment[] = [];
  seg.on("segment", (s: Segment) => out.push(s));
  return { seg, clock, out };
}

/** Feeds the same partial `n` times (stability window) . */
function feed(seg: Segmenter, text: string, n = 3) {
  for (let i = 0; i < n; i++) seg.onPartial(text);
}

test("committed text emits one final segment with timing", () => {
  const { seg, clock, out } = make();
  seg.onPartial("No, nothing");
  clock.advance(400);
  seg.onCommitted("No, nothing like that.");
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "No, nothing like that.");
  assert.equal(out[0].final, true);
  assert.equal(out[0].speechStartMs, 1000);
  assert.equal(out[0].commitMs, 1400);
  assert.equal(out[0].revisedFrom, undefined);
});

test("fragment merge: \"I'll switch\" + \"over to WhatsApp.\" become one segment", () => {
  const { seg, clock, out } = make();
  seg.onCommitted(FIX.switchA);
  assert.equal(out.length, 0);
  clock.advance(300);
  seg.onCommitted(FIX.switchB);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "I'll switch over to WhatsApp.");
  assert.equal(out[0].final, true);
  assert.equal(out[0].speechStartMs, 1000); // from the held fragment
  assert.equal(clock.pending, 0, "hold timer cancelled");
  clock.advance(5000);
  assert.equal(out.length, 1);
});

test("hold timer flushes an unmerged fragment after fragmentHoldMs", () => {
  const { seg, clock, out } = make();
  seg.onCommitted(FIX.switchA);
  clock.advance(699);
  assert.equal(out.length, 0);
  clock.advance(1);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "I'll switch");
  assert.equal(out[0].final, true);
});

test("flush() emits a held fragment immediately; dispose() silences everything", () => {
  const { seg, clock, out } = make();
  seg.onCommitted(FIX.switchA);
  seg.flush();
  assert.equal(out.length, 1);
  assert.equal(clock.pending, 0);

  seg.onCommitted("Okay then");
  seg.dispose();
  assert.equal(clock.pending, 0);
  clock.advance(5000);
  seg.onCommitted("This is a full sentence now.");
  seg.flush();
  assert.equal(out.length, 1);
});

test("short fragment ending in terminal punctuation is not held", () => {
  const { seg, out } = make();
  seg.onCommitted("جيد.");
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "جيد.");
});

test("the real split-word commit (4 words, terminated) passes straight through", () => {
  const { seg, out } = make();
  seg.onCommitted(FIX.splitWord);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, FIX.splitWord);
});

test("stutter-only commits are dropped; a stutter tail is trimmed", () => {
  const { seg, clock, out } = make();
  seg.onCommitted("م-م-م-م-");
  seg.onCommitted("wh- wh- wh-");
  clock.advance(2000);
  assert.equal(out.length, 0);

  // Real fixture: "نعم، م-م-م-م-" keeps the real word, loses the stutter.
  seg.onCommitted(FIX.stutter);
  clock.advance(1000);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "نعم،");
  assert.ok(!out[0].text.includes("م-"));
});

test("a stuttered start collapses: I-I-I think", () => {
  const { seg, out } = make();
  seg.onCommitted("I-I-I think it is fine.");
  assert.equal(out[0].text, "I think it is fine.");
});

test("fillers are dropped in en, hi, ar, ur; real sentences are not", () => {
  const { seg, clock, out } = make({ language: "hi" });
  for (const t of ["Yeah", "um uh", "hmm.", "Mhm", "हम्म", "ااا", "mmm"]) {
    seg.onCommitted(t, { language: "" });
  }
  // Arabic / Urdu hesitation sounds are recognised via the committed language.
  seg.onCommitted("اه", { language: "ara" });
  seg.onCommitted("ہمم", { language: "urd" });
  clock.advance(2000);
  assert.equal(out.length, 0);
  seg.onCommitted("Yeah I think so.");
  assert.equal(out.length, 1);
});

test("repeated single token is noise", () => {
  const { seg, clock, out } = make();
  seg.onCommitted("the the the the the");
  clock.advance(1000);
  assert.equal(out.length, 0);
});

test("a dropped filler does not cancel a held fragment", () => {
  const { seg, clock, out } = make();
  seg.onCommitted(FIX.switchA);
  seg.onCommitted("um");
  clock.advance(700);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "I'll switch");
});

test("early clause emission needs the clause stable across the last N partials", () => {
  const { seg, out } = make();
  const clause = "I'm also doing good, and the weather here is nice."; // 10 words
  seg.onPartial(clause + " It's");
  seg.onPartial(clause + " It's sunny");
  assert.equal(out.length, 0, "only 2 partials so far");
  seg.onPartial(clause + " It's sunny and");
  assert.equal(out.length, 1);
  assert.equal(out[0].final, false);
  assert.equal(out[0].text, clause);
});

test("early clause not emitted while the clause itself is still changing", () => {
  const { seg, out } = make();
  seg.onPartial("I'm also doing good, and the weather here is nice. It's");
  seg.onPartial("I'm also doing good, and the weather here is nice. It's sunny");
  seg.onPartial("I'm also doing good, and the weather here is mild. It's sunny and");
  assert.equal(out.length, 0);
});

test("clause shorter than minClauseWords is not emitted early", () => {
  const { seg, out } = make();
  feed(seg, "I'm also doing good. The weather");
  assert.equal(out.length, 0);
});

test("punctuation without a following space is not a boundary yet", () => {
  const { seg, out } = make();
  feed(seg, "The weather here is nice and sunny today.");
  assert.equal(out.length, 0);
});

test("final emits only the remainder; all segments of a turn share turnId", () => {
  const { seg, clock, out } = make();
  const first = "I'm also doing good. The weather here is nice.";
  feed(seg, first + " It's sunny");
  clock.advance(500);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, first);
  assert.equal(out[0].final, false);

  clock.advance(500);
  seg.onCommitted(FIX.enThree);
  assert.equal(out.length, 2);
  assert.equal(out[1].text, "It's sunny and there's a cold breeze here.");
  assert.equal(out[1].final, true);
  assert.equal(out[1].turnId, out[0].turnId);
  assert.notEqual(out[1].segmentId, out[0].segmentId);
  assert.equal(out[1].speechStartMs, 1000);
  assert.equal(out[1].commitMs, 2000);
  assert.equal(out[1].revisedFrom, undefined);

  // The next turn gets a new turnId.
  seg.onCommitted("Thank you. See you later.");
  assert.notEqual(out[2].turnId, out[0].turnId);
});

test("multiple early clauses in one turn then remainder", () => {
  const { seg, out } = make({ minClauseWords: 4 });
  const a = "I'm also doing good, thank you.";
  const b = "The weather here is nice, honestly.";
  feed(seg, `${a} The weather`);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, a);
  feed(seg, `${a} ${b} And`);
  assert.equal(out.length, 2);
  assert.equal(out[1].text, b);
  assert.equal(out[1].final, false);
  seg.onCommitted(`${a} ${b} And that is all.`);
  assert.equal(out.length, 3);
  assert.equal(out[2].text, "And that is all.");
  assert.ok(out.every((s) => s.turnId === out[0].turnId));
});

test("final with everything already emitted yields an empty final segment", () => {
  const { seg, out } = make();
  const full = "I'm also doing good, and the weather here is nice.";
  feed(seg, full + " Um");
  assert.equal(out.length, 1);
  seg.onCommitted(full);
  assert.equal(out.length, 2);
  assert.equal(out[1].text, "");
  assert.equal(out[1].final, true);
});

test("revision: committed text diverging from the early clause is emitted whole with revisedFrom", () => {
  const { seg, out } = make();
  const early = "I'm also doing good, and the weather here is nice.";
  feed(seg, early + " It's");
  assert.equal(out.length, 1);
  const committed = "I am also doing great, and the weather here is nice. It's sunny.";
  seg.onCommitted(committed);
  assert.equal(out.length, 2);
  assert.equal(out[1].text, committed);
  assert.equal(out[1].revisedFrom, early);
  assert.equal(out[1].final, true);
  assert.equal(out[1].turnId, out[0].turnId);
});

test("punctuation/case-only differences are not a revision", () => {
  const { seg, out } = make();
  feed(seg, "I'm also doing good, and the weather here is nice. It's");
  seg.onCommitted("I'm also doing good and the weather here is Nice. It's sunny.");
  assert.equal(out[1].revisedFrom, undefined);
  assert.equal(out[1].text, "It's sunny.");
});

test("a held fragment is prepended to the next turn's first early clause", () => {
  const { seg, out } = make();
  seg.onCommitted("Okay then");
  const clause = "I'm also doing good, and the weather here is nice.";
  feed(seg, clause + " It's");
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "Okay then " + clause);
  assert.equal(out[0].final, false);
});

test("mixed-script clause boundaries: Arabic comma/question mark/semicolon, Hindi danda", () => {
  // Arabic comma (،) inside the real Arabic fixture; 6+ words before it.
  const a = make();
  const ar = "برأيي نحن نتكلم مع الدكتور أشفق، لأن الترجمة جيدة";
  feed(a.seg, ar + " جدًا");
  assert.equal(a.out.length, 1);
  assert.equal(a.out[0].text, "برأيي نحن نتكلم مع الدكتور أشفق،");

  // Arabic question mark.
  const q = make();
  feed(q.seg, "هل تشعر بالصداع في الجانب الأيمن؟ نعم");
  assert.equal(q.out.length, 1);
  assert.equal(q.out[0].text, "هل تشعر بالصداع في الجانب الأيمن؟");

  // Arabic semicolon needs no following space.
  const s = make();
  feed(s.seg, "الصداع شديد جدًا منذ ثلاثة أيام؛");
  assert.equal(s.out.length, 1);
  assert.equal(s.out[0].text, "الصداع شديد جدًا منذ ثلاثة أيام؛");

  // Hindi danda.
  const h = make();
  feed(h.seg, "मुझे कल से बहुत तेज सिरदर्द हो रहा है। और");
  assert.equal(h.out.length, 1);
  assert.equal(h.out[0].text, "मुझे कल से बहुत तेज सिरदर्द हो रहा है।");

  // Mixed Arabic + English tokens, remainder only on final.
  const m = make();
  const mixed = "الـ headache هل هو قوي جدًا في الصباح؟";
  feed(m.seg, mixed + " نعم");
  assert.equal(m.out.length, 1);
  assert.equal(m.out[0].text, mixed);
  m.seg.onCommitted(mixed + " نعم قوي.");
  assert.equal(m.out[1].text, "نعم قوي.");
});

test("real Arabic and English long fixtures pass through as one final when no partials", () => {
  const { seg, out } = make();
  seg.onCommitted(FIX.arClause);
  seg.onCommitted(FIX.enLong);
  assert.equal(out.length, 2);
  assert.equal(out[0].text, FIX.arClause);
  assert.equal(out[1].text, FIX.enLong);
});
