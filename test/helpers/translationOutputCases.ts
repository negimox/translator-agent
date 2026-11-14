/**
 * Shared table of raw model outputs and the speakable text expected from them.
 * Fed to BOTH cleanTranslationOutput() (non-streaming) and TranslateTagStream
 * (streaming, under every chunking) so the two cannot drift apart.
 */
export const OUTPUT_CASES: Array<[input: string, expected: string]> = [
  ["<think>r</think><translate>Hello</translate>", "Hello"],
  ["<think>r</think><translate>Hello", "Hello"],
  ["<think>r</think>Hello", "Hello"],
  ["<think>reasoning cut off mid", ""],
  ["Hello</translate>", "Hello"],
  ['Translation: "Hello"', "Hello"],
  ["<think>only thinking</think>", ""],
  ["<THINK>a</THINK>Hi <think>b</think>there", "Hi there"],
  ["[TRANSLATE]Hello[/TRANSLATE]", "Hello"],
  ["plain", "plain"],
  ["<think>r</think>\n<translate>\nनमस्ते\n</translate>\n", "नमस्ते"],
  ['<translate>"Hello"</translate>', "Hello"],
  ["<translate>Take Paracetamol twice a day.</translate> trailing junk", "Take Paracetamol twice a day."],
  ["Translated text: Hello there", "Hello there"],
  ["Hindi: नमस्ते", "नमस्ते"],
  ["Translation: Hindi: नमस्ते", "नमस्ते"],
  ["Output: Result: x", "Result: x"],
  ['"Hello world"', "Hello world"],
  ["“Hello world”", "Hello world"],
  ["  \n Hello \n ", "Hello"],
  ["<translate></translate>", ""],
  ["a < b and c > d", "a < b and c > d"],
  ["Hindi is a language", "Hindi is a language"],
  ["Result is fine", "Result is fine"],
  ["<<<REFERENCE_ONLY_DO_NOT_TRANSLATE>>>old turn<<<END_REFERENCE>>>New text", "New text"],
  ["Hello<<<END_REFERENCE>>>", "Hello"],
  ["<think>a</think><think>b</think><translate>X</translate>", "X"],
  ["<think>a</think>  Translation: ठीक है", "ठीक है"],
  ["[TRANSLATE] hi [/TRANSLATE]", "hi"],
  ["x [TRANSLATE] y", "x  y"],
];
