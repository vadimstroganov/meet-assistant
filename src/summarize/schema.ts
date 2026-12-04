// The summary contract shared by every AI provider (claude -p, codex exec, an OpenAI-compatible API), the orchestrator
// (src/summarize/index.ts) and the AI worker: what a summary is, what a request carries, and how a failure is described
// so that the worker can tell "this call is the problem" from "the provider is the problem" (docs/design-v2.md §7).

export interface ActionItem {
  owner: string;
  task: string;
  due: string | null;
}

export interface SummaryFields {
  overview: string;
  short_summary: string;
  action_items: ActionItem[];
  decisions: string[];
  open_questions: string[];
  keywords: string[];
}

/**
 * Why a summary failed (docs/design-v2.md §7). The first four are about this call (its transcript, its output) and
 * back off per call; the rest are about the provider (account, quota, the CLI itself) and pause it for every call.
 * `unknown` is a provider-level failure nobody classified yet, handled like a transient one.
 */
export const CALL_FAILURE_KINDS = ["output_invalid", "structured_output_exhausted", "prompt_too_long", "timeout"] as const;
export const PROVIDER_FAILURE_KINDS = [
  "auth", "quota", "plan_unsupported", "rate_limited", "overloaded", "cli_error", "schema_rejected", "model_unavailable",
  "not_installed", "unknown",
] as const;
export type SummaryFailureKind = (typeof CALL_FAILURE_KINDS)[number] | (typeof PROVIDER_FAILURE_KINDS)[number];

/** Whether a failure concerns one call (retry it later) or the provider (pause every call). */
export type SummaryFailureScope = "call" | "provider";

/** Provider-level kinds that fix themselves with time (the breaker backs off 5 min, 15 min, 1 h, 3 h). */
export const TRANSIENT_KINDS: readonly SummaryFailureKind[] = ["rate_limited", "overloaded", "unknown"];

export function scopeOf(kind: SummaryFailureKind): SummaryFailureScope {
  return (CALL_FAILURE_KINDS as readonly string[]).includes(kind) ? "call" : "provider";
}

export function isFailureKind(value: unknown): value is SummaryFailureKind {
  return typeof value === "string"
    && ((CALL_FAILURE_KINDS as readonly string[]).includes(value) || (PROVIDER_FAILURE_KINDS as readonly string[]).includes(value));
}

/** What one run cost: stored as JSON in calls.summary_usage. Fields a provider does not report are left out. */
export interface SummaryUsage {
  provider?: string;
  model?: string | null;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  /** Reasoning/thinking tokens (part of the output). */
  thinkingTokens?: number;
  durationMs?: number;
  /** A notional list price the CLI reports (a subscription is not billed by it). */
  costUsd?: number;
  /** Set when the summary was stored despite a failed semantic check (e.g. `language`). */
  warning?: string;
}

export type SummaryResult =
  | { ok: true; summary: SummaryFields; model: string | null; usage?: SummaryUsage }
  | {
    ok: false;
    /** What happened, for the log, `summary_error` and the status message. */
    message: string;
    kind: SummaryFailureKind;
    scope: SummaryFailureScope;
    /** Epoch ms before which retrying is pointless (a quota reset, Retry-After), when the provider says so. */
    retryAt?: number;
  };

export type SummaryFailure = Extract<SummaryResult, { ok: false }>;

/** A failure result; the scope follows from the kind unless given. */
export function summaryFailure(message: string, kind: SummaryFailureKind = "unknown", scope: SummaryFailureScope = scopeOf(kind), retryAt?: number): SummaryFailure {
  return retryAt === undefined ? { ok: false, message, kind, scope } : { ok: false, message, kind, scope, retryAt };
}

/** One summary request: the full prompt (stdin of a CLI, the user message of an HTTP API) and how to run it. */
export interface SummaryRequest {
  prompt: string;
  /** Characters of transcript in the prompt: the adaptive timeout grows with it. */
  transcriptChars: number;
  /** Overrides the configured effort (a call that timed out twice is retried once at `low`). */
  effort?: string;
  /** The call it is for, recorded next to a running CLI child so a restarted daemon can reap it. */
  callId?: string | null;
  /** Reserves an hourly slot immediately before each model invocation. May stop an invocation by throwing. */
  beforeAttempt?: () => void;
}

export interface Summarizer {
  /** Calls beforeAttempt itself for each model invocation, including a fallback. */
  readonly managesAttempts?: true;
  run(req: SummaryRequest): Promise<SummaryResult>;
}

/** What a provider found without a model call: installed, new enough, logged in, and as whom. */
export type ProviderCheck =
  | { ok: true; identity: string | null; version: string | null }
  | { ok: false; failure: SummaryFailure; identity?: string | null; version?: string | null };

/** A summarizer the AI worker can supervise: check it cheaply, probe it with a tiny call, name it in the status. */
export interface AiProvider extends Summarizer {
  readonly name: "claude" | "codex" | "openai";
  /** Everything that determines how it runs (path, model, effort, config dirs), for the breaker's reset rule. */
  readonly configKey: string;
  /** Installation, features and login, without a model call (claude auth status / codex login status). */
  check(): Promise<ProviderCheck>;
  /** One tiny real call: whether a paused provider works again. */
  probe(beforeAttempt?: () => void): Promise<{ ok: true } | SummaryFailure>;
}

/** The adaptive timeout of one run: 180 s plus 4 s per 1000 transcript characters, at most 30 min. */
export function adaptiveTimeoutMs(transcriptChars: number, override: number | null = null): number {
  if (override !== null && override > 0) return override;
  return Math.min(30 * 60_000, 180_000 + Math.ceil(Math.max(0, transcriptChars) / 1000) * 4_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The schema check every provider runs on its output: the shape of SUMMARY_SCHEMA, nothing more, nothing less. */
export function decodeSummary(value: unknown): SummaryFields | null {
  if (!isRecord(value)) return null;
  if (typeof value.overview !== "string" || typeof value.short_summary !== "string") return null;
  if (!Array.isArray(value.action_items) || !value.action_items.every((item) =>
    isRecord(item)
    && typeof item.owner === "string"
    && typeof item.task === "string"
    && (typeof item.due === "string" || item.due === null)
  )) return null;
  if (!isStringArray(value.decisions) || !isStringArray(value.open_questions) || !isStringArray(value.keywords)) return null;
  return {
    overview: value.overview,
    short_summary: value.short_summary,
    action_items: (value.action_items as ActionItem[]).map((item) => ({ owner: item.owner, task: item.task, due: item.due })),
    decisions: value.decisions,
    open_questions: value.open_questions,
    keywords: value.keywords,
  };
}

/**
 * The JSON Schema every provider is constrained to (`claude --json-schema`, `codex --output-schema`, response_format).
 * Written in OpenAI's strict form (every property required, additionalProperties false, nullability as a type union)
 * because codex and the OpenAI API refuse anything else; claude accepts it as it is.
 */
export const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    overview: { type: "string" },
    short_summary: { type: "string" },
    action_items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          owner: { type: "string" },
          task: { type: "string" },
          due: { type: ["string", "null"] },
        },
        required: ["owner", "task", "due"],
        additionalProperties: false,
      },
    },
    decisions: { type: "array", items: { type: "string" } },
    open_questions: { type: "array", items: { type: "string" } },
    keywords: { type: "array", items: { type: "string" } },
  },
  required: ["overview", "short_summary", "action_items", "decisions", "open_questions", "keywords"],
  additionalProperties: false,
} as const;

/** The tiny probe's schema: one boolean. */
export const PROBE_SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
} as const;

export const PROBE_PROMPT = 'This is a connectivity check. Return the JSON object {"ok": true}.';
