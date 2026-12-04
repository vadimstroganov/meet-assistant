-- `calls` as it first shipped. Every later column is appended by migrate() from ADDED_CALL_COLUMNS in
-- src/db/index.ts (ALTER TABLE ADD COLUMN), so a fresh database and a migrated old one have the same columns:
--   action_items, summary_model, summarized_at, summary_error, indexed_at, indexed_hash,
--   promises_pushed_at, promises_error (inert since v9: nothing reads or writes them),
--   v9: source, language, meeting_code, hidden, hidden_reason, duplicate_of, transcript_hash, summary_hash,
--       summary_attempts, summary_next_at, summary_error_kind, summary_usage, gaps
--   v11: summary_redo, summarized_redo
-- sentences.kind (v10) is in the CREATE TABLE below for fresh databases and ALTER-added to older tables by migrate().
-- fireflies_created_at holds any source's creation time (MeetingTranscript.sourceCreatedAt). Columns are never
-- dropped or renamed in the release that stops using them: an older version must still run on a newer schema.
CREATE TABLE IF NOT EXISTS calls (
  id                   TEXT PRIMARY KEY,
  title                TEXT,
  meeting_date         TEXT,
  duration             REAL,
  host_email           TEXT,
  organizer_email      TEXT,
  meeting_link         TEXT,
  calendar_type        TEXT,
  transcript_url       TEXT,
  overview             TEXT,
  short_summary        TEXT,
  summary_json         TEXT,
  fireflies_created_at TEXT,
  synced_at            TEXT
);

CREATE TABLE IF NOT EXISTS speakers (
  call_id    TEXT NOT NULL,
  speaker_id INTEGER NOT NULL,
  name       TEXT,
  PRIMARY KEY (call_id, speaker_id)
);

CREATE TABLE IF NOT EXISTS sentences (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id      TEXT NOT NULL,
  idx          INTEGER NOT NULL,
  speaker_id   INTEGER,
  speaker_name TEXT,
  text         TEXT NOT NULL,
  start_time   REAL,
  end_time     REAL,
  sentiment    TEXT,
  -- NULL for speech; 'chat' or 'chat_private' for a message typed into the call's chat (v10). Appended last, so a
  -- fresh table and an ALTER-migrated one have the same column order.
  kind         TEXT,
  UNIQUE (call_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_sentences_call ON sentences (call_id, idx);
CREATE INDEX IF NOT EXISTS idx_sentences_speaker ON sentences (speaker_name);

CREATE TABLE IF NOT EXISTS participants (
  call_id TEXT NOT NULL,
  email   TEXT,
  name    TEXT
);
CREATE INDEX IF NOT EXISTS idx_participants_call ON participants (call_id);

CREATE TABLE IF NOT EXISTS sync_state (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  last_synced_at  TEXT
);
INSERT OR IGNORE INTO sync_state (id, last_synced_at) VALUES (1, NULL);

CREATE VIRTUAL TABLE IF NOT EXISTS sentences_fts USING fts5(
  text,
  content='sentences',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS sentences_ai AFTER INSERT ON sentences BEGIN
  INSERT INTO sentences_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS sentences_ad AFTER DELETE ON sentences BEGIN
  INSERT INTO sentences_fts(sentences_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER IF NOT EXISTS sentences_au AFTER UPDATE ON sentences BEGIN
  INSERT INTO sentences_fts(sentences_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO sentences_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS sentences_trigram USING fts5(
  text,
  content='sentences',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS sentences_trigram_ai AFTER INSERT ON sentences BEGIN
  INSERT INTO sentences_trigram(rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS sentences_trigram_ad AFTER DELETE ON sentences BEGIN
  INSERT INTO sentences_trigram(sentences_trigram, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER IF NOT EXISTS sentences_trigram_au AFTER UPDATE ON sentences BEGIN
  INSERT INTO sentences_trigram(sentences_trigram, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO sentences_trigram(rowid, text) VALUES (new.id, new.text);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS calls_fts USING fts5(
  call_id UNINDEXED,
  content
);

CREATE TRIGGER IF NOT EXISTS calls_fts_ai AFTER INSERT ON calls BEGIN
  INSERT INTO calls_fts(call_id, content)
  VALUES (new.id, coalesce(new.title,'')||' '||coalesce(new.overview,'')||' '||coalesce(new.short_summary,'')||' '||coalesce(new.action_items,'')||' '||coalesce(new.summary_json,''));
END;

CREATE TRIGGER IF NOT EXISTS calls_fts_ad AFTER DELETE ON calls BEGIN
  DELETE FROM calls_fts WHERE call_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS calls_fts_au AFTER UPDATE OF id, title, overview, short_summary, action_items, summary_json ON calls BEGIN
  DELETE FROM calls_fts WHERE call_id = old.id;
  INSERT INTO calls_fts(call_id, content)
  VALUES (new.id, coalesce(new.title,'')||' '||coalesce(new.overview,'')||' '||coalesce(new.short_summary,'')||' '||coalesce(new.action_items,'')||' '||coalesce(new.summary_json,''));
END;

-- Semantic vectors (round 7): stored as Float32Array BLOBs, searched in-process.
CREATE TABLE IF NOT EXISTS chunks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id    TEXT NOT NULL,
  idx_from   INTEGER NOT NULL,
  idx_to     INTEGER NOT NULL,
  start_time REAL,
  end_time   REAL,
  embedding  BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_call ON chunks (call_id);

CREATE TABLE IF NOT EXISTS summary_vectors (
  call_id   TEXT PRIMARY KEY,
  embedding BLOB NOT NULL
);

-- Headline vector (round 12): title-only embedding per call, a non-diluted
-- "this is the call" signal. Searched in-process like chunks/bullets.
CREATE TABLE IF NOT EXISTS headline_vectors (
  call_id   TEXT PRIMARY KEY,
  embedding BLOB NOT NULL
);

-- Per-bullet summary vectors (round 12): one vector per summary bullet, so a
-- focused topic isn't diluted by the whole overview. summary_vectors (whole)
-- stays for find_related_calls; these are for search.
CREATE TABLE IF NOT EXISTS summary_bullets (
  call_id   TEXT NOT NULL,
  ord       INTEGER NOT NULL,
  embedding BLOB NOT NULL,
  PRIMARY KEY (call_id, ord)
);
CREATE INDEX IF NOT EXISTS idx_summary_bullets_call ON summary_bullets (call_id);

CREATE TABLE IF NOT EXISTS embed_meta (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  model       TEXT,
  dim         INTEGER,
  vec_version INTEGER NOT NULL DEFAULT 0,
  -- Provider that built the index (voyage/openai). NULL = record from before schema 8:
  -- provider unknown, index considered compatible with any provider. In old databases
  -- ALTER adds the column at the end: append new columns only, so column order stays
  -- the same in fresh and migrated databases.
  provider    TEXT
);

CREATE TABLE IF NOT EXISTS query_cache (
  query     TEXT NOT NULL,
  model     TEXT NOT NULL,
  embedding BLOB NOT NULL,
  PRIMARY KEY (query, model)
);

-- Note: the idx_calls_meeting_date / idx_calls_summarized / idx_calls_hidden indexes
-- live in migrate(), guarded by column existence — a pre-existing `calls` table may
-- lack those columns (CREATE TABLE IF NOT EXISTS is a no-op there).
