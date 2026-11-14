/**
 * Shared helpers for the Task 0 capability probes
 * (scripts/probe-elevenlabs.ts, scripts/probe-mizan.ts).
 *
 * Rules enforced here:
 *  - credentials come from .env via dotenv and are NEVER printed; every string that
 *    reaches the console or a report goes through `Redactor.clean()`.
 *  - no production code is imported.
 */

import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";

export const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

// ---------------------------------------------------------------------------
// Env + secrets
// ---------------------------------------------------------------------------

/** Loads <project>/.env (quietly). Safe to call more than once. */
export function loadEnv(): void {
  dotenv.config({ path: path.join(PROJECT_ROOT, ".env") });
}

export function env(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

/**
 * Replaces every registered secret (and its base64 form, and Basic-auth forms)
 * with `***` in any string passed through `clean()`.
 */
export class Redactor {
  private secrets = new Set<string>();

  add(secret: string | undefined): void {
    if (!secret || secret.length < 4) return;
    this.secrets.add(secret);
    this.secrets.add(Buffer.from(secret).toString("base64"));
    this.secrets.add(encodeURIComponent(secret));
  }

  /** Register the Basic-auth blob built from username:password. */
  addBasic(user: string, pass: string): void {
    if (!user && !pass) return;
    this.add(user);
    this.add(pass);
    this.add(Buffer.from(`${user}:${pass}`).toString("base64"));
  }

  clean(text: string): string {
    let out = text;
    // Longest first so a base64 blob is replaced before any substring of it.
    const sorted = [...this.secrets].sort((a, b) => b.length - a.length);
    for (const s of sorted) {
      out = out.split(s).join("***");
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

export interface ProbeArgs {
  dryRun: boolean;
  /** Step ids selected by --only (empty = all). */
  only: string[];
  /** Any other --key=value / --flag arguments. */
  options: Record<string, string>;
  help: boolean;
}

export function parseArgs(argv: string[]): ProbeArgs {
  const args: ProbeArgs = { dryRun: false, only: [], options: {}, help: false };
  for (const raw of argv) {
    if (!raw.startsWith("--")) continue;
    const body = raw.slice(2);
    const eq = body.indexOf("=");
    const key = eq === -1 ? body : body.slice(0, eq);
    const value = eq === -1 ? "true" : body.slice(eq + 1);
    if (key === "dry-run") args.dryRun = value !== "false";
    else if (key === "help" || key === "h") args.help = true;
    else if (key === "only") {
      args.only = value
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else args.options[key] = value;
  }
  return args;
}

export function optNum(args: ProbeArgs, key: string, fallback: number): number {
  const v = args.options[key];
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** Nearest-rank percentile (p in 0..100). Returns NaN for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export function mean(values: number[]): number {
  if (values.length === 0) return NaN;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function fmtMs(v: number | undefined | null): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return "n/a";
  return `${Math.round(v)}ms`;
}

export function summarize(values: number[]): string {
  if (values.length === 0) return "n=0";
  return `n=${values.length} p50=${fmtMs(percentile(values, 50))} p95=${fmtMs(percentile(values, 95))} min=${fmtMs(Math.min(...values))} max=${fmtMs(Math.max(...values))}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function now(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export function dateStamp(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/** Escapes one TSV cell: tabs/newlines become visible escapes so rows stay single-line. */
export function tsvCell(value: unknown): string {
  const s = value === undefined || value === null ? "" : String(value);
  return s.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r?\n/g, "\\n");
}

export function writeTsv(
  file: string,
  header: string[],
  rows: Array<Array<unknown>>,
): void {
  ensureDir(path.dirname(file));
  const lines = [header.map(tsvCell).join("\t")];
  for (const row of rows) lines.push(row.map(tsvCell).join("\t"));
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// Report (PASS / FAIL / INFO / SKIP lines + markdown)
// ---------------------------------------------------------------------------

export type Verdict = "PASS" | "FAIL" | "INFO" | "SKIP" | "WARN";

export interface StepOutcome {
  id: string;
  title: string;
  verdict: Verdict;
  /** Short one-line summary printed next to the verdict. */
  summary: string;
  /** Extra markdown lines for the written report. */
  details: string[];
}

export class Report {
  readonly outcomes: StepOutcome[] = [];
  private extra: string[] = [];

  constructor(
    private readonly title: string,
    private readonly redactor: Redactor,
    private readonly quiet = false,
  ) {}

  log(line: string): void {
    if (!this.quiet) console.log(this.redactor.clean(line));
  }

  /** Records a step result and prints the PASS/FAIL line. */
  record(o: StepOutcome): void {
    this.outcomes.push(o);
    this.log(`[${o.verdict}] ${o.id} ${o.title} :: ${o.summary}`);
  }

  /** Free-form markdown appended after the step list. */
  addSection(lines: string[]): void {
    this.extra.push(...lines);
  }

  toMarkdown(meta: Record<string, string>): string {
    const out: string[] = [];
    out.push(`# ${this.title}`, "");
    for (const [k, v] of Object.entries(meta)) out.push(`- ${k}: ${v}`);
    out.push("", "## Summary", "", "| Step | Verdict | Result |", "|---|---|---|");
    for (const o of this.outcomes) {
      out.push(`| ${o.id} ${o.title} | ${o.verdict} | ${escapeCell(o.summary)} |`);
    }
    for (const o of this.outcomes) {
      out.push("", `## ${o.id} ${o.title} - ${o.verdict}`, "", o.summary, "");
      out.push(...o.details);
    }
    if (this.extra.length) out.push("", ...this.extra);
    return this.redactor.clean(out.join("\n")) + "\n";
  }
}

function escapeCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/**
 * Runs one step defensively: an exception becomes a FAIL outcome and never
 * propagates, so later steps still run.
 */
export async function runStep(
  report: Report,
  id: string,
  title: string,
  selected: (id: string) => boolean,
  fn: () => Promise<Omit<StepOutcome, "id" | "title">>,
): Promise<StepOutcome | undefined> {
  if (!selected(id)) return undefined;
  report.log(`\n--- step ${id}: ${title} ---`);
  let outcome: StepOutcome;
  try {
    outcome = { id, title, ...(await fn()) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    outcome = {
      id,
      title,
      verdict: "FAIL",
      summary: `unexpected error: ${msg}`,
      details: ["```", msg, err instanceof Error && err.stack ? err.stack : "", "```"],
    };
  }
  report.record(outcome);
  return outcome;
}

export function mdTable(header: string[], rows: Array<Array<string | number>>): string[] {
  const out = [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];
  for (const r of rows) out.push(`| ${r.map((c) => escapeCell(String(c))).join(" | ")} |`);
  return out;
}

/** Truncate for logs/reports. */
export function clip(s: string, n = 300): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n) + "..." : flat;
}
