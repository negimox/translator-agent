/**
 * Streaming helper (Phase 7.2).
 *
 * The engine calls this unconditionally: providers that can stream (Mizan with
 * MIZAN_STREAMING, FallbackTranslation) yield pieces as they arrive; providers
 * that cannot (DeepL) yield their single translate() result.
 */

import { ITranslationProvider, TranslationRequest } from "./types";

export async function* translateToStream(
  provider: ITranslationProvider,
  request: TranslationRequest,
): AsyncGenerator<string, void, undefined> {
  if (typeof provider.translateStream === "function") {
    yield* provider.translateStream(request);
    return;
  }
  const result = await provider.translate(request);
  if (result.text) yield result.text;
}
