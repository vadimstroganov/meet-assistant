import { test, expect } from "bun:test";
import { openDb, migrate } from "../src/db";
import { transcriptHash, upsertTranscript } from "../src/db/repository";
import type { MeetingTranscript } from "../src/core/transcript";
import { transcript, turn } from "./helpers";

function makeTranscript(overrides: Partial<MeetingTranscript> = {}): MeetingTranscript {
  return transcript({
    id: "T1",
    title: "Standup",
    meetingDate: "2026-05-28T09:00:00.000Z",
    duration: 15,
    hostEmail: "test.user@example.com",
    organizerEmail: "test.user@example.com",
    meetingLink: "https://meet/abc",
    calendarType: "google",
    sourceUrl: "https://ff/T1",
    sourceCreatedAt: "2026-05-28T09:00:00.000Z",
    participants: [{ email: "test.user@example.com", name: "Test User" }],
    speakers: [{ id: 1, name: "Test User" }],
    turns: [
      turn(0, "hello team", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: "neutral" }),
      turn(1, "billing migration update", { speakerName: "Test User", speakerId: 1, startTime: 1, endTime: 3, sentiment: "neutral" }),
    ],
    ...overrides,
  });
}

function fresh() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

test("upsert stores call, speakers, participants, sentences", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z");
  expect((db.query("SELECT count(*) n FROM calls").get() as any).n).toBe(1);
  expect((db.query("SELECT count(*) n FROM sentences").get() as any).n).toBe(2);
  expect((db.query("SELECT count(*) n FROM speakers").get() as any).n).toBe(1);
  expect((db.query("SELECT count(*) n FROM participants").get() as any).n).toBe(1);
  const call = db.query("SELECT overview, summary_json FROM calls WHERE id='T1'").get() as any;
  expect(call.overview).toBeNull();
  expect(call.summary_json).toBeNull();
});

test("re-upsert is idempotent (no duplicate sentences)", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, makeTranscript(), "2026-05-30T00:00:00.000Z");
  expect((db.query("SELECT count(*) n FROM calls").get() as any).n).toBe(1);
  expect((db.query("SELECT count(*) n FROM sentences").get() as any).n).toBe(2);
});

test("re-upsert with an empty transcript preserves existing sentences/speakers", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z"); // 2 sentences, 1 speaker
  // Fireflies later returns the same call with NO sentences (transient empty payload).
  upsertTranscript(db, makeTranscript({ title: "Standup UPDATED", turns: [], speakers: [] }), "2026-05-30T00:00:00.000Z");
  // Transcript data is preserved, not wiped...
  expect((db.query("SELECT count(*) n FROM sentences WHERE call_id='T1'").get() as any).n).toBe(2);
  expect((db.query("SELECT count(*) n FROM speakers WHERE call_id='T1'").get() as any).n).toBe(1);
  // ...while call metadata still updates.
  expect((db.query("SELECT title FROM calls WHERE id='T1'").get() as any).title).toBe("Standup UPDATED");
});

test("re-upsert updates metadata but never overwrites a stored summary", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z");
  db.prepare("UPDATE calls SET overview='our generated overview' WHERE id='T1'").run();
  upsertTranscript(db, makeTranscript({ title: "Standup v2" }), "2026-05-30T00:00:00.000Z");
  const call = db.query("SELECT title, overview FROM calls WHERE id='T1'").get() as any;
  expect(call.title).toBe("Standup v2");
  expect(call.overview).toBe("our generated overview");
});

test("re-upsert replaces changed sentences and keeps FTS in sync", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z");
  upsertTranscript(
    db,
    makeTranscript({
      turns: [turn(0, "completely new content here", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: "neutral" })],
    }),
    "2026-05-30T00:00:00.000Z"
  );
  expect((db.query("SELECT count(*) n FROM sentences").get() as any).n).toBe(1);
  const oldHit = db.query("SELECT rowid FROM sentences_fts WHERE sentences_fts MATCH 'billing'").all();
  expect(oldHit.length).toBe(0);
  const newHit = db.query("SELECT rowid FROM sentences_fts WHERE sentences_fts MATCH 'completely'").all();
  expect(newHit.length).toBe(1);
});

test("stores sentiment from the domain model", () => {
  const db = fresh();
  upsertTranscript(
    db,
    makeTranscript({
      turns: [
        turn(0, "nested sentiment line", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: "positive" }),
      ],
    }),
    "2026-05-29T00:00:00.000Z"
  );
  const row = db.query("SELECT sentiment FROM sentences WHERE call_id='T1'").get() as any;
  expect(row.sentiment).toBe("positive");
});

test("stores participants from the domain model", () => {
  const db = fresh();
  upsertTranscript(
    db,
    makeTranscript({
      participants: [
        { email: null, name: "Test User" },
        { email: null, name: "Alice Kim" },
      ],
      speakers: [
        { id: 1, name: "Test User" },
        { id: 2, name: "Alice Kim" },
      ],
    }),
    "2026-05-29T00:00:00.000Z"
  );
  const rows = db.query("SELECT email, name FROM participants WHERE call_id='T1' ORDER BY name").all() as any[];
  expect(rows.map((r) => r.name)).toEqual(["Alice Kim", "Test User"]);
  expect(rows.every((r) => r.email === null)).toBe(true);
});

test("re-upsert with an empty transcript preserves participants including NULL email", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript({
    participants: [
      { email: null, name: "Guest" },
      { email: "owner@example.com", name: "Owner" },
    ],
  }), "2026-05-29T00:00:00.000Z");

  upsertTranscript(db, makeTranscript({
    title: "Standup UPDATED",
    participants: [],
    speakers: [],
    turns: [],
  }), "2026-05-30T00:00:00.000Z");

  expect(db.query("SELECT email, name FROM participants WHERE call_id='T1' ORDER BY name").all()).toEqual([
    { email: null, name: "Guest" },
    { email: "owner@example.com", name: "Owner" },
  ]);
});

// ---- v9: transcript_hash and the recorder's metadata ----------------------------------------------------------------------

const row = (db: ReturnType<typeof fresh>) =>
  db.query("SELECT transcript_hash, source, language, meeting_code, gaps, hidden, hidden_reason, duplicate_of, summary_hash, summarized_at, overview FROM calls WHERE id = 'T1'").get() as Record<string, unknown>;

test("transcript_hash covers speaker, text and start of each turn in order, nothing else", () => {
  const base = makeTranscript();
  const hash = transcriptHash(base.turns);
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  expect(transcriptHash(base.turns.map((t) => ({ ...t, endTime: 99, sentiment: "positive", speakerId: 7 })))).toBe(hash);
  expect(transcriptHash(base.turns.map((t, i) => (i === 1 ? { ...t, text: "billing migration done" } : t)))).not.toBe(hash);
  expect(transcriptHash(base.turns.map((t, i) => (i === 0 ? { ...t, speakerName: "Other" } : t)))).not.toBe(hash);
  expect(transcriptHash(base.turns.map((t, i) => (i === 0 ? { ...t, startTime: 0.5 } : t)))).not.toBe(hash);
  expect(transcriptHash([...base.turns].reverse())).not.toBe(hash);
});

test("upsert writes transcript_hash, keeps it through an empty payload and changes it with the transcript", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z");
  const first = row(db).transcript_hash;
  expect(first).toBe(transcriptHash(makeTranscript().turns));
  upsertTranscript(db, makeTranscript({ title: "Renamed", turns: [], speakers: [], participants: [] }), "2026-05-30T00:00:00.000Z");
  expect(row(db).transcript_hash).toBe(first);
  upsertTranscript(db, makeTranscript({ turns: [turn(0, "a new transcript", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1 })] }), "2026-05-31T00:00:00.000Z");
  expect(row(db).transcript_hash).not.toBe(first);
});

test("upsert never touches hiding, duplicates or the summary", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z");
  db.exec(`UPDATE calls SET hidden = 1, hidden_reason = 'duplicate', duplicate_of = 'T0', summary_hash = 'h0',
             summarized_at = '2026-05-29T01:00:00.000Z', overview = 'notes' WHERE id = 'T1'`);
  upsertTranscript(db, makeTranscript({ title: "Again" }), "2026-05-30T00:00:00.000Z");
  expect(row(db)).toMatchObject({ hidden: 1, hidden_reason: "duplicate", duplicate_of: "T0", summary_hash: "h0", summarized_at: "2026-05-29T01:00:00.000Z", overview: "notes" });
});

test("a changed transcript resets the summary's attempts, backoff and error; the same one keeps them", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript(), "2026-05-29T00:00:00.000Z");
  const failed = `UPDATE calls SET summary_attempts = 3, summary_next_at = '2026-06-01T00:00:00.000Z', summary_error_kind = 'output_invalid',
                  summary_error = 'bad json', summary_hash = 'h0', overview = 'old notes' WHERE id = 'T1'`;
  const bookkeeping = () => db.query("SELECT summary_attempts, summary_next_at, summary_error_kind, summary_error, summary_hash, overview FROM calls WHERE id = 'T1'").get();
  db.exec(failed);
  // The same transcript again (a rename, a restart's re-ingest): the failure stands.
  upsertTranscript(db, makeTranscript({ title: "Renamed" }), "2026-05-30T00:00:00.000Z");
  upsertTranscript(db, makeTranscript({ turns: [], speakers: [], participants: [] }), "2026-05-30T00:00:00.000Z");
  expect(bookkeeping()).toEqual({ summary_attempts: 3, summary_next_at: "2026-06-01T00:00:00.000Z", summary_error_kind: "output_invalid", summary_error: "bad json", summary_hash: "h0", overview: "old notes" });
  // Another transcript (re-finished, re-transcribed): pending again at once; the old notes stay until new ones are saved.
  upsertTranscript(db, makeTranscript({ turns: [turn(0, "a better transcript", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1 })] }), "2026-05-31T00:00:00.000Z");
  expect(bookkeeping()).toEqual({ summary_attempts: 0, summary_next_at: null, summary_error_kind: null, summary_error: null, summary_hash: "h0", overview: "old notes" });
});

test("upsert stores source, language, gaps and the meeting code (derived from the link unless given); omitted keeps them", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript({
    id: "T1", meetingLink: "https://meet.google.com/ABC-defg-hij", source: "recorder", language: "en",
    gaps: [{ channel: "self", startTime: 10, endTime: 12, reason: "stt_failed" }],
  }), "2026-05-29T00:00:00.000Z");
  expect(row(db)).toMatchObject({
    source: "recorder", language: "en", meeting_code: "abc-defg-hij",
    gaps: JSON.stringify([{ channel: "self", startTime: 10, endTime: 12, reason: "stt_failed" }]), hidden: 0,
  });
  upsertTranscript(db, makeTranscript({ meetingLink: null }), "2026-05-30T00:00:00.000Z");
  expect(row(db)).toMatchObject({ source: "recorder", language: "en", meeting_code: "abc-defg-hij" });
  upsertTranscript(db, makeTranscript({ meetingCode: "given-code", language: "ru" }), "2026-05-31T00:00:00.000Z");
  expect(row(db)).toMatchObject({ meeting_code: "given-code", language: "ru" });
});

test("a chat turn's kind is stored; speech, and a turn without the field, store NULL", () => {
  const db = fresh();
  upsertTranscript(db, makeTranscript({ turns: [
    turn(0, "hello team", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1 }),
    turn(1, "https://example.com/mockup", { speakerName: "Test User", speakerId: 1, startTime: 2, endTime: 2, kind: "chat" }),
    turn(2, "just to you", { speakerName: "Test User", speakerId: 1, startTime: 3, endTime: 3, kind: "chat_private" }),
    { index: 3, text: "legacy shape", speakerId: 1, speakerName: "Test User", startTime: 4, endTime: 5, sentiment: null },
  ] }), "2026-05-29T00:00:00.000Z");
  expect(db.query("SELECT idx, kind FROM sentences ORDER BY idx").all()).toEqual([
    { idx: 0, kind: null }, { idx: 1, kind: "chat" }, { idx: 2, kind: "chat_private" }, { idx: 3, kind: null },
  ]);
});
