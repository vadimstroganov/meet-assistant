// The per-call STT cache: stable keys, atomic writes, and unreadable entries treated as misses.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCached, sttCacheKey, writeCached } from "../../src/recorder/stt/cache";
import type { SttResponse } from "../../src/recorder/stt/deepinfra";
import { DEFAULT_STT, LEGACY_STT_IDENTITY, sttIdentity } from "../../src/recorder/stt/provider";

const root = mkdtempSync(join(tmpdir(), "gmc2-stt-cache-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const response: SttResponse = { text: " Да", language: "ru", segments: [{ start: 0, end: 0.4, text: " Да" }], words: [{ start: 0.05, end: 0.3, word: "Да" }], requestId: null };

describe("sttCacheKey", () => {
  test("is the key already on disk: sha256 of the language and the Int16LE bytes, 32 hex chars", () => {
    const audio = Int16Array.from({ length: 1000 }, (_, i) => (i * 37) % 2000 - 1000);
    const expected = createHash("sha256").update("ru").update(new Uint8Array(audio.buffer)).digest("hex").slice(0, 32);
    expect(sttCacheKey("ru", audio)).toBe(expected);
    // A view into a larger buffer hashes only its own samples.
    const big = new Int16Array(3000);
    big.set(audio, 1000);
    expect(sttCacheKey("ru", big.subarray(1000, 2000))).toBe(expected);
    expect(sttCacheKey("en", audio)).not.toBe(expected);
  });

  test("includes the provider, model and endpoint, except for DeepInfra's default Whisper (the key already on disk)", () => {
    const audio = Int16Array.from({ length: 800 }, (_, i) => (i * 13) % 700 - 350);
    const legacy = sttCacheKey("ru", audio);
    expect(sttCacheKey("ru", audio, LEGACY_STT_IDENTITY)).toBe(legacy);
    expect(sttCacheKey("ru", audio, sttIdentity(DEFAULT_STT))).toBe(legacy);
    const other = sttIdentity({ provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:1/v1" });
    const expected = createHash("sha256").update(other).update("\n").update("ru").update(new Uint8Array(audio.buffer)).digest("hex").slice(0, 32);
    expect(sttCacheKey("ru", audio, other)).toBe(expected);
    expect(sttCacheKey("ru", audio, sttIdentity({ provider: "openai", model: "whisper-2", baseUrl: "http://127.0.0.1:1/v1" }))).not.toBe(expected);
  });
});

describe("readCached / writeCached", () => {
  test("round trip, and no temporary file left behind", () => {
    const dir = join(root, "a", "stt-cache");
    expect(readCached(dir, "k1")).toBeNull(); // no directory yet
    writeCached(dir, "k1", response);
    expect(readCached(dir, "k1")).toEqual(response);
    expect(readdirSync(dir)).toEqual(["k1.json"]);
  });

  test("a torn or foreign file is a miss, and the next write replaces it whole", () => {
    const dir = join(root, "b", "stt-cache");
    writeCached(dir, "k2", response);
    const path = join(dir, "k2.json");
    const whole = readFileSync(path, "utf8");
    writeFileSync(path, whole.slice(0, whole.length / 2));
    expect(readCached(dir, "k2")).toBeNull();
    for (const foreign of ["", "null", "{}", '{"segments":[]}', "[]"]) {
      writeFileSync(path, foreign);
      expect(readCached(dir, "k2")).toBeNull();
    }
    writeCached(dir, "k2", response);
    expect(readFileSync(path, "utf8")).toBe(whole);
    expect(readdirSync(dir)).toEqual(["k2.json"]);
  });
});
