// One meeting recorded twice at the same time (two Meet tabs of the same call) becomes two recorder calls with the same
// meeting code and overlapping times. At ingest the one with fewer turns is hidden as a duplicate of the other, the
// rule the owner's migration uses for the archive (docs/design-v2.md §7 "Overlap dedupe at ingest"); a call published
// from Meet's captions alone (a tab with no audio: a second one joined in companion mode to present) is hidden behind
// one transcribed from audio that covers most of it whatever their turns, its words being Meet's captions of the same
// speech (a shorter one with audio is compared by turns, as between any two). Parts of one page (a rejoin in the same
// tab) follow each other and are never duplicates, and a call already hidden (by the user, or as a duplicate) is left
// alone: only visible recorder calls are compared, and only when a call first arrives, so a call the user un-hid is not
// hidden again by a later rename.

import type { Database } from "bun:sqlite";

interface SpanRow { id: string; meeting_code: string | null; meeting_date: string | null; duration: number | null; hidden: number; source: string | null }

interface Span { start: number; end: number }

function spanOf(row: Pick<SpanRow, "meeting_date" | "duration">): Span | null {
  const start = row.meeting_date === null ? NaN : Date.parse(row.meeting_date);
  const minutes = row.duration ?? NaN;
  if (!Number.isFinite(start) || !Number.isFinite(minutes) || minutes <= 0) return null;
  return { start, end: start + minutes * 60_000 };
}

// "Most" of a span: at least this share of it.
const COVERS_MOST = 0.5;

/** Two tabs of one call overlap for most of the shorter one; a rejoin only touches its predecessor at the edges. */
export function overlapsMostly(a: Span, b: Span): boolean {
  const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return overlap > 0 && overlap >= COVERS_MOST * Math.min(a.end - a.start, b.end - b.start);
}

/** The page of a recorder call id: `meet:<page>` or `meet:<page>-part<N>`. */
export const pageOfCallId = (id: string): string => id.replace(/^meet:/u, "").replace(/-part\d+$/u, "");

export interface DedupeResult { kept: string; hidden: string[] }

/**
 * Hides the recorder calls that duplicate call `id` (or `id` itself, when another has audio over most of it and it has
 * not, or more turns), inside the caller's transaction. `captionsOnly` tells a call published from Meet's captions alone (the
 * recorder found no audio in it); a call it does not know has audio. Returns what it did, or null when there was nothing
 * to do.
 */
export function hideOverlapping(db: Database, id: string, captionsOnly: (id: string) => boolean = () => false): DedupeResult | null {
  const row = db.query("SELECT id, meeting_code, meeting_date, duration, hidden, source FROM calls WHERE id = ?").get(id) as SpanRow | null;
  if (row === null || row.hidden !== 0 || row.source !== "recorder" || !row.meeting_code) return null;
  const span = spanOf(row);
  if (span === null) return null;
  const others = db.query(
    "SELECT id, meeting_code, meeting_date, duration, hidden, source FROM calls WHERE source = 'recorder' AND hidden = 0 AND meeting_code = ? AND id != ?",
  ).all(row.meeting_code, id) as SpanRow[];
  const page = pageOfCallId(id);
  const group = [row, ...others.filter((other) => {
    const s = spanOf(other);
    return s !== null && pageOfCallId(other.id) !== page && overlapsMostly(span, s);
  })];
  if (group.length < 2) return null;
  const turns = db.prepare("SELECT COUNT(*) AS n FROM sentences WHERE call_id = ?");
  // A call from captions alone ranks below the calls with audio only when one of them covers most of it: a short tab
  // with audio (joined late, left early) never hides the rest of the meeting only the captions tab has.
  const audio = group.filter((r) => !captionsOnly(r.id)).map((r) => spanOf(r)!);
  const covered = (s: Span): boolean => audio.some((a) => Math.min(a.end, s.end) - Math.max(a.start, s.start) >= COVERS_MOST * (s.end - s.start));
  const ranked = group
    .map((r) => ({ id: r.id, captions: captionsOnly(r.id) && covered(spanOf(r)!) ? 1 : 0, turns: (turns.get(r.id) as { n: number }).n, start: spanOf(r)!.start }))
    .sort((a, b) => a.captions - b.captions || b.turns - a.turns || a.start - b.start || a.id.localeCompare(b.id));
  const kept = ranked[0]!.id;
  const hidden = ranked.slice(1).map((r) => r.id);
  const hide = db.prepare("UPDATE calls SET hidden = 1, hidden_reason = 'duplicate', duplicate_of = ? WHERE id = ?");
  const repoint = db.prepare("UPDATE calls SET duplicate_of = ? WHERE duplicate_of = ?");
  for (const loser of hidden) {
    hide.run(kept, loser);
    repoint.run(kept, loser);
  }
  return { kept, hidden };
}
