// A minimal client for an OpenAI-compatible transcription endpoint (`POST .../audio/transcriptions`, verbose_json with
// segment and word timestamps). DeepInfra's Whisper is the default endpoint and model; any other OpenAI-compatible
// endpoint is the same request with another URL, model and key (provider.ts). Timeouts and retries are below.

import { wav16kMono } from "../audio-codec";
import { encodeFlac } from "../flac";

export { wav16kMono };

export const ENDPOINT = "https://api.deepinfra.com/v1/openai/audio/transcriptions";
export const MODEL = "openai/whisper-large-v3"; // namespaced; the bare name is a 404 (step0-results.md:491)

export interface RawSegment { start: number; end: number; text: string; avg_logprob?: number; no_speech_prob?: number; compression_ratio?: number }
export interface RawWord { start: number; end: number; word: string }
export interface SttResponse { text: string; language: string | null; segments: RawSegment[]; words: RawWord[]; requestId: string | null }

export class SttError extends Error {
  retryAfterS: number | null = null; // the provider's Retry-After, seconds
  /** The provider refused the account (quota, billing) whatever the HTTP status says (see accountRefusal). */
  account = false;
  constructor(msg: string, readonly status: number | null, readonly retryable: boolean, readonly timeout = false) { super(msg); }
}

/** 401/402/403 or a refused quota or billing: the key or the balance, not the audio. Every other request of the call would fail the same way. */
export function isAccountError(error: unknown): error is SttError {
  return error instanceof SttError && (error.account || error.status === 401 || error.status === 402 || error.status === 403);
}

// OpenAI reports an exhausted balance or a billing limit as 429 (or 400) with one of these as the error's code or type,
// not as 402; retrying it for a day and publishing with holes would lose the audio for good.
const ACCOUNT_CODES = new Set(["insufficient_quota", "billing_hard_limit_reached", "billing_not_active", "access_terminated", "account_deactivated"]);

/** Whether an error answer's body says the account was refused (OpenAI-style `{error: {code, type}}`). */
export function accountRefusal(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const error = (parsed as { error?: unknown } | null)?.error;
  const fields = typeof error === "object" && error !== null ? [(error as { code?: unknown }).code, (error as { type?: unknown }).type] : [error];
  return fields.some((field) => typeof field === "string" && ACCOUNT_CODES.has(field));
}

export interface TranscribeOptions {
  /** The transcription URL; DeepInfra's by default. */
  endpoint?: string;
  /** The model id the endpoint expects; DeepInfra's namespaced Whisper by default. */
  model?: string;
  language?: string;
  prompt?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>; // injectable for tests
  sleep?: (ms: number) => Promise<unknown>; // injectable for tests
  timeouts?: number[]; // deadlines instead of sttTimeouts (the pipeline's last try at a request, tests)
  onAttempt?: (attempt: { n: number; timeoutMs: number }) => void; // before each HTTP attempt
  // How the audio is packed for upload: FLAC by default (lossless, a fifth of the WAV on real calls; see
  // audio-codec.ts and flac.ts), WAV when this is null, MEET_ASSISTANT_STT_FORMAT=wav is set, or encoding fails.
  encode?: ((pcm: Int16Array) => Promise<Uint8Array<ArrayBuffer>>) | null;
}

interface Upload { bytes: Uint8Array<ArrayBuffer>; type: string; name: string }
let warnedWav = false; // once per process: the child's stderr lands in the service log

// In the pipeline's own process (job.ts), where holding the event loop for the few milliseconds a request's audio
// takes to encode keeps nothing else waiting.
const flacUpload = (pcm: Int16Array): Promise<Uint8Array<ArrayBuffer>> => encodeFlac(pcm);

async function upload(pcm: Int16Array, opts: TranscribeOptions): Promise<Upload> {
  const encode = opts.encode === undefined ? (process.env.MEET_ASSISTANT_STT_FORMAT === "wav" ? null : flacUpload) : opts.encode;
  if (encode !== null) {
    try {
      return { bytes: await encode(pcm), type: "audio/flac", name: "audio.flac" };
    } catch (e) {
      if (!warnedWav) console.error(`stt: FLAC encoding failed, sending WAV (5x the bytes): ${(e as Error | null)?.message ?? e}`);
      warnedWav = true;
    }
  }
  return { bytes: wav16kMono(pcm), type: "audio/wav", name: "audio.wav" };
}

// Measured 2026-09-24. In the morning answers took 15-45 s, with a tail to 77 s for 274 s of audio; that afternoon the
// same requests took 2.5-8 minutes (90 s of audio: 156 s, with the upload a fraction of it). A request cut off by a
// deadline starts again at the back of the provider's queue, so a short first deadline only multiplies the wait (one
// request needed four tries and 17 minutes). Wait long once, and retry quickly only on errors.
const TIMEOUT = { minMs: 300_000, baseMs: 180_000, perAudioSecondMs: 1000, maxMs: 900_000, tries: 2 };

/** Deadlines of the successive attempts, ms, for `audioSeconds` of audio; after that many timeouts the request fails. */
export function sttTimeouts(audioSeconds: number): number[] {
  const out: number[] = [];
  let ms = Math.max(TIMEOUT.minMs, Math.round(TIMEOUT.baseMs + TIMEOUT.perAudioSecondMs * audioSeconds));
  for (let i = 0; i < TIMEOUT.tries; i++, ms *= 2) out.push(Math.min(TIMEOUT.maxMs, ms));
  return out;
}

async function once(apiKey: string, audio: Upload, opts: TranscribeOptions, timeoutMs: number): Promise<SttResponse> {
  const form = new FormData();
  form.append("file", new Blob([audio.bytes], { type: audio.type }), audio.name);
  form.append("model", opts.model ?? MODEL);
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");
  form.append("timestamp_granularities[]", "segment");
  form.append("timestamp_granularities[]", "word");
  if (opts.language) form.append("language", opts.language); // ISO-639-1, e.g. "ru"
  if (opts.prompt) form.append("prompt", opts.prompt);
  // One deadline covers the upload, the wait and the body. An abort at any of them is a timeout, whatever the runtime
  // names the error: a body cut short by it used to pass as a retryable "non-JSON 200" at the same short deadline.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException(`no answer in ${timeoutMs} ms`, "TimeoutError")), timeoutMs);
  const timedOut = (e: unknown) => ctrl.signal.aborted || (e as Error | null)?.name === "TimeoutError";
  const timeoutError = () => new SttError(`timeout after ${Math.round(timeoutMs / 1000)} s`, null, true, true);
  // Bun's fetch has a timer of its own: 300 s without a byte, and the wait for the answer does not re-arm it. It cut
  // every rung above 300 s short, and its TimeoutError passed for this deadline. `timeout: false` (Bun's option, not
  // in bun-types 1.3.14) turns it off, so the deadline above is the only one.
  const init: RequestInit & { timeout: false } = { method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: form, signal: ctrl.signal, timeout: false };
  let res: Response;
  let body: string;
  try {
    try {
      res = await (opts.fetch ?? fetch)(opts.endpoint ?? ENDPOINT, init);
    } catch (e) {
      throw timedOut(e) ? timeoutError() : new SttError(`network: ${(e as Error | null)?.message ?? String(e)}`, null, true);
    }
    body = await res.text().catch((e: unknown) => {
      if (timedOut(e)) throw timeoutError();
      if (res.ok) throw new SttError(`network: ${(e as Error | null)?.message ?? String(e)}`, null, true);
      return ""; // an error status says enough without its body
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const account = res.status >= 400 && res.status < 500 && accountRefusal(body);
    const retryable = !account && (res.status === 408 || res.status === 429 || res.status >= 500);
    const err = new SttError(`HTTP ${res.status}: ${body.slice(0, 300)}`, res.status, retryable);
    err.account = account;
    err.retryAfterS = Number(res.headers.get("retry-after")) || null;
    throw err;
  }
  let j: any;
  try { j = JSON.parse(body); } catch { throw new SttError("non-JSON 200", res.status, true); }
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
  return {
    text: typeof j?.text === "string" ? j.text : "",
    language: typeof j?.language === "string" && j.language ? j.language : null,
    segments: (Array.isArray(j?.segments) ? j.segments : [])
      .filter((s: any) => num(s?.start) !== undefined && num(s?.end) !== undefined && typeof s?.text === "string")
      .map((s: any) => ({ start: s.start, end: s.end, text: s.text, avg_logprob: num(s.avg_logprob), no_speech_prob: num(s.no_speech_prob), compression_ratio: num(s.compression_ratio) })),
    words: (Array.isArray(j?.words) ? j.words : [])
      .map((w: any) => ({ start: num(w?.start), end: num(w?.end), word: typeof w?.word === "string" ? w.word : typeof w?.text === "string" ? w.text : "" }))
      .filter((w: any) => w.start !== undefined && w.end !== undefined && w.end >= w.start && w.word.trim() !== ""),
    requestId: res.headers.get("x-request-id"),
  };
}

/**
 * Timeouts are retried at once with the growing deadlines of sttTimeouts; network errors, 408, 429, 5xx and bad JSON
 * back off with their own count; anything else (400, 401, 402, 413..., and a 429 that refuses the quota or billing)
 * throws at once. Never throws for "empty" results.
 */
export async function transcribe(apiKey: string, pcm: Int16Array, opts: TranscribeOptions = {}): Promise<SttResponse> {
  const audio = await upload(pcm, opts); // once: every retry sends the same bytes
  const deadlines = opts.timeouts ?? sttTimeouts(pcm.length / 16_000);
  const delays = [1, 2, 4, 8, 16]; // s; 5 retries ≈ 31 s + Retry-After
  let timeouts = 0;
  let failures = 0;
  for (let n = 1; ; n++) {
    const timeoutMs = deadlines[timeouts]!;
    opts.onAttempt?.({ n, timeoutMs });
    try {
      return await once(apiKey, audio, opts, timeoutMs);
    } catch (e) {
      if (!(e instanceof SttError) || !e.retryable) throw e;
      if (e.timeout) {
        if (++timeouts >= deadlines.length) throw e;
        continue;
      }
      if (failures >= delays.length) throw e;
      const wait = Math.min(60, e.retryAfterS ?? delays[failures]!) * (0.8 + 0.4 * Math.random());
      failures++;
      await (opts.sleep ?? Bun.sleep)(wait * 1000);
    }
  }
}
