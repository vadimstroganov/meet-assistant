import { test, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION, meetingCodeFromLink, openDb, migrate } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { REPO_ROOT, transcript, turn } from "./helpers";

test("migrate adds the summary columns", () => {
  const db = openDb(":memory:");
  migrate(db);
  const cols = (db.query("PRAGMA table_info(calls)").all() as { name: string }[]).map((c) => c.name);
  for (const c of ["action_items", "summary_model", "summarized_at", "summary_error"]) {
    expect(cols).toContain(c);
  }
});

test("migrate clears legacy Fireflies summary exactly once", () => {
  const db = openDb(":memory:");
  // Simulate a pre-existing DB created before this feature: a calls table with
  // a Fireflies-imported overview and user_version still 0.
  db.exec("CREATE TABLE calls (id TEXT PRIMARY KEY, title TEXT, overview TEXT, short_summary TEXT, summary_json TEXT)");
  db.exec("INSERT INTO calls (id, overview) VALUES ('C1', 'legacy mangled overview')");

  migrate(db);
  expect((db.query("SELECT overview FROM calls WHERE id='C1'").get() as any).overview).toBeNull();
  // The legacy-clear guard (version < 1) ran; migrate then advances to the
  // current schema version (vector tables, indexed_at, indexed_hash, vec_version,
  // headline_vectors/summary_bullets, embed_meta.provider, the v9 call columns).
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(CURRENT_SCHEMA_VERSION);

  // A subsequent migrate must NOT wipe an AI-generated summary.
  db.exec("UPDATE calls SET overview='our generated summary', summarized_at='2026-05-29T00:00:00.000Z' WHERE id='C1'");
  migrate(db);
  expect((db.query("SELECT overview FROM calls WHERE id='C1'").get() as any).overview).toBe("our generated summary");
});

test("migrate creates calls_fts and backfills existing summaries", () => {
  const db = openDb(":memory:"); migrate(db);
  const cols = (db.query("PRAGMA table_info(calls)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("overview");
  // calls_fts exists and is queryable
  expect(() => db.query("SELECT count(*) n FROM calls_fts").get()).not.toThrow();
});

test("migrate creates sentences_trigram and backfills it from existing sentences", () => {
  const db = openDb(":memory:");
  migrate(db);
  // table exists and is queryable
  expect(() => db.query("SELECT count(*) n FROM sentences_trigram").get()).not.toThrow();
  // inserting a sentence keeps the trigram index in sync via triggers
  upsertTranscript(db, transcript({
    id: "MG1", title: "t", meetingDate: "2026-05-28T09:00:00.000Z", duration: 1,
    speakers: [{ id: 1, name: "V" }],
    turns: [turn(0, "discussed coauthorship", { speakerName: "V", speakerId: 1, startTime: 0, endTime: 1 })],
  }), "2026-05-29T00:00:00.000Z");
  const n = (db.query("SELECT count(*) n FROM sentences_trigram WHERE sentences_trigram MATCH '\"author\"'").get() as any).n;
  expect(n).toBe(1); // 'author' is an INNER substring of 'coauthorship'
});

test("migrate backfills sentences_trigram for rows that predate the index (version<3 rebuild)", () => {
  const db = openDb(":memory:");
  migrate(db);
  // Seed sentences (triggers populate the trigram index), then simulate a DB that
  // predates the trigram index: empty it and roll user_version back to 2.
  upsertTranscript(db, transcript({
    id: "BF1", title: "t", meetingDate: "2026-05-28T09:00:00.000Z", duration: 1,
    speakers: [{ id: 1, name: "V" }],
    turns: [turn(0, "discussed the billing migration", { speakerName: "V", speakerId: 1, startTime: 0, endTime: 1 })],
  }), "2026-05-29T00:00:00.000Z");
  db.exec("INSERT INTO sentences_trigram(sentences_trigram) VALUES('delete-all')");
  db.exec("PRAGMA user_version = 2");
  expect((db.query("SELECT count(*) n FROM sentences_trigram WHERE sentences_trigram MATCH '\"illin\"'").get() as any).n).toBe(0);

  migrate(db); // version<3 step runs the 'rebuild' backfill over the pre-existing sentence

  expect((db.query("SELECT count(*) n FROM sentences_trigram WHERE sentences_trigram MATCH '\"illin\"'").get() as any).n).toBe(1);
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(CURRENT_SCHEMA_VERSION);
});

test("migrate creates vector tables and the indexed_at column", () => {
  const db = openDb(":memory:"); migrate(db);
  for (const t of ["chunks", "summary_vectors", "embed_meta", "query_cache"])
    expect(() => db.query(`SELECT count(*) n FROM ${t}`).get()).not.toThrow();
  const cols = (db.query("PRAGMA table_info(calls)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("indexed_at");
});

test("migrate adds indexed_hash column (version 5)", () => {
  const db = openDb(":memory:"); migrate(db);
  const cols = (db.query("PRAGMA table_info(calls)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("indexed_hash");
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(CURRENT_SCHEMA_VERSION);
});

test("migrate adds vec_version to embed_meta (version 6)", () => {
  const db = openDb(":memory:"); migrate(db);
  expect(() => db.query("SELECT vec_version FROM embed_meta").get()).not.toThrow();
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBeGreaterThanOrEqual(6);
});

test("migrate creates headline_vectors and summary_bullets, user_version >= 7", () => {
  const db = openDb(":memory:"); migrate(db);
  const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name));
  expect(tables.has("headline_vectors")).toBe(true);
  expect(tables.has("summary_bullets")).toBe(true);
  // summary_bullets allows multiple rows per call (composite PK)
  db.exec("INSERT INTO summary_bullets(call_id, ord, embedding) VALUES ('C',0,x'00'),('C',1,x'01')");
  expect((db.query("SELECT count(*) n FROM summary_bullets WHERE call_id='C'").get() as any).n).toBe(2);
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBeGreaterThanOrEqual(7);
});

test("migrate keeps the inert promise push columns (idempotent ALTER; old code still reads them)", () => {
  const db = openDb(":memory:"); migrate(db);
  const cols = (db.query("PRAGMA table_info(calls)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("promises_pushed_at");
  expect(cols).toContain("promises_error");
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(CURRENT_SCHEMA_VERSION);
});

test("migrate adds embed_meta.provider (version 8) and keeps it NULL for legacy rows", () => {
  const db = openDb(":memory:");
  // Pre-existing v7 embed_meta: no provider column, index already built.
  db.exec("CREATE TABLE embed_meta (id INTEGER PRIMARY KEY CHECK (id = 1), model TEXT, dim INTEGER, vec_version INTEGER NOT NULL DEFAULT 0)");
  db.exec("INSERT INTO embed_meta(id, model, dim, vec_version) VALUES (1,'voyage-4',1024,42)");
  db.exec("PRAGMA user_version = 7");

  migrate(db);

  const row = db.query("SELECT model, dim, provider, vec_version FROM embed_meta WHERE id=1").get();
  // NULL provider means "unknown", not "incompatible": no reindex should occur.
  expect(row).toEqual({ model: "voyage-4", dim: 1024, provider: null, vec_version: 42 });
  const versionRow = db.query("PRAGMA user_version").get() as { user_version: number }; // PRAGMA always returns this shape
  expect(versionRow.user_version).toBe(CURRENT_SCHEMA_VERSION);

  migrate(db); // idempotency: repeating ALTER must not fail or modify data
  expect(db.query("SELECT model, dim, provider, vec_version FROM embed_meta WHERE id=1").get())
    .toEqual({ model: "voyage-4", dim: 1024, provider: null, vec_version: 42 });
});

test("a migrated legacy database has the same column order as a fresh one", () => {
  // importDb compares the migrated database's COLUMN ORDER with the schema.sql reference
  // (validateCurrentSchema). ALTER always appends a column, so a new column in schema.sql
  // must be last — otherwise import-db breaks precisely for the databases it is meant
  // to handle.
  const fresh = openDb(":memory:"); migrate(fresh);
  const legacy = openDb(":memory:");
  legacy.exec("CREATE TABLE embed_meta (id INTEGER PRIMARY KEY CHECK (id = 1), model TEXT, dim INTEGER, vec_version INTEGER NOT NULL DEFAULT 0)");
  legacy.exec("PRAGMA user_version = 7");
  migrate(legacy);

  const columnNames = (rows: unknown[]) => {
    const columns = rows as { name: string }[]; // PRAGMA table_info: one row per column, name field
    return columns.map((c) => c.name);
  };
  expect(columnNames(legacy.query("PRAGMA table_info(embed_meta)").all()))
    .toEqual(columnNames(fresh.query("PRAGMA table_info(embed_meta)").all()));
});

// ---- schema v9 ---------------------------------------------------------------------------------------------------------

const V9_COLUMNS = [
  "source", "language", "meeting_code", "hidden", "hidden_reason", "duplicate_of", "transcript_hash", "summary_hash",
  "summary_attempts", "summary_next_at", "summary_error_kind", "summary_usage", "gaps",
];
const ADDED_FROM_V8 = [...V9_COLUMNS, "summary_redo", "summarized_redo", "deletion_token"];
const columns = (db: Database, table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

test.each([10, 11])("v%d upgrades to v12 with stable archive and row identities and inert revision columns", (version) => {
  const db = openDb(":memory:");
  try {
    migrate(db);
    db.exec("DROP TRIGGER calls_deletion_token; DROP TABLE archive_identity; ALTER TABLE calls DROP COLUMN deletion_token;");
    if (version === 10) db.exec("ALTER TABLE calls DROP COLUMN summarized_redo; ALTER TABLE calls DROP COLUMN summary_redo;");
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec("INSERT INTO calls (id, title) VALUES ('old', 'Original title')");
    // The old broad trigger must be replaced even when its name already exists.
    db.exec("DROP TRIGGER calls_fts_au; CREATE TRIGGER calls_fts_au AFTER UPDATE ON calls BEGIN SELECT 1; END;");
    expect(migrate(db)).toEqual({ from: version, to: 12, newer: false });
    const archive = () => db.query("SELECT token FROM archive_identity WHERE id = 1").get() as { token: string };
    const row = () => db.query("SELECT deletion_token, summary_redo, summarized_redo FROM calls WHERE id = 'old'").get() as {
      deletion_token: string; summary_redo: string | null; summarized_redo: string | null;
    };
    const original = row();
    const identity = archive();
    expect(identity.token).toMatch(/^[a-f0-9]{32}$/u);
    expect(original).toEqual({ deletion_token: expect.stringMatching(/^[a-f0-9]{32}$/u), summary_redo: null, summarized_redo: null });
    migrate(db);
    expect(archive()).toEqual(identity);
    expect(row()).toEqual(original);
    db.exec("UPDATE calls SET title = 'Changed title' WHERE id = 'old'");
    expect(row()).toEqual(original);
    expect(db.query("SELECT call_id FROM calls_fts WHERE calls_fts MATCH 'Changed'").all()).toEqual([{ call_id: "old" }]);
    const trigger = db.query("SELECT sql FROM sqlite_master WHERE name = 'calls_fts_au'").get() as { sql: string };
    expect(trigger.sql).toContain("AFTER UPDATE OF id, title, overview, short_summary, action_items, summary_json ON calls");
    db.exec("DELETE FROM calls WHERE id = 'old'; INSERT INTO calls (id, title) VALUES ('old', 'Replacement')");
    expect(row().deletion_token).not.toBe(original.deletion_token);
    expect(archive()).toEqual(identity);
    expect(db.query("SELECT call_id FROM calls_fts WHERE calls_fts MATCH 'Replacement'").all()).toEqual([{ call_id: "old" }]);
  } finally { db.close(); }
});

/** A v8 database as the previous release left it: every earlier column, none of v9's. */
function v8Database(): Database {
  const db = openDb(":memory:");
  migrate(db);
  db.exec("DROP TRIGGER calls_deletion_token; DROP TABLE archive_identity;");
  for (const name of ADDED_FROM_V8.slice().reverse()) {
    db.exec("DROP INDEX IF EXISTS idx_calls_hidden");
    db.exec(`ALTER TABLE calls DROP COLUMN ${name}`);
  }
  db.exec("PRAGMA user_version = 8");
  return db;
}

test("CURRENT_SCHEMA_VERSION is 12, a greppable literal", () => {
  expect(CURRENT_SCHEMA_VERSION).toBe(12);
  const source = readFileSync(join(REPO_ROOT, "src", "db", "index.ts"), "utf8");
  expect(source).toMatch(/^export const CURRENT_SCHEMA_VERSION = 12;$/m);
});

test("call columns are appended in the documented order in fresh and upgraded databases", () => {
  const fresh = openDb(":memory:");
  migrate(fresh);
  const names = columns(fresh, "calls");
  expect(names.slice(-ADDED_FROM_V8.length)).toEqual(ADDED_FROM_V8);
  expect(names.slice(0, names.length - ADDED_FROM_V8.length)).toEqual([
    "id", "title", "meeting_date", "duration", "host_email", "organizer_email", "meeting_link", "calendar_type",
    "transcript_url", "overview", "short_summary", "summary_json", "fireflies_created_at", "synced_at",
    "action_items", "summary_model", "summarized_at", "summary_error", "indexed_at", "indexed_hash",
    "promises_pushed_at", "promises_error",
  ]);
  const upgraded = v8Database();
  expect(columns(upgraded, "calls")).not.toContain("hidden");
  expect(migrate(upgraded)).toEqual({ from: 8, to: 12, newer: false });
  expect(columns(upgraded, "calls")).toEqual(names);
  const index = upgraded.query("SELECT sql FROM sqlite_master WHERE name = 'idx_calls_hidden'").get() as { sql: string } | null;
  expect(index?.sql).toBe("CREATE INDEX idx_calls_hidden ON calls (hidden, meeting_date DESC)");
});

test("v9 backfills source and meeting_code, defaults hidden and attempts to 0, and leaves the hashes NULL", () => {
  const db = v8Database();
  const insert = db.prepare("INSERT INTO calls (id, title, meeting_link, summarized_at) VALUES (?, ?, ?, ?)");
  insert.run("01M3C3JFABCDEF", "archived", "https://meet.google.com/ABC-defg-hij?authuser=0", "2026-08-01T00:00:00.000Z");
  insert.run("local:ccd9b4a0f6dd263a", "file", null, null);
  insert.run("meet:mu0page-aaaaaa", "recorded", "https://meet.google.com/xyz-abcd-efg", null);
  insert.run("02NOLINK", "no link", null, null);
  migrate(db);
  const rows = db.query("SELECT id, source, meeting_code, hidden, summary_attempts, transcript_hash, summary_hash FROM calls ORDER BY id").all();
  expect(rows).toEqual([
    { id: "01M3C3JFABCDEF", source: "fireflies", meeting_code: "abc-defg-hij", hidden: 0, summary_attempts: 0, transcript_hash: null, summary_hash: null },
    { id: "02NOLINK", source: "fireflies", meeting_code: null, hidden: 0, summary_attempts: 0, transcript_hash: null, summary_hash: null },
    { id: "local:ccd9b4a0f6dd263a", source: "files", meeting_code: null, hidden: 0, summary_attempts: 0, transcript_hash: null, summary_hash: null },
    { id: "meet:mu0page-aaaaaa", source: null, meeting_code: "xyz-abcd-efg", hidden: 0, summary_attempts: 0, transcript_hash: null, summary_hash: null },
  ]);
  // Idempotent: a second run changes nothing, and never overwrites a value set since.
  db.exec("UPDATE calls SET source = 'recorder', meeting_code = 'kept' WHERE id = 'meet:mu0page-aaaaaa'");
  expect(migrate(db)).toEqual({ from: 12, to: 12, newer: false });
  expect(db.query("SELECT source, meeting_code FROM calls WHERE id = 'meet:mu0page-aaaaaa'").get()).toEqual({ source: "recorder", meeting_code: "kept" });
});

test("meetingCodeFromLink: a Google Meet code, lower-case, without query or fragment; nothing for other links", () => {
  expect(meetingCodeFromLink("https://meet.google.com/ABC-defg-hij?authuser=1#x")).toBe("abc-defg-hij");
  expect(meetingCodeFromLink("https://meet.google.com/abc-defg-hij/")).toBe("abc-defg-hij");
  expect(meetingCodeFromLink("meet.google.com/abc-defg-hij?pli=1")).toBe("abc-defg-hij");
  expect(meetingCodeFromLink("https://meet.google.com/")).toBeNull();
  expect(meetingCodeFromLink("")).toBeNull();
  expect(meetingCodeFromLink(null)).toBeNull();
  expect(meetingCodeFromLink("https://us02web.zoom.us/j/123456789?pwd=x")).toBeNull();
  expect(meetingCodeFromLink("https://teams.microsoft.com/l/meetup-join/19%3ameeting/0")).toBeNull();
  expect(meetingCodeFromLink("https://meet.google.com/lookup/abcdef")).toBeNull();
});

test("a database newer than this code is left untouched with a warning, never an error", () => {
  const db = openDb(":memory:");
  migrate(db);
  db.exec("PRAGMA user_version = 13");
  db.exec("CREATE TABLE future_table (x TEXT)");
  const logs: string[] = [];
  expect(migrate(db, { log: (line) => logs.push(line) })).toEqual({ from: 13, to: 13, newer: true });
  expect(logs).toEqual(["database schema 13 is newer than this version of meet-assistant (12); leaving it as it is"]);
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(13);
  expect(db.inTransaction).toBe(false);
});

test("migrate runs in one transaction: a failure leaves the database exactly as it was", () => {
  const db = openDb(":memory:");
  // An object schema.sql cannot write to makes the migration fail after it created several tables.
  db.exec("CREATE VIEW sync_state AS SELECT 1 AS id, NULL AS last_synced_at");
  expect(() => migrate(db)).toThrow();
  expect(db.inTransaction).toBe(false);
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  expect(tables).toEqual([]);
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
});

test("migrate inside a caller's transaction joins it instead of nesting", () => {
  const db = openDb(":memory:");
  db.transaction(() => migrate(db))();
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(12);
});

test("several processes migrating the same new database at once all succeed and agree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-assistant-migrate-race-"));
  try {
    const path = join(dir, "calls.db");
    const script = join(dir, "migrate.ts");
    writeFileSync(script, `import { migrate, openDb } from ${JSON.stringify(join(REPO_ROOT, "src", "db", "index.ts"))};
const db = openDb(${JSON.stringify(path)});
const result = migrate(db);
db.close();
console.log(JSON.stringify(result));
`);
    const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" }));
    const results = await Promise.all(children.map(async (child) => ({ code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() })));
    for (const result of results) expect(result).toMatchObject({ code: 0, err: "" });
    const outcomes = results.map((result) => JSON.parse(result.out) as { from: number; to: number });
    expect(outcomes.filter((o) => o.from === 0)).toHaveLength(1); // exactly one did the work
    expect(outcomes.every((o) => o.to === 12)).toBe(true);
    const db = openDb(path);
    expect(columns(db, "calls").slice(-ADDED_FROM_V8.length)).toEqual(ADDED_FROM_V8);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("v10 adds sentences.kind to a database from before chat, once, and a fresh database has the same columns", () => {
  const db = openDb(":memory:");
  // A v9 database: the sentences table as it shipped, no kind column.
  db.exec(`CREATE TABLE sentences (id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, idx INTEGER NOT NULL, speaker_id INTEGER,
    speaker_name TEXT, text TEXT NOT NULL, start_time REAL, end_time REAL, sentiment TEXT, UNIQUE (call_id, idx))`);
  db.exec("PRAGMA user_version = 9");
  migrate(db);
  const columns = (d: Database) => (d.query("PRAGMA table_info(sentences)").all() as { name: string }[]).map((c) => c.name);
  expect(columns(db).at(-1)).toBe("kind");
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(12);
  migrate(db); // idempotent: ALTER runs once
  expect(columns(db).filter((c) => c === "kind")).toHaveLength(1);
  const fresh = openDb(":memory:");
  migrate(fresh);
  expect(columns(fresh)).toEqual(columns(db));
});
