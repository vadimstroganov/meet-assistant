import type { ChatKind } from "./chat";

/** Source-agnostic transcript model: what the database stores (`upsertTranscript`), not what a particular
 *  source produced. The code that turns a source's output into this shape resolves participant and sentiment
 *  fallbacks. */
export interface TranscriptSpeaker { id: number; name: string | null }

export interface TranscriptTurn {
  index: number;
  text: string;
  speakerId: number | null;
  speakerName: string | null;
  startTime: number | null;
  endTime: number | null;
  sentiment: string | null;
  /** A message typed into the call's chat ("chat", or "chat_private" for a direct message); absent or null: speech. */
  kind?: ChatKind | null;
}

export interface TranscriptParticipant { name: string | null; email: string | null }

export interface MeetingTranscript {
  /** Stable unique call key that becomes calls.id. Recorder calls use `meet:<page>` (part 1) and
   *  `meet:<page>-part<N>`; rows imported from the legacy archive keep their original ids. Key spaces of
   *  different sources must not overlap. */
  id: string;
  title: string | null;
  meetingDate: string | null;
  /** Minutes, the unit of every row in `calls.duration`. */
  duration: number | null;
  hostEmail: string | null;
  organizerEmail: string | null;
  meetingLink: string | null;
  calendarType: string | null;
  sourceUrl: string | null;
  /** Time when the source created the record. Stored in the legacy `fireflies_created_at` column: renaming it
   *  would require a schema migration, and old code must keep reading the table. */
  sourceCreatedAt: string | null;
  participants: TranscriptParticipant[];
  speakers: TranscriptSpeaker[];
  turns: TranscriptTurn[];
  /** Where it came from (`recorder` for this product's own calls). Omitted: an existing row keeps its value. */
  source?: string | null;
  /** The language it was transcribed in (ISO 639-1). Omitted: kept. */
  language?: string | null;
  /** Meet's code (`abc-defg-hij`). Omitted: derived from meetingLink when there is one, else kept. */
  meetingCode?: string | null;
  /**
   * Stretches that could not be transcribed, stored as JSON: `{startTime, endTime, reason}` in seconds, the recorder's
   * gaps (`stt_failed`, per channel) and the stretches whose audio arrived after the transcript was made (LATE_GAP).
   * Omitted: kept.
   */
  gaps?: unknown[] | null;
}

/** The reason of a gap whose audio reached the recorder only after the transcript was made (late-audio.jsonl). */
export const LATE_GAP = "arrived_late";
