// Classifies an AI provider's failure into a SummaryFailureKind (src/summarize/schema.ts). Structured fields come first
// (claude's api_error_status and subtype, codex's error code and status, an HTTP status); the regexes run only on
// error text (an error envelope's message, stderr, a failed turn's message), never on model output, because a meeting
// that talked about a "usage limit" or a "503" must not pause the provider for hours.
//
// The patterns come from the strings found in claude 2.1.280 and codex 0.154.0 and from the production log
// (docs/design-v2.md §7, scratchpad ai-cli-probe §4.4 and review providers-ai finding 1).

import { scopeOf, type SummaryFailure, type SummaryFailureKind } from "../summarize/schema";

export interface Classified {
  kind: SummaryFailureKind;
  /** Epoch ms of a reset or Retry-After the error text or headers carried. */
  retryAt?: number;
}

const AUTH_BUSY = /another claude code process is refreshing|try again in a minute/i;
const AUTH = /not logged in|please run \/login|run `?codex login`?|missing bearer|chatgpt account id not available|failed to authenticate|oauth (session|token) (expired|revoked)|token revoked|login expired|could not be refreshed|token refresh not possible|re-?authori[sz]ation required|sign in again|refresh_token_failed|invalid (api key|auth token|x-api-key)|authentication_error|\b401\b|\b403\b|unauthori[sz]ed|forbidden|request not allowed|unlock-keychain/i;
const PLAN_UNSUPPORTED = /usage_not_included|upgrade to (plus|pro)|requires usage credits|to use codex with your chatgpt plan|credit balance is too low|not included in your plan|insufficient_quota/i;
const QUOTA = /usage limit|usage_limit_reached|hit your .{0,40}limit|(?<!rate[ _])limit reached|weekly limit|session limit|(opus|sonnet|fable|haiku) limit|out of extra usage|spend (cap|limit)|credits? (depleted|exhausted)|credits_depleted|quota[ _]exceeded|quota_exceeded/i;
/** A limit that resets, whatever else the text suggests ("... Upgrade to Pro ... or try again at <date>"). */
const QUOTA_FIRST = /usage limit|usage_limit_reached|hit your .{0,40}limit/i;
const RATE = /rate[ _]limit|too many requests|\b429\b/i;
const PROMPT_TOO_LONG = /prompt is too long|context window exceeded|context_length_exceeded|maximum context length|input is too long|request too large/i;
const MODEL = /model is not supported|issue with the selected model|unrecognized_model|model_not_found|does not exist or you do not have access|unknown model|invalid model/i;
const SCHEMA = /invalid_json_schema|invalid schema for response_format|json-schema is not (a )?valid/i;
const STRUCTURED = /error_max_structured_output_retries|max(imum)? structured output retries/i;
const CLI = /unknown option|unexpected argument|unknown feature flag|unknown variant|not inside a trusted directory|no prompt provided|system prompt file not found|invalid value for/i;
const TRANSIENT = /overloaded|\b529\b|at capacity|high demand|stream disconnected|exceeded retry limit|retries_exhausted|retry_exhausted|\b50[0-4]\b|econnreset|econnrefused|etimedout|enotfound|eai_again|fetch failed|socket hang up|mid-response|connection (lost|closed|reset|refused)|went to sleep|network error|timed out|internal server error|service unavailable|bad gateway/i;

/** The kind named by an error text, or null when no rule matches (the caller decides: usually `unknown`). */
export function classifyErrorText(text: string, now: Date = new Date(), timeZone?: string): Classified | null {
  if (!text.trim()) return null;
  if (AUTH_BUSY.test(text) && /refresh/i.test(text)) return { kind: "overloaded", retryAt: now.getTime() + 60_000 };
  const retryAt = parseRetryAt(text, now, timeZone);
  if (AUTH.test(text) && !QUOTA.test(text)) return { kind: "auth" };
  // "You've hit your usage limit. Upgrade to Plus ... or try again at 3:45 PM" resets (even when the time did not
  // parse); "upgrade to Plus" alone does not.
  if (QUOTA.test(text) && (retryAt !== undefined || QUOTA_FIRST.test(text))) return retryAt === undefined ? { kind: "quota" } : { kind: "quota", retryAt };
  if (PLAN_UNSUPPORTED.test(text)) return { kind: "plan_unsupported" };
  if (QUOTA.test(text)) return retryAt === undefined ? { kind: "quota" } : { kind: "quota", retryAt };
  if (AUTH.test(text)) return { kind: "auth" };
  if (PROMPT_TOO_LONG.test(text)) return { kind: "prompt_too_long" };
  if (RATE.test(text)) return retryAt === undefined ? { kind: "rate_limited" } : { kind: "rate_limited", retryAt };
  if (MODEL.test(text)) return { kind: "model_unavailable" };
  if (SCHEMA.test(text)) return { kind: "schema_rejected" };
  if (STRUCTURED.test(text)) return { kind: "structured_output_exhausted" };
  if (CLI.test(text)) return { kind: "cli_error" };
  if (TRANSIENT.test(text)) return retryAt === undefined ? { kind: "overloaded" } : { kind: "overloaded", retryAt };
  return null;
}

/** The kind an HTTP (or claude api_error_status) status means, or null when the status alone does not say. */
export function classifyStatus(status: number): SummaryFailureKind | null {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 404) return "model_unavailable";
  if (status === 408) return "overloaded";
  if (status === 413) return "prompt_too_long";
  if (status === 429) return "rate_limited";
  if (status === 529 || status >= 500) return "overloaded";
  return null;
}

/** The kind codex's (and OpenAI's) structured error code means. */
export function classifyErrorCode(code: string): SummaryFailureKind | null {
  const c = code.toLowerCase();
  if (/usage_limit_reached|quota_exceeded|credits_depleted|usage_limit/.test(c)) return "quota";
  if (/usage_not_included|insufficient_quota/.test(c)) return "plan_unsupported";
  if (/rate_limit/.test(c)) return "rate_limited";
  if (/context_length_exceeded|context_window/.test(c)) return "prompt_too_long";
  if (/invalid_json_schema/.test(c)) return "schema_rejected";
  if (/model_not_found|unsupported_model/.test(c)) return "model_unavailable";
  if (/invalid_api_key|unauthorized|authentication|refresh_token/.test(c)) return "auth";
  if (/server_error|overloaded|unavailable/.test(c)) return "overloaded";
  return null;
}

export interface FailureEvidence {
  /** HTTP status or claude's api_error_status. */
  status?: number | null;
  /** claude's result subtype. */
  subtype?: string | null;
  /** codex/OpenAI error code or type. */
  code?: string | null;
  /** Error text only (never model output). */
  text: string;
  /** A Retry-After header, in seconds or as an HTTP date. */
  retryAfter?: string | null;
}

/** Structured fields first, then the error text; an unmatched failure is `unknown` (transient, provider-level). */
export function classifyFailure(evidence: FailureEvidence, now: Date = new Date(), timeZone?: string): Classified {
  const retryAfter = parseRetryAfterHeader(evidence.retryAfter ?? null, now);
  const withRetry = (c: Classified): Classified => (retryAfter !== undefined && c.retryAt === undefined ? { ...c, retryAt: retryAfter } : c);
  const fromText = classifyErrorText(evidence.text, now, timeZone);
  if (evidence.subtype === "error_max_structured_output_retries") return { kind: "structured_output_exhausted" };
  if (evidence.subtype === "error_max_turns") return { kind: "output_invalid" };
  if (evidence.code) {
    const kind = classifyErrorCode(evidence.code);
    if (kind === "quota" && fromText?.kind === "quota") return withRetry(fromText);
    if (kind !== null) return withRetry({ kind });
  }
  if (typeof evidence.status === "number" && evidence.status > 0) {
    const kind = classifyStatus(evidence.status);
    // 429 and 403 are ambiguous: a usage limit or a plan refusal also answers 429, a revoked token 403.
    if ((kind === "rate_limited" || kind === "auth" || kind === "quota") && fromText !== null
      && ["quota", "plan_unsupported", "rate_limited", "auth"].includes(fromText.kind)) return withRetry(fromText);
    if (kind === "model_unavailable" && fromText !== null && fromText.kind !== "model_unavailable" && fromText.kind !== "overloaded") return withRetry(fromText);
    if (kind !== null) return withRetry({ kind });
    if (evidence.status === 400 && fromText !== null) return withRetry(fromText);
  }
  if (evidence.subtype === "error_retries_exhausted") return withRetry({ kind: "overloaded" });
  if (fromText !== null) return withRetry(fromText);
  return withRetry({ kind: "unknown" });
}

/** A SummaryFailure from a classification. */
export function failureOf(message: string, c: Classified): SummaryFailure {
  const text = message.trim().slice(0, 500) || c.kind;
  return c.retryAt === undefined
    ? { ok: false, message: text, kind: c.kind, scope: scopeOf(c.kind) }
    : { ok: false, message: text, kind: c.kind, scope: scopeOf(c.kind), retryAt: c.retryAt };
}

// ---- reset times ----------------------------------------------------------------------------------------------------

/** Retry-After as seconds or an HTTP date, as epoch ms. */
export function parseRetryAfterHeader(value: string | null, now: Date): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return now.getTime() + seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) && date > now.getTime() ? date : undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const UNIT = String.raw`(?:milliseconds?|ms|minutes?|mins?|m|seconds?|secs?|s|hours?|hrs?|h|days?|d)`;
const DURATION = new RegExp(String.raw`\b(?:try again|retry|resets?)(?: after)? in\s*((?:\d+(?:\.\d+)?\s*${UNIT}\b[\s,]*(?:and\s+)?)+)`, "i");
const DURATION_PART = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(${UNIT})\b`, "gi");

function unitMs(unit: string): number {
  const u = unit.toLowerCase();
  if (u === "ms" || u.startsWith("milli")) return 1;
  if (u.startsWith("d")) return 86_400_000;
  if (u.startsWith("h")) return 3_600_000;
  if (u.startsWith("m")) return 60_000;
  return 1000;
}

/**
 * When a limit resets, from the error text: "try again in 20s", "try again in 5 minutes", "try again in 2 days 3
 * hours", "resets 3:30pm (Europe/Moscow)", "resets Oct 1, 3pm (Europe/Moscow)", "Try again at 3:45 PM", "try again at
 * Sep 27th, 2026 3:05 PM". A wall-clock time without a zone is in `timeZone` (the machine's by default); without a
 * year, the next such moment after `now` is returned.
 */
export function parseRetryAt(text: string, now: Date, timeZone?: string): number | undefined {
  const inMatch = DURATION.exec(text);
  if (inMatch) {
    let ms = 0;
    for (const part of inMatch[1]!.matchAll(DURATION_PART)) ms += Number(part[1]) * unitMs(part[2]!);
    if (ms > 0) return now.getTime() + ms;
  }
  const atMatch = /\b(?:resets?|try again)(?:\s+at|\s+on)?\s+(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i.exec(text);
  if (!atMatch) return undefined;
  const [, monthName, dayText, yearText, hourText, minuteText, ampm, zoneText] = atMatch;
  let hour = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (!ampm && !minuteText) return undefined; // a bare number is not a time ("try again 2 times")
  if (ampm) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return undefined;
  const zone = validZone(zoneText) ?? validZone(timeZone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = wallDate(now, zone);
  let month = today.month;
  let day = today.day;
  let year = today.year;
  if (monthName && dayText) {
    const index = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    if (index === -1) return undefined;
    month = index + 1;
    day = Number(dayText);
    if (day < 1 || day > 31) return undefined;
  }
  if (yearText) {
    // A full date: it is what it says, and one in the past says nothing about the next reset.
    const at = zonedTimeToEpoch(Number(yearText), month, day, hour, minute, zone);
    return at > now.getTime() ? at : undefined;
  }
  let at = zonedTimeToEpoch(year, month, day, hour, minute, zone);
  if (at <= now.getTime()) {
    if (monthName) {
      year += 1;
      at = zonedTimeToEpoch(year, month, day, hour, minute, zone);
    } else {
      at = zonedTimeToEpoch(year, month, day + 1, hour, minute, zone);
    }
  }
  return at;
}

function validZone(zone: string | undefined): string | undefined {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

function wallParts(epochMs: number, zone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

function wallDate(now: Date, zone: string): { year: number; month: number; day: number } {
  const p = wallParts(now.getTime(), zone);
  return { year: p.year, month: p.month, day: p.day };
}

/** The epoch ms at which the wall clock in `zone` shows the given time (day overflow rolls over, as Date.UTC does). */
export function zonedTimeToEpoch(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = wallParts(guess, zone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const delta = target - shown;
    if (delta === 0) break;
    guess += delta;
  }
  return guess;
}
