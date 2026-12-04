// A recorded call's AI notes as the meetings page shows them (GET /v2/calls/:id, docs/design-v2.md §7): one small
// read-only query on the calls row, and the state the page explains.
//
//   ready     notes for the current transcript (summarized, and the summary's hash is the transcript's, or both are
//             unknown: an archived summary)
//   updating  notes exist but the transcript changed since; new ones are queued
//   pending   no notes yet, fewer than FAILED_AFTER attempts so far (or the call is not in the database yet, or the
//             provider itself is paused: a sign-in, a quota, whatever the attempts say)
//   failed    the AI worker gave up on this call after FAILED_AFTER attempts that failed because of the call (its
//             transcript, its output; `summary_error_kind` says so); a retry from the page resets them
//   off       no AI notes: llm_provider is none, or the daemon has no store; notes made earlier are still shown
// While the store is starting or cannot open the database, the notes are not known (null): not "off".

import type { Database } from "bun:sqlite";
import { EMPTY_NOTES, type CallNotes } from "../../extension/src/shared";
import { UNASSIGNED_OWNER } from "../core/prompt";
import { isPlaceholderOwner } from "../core/speakers";
import type { NotesInfo } from "../recorder/calls";
import { PROVIDER_FAILURE_KINDS } from "../summarize/schema";

/** Per-call attempts after which the AI worker stops trying (docs/design-v2.md §7: 3 attempts then failed). */
export const FAILED_AFTER = 3;

// Failures of the provider (it pauses every call), never a reason to call one call failed. `unknown`, a failure nobody
// classified yet, counts as the call's.
const PROVIDER_PAUSES: ReadonlySet<string> = new Set(PROVIDER_FAILURE_KINDS.filter((kind) => kind !== "unknown"));

interface NotesRow {
  overview: string | null;
  short_summary: string | null;
  summary_json: string | null;
  summarized_at: string | null;
  summary_hash: string | null;
  transcript_hash: string | null;
  summary_error_kind: string | null;
  summary_attempts: number | null;
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** The notes of a summarized row: summary_json (SummaryFields) first, the overview columns when it is missing. */
export function notesOf(row: Pick<NotesRow, "overview" | "short_summary" | "summary_json">): CallNotes {
  let parsed: Record<string, unknown> = {};
  try {
    const value: unknown = row.summary_json === null ? null : JSON.parse(row.summary_json);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    // an unreadable summary_json: the columns below still say something
  }
  const text = (value: unknown, fallback: string | null): string => (typeof value === "string" ? value : fallback ?? "");
  const items = Array.isArray(parsed.action_items) ? parsed.action_items : [];
  return {
    ...EMPTY_NOTES,
    overview: text(parsed.overview, row.overview),
    short_summary: text(parsed.short_summary, row.short_summary),
    action_items: items.flatMap((item) => {
      const i = item as { owner?: unknown; task?: unknown; due?: unknown } | null;
      if (typeof i !== "object" || i === null || typeof i.task !== "string") return [];
      // A placeholder owner ("Speaker 1", notes made before validation mapped it) is nobody: unassigned.
      const owner = typeof i.owner !== "string" ? "" : isPlaceholderOwner(i.owner) ? UNASSIGNED_OWNER : i.owner;
      return [{ owner, task: i.task, due: typeof i.due === "string" ? i.due : null }];
    }),
    decisions: strings(parsed.decisions),
    open_questions: strings(parsed.open_questions),
    keywords: strings(parsed.keywords),
  };
}

/**
 * The notes state of database row `dbId` (null: the call is not in the database yet). `aiOff`: llm_provider is none.
 * `hasStore`: the daemon has a store at all; with one whose database is not open (yet), the notes are not known.
 * Never throws: a database that cannot answer reads as no notes known (null), and the page shows the transcript alone.
 */
export function readNotes(db: Database | null, dbId: string | null, aiOff: boolean, hasStore = true): NotesInfo | null {
  if (db === null) return aiOff || !hasStore ? { notesState: "off", notes: null } : null;
  if (dbId === null) return { notesState: aiOff ? "off" : "pending", notes: null };
  let row: NotesRow | null;
  try {
    row = db.query(
      `SELECT overview, short_summary, summary_json, summarized_at, summary_hash, transcript_hash, summary_error_kind, summary_attempts
       FROM calls WHERE id = ?`,
    ).get(dbId) as NotesRow | null;
  } catch {
    return null;
  }
  if (row === null) return { notesState: aiOff ? "off" : "pending", notes: null };
  const summarized = row.summarized_at !== null;
  const notes = summarized ? notesOf(row) : null;
  const current = summarized && row.summary_hash === row.transcript_hash; // both null: an archived summary
  if (current) return { notesState: "ready", notes };
  if (aiOff) return { notesState: "off", notes };
  if ((row.summary_attempts ?? 0) >= FAILED_AFTER && !PROVIDER_PAUSES.has(row.summary_error_kind ?? "")) return { notesState: "failed", notes };
  return { notesState: summarized ? "updating" : "pending", notes };
}
