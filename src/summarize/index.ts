// Writes AI notes for calls: the one code path behind `meet-assistant summarize` and the daemon's AI worker
// (docs/design-v2.md §7). Per call: a transcript of a few words gets a local stub (no model call); otherwise the
// prompt goes to the provider, the result passes the semantic checks (one retry when it came back in the wrong
// language), and it is saved only if the call still has the transcript the notes were made from. Failures are
// charged to the call only when they are about the call, and only against that transcript; a provider-level failure
// stops the run and is left to the caller's breaker. A call hidden meanwhile (unless asked for by id) is checked
// again before every model run and at the save: it costs nothing more and gets no notes.

import type { Database } from "bun:sqlite";
import {
  getCall, getPendingCalls, getSpeakerNames, getTranscript, groupIntoTurns, recordSummaryFailure, resetSummaryAttempts,
  saveSummary, type SummaryFailureRecord, type Turn,
} from "../core/queries";
import { oneLine, speakerLabel } from "../core/chat";
import { buildSummaryInput, type CallMeta } from "./input";
import { summaryFailure, type SummaryFailure, type SummaryFailureKind, type SummaryFailureScope, type SummaryFields, type SummaryUsage, type Summarizer } from "./schema";
import { validateSummary } from "./validate";

export interface SummarizeOpts {
  callId?: string;
  force?: boolean;
  limit?: number;
  /** Only calls from this ISO time on (the worker's 7-day window); null or absent: every pending call. */
  since?: string | null;
}

export interface SummarizeDeps {
  summarizer: Summarizer;
  now: () => Date;
  /** The summary prompt template, output language already filled in. */
  loadPrompt: () => string;
  /** output_language: repeated after the transcript and checked in the result. */
  outputLanguage?: string;
  /** The zone the meeting date is written in (the machine's by default). */
  timeZone?: string;
  /** Transcripts with fewer words get a local stub instead of a model call (default STUB_MAX_WORDS). */
  stubWords?: number;
  /**
   * The evidence rule: whether a call-level failure may be charged to the call. False until this provider and
   * configuration succeeded once, so a broken CLI cannot use up every call's attempts. Default: always.
   */
  evidence?: () => boolean;
  /** Model runs still allowed now (ai_max_summaries_per_hour); default unlimited. */
  runsLeft?: () => number;
  /** Called before each model run. */
  onRun?: () => void;
  /** Called after each successful model run. */
  onSuccess?: () => void;
  /** A failure that stopped the run: provider-level, or call-level without evidence. */
  onStop?: (failure: SummaryFailure) => void;
  /** Checked between calls (the daemon is stopping). */
  shouldStop?: () => boolean;
  /** Called as each call starts (the `ai` lock's heartbeat). */
  onCall?: () => void;
  /**
   * Call-level failures in a row (no success in between) that stop the run as if the provider had failed: when every
   * call fails alike (a CLI whose output changed, a model too slow for any transcript), a backlog must not charge an
   * attempt, and spend a model run, on every call. Default MAX_CALL_FAILURES_IN_A_ROW.
   */
  maxCallFailuresInARow?: number;
  log?: (line: string) => void;
}

export interface SummarizeReport {
  total: number;
  ok: number;
  failed: number;
  /** Short transcripts summarized locally. */
  stubbed: number;
  /**
   * Calls left without notes because they changed meanwhile: a new transcript (the call stays pending), or hidden
   * since the pending list was read (no model run, or its result not saved).
   */
  discarded: number;
  errors: { callId: string; error: string; kind: SummaryFailureKind; scope: SummaryFailureScope }[];
  /**
   * Why the run ended before the last pending call. `callFailuresInARow`: the provider-level stop was call-level
   * failures in a row (maxCallFailuresInARow).
   */
  stopped?: { reason: "provider" | "budget" | "stopping"; failure?: SummaryFailure; callFailuresInARow?: number };
}

/** Calls older than this are the backlog: only `summarize --backlog` (never the AI worker) writes their notes. */
export const BACKLOG_DAYS = 7;

/** The start of the automatic window: calls before it are the backlog. */
export function backlogCutoff(now: Date): string {
  return new Date(now.getTime() - BACKLOG_DAYS * 86_400_000).toISOString();
}

/** "~60 words": below this a model call would cost more than the notes are worth. */
export const STUB_MAX_WORDS = 60;
export const STUB_MODEL = "local-stub";
/** A call-level failure without evidence defers the call this long (no attempt is charged). */
export const UNPROVEN_DEFER_MS = 60 * 60_000;
export const MAX_CALL_FAILURES_IN_A_ROW = 2;

function wordCount(turns: Turn[]): number {
  let n = 0;
  for (const t of turns) n += t.text.split(/\s+/u).filter(Boolean).length;
  return n;
}

/** Notes for a transcript too short to summarize: what was said, one bullet per turn, and nothing invented. */
export function stubSummary(turns: Turn[]): SummaryFields {
  const bullets = turns
    .filter((t) => t.text.trim() !== "")
    .map((t) => `- **${speakerLabel(t.speaker_name, t.kind)}**: ${oneLine(t.text.trim())}`);
  return {
    overview: bullets.join("\n") || "- (nothing was said)",
    short_summary: "",
    action_items: [],
    decisions: [],
    open_questions: [],
    keywords: [],
  };
}

type CallOutcome =
  | { kind: "ok" }
  | { kind: "stub" }
  | { kind: "discarded" }
  | { kind: "budget" }
  | { kind: "failed"; failure: SummaryFailure };

export class SummaryBudgetExhausted extends Error {}

class SummaryWorkChanged extends Error {}

export type SummaryAttemptFailure = Omit<SummaryFailureRecord, "transcriptHash">;

/** Snapshot and guarded persistence for one isolated recording or a group of recordings. */
export interface SummaryWork {
  meta: CallMeta;
  names: string[];
  turns: Turn[];
  attempts: number;
  errorKind?: string | null;
  callId: string;
  current(): boolean;
  save(notes: SummaryFields, model: string | null, iso: string, usage: SummaryUsage): boolean;
  fail(record: SummaryAttemptFailure): void;
}

export interface SummaryJob {
  id: string;
  load(): SummaryWork | null;
}

/** Whether the call is hidden now (or gone): re-read before every model run and guarded again at the save. */
function hiddenNow(db: Database, callId: string): boolean {
  const row = db.query("SELECT coalesce(hidden, 0) AS hidden FROM calls WHERE id = ?").get(callId) as { hidden: number } | null;
  return row === null || row.hidden !== 0;
}

/**
 * One call's notes. `byId`: the call was asked for by id (`summarize <id>`, a Retry), so a hidden call is summarized
 * anyway; otherwise a call hidden since the pending list was read (a duplicate tab ingested meanwhile) costs no model
 * run and gets no notes.
 */
export function recordingSummaryJob(db: Database, id: string, byId = false): SummaryJob {
  return {
    id,
    load() {
      const row = getCall(db, id);
      if (!row || (!byId && (row.hidden ?? 0) !== 0)) return null;
      const transcript = { transcriptHash: row.transcript_hash };
      return {
        meta: { title: row.title, meetingDate: row.meeting_date, gaps: row.gaps },
        names: getSpeakerNames(db, id),
        turns: groupIntoTurns(getTranscript(db, id)),
        attempts: row.summary_attempts ?? 0, errorKind: row.summary_error_kind,
        callId: id,
        current: () => byId || !hiddenNow(db, id),
        save: (notes, model, iso, usage) => saveSummary(db, id, notes, model, iso, { ...transcript, visibleOnly: !byId, usage }),
        fail: record => { recordSummaryFailure(db, id, { ...record, ...transcript }); },
      };
    },
  };
}

async function summarizeWork(id: string, work: SummaryWork, template: string, deps: SummarizeDeps): Promise<CallOutcome> {
  const { meta, names, turns, callId } = work;
  if (wordCount(turns) < (deps.stubWords ?? STUB_MAX_WORDS)) {
    const saved = work.save(stubSummary(turns), STUB_MODEL, deps.now().toISOString(), { provider: "local", model: STUB_MODEL });
    return saved ? { kind: "stub" } : { kind: "discarded" };
  }
  const runsLeft = () => (deps.runsLeft ? deps.runsLeft() : Number.POSITIVE_INFINITY);
  if (runsLeft() <= 0) return { kind: "budget" };

  // A call that timed out twice gets one more try at low effort.
  const effort = work.errorKind === "timeout" && work.attempts >= 2 ? "low" : undefined;
  const promptOpts = { outputLanguage: deps.outputLanguage, timeZone: deps.timeZone };
  const transcriptChars = turns.reduce((n, t) => n + t.text.length, 0);
  const source = { transcript: turns.map((t) => t.text).join("\n"), title: meta.title };
  const check = (summary: SummaryFields) => validateSummary(summary, {
    outputLanguage: deps.outputLanguage ?? "", participants: names, meetingDate: meta.meetingDate, source,
  });
  const ask = async (languageRetry: boolean) => {
    const prompt = buildSummaryInput(template, meta, names, turns, { ...promptOpts, languageRetry });
    const beforeAttempt = () => {
      if (!work.current()) throw new SummaryWorkChanged();
      if (runsLeft() <= 0) throw new SummaryBudgetExhausted();
      deps.onRun?.();
    };
    if (!deps.summarizer.managesAttempts) beforeAttempt();
    return deps.summarizer.run({
      prompt, transcriptChars, callId,
      ...(deps.summarizer.managesAttempts && { beforeAttempt }),
      ...(effort && { effort }),
    });
  };

  let first: Awaited<ReturnType<typeof ask>>;
  try {
    first = await ask(false);
  } catch (error) {
    if (error instanceof SummaryBudgetExhausted) return { kind: "budget" };
    if (error instanceof SummaryWorkChanged) return { kind: "discarded" };
    throw error;
  }
  if (!first.ok) return { kind: "failed", failure: first };
  deps.onSuccess?.();
  let result = first;
  let validation = check(first.summary);
  let warning: string | undefined;
  if (!validation.ok && validation.reason === "language") {
    if (!work.current()) return { kind: "discarded" };
    deps.log?.(`summarize ${id}: ${validation.message}; asking once more`);
    let second: Awaited<ReturnType<typeof ask>> | null = null;
    try {
      if (runsLeft() > 0) second = await ask(true);
    } catch (error) {
      if (error instanceof SummaryWorkChanged) return { kind: "discarded" };
      if (!(error instanceof SummaryBudgetExhausted)) throw error;
    }
    if (second?.ok) {
      deps.onSuccess?.();
      const again = check(second.summary);
      if (again.ok || again.reason === "language") {
        result = second;
        validation = again;
      }
    }
    if (!validation.ok && validation.reason === "language") warning = "language";
  }
  if (!validation.ok && validation.reason === "empty") {
    return { kind: "failed", failure: summaryFailure(validation.message, "output_invalid") };
  }
  for (const fix of validation.fixes) deps.log?.(`summarize ${id}: ${fix}`);
  const usage: SummaryUsage = { ...(result.usage ?? {}), ...(result.usage?.model === undefined ? { model: result.model } : {}), ...(warning ? { warning } : {}) };
  const saved = work.save(validation.summary, result.model, deps.now().toISOString(), usage);
  return saved ? { kind: "ok" } : { kind: "discarded" };
}

export async function summarize(db: Database, opts: SummarizeOpts, deps: SummarizeDeps): Promise<SummarizeReport> {
  const byId = Boolean(opts.callId);
  if (opts.callId) resetSummaryAttempts(db, opts.callId); // an explicit request retries a failed call
  const ids = getPendingCalls(db, { callId: opts.callId, force: opts.force, limit: opts.limit, now: deps.now(), since: opts.since ?? null });
  return summarizeJobs(ids.map(id => recordingSummaryJob(db, id, byId)), deps);
}

export async function summarizeJobs(jobs: readonly SummaryJob[], deps: SummarizeDeps): Promise<SummarizeReport> {
  const report: SummarizeReport = { total: jobs.length, ok: 0, failed: 0, stubbed: 0, discarded: 0, errors: [] };
  if (jobs.length === 0) return report;

  const template = deps.loadPrompt();
  const maxInARow = Math.max(1, deps.maxCallFailuresInARow ?? MAX_CALL_FAILURES_IN_A_ROW);
  let inARow = 0;
  for (const { id, load } of jobs) {
    if (deps.shouldStop?.()) {
      report.stopped = { reason: "stopping" };
      break;
    }
    deps.onCall?.();
    const work = load();
    if (!work) {
      report.discarded++;
      continue;
    }
    const outcome = await summarizeWork(id, work, template, deps);
    if (outcome.kind === "ok") { report.ok++; inARow = 0; }
    else if (outcome.kind === "stub") { report.ok++; report.stubbed++; }
    else if (outcome.kind === "discarded") report.discarded++;
    else if (outcome.kind === "budget") {
      report.stopped = { reason: "budget" };
      break;
    } else {
      const f = outcome.failure;
      report.failed++;
      report.errors.push({ callId: id, error: f.message, kind: f.kind, scope: f.scope });
      // Recorded only against the transcript the run was made from: a call re-ingested meanwhile had its attempts
      // reset for the new transcript, which stays pending.
      const record = { kind: f.kind, message: f.message, now: deps.now() };
      if (f.scope === "call" && (deps.evidence?.() ?? true)) {
        work.fail({ ...record, charge: true });
        if (++inARow < maxInARow) continue;
        // Every call failing alike is the provider's problem after all: leave the rest for later.
        deps.onStop?.(f);
        report.stopped = { reason: "provider", failure: f, callFailuresInARow: inARow };
        break;
      }
      // Not the call's fault (or not provably so): leave its attempts alone and stop hammering the provider.
      work.fail(f.scope === "call"
        ? { ...record, charge: false, deferMs: UNPROVEN_DEFER_MS }
        : { ...record, charge: false });
      deps.onStop?.(f);
      report.stopped = { reason: "provider", failure: f };
      break;
    }
  }
  return report;
}
