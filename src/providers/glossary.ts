/**
 * Glossary loader (Phase 7.2).
 *
 * File format (JSON):
 *   {
 *     "*":  { "Paracetamol": "Paracetamol" },      // optional, applies to every target
 *     "hi": { "Dolo": "Dolo", "clinic": "क्लिनिक" },
 *     "ar": { "Dolo": "Dolo" }
 *   }
 * Keys are source terms, values the rendering to use in the target language.
 * A missing, empty or malformed file yields an empty glossary (never throws).
 */

import * as fs from "fs";
import { createLogger } from "../logger";

const logger = createLogger("Glossary");

export function loadGlossary(
  path: string | undefined,
  targetLang: string,
): Record<string, string> {
  if (!path) return {};
  let raw: string;
  try {
    raw = fs.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn("Could not read glossary file", { path, error: String(error) });
    }
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    logger.warn("Glossary file is not valid JSON", { path, error: String(error) });
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const result: Record<string, string> = {};
  const root = parsed as Record<string, unknown>;
  for (const key of ["*", targetLang]) {
    const section = root[key];
    if (!section || typeof section !== "object" || Array.isArray(section)) continue;
    for (const [term, translation] of Object.entries(section as Record<string, unknown>)) {
      if (term.trim() && typeof translation === "string") result[term] = translation;
    }
  }
  return result;
}
