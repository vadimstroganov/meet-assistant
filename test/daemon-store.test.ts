// The daemon's store: the outbox that brings published call directories into the database, the overlap dedupe, the
// notes state the meetings page shows, and the store's own open/retry loop. Every database is a tmp file or :memory:.
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../src/daemon/main";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import type { Transcript } from "../src/recorder/pipeline";
import { hideOverlapping, overlapsMostly } from "../src/store/dedupe";
import { Store } from "../src/store/index";
import { readNotes } from "../src/store/notes";
import { Outbox, isTransient, partOf, recorderCallId, toMeetingTranscript } from "../src/store/outbox";
import { updateTitle } from "../src/store/title";
import { VERSION } from "../src/version";
import { transcript as meeting, turn } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-store-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const T0 = Date.parse("2026-09-24T10:00:00.000Z");
const MIN = 60_000;

function fresh(path = ":memory:"): Database {
  const db = openDb(path);
  migrate(db, { log: () => {} });
  return db;
}

function transcriptOf(o: { page: string; title?: string; code?: string | null; start?: number; turns?: number; language?: string }): Transcript {
  const start = o.start ?? T0;
  const code = o.code === undefined ? "abc-defg-hij" : o.code;
  return {
    schema: "google-meet-catcher/transcript@1", id: `google-meet-catcher:${o.page}`, title: o.title ?? "Weekly sync", meetingDate: new Date(start).toISOString(), duration: 1,
    meetingLink: code === null ? null : `https://meet.google.com/${code}`, language: o.language ?? "ru",
    participants: [{ name: "Vadim Test", email: null }, { name: "Anna Test", email: null }], speakers: [{ id: 0, name: "Vadim Test" }, { id: 1, name: "Anna Test" }],
    turns: Array.from({ length: o.turns ?? 2 }, (_, index) => ({ index, text: `реплика ${index}`, speakerId: index % 2, speakerName: index % 2 ? "Anna Test" : "Vadim Test", startTime: index * 10, endTime: index * 10 + 5, sentiment: null, stream: "self", via: "self" })),
    gaps: [{ channel: "source-2", startTime: 3, endTime: 4, reason: "stt_failed" }],
  };
}

interface DirOptions { part?: number; minutes?: number; db?: unknown; transcript?: unknown; title?: string; code?: string | null; start?: number; turns?: number; language?: string; noAudio?: boolean }

/** A call directory as the recorder leaves it after a publish. `db: null` is an archive from before the store. */
function published(callsDir: string, name: string, o: DirOptions = {}): string {
  const dir = join(callsDir, name);
  mkdirSync(dir, { recursive: true });
  const page = name.replace(/~\d+$/u, "");
  const start = o.start ?? T0;
  const t = o.transcript ?? transcriptOf({ page, ...o });
  writeFileSync(join(dir, "transcript.json"), typeof t === "string" ? t : JSON.stringify(t, null, 2));
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: start, callEndMs: start + (o.minutes ?? 30) * MIN, ...(o.noAudio ? { noAudio: true } : {}) }));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: o.part ?? 1, turns: 2, sttGaps: 0, published: null, ms: 1 }));
  if (o.part !== undefined) writeFileSync(join(dir, "part.json"), JSON.stringify({ part: o.part }));
  if (o.db !== null) writeFileSync(join(dir, "db.json"), JSON.stringify(o.db ?? { pending: true }));
  return dir;
}

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function outbox(callsDir: string, db: Database | null, over: { backoffMs?: number[]; now?: () => number; version?: string } = {}) {
  const logs: string[] = [];
  const ingested: string[] = [];
  const box = new Outbox({ callsDir, db: () => db, log: (l) => logs.push(l), onIngested: (id) => ingested.push(id), ...over });
  return { box, logs, ingested };
}

// ---- upsertTranscript ----------------------------------------------------------------------------------------------

test("upsertTranscript never touches the hiding or the summary of an existing row; a new transcript restarts its attempts", () => {
  const db = fresh();
  const t = meeting({ id: "meet:p", title: "One", meetingDate: "2026-09-24T10:00:00.000Z", duration: 5, turns: [turn(0, "hello", { speakerName: "A", speakerId: 0, startTime: 0, endTime: 1 })], source: "recorder" });
  upsertTranscript(db, t, "2026-09-24T11:00:00.000Z");
  const kept = {
    hidden: 1, hidden_reason: "duplicate", duplicate_of: "meet:other", overview: "o", short_summary: "s", summary_json: "{}", action_items: "a",
    summary_model: "m", summarized_at: "2026-09-24T12:00:00.000Z", summary_error: "e", summary_hash: "h", summary_attempts: 2, summary_next_at: "n",
    summary_error_kind: "timeout", summary_usage: "{}", indexed_at: "i", indexed_hash: "ih",
  };
  const columns = Object.keys(kept);
  db.prepare(`UPDATE calls SET ${columns.map((c) => `${c} = $${c}`).join(", ")} WHERE id = 'meet:p'`).run(Object.fromEntries(Object.entries(kept).map(([k, v]) => [`$${k}`, v])));
  upsertTranscript(db, { ...t, title: "Two", turns: [turn(0, "hello again", { speakerName: "A", speakerId: 0, startTime: 0, endTime: 1 })] }, "2026-09-25T11:00:00.000Z");
  const row = db.query(`SELECT title, transcript_hash, ${columns.join(", ")} FROM calls WHERE id = 'meet:p'`).get() as Record<string, unknown>;
  expect(row.title).toBe("Two");
  expect(row.transcript_hash).not.toBe("h");
  // The attempts, the backoff and the last error were about the old transcript: the new one starts afresh.
  const restarted: Record<string, unknown> = { summary_attempts: 0, summary_next_at: null, summary_error_kind: null, summary_error: null };
  for (const column of columns) expect([column, row[column]]).toEqual([column, column in restarted ? restarted[column] : kept[column as keyof typeof kept]]);
});

// ---- the outbox ----------------------------------------------------------------------------------------------------

test("recorder call ids, and a part number inferred from the page's directories when part.json is missing", () => {
  expect(recorderCallId("mfk2x9a-4hq1ze", 1)).toBe("meet:mfk2x9a-4hq1ze");
  expect(recorderCallId("mfk2x9a-4hq1ze", 3)).toBe("meet:mfk2x9a-4hq1ze-part3");
  const callsDir = join(root, "parts");
  const dir = (name: string, files: Record<string, unknown>) => {
    mkdirSync(join(callsDir, name), { recursive: true });
    for (const [file, value] of Object.entries(files)) writeFileSync(join(callsDir, name, file), JSON.stringify(value));
  };
  dir("page~1", { "done.json": { status: "published" } }); // part 1, no part.json (always so for part 1)
  dir("page~2", { "done.json": { status: "not_joined" } }); // a lobby between: its number is not used up
  dir("page~3", { "done.json": { status: "published" } }); // a reopen cut short before part.json: inferred 2
  dir("page", { "done.json": { status: "published" } }); // the newest: inferred 3
  dir("other", { "done.json": { status: "published" }, "part.json": { part: 4 } });
  const names = ["page", "page~1", "page~2", "page~3", "other"];
  expect(names.map((n) => partOf(callsDir, n, names))).toEqual([3, 1, 2, 2, 4]);
  // An empty earlier part (the user waited alone for ten minutes) does not use its number up either: the meeting that
  // followed is part 1, as parts.ts and the pipeline number it, when its reopen was cut short before part.json.
  dir("waited~1", { "done.json": { status: "empty" } });
  dir("waited", { "done.json": { status: "published" } });
  dir("waited-twice~1", { "done.json": { status: "published" } });
  dir("waited-twice~2", { "done.json": { status: "empty" } });
  dir("waited-twice", { "done.json": { status: "published" } });
  const more = ["waited~1", "waited", "waited-twice~1", "waited-twice~2", "waited-twice"];
  expect(more.map((n) => partOf(callsDir, n, more))).toEqual([1, 1, 1, 2, 2]);
});

test("transcript.json → the database's transcript: minutes, code, language, gaps, participants, speakers, turns", () => {
  const t = transcriptOf({ page: "p", code: "xyz-abcd-efg", language: "en" });
  const m = toMeetingTranscript("meet:p", t, { callStartMs: T0, callEndMs: T0 + 90_500 });
  expect(m).toMatchObject({
    id: "meet:p", title: "Weekly sync", meetingDate: new Date(T0).toISOString(), duration: 1.51, meetingLink: "https://meet.google.com/xyz-abcd-efg",
    source: "recorder", language: "en", meetingCode: "xyz-abcd-efg", gaps: t.gaps, hostEmail: null, sourceUrl: null,
    participants: [{ name: "Vadim Test", email: null }, { name: "Anna Test", email: null }], speakers: [{ id: 0, name: "Vadim Test" }, { id: 1, name: "Anna Test" }],
  });
  expect(m.turns[1]).toEqual({ index: 1, text: "реплика 1", speakerId: 1, speakerName: "Anna Test", startTime: 10, endTime: 15, sentiment: null, kind: null });
  // Without the pipeline's bounds: the transcript's own whole minutes.
  expect(toMeetingTranscript("meet:p", t, null).duration).toBe(1);
});

test("the outbox ingests this code's published calls, earlier parts included, never an archive without db.json; again only when a file changed", async () => {
  const callsDir = join(root, "outbox");
  const db = fresh();
  published(callsDir, "page-a", { minutes: 42.25 });
  published(callsDir, "page-b~1", { code: "bbb-bbbb-bbb" });
  published(callsDir, "page-b", { part: 2, code: "bbb-bbbb-bbb", start: T0 + 50 * MIN });
  published(callsDir, "legacy", { db: null, code: "lll-llll-lll" });
  published(callsDir, "asked", { db: { pending: true }, code: "ccc-cccc-ccc" });
  mkdirSync(join(callsDir, "recording"), { recursive: true }); // no done.json yet
  writeFileSync(join(callsDir, "stray.json"), "{}");
  const { box, ingested, logs } = outbox(callsDir, db);
  await box.run();
  expect(ingested.sort()).toEqual(["meet:asked", "meet:page-a", "meet:page-b", "meet:page-b-part2"]);
  const row = db.query("SELECT id, title, duration, source, language, meeting_code, meeting_link, gaps, hidden, transcript_hash FROM calls WHERE id = 'meet:page-a'").get() as Record<string, unknown>;
  expect(row).toMatchObject({ id: "meet:page-a", title: "Weekly sync", duration: 42.25, source: "recorder", language: "ru", meeting_code: "abc-defg-hij", hidden: 0 });
  expect(JSON.parse(row.gaps as string)).toEqual([{ channel: "source-2", startTime: 3, endTime: 4, reason: "stt_failed" }]);
  expect((db.query("SELECT count(*) AS n FROM sentences WHERE call_id = 'meet:page-a'").get() as { n: number }).n).toBe(2);
  expect((db.query("SELECT count(*) AS n FROM participants WHERE call_id = 'meet:page-a'").get() as { n: number }).n).toBe(2);
  const dbFile = json(join(callsDir, "page-a", "db.json"));
  expect(dbFile).toEqual({ id: "meet:page-a", hash: sha(join(callsDir, "page-a", "transcript.json")), at: expect.any(String) });
  expect(existsSync(join(callsDir, "legacy", "db.json"))).toBe(false);
  expect(db.query("SELECT id FROM calls WHERE id = 'meet:legacy'").get()).toBeNull();
  expect(logs).toContain("ingested page-a as meet:page-a");
  expect(box.status()).toEqual({ pending: 0, failed: 0 });

  // Nothing changed: nothing is written again.
  await box.run();
  expect(ingested).toHaveLength(4);
  expect(json(join(callsDir, "page-a", "db.json"))).toEqual(dbFile);

  // A rename rewrites transcript.json (a new file): the row follows, its hiding and summary untouched.
  db.run("UPDATE calls SET hidden = 1, hidden_reason = 'user', summarized_at = 'x', summary_hash = transcript_hash WHERE id = 'meet:page-a'");
  const t = json(join(callsDir, "page-a", "transcript.json"));
  writeFileSync(join(callsDir, "page-a", "transcript.json"), JSON.stringify({ ...t, title: "Renamed" }, null, 2));
  await box.run();
  expect(ingested.filter((id) => id === "meet:page-a")).toHaveLength(2);
  expect(db.query("SELECT title, hidden, hidden_reason, summarized_at, summary_hash = transcript_hash AS current FROM calls WHERE id = 'meet:page-a'").get())
    .toEqual({ title: "Renamed", hidden: 1, hidden_reason: "user", summarized_at: "x", current: 1 });

  // The rejoin renamed page-b to page-b~1 after it was ingested: db.json travels with it and keeps its row.
  expect(json(join(callsDir, "page-b~1", "db.json")).id).toBe("meet:page-b");
});

test("audio that arrived too late for a transcript reaches its gaps: noted after the ingest, the call is ingested again once, its notes still current", async () => {
  // Found in review 2026-09-29: late audio showed only on the meetings page; get_call's gaps (and get_transcript,
  // which names them) had no sign of it.
  const callsDir = join(root, "late-audio");
  const db = fresh();
  const dir = published(callsDir, "page-l");
  const { box, ingested } = outbox(callsDir, db);
  await box.run();
  expect(ingested).toEqual(["meet:page-l"]);
  db.run("UPDATE calls SET summarized_at = 'x', summary_hash = transcript_hash WHERE id = 'meet:page-l'");
  const late = (s: number) => JSON.stringify({ key: "source-2", kind: "source", seq: s, t0: T0 + s * 1000, samples: 32_000, sampleRate: 16_000, received: 1 });
  writeFileSync(join(dir, "late-audio.jsonl"), `${late(600)}\n${late(602)}\n`);
  await box.run();
  expect(ingested).toEqual(["meet:page-l", "meet:page-l"]);
  const row = () => db.query("SELECT gaps, summary_hash = transcript_hash AS current FROM calls WHERE id = 'meet:page-l'").get() as { gaps: string; current: number };
  expect(JSON.parse(row().gaps)).toEqual([{ channel: "source-2", startTime: 3, endTime: 4, reason: "stt_failed" }, { startTime: 600, endTime: 604, reason: "arrived_late" }]);
  expect(row().current).toBe(1); // the same turns: the notes are not redone
  expect(json(join(dir, "db.json"))).toEqual({ id: "meet:page-l", hash: sha(join(dir, "transcript.json")), late: "600-604", at: expect.any(String) });
  // Nothing new: nothing is written again. More of it: again.
  await box.run();
  expect(ingested).toHaveLength(2);
  writeFileSync(join(dir, "late-audio.jsonl"), `${late(600)}\n${late(602)}\n${late(900)}\n`);
  await box.run();
  expect(ingested).toHaveLength(3);
  expect(JSON.parse(row().gaps).filter((g: { reason: string }) => g.reason === "arrived_late")).toEqual([{ startTime: 600, endTime: 604, reason: "arrived_late" }, { startTime: 900, endTime: 902, reason: "arrived_late" }]);
});

test("a transcript the database cannot take is recorded in db.json and counted, then left alone until it changes", async () => {
  const callsDir = join(root, "poison");
  const db = fresh();
  const dir = published(callsDir, "poison", { transcript: { schema: "google-meet-catcher/transcript@1", title: "x", turns: [] } });
  published(callsDir, "torn", { transcript: '{"schema":"google-meet-catcher/transcript@1","ti' });
  const { box, logs, ingested } = outbox(callsDir, db);
  await box.run();
  expect(ingested).toEqual([]);
  expect(json(join(dir, "db.json"))).toEqual({ error: expect.stringContaining("transcript.json"), hash: sha(join(dir, "transcript.json")), at: expect.any(String), version: VERSION });
  expect(box.status()).toMatchObject({ failed: 2, pending: 0 });
  const failures = logs.filter((l) => l.includes("failed for good")).length;
  await box.run();
  expect(logs.filter((l) => l.includes("failed for good")).length).toBe(failures); // not retried
  expect(box.status()).toMatchObject({ failed: 2 });
  // Fixed (a re-finish rewrote it): ingested.
  writeFileSync(join(dir, "transcript.json"), JSON.stringify(transcriptOf({ page: "poison" })));
  await box.run();
  expect(ingested).toEqual(["meet:poison"]);
  expect(json(join(dir, "db.json")).id).toBe("meet:poison");
  expect(box.status()).toMatchObject({ failed: 1 });
});

test("a busy database backs a directory off and the call is ingested once it is free; nothing is lost across a store restart", async () => {
  const callsDir = join(root, "busy");
  const path = join(root, "busy.db");
  const db = fresh(path);
  db.exec("PRAGMA busy_timeout = 20");
  const other = new Database(path);
  published(callsDir, "page-1");
  let now = T0;
  const { box, logs, ingested } = outbox(callsDir, db, { backoffMs: [1000, 5000], now: () => now });
  other.exec("BEGIN EXCLUSIVE");
  await box.run();
  expect(isTransient(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }))).toBe(true);
  expect(logs.find((l) => l.startsWith("ingest of page-1 failed (attempt 1), retrying in 1 s"))).toContain("database is locked");
  expect(box.status()).toMatchObject({ pending: 1, lastError: expect.stringContaining("locked") });
  expect(json(join(callsDir, "page-1", "db.json"))).toEqual({ pending: true });
  other.exec("COMMIT");
  await box.run(); // still backing off
  expect(ingested).toEqual([]);
  now += 1000;
  await box.run();
  expect(ingested).toEqual(["meet:page-1"]);
  other.close();
  db.close();

  // A new process (a daemon restart) with the same files and database: nothing to do.
  const again = fresh(path);
  const restarted = outbox(callsDir, again);
  await restarted.box.run();
  expect(restarted.ingested).toEqual([]);
  // The database lost the row (a restored backup): db.json still says ingested, so only a rewrite brings it back.
  again.close();
});

test("error classes: the database or the disk is transient, the transcript or a constraint is not", () => {
  const code = (c: string) => Object.assign(new Error(c), { code: c });
  for (const c of ["SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_IOERR_WRITE", "SQLITE_FULL", "SQLITE_CANTOPEN", "EIO", "ENOSPC", "EBUSY"]) expect([c, isTransient(code(c))]).toEqual([c, true]);
  for (const c of ["SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_MISMATCH", "SQLITE_TOOBIG"]) expect([c, isTransient(code(c))]).toEqual([c, false]);
  expect(isTransient(new TypeError("x is not a function"))).toBe(false);
});

test("a second directory claiming an id another one holds is refused instead of overwriting that call", async () => {
  const callsDir = join(root, "collision");
  const db = fresh();
  published(callsDir, "page~1", { db: { id: "meet:page", hash: "stale", at: "x" } });
  published(callsDir, "page", { db: { id: "meet:page", hash: "other", at: "x" }, title: "Impostor" });
  const { box, logs } = outbox(callsDir, db);
  await box.run();
  expect(logs.some((l) => l.includes("meet:page already belongs to page~1"))).toBe(true);
  expect(db.query("SELECT title FROM calls WHERE id = 'meet:page'").get()).toEqual({ title: "Weekly sync" });
  expect(json(join(callsDir, "page", "db.json"))).toMatchObject({ id: "meet:page", error: "meet:page already belongs to page~1" });
});

test("a directory renamed by a rejoin while a pass runs is not touched under its old name", async () => {
  const callsDir = join(root, "race");
  const db = fresh();
  published(callsDir, "a-first");
  published(callsDir, "b-rejoined");
  const box = new Outbox({
    callsDir, db: () => db, log: () => {},
    // While the pass is between calls, the second page comes back: its directory becomes `~1`, a fresh one starts.
    onIngested: (id) => {
      if (id !== "meet:a-first") return;
      renameSync(join(callsDir, "b-rejoined"), join(callsDir, "b-rejoined~1"));
      mkdirSync(join(callsDir, "b-rejoined"));
      writeFileSync(join(callsDir, "b-rejoined", "part.json"), JSON.stringify({ part: 2 }));
    },
  });
  await box.run();
  expect(readdirSync(join(callsDir, "b-rejoined"))).toEqual(["part.json"]); // no db.json written into the new part
  await box.run();
  expect(json(join(callsDir, "b-rejoined~1", "db.json")).id).toBe("meet:b-rejoined");
});

test("without a database a pass does nothing; the pass yields between calls", async () => {
  const callsDir = join(root, "no-db");
  published(callsDir, "page-1");
  const { box, ingested } = outbox(callsDir, null);
  await box.run();
  expect([ingested, json(join(callsDir, "page-1", "db.json"))]).toEqual([[], { pending: true }]);
  expect(box.busy()).toBe(false);
});

test("a permanent failure is tried once more after an update, and again whenever POST /v2/store/retry asks", async () => {
  const callsDir = join(root, "bug");
  const db = fresh();
  // A bug of this version: the database refuses every recorder row (a trigger stands in for it).
  db.run("CREATE TRIGGER no_recorder BEFORE INSERT ON calls WHEN NEW.source = 'recorder' BEGIN SELECT RAISE(ABORT, 'a bug in this version'); END");
  const dir = published(callsDir, "page-1");
  const v1 = outbox(callsDir, db, { version: "1.0.0" });
  await v1.box.run();
  expect(json(join(dir, "db.json"))).toEqual({ error: expect.stringContaining("a bug in this version"), hash: sha(join(dir, "transcript.json")), at: expect.any(String), version: "1.0.0" });
  await v1.box.run();
  expect(v1.logs.filter((l) => l.startsWith("ingest of page-1 failed for good"))).toHaveLength(1); // the same version does not try again

  // The next version still has the bug: one more try, recorded under it, then left alone.
  const v2 = outbox(callsDir, db, { version: "1.0.1" });
  await v2.box.run();
  expect(v2.logs.some((l) => l.startsWith("trying page-1 again after an update (it failed for good under 1.0.0"))).toBe(true);
  expect(json(join(dir, "db.json")).version).toBe("1.0.1");
  await v2.box.run();
  expect(v2.logs.filter((l) => l.startsWith("ingest of page-1 failed for good"))).toHaveLength(1);
  expect(v2.box.status()).toMatchObject({ failed: 1 });

  // Fixed without an update (the user repaired the database): the retry route clears the record and ingests it.
  db.run("DROP TRIGGER no_recorder");
  expect(v2.box.retryFailed()).toEqual(["page-1"]);
  await v2.box.idle();
  expect(v2.ingested).toEqual(["meet:page-1"]);
  expect(json(join(dir, "db.json"))).toEqual({ id: "meet:page-1", hash: sha(join(dir, "transcript.json")), at: expect.any(String) });
  expect(v2.box.retryFailed()).toEqual([]);
});

test("a directory the owner's migration skipped stays out, renamed or not, until {pending: true} is written over it", async () => {
  const callsDir = join(root, "skipped");
  const db = fresh();
  const dir = published(callsDir, "test-session", { db: { skipped: true, hash: "0".repeat(64) } });
  const { box, ingested } = outbox(callsDir, db);
  await box.run();
  const t = json(join(dir, "transcript.json"));
  writeFileSync(join(dir, "transcript.json"), JSON.stringify({ ...t, title: "Renamed" }));
  await box.run();
  expect(ingested).toEqual([]);
  expect(json(join(dir, "db.json"))).toEqual({ skipped: true, hash: "0".repeat(64) });
  expect(box.status()).toEqual({ pending: 0, failed: 0 });
  writeFileSync(join(dir, "db.json"), JSON.stringify({ pending: true }));
  await box.run();
  expect(ingested).toEqual(["meet:test-session"]);
});

test("a backoff follows the transcript: a rejoin that renames the directory neither delays the next part nor resets it", async () => {
  const callsDir = join(root, "rename-backoff");
  const path = join(root, "rename-backoff.db");
  const db = fresh(path);
  db.exec("PRAGMA busy_timeout = 20");
  const other = new Database(path);
  published(callsDir, "page-1");
  let now = T0;
  const { box, ingested } = outbox(callsDir, db, { backoffMs: [60_000], now: () => now });
  other.exec("BEGIN EXCLUSIVE");
  await box.run();
  other.exec("COMMIT");
  other.close();
  expect(ingested).toEqual([]);
  // The page came back: its first part becomes page-1~1 (still backing off), part 2 is published under the name.
  renameSync(join(callsDir, "page-1"), join(callsDir, "page-1~1"));
  published(callsDir, "page-1", { part: 2, start: T0 + 40 * MIN, turns: 3 });
  await box.run();
  expect(ingested).toEqual(["meet:page-1-part2"]);
  now += 60_000;
  await box.run();
  expect(ingested).toEqual(["meet:page-1-part2", "meet:page-1"]);
  expect(json(join(callsDir, "page-1~1", "db.json")).id).toBe("meet:page-1");
  db.close();
});

// ---- overlap dedupe ------------------------------------------------------------------------------------------------

test("two tabs of one meeting: the one with fewer turns is hidden as a duplicate; parts of one page and other meetings never", async () => {
  const callsDir = join(root, "dedupe");
  const db = fresh();
  published(callsDir, "tab-a", { turns: 5, start: T0, minutes: 30 });
  published(callsDir, "tab-b", { turns: 9, start: T0 + 2 * MIN, minutes: 27 });
  published(callsDir, "tab-c~1", { turns: 3, start: T0 + 60 * MIN, minutes: 10 }); // later, same code: a rejoin
  published(callsDir, "tab-c", { turns: 1, part: 2, start: T0 + 70 * MIN, minutes: 10 }); // its next part
  published(callsDir, "short", { turns: 20, start: T0 + 29 * MIN, minutes: 30 }); // touches tab-a's end only
  published(callsDir, "elsewhere", { turns: 1, code: "zzz-zzzz-zzz", start: T0, minutes: 30 });
  const { box, logs } = outbox(callsDir, db);
  await box.run();
  const rows = db.query("SELECT id, hidden, hidden_reason, duplicate_of FROM calls ORDER BY id").all();
  expect(rows).toEqual([
    { id: "meet:elsewhere", hidden: 0, hidden_reason: null, duplicate_of: null },
    { id: "meet:short", hidden: 0, hidden_reason: null, duplicate_of: null },
    { id: "meet:tab-a", hidden: 1, hidden_reason: "duplicate", duplicate_of: "meet:tab-b" },
    { id: "meet:tab-b", hidden: 0, hidden_reason: null, duplicate_of: null },
    { id: "meet:tab-c", hidden: 0, hidden_reason: null, duplicate_of: null },
    { id: "meet:tab-c-part2", hidden: 0, hidden_reason: null, duplicate_of: null },
  ]);
  expect(logs.some((l) => l.startsWith("ingested tab-b as meet:tab-b") || l.startsWith("ingested tab-a as meet:tab-a"))).toBe(true);

  // The user un-hides tab-a; a later rename re-ingests it and it stays visible.
  db.run("UPDATE calls SET hidden = 0, hidden_reason = NULL, duplicate_of = NULL WHERE id = 'meet:tab-a'");
  const t = json(join(callsDir, "tab-a", "transcript.json"));
  writeFileSync(join(callsDir, "tab-a", "transcript.json"), JSON.stringify({ ...t, title: "Mine" }));
  await box.run();
  expect(db.query("SELECT title, hidden FROM calls WHERE id = 'meet:tab-a'").get()).toEqual({ title: "Mine", hidden: 0 });

  expect(overlapsMostly({ start: 0, end: 10 }, { start: 9, end: 30 })).toBe(false);
  expect(overlapsMostly({ start: 0, end: 10 }, { start: 4, end: 30 })).toBe(true);
  expect(hideOverlapping(db, "meet:missing")).toBeNull();
});

test("a tab published from Meet's captions alone never hides the same meeting's tab with audio, whatever their turns", async () => {
  // Found in review 2026-09-29: a second tab joined in companion mode (to present) is published from its captions, every
  // device's words in it, and ranked by its turns alone it hid the transcript of the meeting from the tab with audio.
  for (const first of ["captions", "audio"] as const) {
    const callsDir = join(root, `dedupe-captions-${first}`);
    const db = fresh();
    const { box } = outbox(callsDir, db);
    const tabs = {
      captions: () => published(callsDir, "present", { turns: 12, start: T0, minutes: 30, noAudio: true }),
      audio: () => published(callsDir, "laptop", { turns: 5, start: T0 + MIN, minutes: 29 }),
    };
    tabs[first]();
    await box.run();
    tabs[first === "captions" ? "audio" : "captions"]();
    await box.run();
    expect([first, db.query("SELECT id, hidden, hidden_reason, duplicate_of FROM calls ORDER BY id").all()]).toEqual([first, [
      { id: "meet:laptop", hidden: 0, hidden_reason: null, duplicate_of: null },
      { id: "meet:present", hidden: 1, hidden_reason: "duplicate", duplicate_of: "meet:laptop" },
    ]]);
    db.close();
  }
  // Two tabs of captions alone: their turns decide, as between two with audio.
  const callsDir = join(root, "dedupe-captions-both");
  const db = fresh();
  published(callsDir, "room", { turns: 4, start: T0, minutes: 30, noAudio: true });
  published(callsDir, "present", { turns: 12, start: T0 + MIN, minutes: 29, noAudio: true });
  await outbox(callsDir, db).box.run();
  expect(db.query("SELECT id, hidden, duplicate_of FROM calls ORDER BY id").all()).toEqual([
    { id: "meet:present", hidden: 0, duplicate_of: null },
    { id: "meet:room", hidden: 1, duplicate_of: "meet:present" },
  ]);
  db.close();
});

test("a short tab with audio never hides a much longer tab of the same meeting published from its captions", async () => {
  // Found in review 2026-09-29: a laptop joined for the last ten minutes of an hour-long meeting a companion tab
  // recorded from its captions overlaps most of the shorter one; ranked below any call with audio, the hour of the
  // meeting only the captions tab had was hidden behind those ten minutes. Now it ranks lower only where the call with
  // audio covers most of it; otherwise their turns decide, as between any two.
  const run = async (name: string, laptop: DirOptions) => {
    const callsDir = join(root, name);
    const db = fresh();
    published(callsDir, "present", { turns: 30, start: T0, minutes: 60, noAudio: true });
    published(callsDir, "laptop", laptop);
    await outbox(callsDir, db).box.run();
    const rows = db.query("SELECT id, hidden, duplicate_of FROM calls ORDER BY id").all();
    db.close();
    return rows;
  };
  // Ten minutes of audio at the end of the hour: the captions tab has more turns, and is kept.
  expect(await run("dedupe-short-audio", { turns: 5, start: T0 + 50 * MIN, minutes: 10 })).toEqual([
    { id: "meet:laptop", hidden: 1, duplicate_of: "meet:present" },
    { id: "meet:present", hidden: 0, duplicate_of: null },
  ]);
  // Audio over most of the hour: the tab with audio is kept, whatever the turns.
  expect(await run("dedupe-long-audio", { turns: 5, start: T0 + 20 * MIN, minutes: 40 })).toEqual([
    { id: "meet:laptop", hidden: 0, duplicate_of: null },
    { id: "meet:present", hidden: 1, duplicate_of: "meet:laptop" },
  ]);
});

// ---- notes and titles ----------------------------------------------------------------------------------------------

test("the notes state of a call: ready, updating, pending, failed, off", () => {
  const db = fresh();
  const base = meeting({ id: "meet:n", meetingDate: "2026-09-24T10:00:00.000Z", turns: [turn(0, "hi", { speakerName: "A", speakerId: 0, startTime: 0, endTime: 1 })], source: "recorder" });
  upsertTranscript(db, base, "x");
  const set = (sql: string) => db.run(`UPDATE calls SET ${sql} WHERE id = 'meet:n'`);
  const summary = { overview: "Plan agreed", short_summary: "Plan", action_items: [{ owner: "Anna", task: "Draft", due: null }], decisions: ["Ship"], open_questions: ["When?"], keywords: ["plan"] };
  expect(readNotes(db, "meet:n", false)).toEqual({ notesState: "pending", notes: null });
  set("summary_attempts = 3, summary_error_kind = 'timeout'");
  expect(readNotes(db, "meet:n", false)).toEqual({ notesState: "failed", notes: null });
  set("summary_error_kind = 'unknown'"); // unclassified: the call's
  expect(readNotes(db, "meet:n", false)?.notesState).toBe("failed");
  set("summary_error_kind = 'auth'"); // the provider is paused (a sign-in): not this call's failure
  expect(readNotes(db, "meet:n", false)?.notesState).toBe("pending");
  set("summary_error_kind = 'quota'");
  expect(readNotes(db, "meet:n", false)?.notesState).toBe("pending");
  set(`summary_attempts = 0, summary_error_kind = NULL, summarized_at = 'x', overview = 'Plan agreed', summary_json = '${JSON.stringify(summary)}', summary_hash = transcript_hash`);
  expect(readNotes(db, "meet:n", false)).toEqual({ notesState: "ready", notes: summary });
  expect(readNotes(db, "meet:n", true)).toEqual({ notesState: "ready", notes: summary }); // notes made earlier still show
  set("summary_hash = 'older'");
  expect(readNotes(db, "meet:n", false)).toEqual({ notesState: "updating", notes: summary });
  expect(readNotes(db, "meet:n", true)).toEqual({ notesState: "off", notes: summary });
  set("summary_hash = NULL, transcript_hash = NULL"); // an archived summary
  expect(readNotes(db, "meet:n", false)?.notesState).toBe("ready");
  set("summary_json = 'not json'");
  expect(readNotes(db, "meet:n", false)?.notes).toMatchObject({ overview: "Plan agreed", action_items: [], decisions: [] });
  expect(readNotes(db, null, false)).toEqual({ notesState: "pending", notes: null });
  expect(readNotes(db, null, true)).toEqual({ notesState: "off", notes: null });
  expect(readNotes(db, "meet:nothing", false)).toEqual({ notesState: "pending", notes: null });
  // No database: while the store is starting or retrying the notes are not known; without a store or AI they are off.
  expect(readNotes(null, "meet:n", false)).toBeNull();
  expect(readNotes(null, "meet:n", true)).toEqual({ notesState: "off", notes: null });
  expect(readNotes(null, "meet:n", false, false)).toEqual({ notesState: "off", notes: null });
  db.close();
  expect(readNotes(db, "meet:n", false)).toBeNull(); // a database that cannot answer: no notes known
});

test("a rename reaches the database row at once", () => {
  const db = fresh();
  upsertTranscript(db, meeting({ id: "meet:r", title: "Old" }), "x");
  expect(updateTitle(db, "meet:r", "New")).toBe(true);
  expect(updateTitle(db, "meet:missing", "New")).toBe(false);
  expect(db.query("SELECT title FROM calls WHERE id = 'meet:r'").get()).toEqual({ title: "New" });
});

// ---- the store -----------------------------------------------------------------------------------------------------

test("the store opens and migrates the database, retries with backoff while it cannot, and says why in its status", async () => {
  const callsDir = join(root, "store-calls");
  published(callsDir, "page-1");
  let failures = 2;
  const logs: string[] = [];
  const ingested: string[] = [];
  const store = new Store({
    dbPath: join(root, "store", "calls.db"), callsDir, log: (l) => logs.push(l), openRetryMs: [10, 20], outboxEveryMs: 60_000,
    open: (path, log) => {
      if (failures-- > 0) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      const db = openDb(path);
      migrate(db, { log });
      return db;
    },
  });
  store.onIngested((id) => ingested.push(id));
  store.start();
  expect(store.db()).toBeNull();
  expect(store.state()).toEqual({ state: "error", error: `cannot open the database at ${join(root, "store", "calls.db")}: database is locked` });
  expect(store.status()).toMatchObject({ state: "error", error: expect.stringContaining("database is locked") });
  store.wake(); // no database yet: nothing happens
  for (let i = 0; i < 100 && store.state().state !== "ok"; i++) await Bun.sleep(5);
  expect(store.state()).toEqual({ state: "ok" });
  expect(logs.some((l) => l.includes("trying again in 1 s"))).toBe(true);
  expect(logs).toContain(`database open at ${join(root, "store", "calls.db")} after 2 failed attempt(s)`);
  for (let i = 0; i < 100 && ingested.length === 0; i++) await Bun.sleep(5);
  expect(ingested).toEqual(["meet:page-1"]);
  expect((store.db()!.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(1000);
  expect(store.status()).toEqual({ state: "ok" });
  const db = store.db()!;
  await store.stop();
  expect(store.db()).toBeNull();
  expect(() => db.query("SELECT 1").get()).toThrow(); // closed
});

test("a database file replaced or removed under the open store is reopened: the next ingest lands in the new file", async () => {
  // Found in review 2026-09-27: `import-db --force` renamed a copy over calls.db while the daemon ran; with upstream
  // SQLite the store kept writing into the orphaned inode and marked db.json ingested, so those calls were never
  // ingested again; with Apple's SQLite it failed with SQLITE_IOERR_VNODE, retried hourly, forever.
  const callsDir = join(root, "replaced-calls");
  const dbPath = join(root, "replaced", "calls.db");
  mkdirSync(join(root, "replaced"), { recursive: true });
  const logs: string[] = [];
  const ingested: string[] = [];
  const store = new Store({ dbPath, callsDir, log: (l) => logs.push(l), outboxEveryMs: 60_000, outboxBackoffMs: [0] });
  store.onIngested((id) => ingested.push(id));
  published(callsDir, "before");
  store.start();
  for (let i = 0; i < 100 && ingested.length === 0; i++) await Bun.sleep(5);
  expect(ingested).toEqual(["meet:before"]);
  const first = store.db()!;

  // What import-db --force does: a copy renamed over the target (another inode), its -wal/-shm removed.
  const copy = join(root, "replaced", "import.tmp");
  const other = fresh(copy);
  other.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  other.close();
  for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  renameSync(copy, dbPath);

  published(callsDir, "after");
  await store.outbox.run();
  expect(ingested).toEqual(["meet:before", "meet:after"]);
  expect(logs).toContain(`the database file ${dbPath} was replaced under the open connection: closing it and opening the file again`);
  expect(() => first.query("SELECT 1").get()).toThrow(); // the old connection is closed
  expect(store.db()).not.toBe(first);
  // A fresh connection (the CLI, MCP) sees the call: it went into the file at db_path, not into the replaced one.
  const reader = new Database(dbPath, { readonly: true });
  expect(reader.query("SELECT id FROM calls ORDER BY id").all()).toEqual([{ id: "meet:after" }]);
  reader.close();
  expect(json(join(callsDir, "after", "db.json"))).toMatchObject({ id: "meet:after" });

  // The file removed: reopened (a new, empty database), before an AI pass or a lookup uses the old one.
  rmSync(dbPath, { force: true });
  for (const suffix of ["-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  const again = store.db()!;
  expect(existsSync(dbPath)).toBe(true);
  expect(again.query("SELECT count(*) AS n FROM calls").get()).toEqual({ n: 0 });
  expect(logs.filter((l) => l.includes("is gone under the open connection"))).toHaveLength(1);

  // SQLite itself saying the file moved (Apple's SQLite: SQLITE_IOERR_VNODE) reopens it too.
  expect(store.revalidate(Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_VNODE" }))).toBe(true);
  expect(store.db()).not.toBe(again);
  expect(store.state()).toEqual({ state: "ok" });
  await store.stop();
});

test("a commit whose database file was replaced meanwhile writes no db.json: the call stays pending and is written again", async () => {
  const callsDir = join(root, "moved-commit");
  const dir = published(callsDir, "page-1");
  const db = fresh();
  let current = false;
  const errors: unknown[] = [];
  const box = new Outbox({ callsDir, db: () => db, log: () => {}, backoffMs: [0], stillCurrent: () => current, onDbError: (e) => errors.push(e) });
  await box.run();
  expect(json(join(dir, "db.json"))).toEqual({ pending: true });
  expect(box.status()).toMatchObject({ pending: 1, lastError: "the database file was replaced while the call was written" });
  expect(errors).toHaveLength(1);
  current = true;
  await box.run();
  expect(json(join(dir, "db.json"))).toMatchObject({ id: "meet:page-1" });
});

test("in the daemon: hooks started after the store hear of the first ingest; POST /v2/store/retry clears refused calls", async () => {
  const base = join(root, "in-daemon");
  const env = {
    HOME: join(base, "home"), MEET_ASSISTANT_HOME: join(base, "data"), MEET_ASSISTANT_CONFIG_DIR: join(base, "config"), MEET_ASSISTANT_EXTENSION_DIR: join(base, "ext"),
    HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
  };
  mkdirSync(env.MEET_ASSISTANT_CONFIG_DIR, { recursive: true });
  writeFileSync(join(env.MEET_ASSISTANT_CONFIG_DIR, "secret"), "s3cret\n");
  writeFileSync(join(env.MEET_ASSISTANT_CONFIG_DIR, "config.json"), JSON.stringify({ llm_provider: "none", embed_provider: "none", auto_update: false }));
  const callsDir = join(env.MEET_ASSISTANT_HOME, "recordings");
  published(callsDir, "while-down"); // published while no daemon ran
  const refused = published(callsDir, "refused", { code: "rrr-rrrr-rrr" });
  writeFileSync(join(refused, "db.json"), JSON.stringify({ error: "a bug", hash: sha(join(refused, "transcript.json")), at: "x", version: VERSION }));
  const seen: string[] = [];
  const daemon = await startDaemon({
    env, home: env.HOME, port: 0, log: () => {},
    hooks: { startAiWorker: (ctx) => ctx.store.onIngested((id) => seen.push(id)) },
  });
  try {
    for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
    expect(seen).toEqual(["meet:while-down"]);
    const url = `http://127.0.0.1:${daemon.ctx.recorder.port()}/v2/store/retry`;
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    expect(await (await fetch(url, { method: "POST", headers: { authorization: "Bearer s3cret" } })).json()).toEqual({ retried: ["refused"] });
    for (let i = 0; i < 200 && seen.length < 2; i++) await Bun.sleep(10);
    expect(seen).toEqual(["meet:while-down", "meet:refused"]);

    // `meet-assistant hide`: the meetings page (the directory-based list) leaves the call out and its detail says so.
    const get = async (path: string) => (await fetch(`http://127.0.0.1:${daemon.ctx.recorder.port()}${path}`, { headers: { authorization: "Bearer s3cret" } })).json();
    const ids = async () => ((await get("/v2/calls")) as { calls: { id: string }[] }).calls.map((c) => c.id).sort();
    expect(await ids()).toEqual(["refused", "while-down"]);
    expect("hidden" in (await get("/v2/calls/while-down"))).toBe(false);
    daemon.ctx.store.db()!.run("UPDATE calls SET hidden = 1, hidden_reason = 'duplicate', duplicate_of = 'meet:refused' WHERE id = 'meet:while-down'");
    expect(await ids()).toEqual(["refused"]);
    expect(await get("/v2/calls/while-down")).toMatchObject({ dbId: "meet:while-down", hidden: { reason: "duplicate", duplicateOf: "meet:refused" } });
    daemon.ctx.store.db()!.run("UPDATE calls SET hidden = 0, hidden_reason = NULL, duplicate_of = NULL WHERE id = 'meet:while-down'");
    expect(await ids()).toEqual(["refused", "while-down"]);
  } finally {
    await daemon.stop();
  }
});

test("transcript.json → the database's transcript: a chat turn's via becomes the sentence's kind, speech has none", () => {
  const t = transcriptOf({ page: "p", turns: 2 });
  t.turns.push({ index: 2, text: "https://example.com/x", speakerId: 1, speakerName: "Anna Test", startTime: 30, endTime: 30, sentiment: null, stream: "chat", via: "chat" });
  t.turns.push({ index: 3, text: "only you", speakerId: 0, speakerName: "Vadim Test", startTime: 40, endTime: 40, sentiment: null, stream: "chat", via: "chat_private" });
  const m = toMeetingTranscript("meet:p", t, null);
  expect(m.turns.map((u) => u.kind)).toEqual([null, null, "chat", "chat_private"]);
});
