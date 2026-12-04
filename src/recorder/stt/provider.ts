// The speech-to-text seam (docs/design-v2.md §7): what the pipeline needs from a provider. Both providers are the same
// OpenAI-compatible client (deepinfra.ts) with a different endpoint, model and key: `deepinfra` (the default, DeepInfra's
// namespaced Whisper) and `openai` (any OpenAI-compatible `/audio/transcriptions`, `stt_base_url` + `stt_model` +
// `stt_api_key`). The pipeline sizes its requests from `capabilities`; the STT cache keys by `sttIdentity`.

import { createHash } from "node:crypto";
import { ENDPOINT, MODEL, transcribe, type SttResponse, type TranscribeOptions } from "./deepinfra";
import { REQ } from "./requests";

export interface SttCapabilities {
  /** The longest audio one request may carry, seconds (the request packer never exceeds it). */
  maxRequestSeconds: number;
  /** The largest upload the endpoint accepts, bytes. */
  maxUploadBytes: number;
  /** Whether responses carry word timestamps, which naming speakers from captions depends on. */
  wordTimestamps: boolean;
}

/** Per request: the call's language, an optional prompt, and the test and pipeline hooks of the client. */
export type SttTranscribeOptions = Omit<TranscribeOptions, "endpoint" | "model">;

export interface SttProvider {
  /** The config's `stt_provider` value. */
  readonly name: string;
  readonly model: string;
  readonly endpoint: string;
  readonly capabilities: SttCapabilities;
  /** 16 kHz mono Int16 PCM in; segments and words with times relative to the audio out. Throws SttError. */
  transcribe(pcm: Int16Array, opts?: SttTranscribeOptions): Promise<SttResponse>;
}

/** Which endpoint and model: the config's `stt_provider`, `stt_model` and `stt_base_url` (null: the provider's own). */
export interface SttSettings {
  provider: string;
  model: string;
  baseUrl: string | null;
}

export const STT_PROVIDERS = ["deepinfra", "openai"] as const;
export const DEEPINFRA_BASE_URL = ENDPOINT.replace(/\/audio\/transcriptions$/u, "");
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** DeepInfra's Whisper as every call before providers were configurable was transcribed. */
export const DEFAULT_STT: SttSettings = { provider: "deepinfra", model: MODEL, baseUrl: null };

// DeepInfra documents no upload limit; this is OpenAI's audio limit, which every request here stays below (600 s of
// 16 kHz mono WAV, the fallback when FLAC encoding fails, is 19.2 MB).
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** The transcription URL: `stt_base_url` (an API base such as `.../v1`, or the full URL) or the provider's own. */
export function sttEndpoint(s: SttSettings): string {
  const base = (s.baseUrl ?? (s.provider === "openai" ? OPENAI_BASE_URL : DEEPINFRA_BASE_URL)).replace(/\/+$/u, "");
  return base.endsWith("/audio/transcriptions") ? base : `${base}/audio/transcriptions`;
}

/** What a cached response depends on besides the audio and the language: provider, model and endpoint. */
export function sttIdentity(s: SttSettings): string {
  return `${s.provider}|${s.model}|${sttEndpoint(s)}`;
}

/** The identity whose cache entries were written before the identity was part of the key (see cache.ts). */
export const LEGACY_STT_IDENTITY = sttIdentity(DEFAULT_STT);

/**
 * The settings and the key as one comparable value (the key only as a hash): whether an answer the provider gave was
 * about the key configured now (stt/monitor.ts, a finish that ran while the key changed).
 */
export function sttFingerprint(s: SttSettings, apiKey: string | null): string {
  return `${sttIdentity(s)}|${createHash("sha256").update(apiKey ?? "").digest("hex")}`;
}

/**
 * The provider for the settings. The key is read on every request (a function), so a provider held by a long-lived
 * part of the daemon (the key probe) always uses the key configured now. An unknown provider name throws.
 */
export function createSttProvider(s: SttSettings, apiKey: string | (() => string)): SttProvider {
  if (!(STT_PROVIDERS as readonly string[]).includes(s.provider)) throw new Error(`stt_provider ${s.provider} is not supported; use ${STT_PROVIDERS.join(" or ")}`);
  const key = typeof apiKey === "function" ? apiKey : () => apiKey;
  const endpoint = sttEndpoint(s);
  return {
    name: s.provider,
    model: s.model,
    endpoint,
    capabilities: { maxRequestSeconds: REQ.hardMaxS, maxUploadBytes: MAX_UPLOAD_BYTES, wordTimestamps: true },
    transcribe: (pcm, opts) => transcribe(key(), pcm, { ...opts, endpoint, model: s.model }),
  };
}

/** DeepInfra with its default endpoint and model. */
export function deepInfraProvider(o: { apiKey: string }): SttProvider {
  return createSttProvider(DEFAULT_STT, o.apiKey);
}
