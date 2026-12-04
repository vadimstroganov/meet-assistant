// Per-call cache of provider responses (`<callDir>/stt-cache/<key>.json`), keyed by the exact audio sent, so a retry
// after a partial failure re-sends only what failed and a replay of a finished call needs no provider at all.

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SttResponse } from "./deepinfra";
import { LEGACY_STT_IDENTITY } from "./provider";

/**
 * 32 hex chars of sha256 over the provider identity (`provider|model|endpoint`, provider.ts sttIdentity), the language
 * and the Int16LE request audio: a response from one model or endpoint is never served for another. DeepInfra's
 * default Whisper keeps the key it had before providers were configurable, sha256(language || audio), so the caches
 * of calls recorded before (and the benchmark fixtures) stay valid.
 */
export function sttCacheKey(language: string, audio: Int16Array, identity: string = LEGACY_STT_IDENTITY): string {
  const hash = createHash("sha256");
  if (identity !== LEGACY_STT_IDENTITY) hash.update(identity).update("\n");
  return hash.update(language).update(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength)).digest("hex").slice(0, 32);
}

/** The cached response, or null for a miss. A torn or foreign file is a miss too: the next success replaces it. */
export function readCached(cacheDir: string, key: string): SttResponse | null {
  let text: string;
  try {
    text = readFileSync(join(cacheDir, `${key}.json`), "utf8");
  } catch {
    return null;
  }
  try {
    const r = JSON.parse(text) as SttResponse | null;
    return typeof r === "object" && r !== null && Array.isArray(r.segments) && Array.isArray(r.words) ? r : null;
  } catch {
    return null;
  }
}

// Written aside and renamed into place: a crash or a full disk mid-write must never leave a file that parses as
// half a response (before this, a torn entry failed its request on every retry until the call published a hole).
export function writeCached(cacheDir: string, key: string, response: SttResponse): void {
  mkdirSync(cacheDir, { recursive: true });
  const tmp = join(cacheDir, `${key}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(response));
    renameSync(tmp, join(cacheDir, `${key}.json`));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
