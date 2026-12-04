// The AI provider's circuit breaker, kept in `state/llm-status.json` so the daemon, a restart and the CLI agree
// (docs/design-v2.md §7, review providers-ai findings 1, 2, 10):
//
//   auth               paused; a tiny probe every 30 min (or POST /v2/ai/resume) finds out when the login works again
//   quota              paused until the parsed reset time, else 1 h
//   plan_unsupported   paused 6 h (a settings or login change resets it sooner)
//   rate_limited, overloaded, unknown      transient: 5 min, 15 min, 1 h, 3 h (Retry-After when longer)
//   cli_error, schema_rejected, model_unavailable, not_installed   error, 6 h
//
// The fingerprint (provider, its settings, CLI version) and the account reset the breaker and the evidence when they
// change: a per-call failure counts against the call only after this provider and configuration succeeded at least
// once, otherwise a CLI update that breaks every call would burn every call's attempts. Only a successful check is
// observed: a failed one (a locked keychain, a `--version` that timed out) knows neither the version nor the account,
// and must not wipe a quota pause or the evidence.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AiStatus } from "../../extension/src/shared";
import { scopeOf, TRANSIENT_KINDS, type SummaryFailure, type SummaryFailureKind } from "./schema";

export interface AiBreakerState {
  version: 1;
  fingerprint: string | null;
  provider: string | null;
  identity: string | null;
  kind: SummaryFailureKind | null;
  message: string | null;
  /** Epoch ms before which no model call is made. */
  retryAt: number | null;
  /** Transient escalation step. */
  level: number;
  /** Epoch ms of the last success with this fingerprint: the evidence rule. */
  lastSuccessAt: number | null;
  /** Epoch ms of model runs in the last hour (ai_max_summaries_per_hour). */
  runs: number[];
  /** The last check without a model call failed (logged out, not installed, too old): re-checked every pass. */
  check: { kind: SummaryFailureKind; message: string } | null;
  /** AI notes are off, and why (llm_provider none, nothing logged in). */
  off: string | null;
}

export const FRESH_AI_STATE: AiBreakerState = {
  version: 1, fingerprint: null, provider: null, identity: null, kind: null, message: null, retryAt: null, level: 0,
  lastSuccessAt: null, runs: [], check: null, off: null,
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const AUTH_PROBE_MS = 30 * MINUTE;
export const QUOTA_DEFAULT_MS = HOUR;
export const CONFIG_ERROR_MS = 6 * HOUR;
export const TRANSIENT_BACKOFF_MS = [5 * MINUTE, 15 * MINUTE, HOUR, 3 * HOUR] as const;
/** A reset time further out than this is not believed. */
const MAX_RESET_MS = 8 * 24 * HOUR;

export function llmStatusFile(stateDir: string): string {
  return join(stateDir, "llm-status.json");
}

export function loadAiBreaker(file: string): AiBreakerState {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<AiBreakerState>;
    if (value.version !== 1) return { ...FRESH_AI_STATE, runs: [] };
    return { ...FRESH_AI_STATE, ...value, runs: Array.isArray(value.runs) ? value.runs.filter((n) => typeof n === "number") : [] };
  } catch {
    return { ...FRESH_AI_STATE, runs: [] };
  }
}

export function saveAiBreaker(file: string, state: AiBreakerState): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

/** The fingerprint of a successful check: the provider's settings and the CLI version (the account is compared apart). */
export function checkFingerprint(configKey: string, version: string | null | undefined): string {
  return [configKey, version ?? ""].join("|");
}

/**
 * A successful check: a changed provider, configuration or CLI version, or another account (when both are known),
 * starts over (the run counter stays: it is about quota). Never call it with a failed check.
 */
export function observe(state: AiBreakerState, fingerprint: string, provider: string, identity: string | null): AiBreakerState {
  const accountChanged = identity !== null && state.identity !== null && identity !== state.identity;
  const base = state.fingerprint === fingerprint && !accountChanged ? state : { ...FRESH_AI_STATE, runs: state.runs, fingerprint };
  return { ...base, provider, identity: identity ?? base.identity, off: null };
}

export type Gate = "run" | "blocked" | "probe";

/** run: summaries may go; blocked: wait for retryAt; probe: an auth pause is due for its tiny probe. */
export function gate(state: AiBreakerState, now: number): Gate {
  if (state.retryAt === null) return "run";
  if (now < state.retryAt) return "blocked";
  return state.kind === "auth" ? "probe" : "run";
}

export function hasEvidence(state: AiBreakerState): boolean {
  return state.lastSuccessAt !== null;
}

export function success(state: AiBreakerState, now: number): AiBreakerState {
  return { ...state, kind: null, message: null, retryAt: null, level: 0, lastSuccessAt: now, check: null };
}

export function resume(state: AiBreakerState): AiBreakerState {
  return { ...state, kind: null, message: null, retryAt: null, level: 0, check: null };
}

function label(provider: string | null): string {
  return provider === "codex" ? "Codex" : provider === "openai" ? "The LLM API" : "Claude";
}

/** The status message with the fix, for a failure of a real call. */
export function failureMessage(provider: string | null, f: SummaryFailure): string {
  const who = label(provider);
  switch (f.kind) {
    case "auth":
      if (/not logged in: run/i.test(f.message)) return f.message;
      return provider === "codex" ? "Codex login expired: run `codex login` in a terminal"
        : provider === "openai" ? "The LLM API refused the key: fix llm_api_key"
        : "Claude login expired: run `claude` in a terminal and log in";
    case "quota":
      return `${who} usage limit reached: notes resume automatically when it resets`;
    case "plan_unsupported":
      return `${who}: the plan does not cover this (${f.message.slice(0, 160)}); change the model or the plan`;
    case "rate_limited":
    case "overloaded":
    case "unknown":
      return `${who} is temporarily unavailable (${f.message.slice(0, 160)}); retrying automatically`;
    case "output_invalid":
    case "structured_output_exhausted":
    case "timeout":
    case "prompt_too_long":
      return `${who} could not write notes (${f.message.slice(0, 160)}); retrying automatically`;
    default:
      return f.message.slice(0, 300);
  }
}

/** The state after a provider-level failure (or a call-level one nobody could blame on the call yet). */
export function failure(state: AiBreakerState, f: SummaryFailure, now: number): AiBreakerState {
  const message = failureMessage(state.provider, f);
  const retryHint = f.retryAt !== undefined && f.retryAt > now && f.retryAt - now < MAX_RESET_MS ? f.retryAt : null;
  switch (f.kind) {
    case "auth":
      return { ...state, kind: "auth", message, retryAt: now + AUTH_PROBE_MS };
    case "quota":
      return { ...state, kind: "quota", message, retryAt: retryHint ?? now + QUOTA_DEFAULT_MS };
    case "plan_unsupported":
    case "cli_error":
    case "schema_rejected":
    case "model_unavailable":
    case "not_installed":
      return { ...state, kind: f.kind, message, retryAt: now + CONFIG_ERROR_MS };
    default: {
      const kind = f.kind;
      const backoff = TRANSIENT_BACKOFF_MS[Math.min(state.level, TRANSIENT_BACKOFF_MS.length - 1)]!;
      const wait = Math.max(backoff, retryHint === null ? 0 : retryHint - now);
      return { ...state, kind, message, retryAt: now + wait, level: state.level + 1 };
    }
  }
}

export function noteRun(state: AiBreakerState, now: number): AiBreakerState {
  return { ...state, runs: [...state.runs.filter((t) => now - t < HOUR), now] };
}

export function runsInLastHour(state: AiBreakerState, now: number): number {
  return state.runs.filter((t) => now - t < HOUR).length;
}

/** The `ai` part of /v2/status. */
export function aiStatus(state: AiBreakerState, now: number, extra: { backlog?: number } = {}): AiStatus {
  const provider = state.provider ?? "none";
  const base = { provider, ...(state.identity ? { identity: state.identity } : {}) };
  if (state.off !== null) return { ...base, state: "off", message: state.off };
  if (state.check !== null) {
    const paused = state.check.kind === "auth" || state.check.kind === "quota" || state.check.kind === "plan_unsupported";
    return { ...base, state: paused ? "paused" : "error", message: state.check.message };
  }
  if (state.kind !== null && state.retryAt !== null) {
    // Call-level kinds get here when several calls in a row failed alike: backed off like a transient failure.
    const transient = (TRANSIENT_KINDS as readonly string[]).includes(state.kind) || scopeOf(state.kind) === "call";
    const paused = state.kind === "auth" || state.kind === "quota" || state.kind === "plan_unsupported";
    const shown = paused ? "paused" : transient && state.level < 3 ? "ok" : "error";
    return { ...base, state: shown, ...(state.message ? { message: state.message } : {}), retryAt: Math.max(now, state.retryAt) };
  }
  const backlog = extra.backlog ?? 0;
  return backlog > 0
    ? { ...base, state: "ok", message: `${backlog} older call(s) have no notes: run \`meet-assistant summarize --backlog\`` }
    : { ...base, state: "ok" };
}
