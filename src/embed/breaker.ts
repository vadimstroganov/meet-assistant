// The indexer's circuit breaker, kept in `state/embed-status.json` (docs/design-v2.md §7 "Indexer"): a rejected key
// stops indexing until the key (or endpoint, model, dimension) changes; a busy or unreachable service (429, 5xx,
// network) backs off 5 min, 15 min, 30 min, then hourly, or longer when Retry-After says so; an identity that fails its
// probe, gets refused before it indexed anything, or differs from the index's while its rebuild is not allowed backs off
// the same way, with a message that names the settings to check. Without it a bad key logs an error every 5 minutes
// forever and a rate limit re-spends tokens on every pass. `meet-assistant retry` resumes it (resumeEmbedBreaker).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SearchStatus } from "../../extension/src/shared";
import type { IndexReport, IndexStop } from "../indexer";

export type { SearchStatus };

export interface EmbedBreakerState {
  version: 1;
  /** embedKeyFingerprint of the configuration the state is about. */
  fingerprint: string | null;
  state: "ok" | "key_rejected" | "backoff";
  /** The stop that set the state (null when ok). */
  kind: IndexStop["kind"] | null;
  retryAt: number | null;
  level: number;
  message: string | null;
}

export const EMBED_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;

export const FRESH_EMBED_STATE: EmbedBreakerState = { version: 1, fingerprint: null, state: "ok", kind: null, retryAt: null, level: 0, message: null };

export function embedStatusFile(stateDir: string): string {
  return join(stateDir, "embed-status.json");
}

export function loadEmbedBreaker(file: string): EmbedBreakerState {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<EmbedBreakerState>;
    if (value.version !== 1) return { ...FRESH_EMBED_STATE };
    return { ...FRESH_EMBED_STATE, ...value };
  } catch {
    return { ...FRESH_EMBED_STATE };
  }
}

export function saveEmbedBreaker(file: string, state: EmbedBreakerState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

/** The state for this configuration: a changed key/endpoint/model/dimension starts from a clean state. */
export function embedStateFor(state: EmbedBreakerState, fingerprint: string): EmbedBreakerState {
  return state.fingerprint === fingerprint ? state : { ...FRESH_EMBED_STATE, fingerprint };
}

/** Whether indexing may run now for this configuration; a changed key/endpoint starts from a clean state. */
export function embedGate(state: EmbedBreakerState, fingerprint: string, now: number): { state: EmbedBreakerState; blocked: boolean } {
  const current = embedStateFor(state, fingerprint);
  if (current.state === "key_rejected") return { state: current, blocked: true };
  if (current.state === "backoff" && current.retryAt !== null && now < current.retryAt) return { state: current, blocked: true };
  return { state: current, blocked: false };
}

/** Stops about the configuration (the user must change a setting): shown as an error at once. */
function isConfiguration(kind: IndexStop["kind"] | null): boolean {
  return kind === "probe_failed" || kind === "bad_request" || kind === "identity_changed";
}

/** The settings to look at, for a stop that is about the configuration. */
function hint(stop: IndexStop): string {
  if (stop.kind === "probe_failed" || stop.kind === "bad_request") return " (check embed_model, embed_dim and embed_max_batch)";
  return "";
}

/**
 * POST /v2/ai/resume (`meet-assistant retry`): a backoff ends now, and a rejected key gets one more try (a region or
 * billing refusal the user fixed without changing the key string); a key that is still refused blocks again at the
 * cost of one request.
 */
export function resumeEmbedBreaker(state: EmbedBreakerState): EmbedBreakerState {
  if (state.state === "ok") return state;
  return { ...state, state: "ok", kind: null, retryAt: null, level: 0, message: null };
}

/** The state after an index run. A cancelled run (the daemon stopping) says nothing about the embedder. */
export function applyIndexReport(state: EmbedBreakerState, report: IndexReport, now: number): EmbedBreakerState {
  const stop = report.stopped;
  if (stop === undefined) {
    return report.interrupted ? state : { ...state, state: "ok", kind: null, retryAt: null, level: 0, message: null };
  }
  if (stop.kind === "key_rejected") {
    return {
      ...state, state: "key_rejected", kind: stop.kind, retryAt: null,
      message: `the embedding key was rejected: ${stop.message.slice(0, 200)}; fix the key to resume indexing`,
    };
  }
  const wait = Math.max(EMBED_BACKOFF_MS[Math.min(state.level, EMBED_BACKOFF_MS.length - 1)]!, stop.retryAfterMs ?? 0);
  return {
    ...state,
    state: "backoff",
    kind: stop.kind,
    level: state.level + 1,
    retryAt: now + wait,
    message: `indexing paused until ${new Date(now + wait).toISOString()}: ${stop.message.slice(0, 300)}${hint(stop)}`,
  };
}

/**
 * The `search` part of /v2/status (ServiceStatusExtras.search): whether the semantic index is being built. `off`: no
 * embedder (keyword-only search, on purpose); `error`: the user must fix something (the key, the model); `ok` with a
 * message and retryAt: a busy service being waited out.
 */
export function searchStatus(
  state: EmbedBreakerState, current: { provider: string; fingerprint: string; off: string | null }, now: number,
): SearchStatus {
  const provider = current.provider;
  if (current.off !== null) return { provider, state: "off", message: current.off };
  const s = embedStateFor(state, current.fingerprint);
  if (s.state === "key_rejected") return { provider, state: "error", ...(s.message ? { message: s.message } : {}) };
  if (s.state === "backoff" && s.retryAt !== null) {
    const shown = isConfiguration(s.kind) || s.level >= 3 ? "error" : "ok";
    return { provider, state: shown, ...(s.message ? { message: s.message } : {}), retryAt: Math.max(now, s.retryAt) };
  }
  return { provider, state: "ok" };
}
