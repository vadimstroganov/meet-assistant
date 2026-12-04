import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BUSY_TIMEOUT_MS, openDb, migrate } from "../src/db";

function fresh() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

test("migrate creates core tables", () => {
  const db = fresh();
  const names = db
    .query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r: any) => r.name);
  expect(names).toContain("calls");
  expect(names).toContain("speakers");
  expect(names).toContain("sentences");
  expect(names).toContain("participants");
  expect(names).toContain("sync_state");
});

test("migrate is idempotent", () => {
  const db = openDb(":memory:");
  migrate(db);
  expect(() => migrate(db)).not.toThrow();
});

test("FTS index is populated by insert trigger", () => {
  const db = fresh();
  db.run("INSERT INTO calls (id, title) VALUES ('c1', 'Standup')");
  db.run(
    "INSERT INTO sentences (call_id, idx, speaker_id, speaker_name, text, start_time, end_time) VALUES ('c1', 0, 1, 'Test User', 'we discussed the billing migration', 0, 2)"
  );
  const hit = db
    .query("SELECT rowid FROM sentences_fts WHERE sentences_fts MATCH 'billing'")
    .all();
  expect(hit.length).toBe(1);
});

test("FTS index follows deletes", () => {
  const db = fresh();
  db.run("INSERT INTO calls (id) VALUES ('c1')");
  db.run(
    "INSERT INTO sentences (id, call_id, idx, speaker_name, text, start_time, end_time) VALUES (10, 'c1', 0, 'V', 'alpha beta', 0, 1)"
  );
  db.run("DELETE FROM sentences WHERE id = 10");
  const hit = db
    .query("SELECT rowid FROM sentences_fts WHERE sentences_fts MATCH 'alpha'")
    .all();
  expect(hit.length).toBe(0);
});

test("openDb sets busy_timeout so concurrent writers wait", () => {
  const db = openDb(":memory:");
  expect((db.query("PRAGMA busy_timeout").get() as any).timeout).toBe(DEFAULT_BUSY_TIMEOUT_MS);
});

test("openDb with a short busy timeout gives up that soon when another connection holds a new database", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-open-db-"));
  try {
    const path = join(dir, "calls.db");
    // Another opener is creating the database: it holds an exclusive lock, so the switch to WAL cannot happen yet.
    const other = new Database(path);
    other.exec("BEGIN EXCLUSIVE; CREATE TABLE t (x);");
    const started = Date.now();
    expect(() => openDb(path, { busyTimeoutMs: 100 })).toThrow();
    expect(Date.now() - started).toBeLessThan(2_000); // not the default 5 s: the daemon's loop is not held
    other.exec("COMMIT");
    other.close();
    const db = openDb(path, { busyTimeoutMs: 100 });
    expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(100);
    expect((db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
