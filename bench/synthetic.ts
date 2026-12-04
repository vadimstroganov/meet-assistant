// repo-language: cyrillic-data (synthetic Russian words for offline benchmarks).
// Synthetic call directories for offline tests: stream indexes and PCM laid out exactly as the service writes them
// (src/recorder/ingest.ts handlePcm), speech-like audio the VAD accepts, and a provider stub whose answer depends only
// on the audio, so a cached run and a replay can be compared. No real names, no network.

import { appendFileSync, mkdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SttResponse } from "../src/recorder/stt/deepinfra";

export const SR = 16_000;
export const T0 = Date.parse("2026-09-23T14:00:00.000Z");

/** Voiced "syllables": harmonics of a 140 Hz voice under a 4 Hz envelope, deterministic. */
export function speechLike(seconds: number, f0 = 140, amp = 5000): Int16Array {
  const n = Math.round(seconds * SR);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
    let v = 0;
    for (let h = 1; h <= 4; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
    out[i] = Math.round(amp * env * v * 0.6);
  }
  return out;
}

function rmsWindows(pcm: Int16Array): number[] {
  const rms: number[] = [];
  for (let w = 0; w < pcm.length; w += 1600) {
    const end = Math.min(pcm.length, w + 1600);
    let s = 0;
    for (let j = w; j < end; j++) s += (pcm[j]! / 32768) ** 2;
    rms.push(Math.round(Math.sqrt(s / (end - w)) * 1e5) / 1e5); // the page rounds to 1e-5 (main.ts)
  }
  return rms;
}

/**
 * Appends one stream as the service stores it: 2 s batches, rms per 100 ms, `offset` into the .pcm. With
 * `format: "zero"` all-zero batches follow contract C1 (index line with zero: true, no bytes, offset not advanced).
 */
export function writeStream(dir: string, page: string, key: string, kind: "self" | "source" | "mix", pcm: Int16Array, start: number, format: "full" | "zero" = "full"): void {
  const batch = 32_000;
  const pcmPath = join(dir, `${key}.pcm`);
  if (!existsSync(pcmPath)) writeFileSync(pcmPath, "");
  for (let i = 0, seq = 0; i < pcm.length; i += batch, seq++) {
    const part = pcm.subarray(i, i + batch);
    const zero = format === "zero" && part.every((s) => s === 0);
    const offset = statSync(pcmPath).size;
    if (!zero) appendFileSync(pcmPath, Buffer.from(part.buffer, part.byteOffset, part.byteLength));
    const meta = { type: "pcm", page, key, kind, seq, sampleRate: SR, t0: start + (i / SR) * 1000, samples: part.length, rms: rmsWindows(part), offset, received: start + (i / SR) * 1000 + 2000, ...(zero ? { zero: true } : {}) };
    appendFileSync(join(dir, `${key}.jsonl`), `${JSON.stringify(meta)}\n`);
  }
}

export interface SyntheticCall { dir: string; page: string; seconds: number }

/**
 * A 40 s call: the user (digital zeros while muted, one phrase at 12 s), one remote participant with two phrases,
 * a duplicate of that participant's stream (Meet's level meter) and a silent source, plus the join and the roster.
 * The pipeline sends two STT requests: one per channel.
 */
export function writeSyntheticCall(dir: string, opts: { format?: "full" | "zero"; page?: string } = {}): SyntheticCall {
  const page = opts.page ?? "synthetic-call";
  const seconds = 40;
  mkdirSync(dir, { recursive: true });
  const remote = new Int16Array(seconds * SR);
  remote.set(speechLike(6), 3 * SR);
  remote.set(speechLike(5, 170), 20 * SR);
  // only the first phrase, so it ranks below the real stream whatever the directory order (older pipelines break
  // ties in activity by readdir order)
  const duplicate = Int16Array.from(remote.subarray(0, 12 * SR), (s) => s >> 1);
  const self = new Int16Array(seconds * SR);
  self.set(speechLike(3, 110, 9000), 12 * SR);
  const format = opts.format ?? "full";
  writeStream(dir, page, "self-1", "self", self, T0, format);
  writeStream(dir, page, "source-2", "source", remote, T0, format);
  writeStream(dir, page, "source-3", "source", duplicate, T0 + 20, format);
  writeStream(dir, page, "source-4", "source", new Int16Array(seconds * SR), T0, format);
  const events = [
    { type: "event", page, t: T0 - 500, name: "page.loaded", data: { url: "/abc-defg-hij", top: true } },
    { type: "event", page, t: T0 - 200, name: "call.joined", data: { type: "call.joined", t: T0 - 200, code: "abc-defg-hij", title: "Meet – Synthetic sync", selfName: "Probe Self" } },
    { type: "event", page, t: T0 - 100, name: "roster", data: { type: "roster", t: T0 - 100, names: ["Probe Self", "Anna Test"] } },
    { type: "event", page, t: T0 + seconds * 1000 - 1000, name: "call.ended", data: { type: "call.ended" } },
  ];
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return { dir, page, seconds };
}

const WORDS = ["коллеги", "давайте", "обсудим", "релиз", "на", "следующей", "неделе", "потом", "вернемся", "к", "задачам"];

/** A provider stand-in: the text depends only on the audio (its length and first loud sample), never on a clock. */
export function fakeTranscribe(calls: Int16Array[] = []): (pcm: Int16Array) => Promise<SttResponse> {
  return async (pcm) => {
    calls.push(pcm);
    const seconds = pcm.length / SR;
    const first = pcm.findIndex((s) => Math.abs(s) > 1000);
    const start = Math.max(0, first / SR);
    const n = 3 + (Math.round(seconds) % 5);
    const words = Array.from({ length: n }, (_, i) => WORDS[(i + Math.round(seconds)) % WORDS.length]!);
    const span = Math.max(0.5, seconds - start - 0.5) / n;
    const text = `${words.join(" ")}.`;
    return {
      text,
      language: "ru",
      segments: [{ start, end: start + span * n, text, avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 1.1 }],
      words: words.map((word, i) => ({ word, start: start + i * span, end: start + (i + 0.8) * span })),
      requestId: null,
    };
  };
}
