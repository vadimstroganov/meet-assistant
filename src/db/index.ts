import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ChatKind } from "../core/chat";
// Imported as text so the release bundle carries the schema: nothing is read from next to the module at run time.
import SCHEMA_SQL from "./schema.sql" with { type: "text" };

// Kept as a literal on one line: release tooling reads it from the source text.
export const CURRENT_SCHEMA_VERSION = 12;

/** How long an opener waits for another connection's lock by default: commands may wait. */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export interface OpenDbOptions {
  /**
   * The busy timeout, which also bounds the (synchronous) retries of the switch to WAL. The daemon's event loop may
   * not stall for seconds while another process creates the database: the store passes a short one and retries.
   */
  busyTimeoutMs?: number;
}

export function openDb(path: string, opts: OpenDbOptions = {}): Database {
  if (path !== ":memory:" && path !== "") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const busyTimeoutMs = Math.max(0, Math.round(opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
  const db = new Database(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    enableWal(db, busyTimeoutMs);
    db.exec("PRAGMA foreign_keys = ON;");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

const isBusy = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "SQLITE_BUSY";

/**
 * Switching a new database to WAL needs an exclusive lock, and SQLite refuses it at once (without the busy handler)
 * when another connection is doing the same: two processes creating the database together (the daemon and an MCP
 * server at login, say) retry here for up to the busy timeout instead of one of them failing.
 */
function enableWal(db: Database, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      if (!isBusy(error) || Date.now() > deadline) throw error;
      Bun.sleepSync(10 + Math.random() * 40);
    }
  }
}

/** Read-only connection for diagnostics: does NOT create the database directory or file
 *  and does not permit DDL, so `doctor` cannot "repair" or create a database it was only
 *  meant to inspect. A missing or unreadable file raises an exception. */
export function openDbReadonly(path: string): Database {
  const db = new Database(path, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

/**
 * Columns added to `calls` after its original schema shipped, in the order they are appended. Existing databases get
 * the missing ones by an idempotent ALTER in migrate(), so fresh and migrated databases end up with the same columns.
 * Additive only: a column is never dropped or renamed in the release that stops using it (an older version must keep
 * running on a newer schema, docs/design-v2.md §6).
 */
export const ADDED_CALL_COLUMNS: readonly { name: string; decl: string }[] = [
  { name: "action_items", decl: "TEXT" },
  { name: "summary_model", decl: "TEXT" },
  { name: "summarized_at", decl: "TEXT" },
  { name: "summary_error", decl: "TEXT" },
  { name: "indexed_at", decl: "TEXT" }, // vector-index state
  { name: "indexed_hash", decl: "TEXT" },
  { name: "promises_pushed_at", decl: "TEXT" }, // inert since v9: the commitment push is gone
  { name: "promises_error", decl: "TEXT" }, // inert since v9
  // v9
  { name: "source", decl: "TEXT" }, // where the transcript came from: recorder, fireflies (legacy), files (legacy)
  { name: "language", decl: "TEXT" }, // the language the call was transcribed in (ISO 639-1)
  { name: "meeting_code", decl: "TEXT" }, // Meet's code, e.g. abc-defg-hij (lower-case)
  { name: "hidden", decl: "INTEGER NOT NULL DEFAULT 0" }, // excluded from lists, search and MCP by default
  { name: "hidden_reason", decl: "TEXT" }, // e.g. duplicate, test, user
  { name: "duplicate_of", decl: "TEXT" }, // the visible call this one duplicates
  { name: "transcript_hash", decl: "TEXT" }, // upsertTranscript: sha256 over the turns' (speaker, text, start)
  { name: "summary_hash", decl: "TEXT" }, // the transcript_hash the saved summary was made from
  { name: "summary_attempts", decl: "INTEGER NOT NULL DEFAULT 0" },
  { name: "summary_next_at", decl: "TEXT" }, // not before this ISO time (per-call backoff)
  { name: "summary_error_kind", decl: "TEXT" }, // SummaryFailureKind of the last failure
  { name: "summary_usage", decl: "TEXT" }, // JSON: tokens, duration of the last summary
  { name: "gaps", decl: "TEXT" }, // JSON: stretches the recorder could not transcribe
  // v11
  { name: "summary_redo", decl: "TEXT" }, // reserved transcript revision
  { name: "summarized_redo", decl: "TEXT" }, // reserved notes revision
  // v12
  { name: "deletion_token", decl: "TEXT" }, // distinguishes a deleted row from a new row under the same id
];

/**
 * The Meet code of a meeting link: its last path segment, lower-case (`https://meet.google.com/ABC-defg-hij?x=1` →
 * `abc-defg-hij`); null when there is none.
 */
export function meetingCodeFromLink(link: string | null | undefined): string | null {
  // Only Google Meet codes ("abc-defg-hij"): a Zoom or Teams link's last path segment is not a meeting code, and two such
  // segments ("0", a numeric id) must never look like the same meeting to the duplicate detection.
  if (!link) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(link) ? link : `https://${link}`);
  } catch {
    return null;
  }
  if (url.hostname.toLowerCase() !== "meet.google.com") return null;
  const segment = url.pathname.split("/").filter((part) => part.trim() !== "").at(-1)?.trim().toLowerCase() ?? "";
  return /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/u.test(segment) ? segment : null;
}

export interface MigrateResult {
  /** user_version before. */
  from: number;
  /** user_version after (unchanged for a newer database). */
  to: number;
  /** The database is newer than this code: it was left as it is. */
  newer: boolean;
}

export interface MigrateOpts {
  /** Where the newer-database warning goes (stderr by default: stdout may be the MCP protocol). */
  log?: (line: string) => void;
}

/**
 * Brings the schema up to CURRENT_SCHEMA_VERSION. Idempotent, and safe when several processes open the same database
 * at once (the daemon and an MCP server at login): everything runs inside one BEGIN IMMEDIATE transaction, and the
 * version and the columns are read inside it, so a second migrator waits for the first and then finds nothing to do.
 * A database newer than this code is left untouched with a warning, never an error: an older version keeps running on
 * a newer schema because migrations are additive.
 */
export function migrate(db: Database, opts: MigrateOpts = {}): MigrateResult {
  const log = opts.log ?? ((line: string) => console.error(line));
  if (db.inTransaction) return migrateSteps(db, log);
  // Fast path with no write lock: a read command or an MCP start on an up-to-date database must not queue behind the
  // daemon's writers. Anything missing is (re)checked inside BEGIN IMMEDIATE below.
  const current = userVersion(db);
  if (current > CURRENT_SCHEMA_VERSION) {
    log(`database schema ${current} is newer than this version of meet-assistant (${CURRENT_SCHEMA_VERSION}); leaving it as it is`);
    return { from: current, to: current, newer: true };
  }
  if (current === CURRENT_SCHEMA_VERSION && upToDate(db)) return { from: current, to: current, newer: false };
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = migrateSteps(db, log);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // the transaction is already gone; the original error says why
    }
    throw error;
  }
}

function upToDate(db: Database): boolean {
  const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all() as { name: string }[]).map((r) => r.name));
  if (!tables.has("calls") || !tables.has("idx_calls_hidden")) return false;
  const columns = columnsOf(db, "calls");
  return ADDED_CALL_COLUMNS.every((col) => columns.has(col.name));
}

function userVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function columnsOf(db: Database, table: string): Set<string> {
  return new Set((db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
}

function migrateSteps(db: Database, log: (line: string) => void): MigrateResult {
  const before = userVersion(db);
  if (before > CURRENT_SCHEMA_VERSION) {
    log(`database schema ${before} is newer than this version of meet-assistant (${CURRENT_SCHEMA_VERSION}); leaving it as it is`);
    return { from: before, to: before, newer: true };
  }

  if (before < 12) db.exec("DROP TRIGGER IF EXISTS calls_fts_au");
  db.exec(SCHEMA_SQL);

  // Add missing `calls` columns (a no-op once present).
  const existing = columnsOf(db, "calls");
  for (const col of ADDED_CALL_COLUMNS) {
    if (!existing.has(col.name)) db.exec(`ALTER TABLE calls ADD COLUMN ${col.name} ${col.decl}`);
  }

  // Date-window / "newest first" indexes. Built here, not in schema.sql: their columns may be ALTER-added above, and a
  // legacy `calls` table may even lack meeting_date (CREATE TABLE IF NOT EXISTS is a no-op when the table exists).
  const cols = columnsOf(db, "calls");
  if (cols.has("meeting_date")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_calls_meeting_date ON calls (meeting_date DESC);");
    if (cols.has("summarized_at")) {
      db.exec("CREATE INDEX IF NOT EXISTS idx_calls_summarized ON calls (summarized_at, meeting_date);");
    }
    if (cols.has("hidden")) {
      db.exec("CREATE INDEX IF NOT EXISTS idx_calls_hidden ON calls (hidden, meeting_date DESC);");
    }
  }

  const version = before;
  // One-time: drop any summary text imported from Fireflies (it mangles names);
  // only AI-generated summaries are surfaced from now on. Guarded by user_version
  // so it runs once and never wipes a generated summary on later migrations.
  if (version < 1) {
    db.exec("UPDATE calls SET overview = NULL, short_summary = NULL, summary_json = NULL");
    db.exec("PRAGMA user_version = 1");
  }
  if (version < 2) {
    // Backfill calls_fts for rows that predate it (the triggers keep it current going forward).
    db.exec("DELETE FROM calls_fts");
    db.exec(
      `INSERT INTO calls_fts(call_id, content)
       SELECT id, coalesce(title,'')||' '||coalesce(overview,'')||' '||coalesce(short_summary,'')||' '||coalesce(action_items,'')||' '||coalesce(summary_json,'') FROM calls`
    );
    db.exec("PRAGMA user_version = 2");
  }
  if (version < 3) {
    // Backfill the trigram index for rows that predate it; the dedicated
    // sentences_trigram_* triggers keep it current from here on.
    db.exec("INSERT INTO sentences_trigram(sentences_trigram) VALUES('rebuild')");
    db.exec("PRAGMA user_version = 3");
  }
  if (version < 4) {
    // chunks/summary_vectors/embed_meta/query_cache are created by schema.sql above;
    // nothing to backfill (the index command populates them). Just bump the version.
    db.exec("PRAGMA user_version = 4");
  }
  if (version < 5) { db.exec("PRAGMA user_version = 5"); } // indexed_hash added via ADDED_CALL_COLUMNS ALTER
  if (version < 6) {
    // embed_meta isn't in ADDED_CALL_COLUMNS (that's for `calls`); add vec_version
    // (the matrix-cache invalidation counter) idempotently to pre-existing tables.
    if (!columnsOf(db, "embed_meta").has("vec_version")) db.exec("ALTER TABLE embed_meta ADD COLUMN vec_version INTEGER NOT NULL DEFAULT 0");
    db.exec("PRAGMA user_version = 6");
  }
  if (version < 7) {
    // headline_vectors / summary_bullets are created by schema.sql (db.exec(schema)
    // at the top of migrate, CREATE TABLE IF NOT EXISTS). Nothing to backfill — the
    // index command populates them (INDEX_SCHEME bump forces a full reindex). Just bump.
    db.exec("PRAGMA user_version = 7");
  }
  if (version < 8) {
    // embed_meta.provider: who built the index stored in the database. Existing rows
    // remain NULL (provider unknown) — this is NOT a reason to reindex, so there is no
    // backfill: the next index run writes the actual provider.
    if (!columnsOf(db, "embed_meta").has("provider")) db.exec("ALTER TABLE embed_meta ADD COLUMN provider TEXT");
    db.exec("PRAGMA user_version = 8");
  }
  if (version < 9) {
    // The v9 columns are ALTER-added above. Backfills:
    // - source: every row so far came from the legacy archive. Its ids carry no prefix (Fireflies transcript ids);
    //   the files provider's were `local:<hash>`. Recorder rows (`meet:<page>`) are written with their source.
    db.exec("UPDATE calls SET source = 'fireflies' WHERE source IS NULL AND instr(id, ':') = 0");
    db.exec("UPDATE calls SET source = 'files' WHERE source IS NULL AND id LIKE 'local:%'");
    // - meeting_code: from meeting_link, for matching recorder calls to archived ones (a very old table may lack it).
    if (cols.has("meeting_link")) {
      const links = db.query("SELECT id, meeting_link FROM calls WHERE meeting_code IS NULL AND meeting_link IS NOT NULL").all() as { id: string; meeting_link: string }[];
      const setCode = db.prepare("UPDATE calls SET meeting_code = ? WHERE id = ?");
      for (const row of links) {
        const code = meetingCodeFromLink(row.meeting_link);
        if (code !== null) setCode.run(code, row.id);
      }
    }
    // - hidden, summary_attempts: their column default (0).
    // - transcript_hash and summary_hash stay NULL: the hash is computed when a transcript is (re)written
    //   (upsertTranscript). NOTE for the summary worker: a call with summarized_at set and BOTH hashes NULL is an
    //   archived summary, NOT pending; "pending" means summary_hash IS NOT transcript_hash only once transcript_hash
    //   exists (or summarized_at IS NULL). Otherwise the upgrade would re-summarize the whole archive.
    db.exec("PRAGMA user_version = 9");
  }
  if (version < 10) {
    // sentences.kind: NULL for speech, "chat" / "chat_private" for a message typed into the call's chat. schema.sql has
    // it for fresh tables; an older table gets it here. Nothing to backfill: transcripts from before carry no chat.
    if (!columnsOf(db, "sentences").has("kind")) db.exec("ALTER TABLE sentences ADD COLUMN kind TEXT");
    db.exec("PRAGMA user_version = 10");
  }
  if (version < 11) db.exec("PRAGMA user_version = 11"); // the revision columns are added by ADDED_CALL_COLUMNS
  if (version < 12) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS archive_identity (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        token TEXT NOT NULL
      );
      INSERT OR IGNORE INTO archive_identity (id, token) VALUES (1, lower(hex(randomblob(16))));
      CREATE TRIGGER IF NOT EXISTS calls_deletion_token AFTER INSERT ON calls
      BEGIN
        UPDATE calls SET deletion_token = lower(hex(randomblob(16))) WHERE id = new.id;
      END;
      UPDATE calls SET deletion_token = lower(hex(randomblob(16))) WHERE deletion_token IS NULL;
      PRAGMA user_version = 12;
    `);
  }
  return { from: before, to: CURRENT_SCHEMA_VERSION, newer: false };
}

export interface CallRow {
  id: string;
  title: string | null;
  meeting_date: string | null;
  duration: number | null;
  host_email: string | null;
  organizer_email: string | null;
  meeting_link: string | null;
  calendar_type: string | null;
  transcript_url: string | null;
  overview: string | null;
  short_summary: string | null;
  summary_json: string | null;
  action_items: string | null;
  summary_model: string | null;
  summarized_at: string | null;
  summary_error: string | null;
  indexed_at: string | null;
  indexed_hash: string | null;
  fireflies_created_at: string | null;
  synced_at: string | null;
  source: string | null;
  language: string | null;
  meeting_code: string | null;
  hidden: number;
  hidden_reason: string | null;
  duplicate_of: string | null;
  transcript_hash: string | null;
  summary_hash: string | null;
  summary_redo: string | null;
  summarized_redo: string | null;
  summary_attempts: number;
  summary_next_at: string | null;
  summary_error_kind: string | null;
  summary_usage: string | null;
  gaps: string | null;
}

export interface SentenceRow {
  idx: number;
  speaker_id: number | null;
  speaker_name: string | null;
  text: string;
  start_time: number | null;
  end_time: number | null;
  sentiment: string | null;
  /** NULL for speech; "chat" / "chat_private" for a chat message (schema v10). */
  kind: ChatKind | null;
}
