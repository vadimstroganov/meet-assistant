import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { MeetingTranscript, TranscriptTurn } from "../core/transcript";
import { meetingCodeFromLink } from "./index";

/**
 * The transcript's identity for "is the summary still about this transcript": sha256 over each turn's speaker, text
 * and start time, in order. Anything else (titles, participants, end times, sentiment) can change without making the
 * summary stale.
 */
export function transcriptHash(turns: readonly Pick<TranscriptTurn, "speakerName" | "text" | "startTime">[]): string {
  const hash = createHash("sha256");
  for (const t of turns) hash.update(JSON.stringify([t.speakerName, t.text, t.startTime])).update("\n");
  return hash.digest("hex");
}

/**
 * The only transcript writer. Metadata is upserted; the child tables are replaced only when the payload has turns.
 * It never touches the summary columns, `hidden`/`hidden_reason`/`duplicate_of` or the index state: the summary worker
 * compares `summary_hash` with the `transcript_hash` written here to know when a summary is stale.
 */
export function upsertTranscript(db: Database, t: MeetingTranscript, syncedAt: string): void {
  const run = db.transaction(() => {
    const meetingCode = t.meetingCode !== undefined ? t.meetingCode : meetingCodeFromLink(t.meetingLink);
    db.prepare(
      `INSERT INTO calls (id, title, meeting_date, duration, host_email, organizer_email,
        meeting_link, calendar_type, transcript_url, fireflies_created_at, synced_at,
        source, language, meeting_code, gaps)
       VALUES ($id, $title, $meeting_date, $duration, $host_email, $organizer_email,
        $meeting_link, $calendar_type, $transcript_url, $fireflies_created_at, $synced_at,
        $source, $language, $meeting_code, $gaps)
       ON CONFLICT(id) DO UPDATE SET
        title=excluded.title, meeting_date=excluded.meeting_date, duration=excluded.duration,
        host_email=excluded.host_email, organizer_email=excluded.organizer_email,
        meeting_link=excluded.meeting_link, calendar_type=excluded.calendar_type,
        transcript_url=excluded.transcript_url, synced_at=excluded.synced_at,
        source=coalesce(excluded.source, calls.source), language=coalesce(excluded.language, calls.language),
        meeting_code=coalesce(excluded.meeting_code, calls.meeting_code), gaps=coalesce(excluded.gaps, calls.gaps)`
    ).run({
      $id: t.id,
      $title: t.title,
      $meeting_date: t.meetingDate,
      $duration: t.duration,
      $host_email: t.hostEmail,
      $organizer_email: t.organizerEmail,
      $meeting_link: t.meetingLink,
      $calendar_type: t.calendarType,
      $transcript_url: t.sourceUrl,
      $fireflies_created_at: t.sourceCreatedAt,
      $synced_at: syncedAt,
      $source: t.source ?? null,
      $language: t.language ?? null,
      $meeting_code: meetingCode ?? null,
      $gaps: t.gaps === undefined || t.gaps === null ? null : JSON.stringify(t.gaps),
    });

    // Child tables are overwritten only when the payload actually contains turns.
    // A source may return a known call again with an empty transcript (transiently / not ready yet); blindly deleting
    // would destroy the stored transcript. An empty payload updates only the call metadata above; transcript_hash
    // stays that of the stored transcript.
    if (!t.turns.length) return;

    db.prepare("DELETE FROM speakers WHERE call_id = ?").run(t.id);
    db.prepare("DELETE FROM participants WHERE call_id = ?").run(t.id);
    db.prepare("DELETE FROM sentences WHERE call_id = ?").run(t.id);

    const insSpeaker = db.prepare("INSERT OR IGNORE INTO speakers (call_id, speaker_id, name) VALUES (?, ?, ?)");
    for (const s of t.speakers) insSpeaker.run(t.id, s.id, s.name);

    const insPart = db.prepare("INSERT INTO participants (call_id, email, name) VALUES (?, ?, ?)");
    for (const p of t.participants) insPart.run(t.id, p.email, p.name);

    const insSent = db.prepare(
      `INSERT INTO sentences (call_id, idx, speaker_id, speaker_name, text, start_time, end_time, sentiment, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const s of t.turns) {
      insSent.run(t.id, s.index, s.speakerId, s.speakerName, s.text, s.startTime, s.endTime, s.sentiment, s.kind ?? null);
    }
    // A new transcript (a re-finish, a re-transcription) starts its summary bookkeeping afresh: the attempts, the
    // backoff and the last error were about the old one. SET reads the row as it was, so every CASE compares the old
    // hash. summary_hash and the summary itself are kept: the call shows as `updating` until new notes are saved.
    db.prepare(
      `UPDATE calls SET
         summary_attempts = CASE WHEN transcript_hash IS $hash THEN summary_attempts ELSE 0 END,
         summary_next_at = CASE WHEN transcript_hash IS $hash THEN summary_next_at ELSE NULL END,
         summary_error_kind = CASE WHEN transcript_hash IS $hash THEN summary_error_kind ELSE NULL END,
         summary_error = CASE WHEN transcript_hash IS $hash THEN summary_error ELSE NULL END,
         transcript_hash = $hash
       WHERE id = $id`
    ).run({ $hash: transcriptHash(t.turns), $id: t.id });
  });
  run();
}
