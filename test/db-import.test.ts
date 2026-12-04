import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION, openDb, migrate } from "../src/db";
import { importDb, readCounts, schemaProblems, ImportError, formatImportReport, IMPORT_FIELDS } from "../src/db/import";
import type { CliDeps } from "../src/cli/deps";
import { runCli } from "../src/cli/registry";
import { loadConfig } from "../src/config";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-import-"));
  tempDirs.add(dir);
  return dir;
}

/** Synthetic source DB: two calls, one with a summary, vectors and embed_meta. */
function seedSource(path: string, opts: { model?: string; dim?: number } = {}): void {
  const db = openDb(path);
  migrate(db);
  db.exec(`INSERT INTO calls (id, title, meeting_date, synced_at, summarized_at, short_summary)
           VALUES ('C1', 'First', '2026-05-01T10:00:00.000Z', '2026-05-02T00:00:00.000Z', '2026-05-02T00:00:00.000Z', 'ss')`);
  db.exec(`INSERT INTO calls (id, title, meeting_date, synced_at)
           VALUES ('C2', 'Second', '2026-05-03T10:00:00.000Z', '2026-05-04T00:00:00.000Z')`);
  const ins = db.prepare("INSERT INTO sentences (call_id, idx, speaker_name, text) VALUES (?, ?, ?, ?)");
  ins.run("C1", 0, "Alice Kim", "discussed the budget");
  ins.run("C1", 1, "Test User", "I will do it by Friday");
  ins.run("C2", 0, "Alice Kim", "second call");
  const vec = Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer);
  db.prepare("INSERT INTO chunks (call_id, idx_from, idx_to, embedding) VALUES (?, ?, ?, ?)").run("C1", 0, 1, vec);
  db.prepare("INSERT INTO summary_vectors (call_id, embedding) VALUES (?, ?)").run("C1", vec);
  db.prepare("INSERT INTO summary_bullets (call_id, ord, embedding) VALUES (?, ?, ?)").run("C1", 0, vec);
  db.prepare("INSERT INTO headline_vectors (call_id, embedding) VALUES (?, ?)").run("C1", vec);
  db.prepare("INSERT INTO query_cache (query, model, embedding) VALUES (?, ?, ?)").run("budget", "voyage-4", vec);
  db.prepare("INSERT OR REPLACE INTO embed_meta (id, model, dim, vec_version) VALUES (1, ?, ?, 42)")
    .run(opts.model ?? "voyage-4", opts.dim ?? 1024);
  db.exec("UPDATE sync_state SET last_synced_at = '2026-05-04T00:00:00.000Z' WHERE id = 1");
  db.close();
}

function seedDeleteJournalSource(path: string): void {
  const seed = `${path}.seed`;
  seedSource(seed);
  const source = new Database(seed, { readonly: true });
  source.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  source.close();
}

function replaceEmbedMetaWithoutVersion(db: Database): void {
  db.exec("DROP TABLE embed_meta");
  db.exec(`CREATE TABLE embed_meta (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             model TEXT,
             dim INTEGER
           )`);
  db.exec("INSERT INTO embed_meta (id, model, dim) VALUES (1, 'voyage-4', 1024)");
}

test("importDb copies every table, marker and vector into the target", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

  expect(report.mismatches).toEqual([]);
  expect(report.source.calls).toBe(2);
  expect(report.source.summarized).toBe(1);
  expect(report.source.sentences).toBe(3);
  expect(report.source.chunks).toBe(1);
  expect(report.source.summaryBullets).toBe(1);
  expect(report.source.headlineVectors).toBe(1);
  expect(report.source.queryCache).toBe(1);
  expect(report.source.vecVersion).toBe(42);
  expect(report.source.lastSyncedAt).toBe("2026-05-04T00:00:00.000Z");
  expect(report.target).toEqual(report.source);
  expect(existsSync(target)).toBe(true);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb preserves searchability: FTS mirrors survive the snapshot", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

  const db = openDb(target);
  const hit = db.query("SELECT count(*) n FROM sentences_fts WHERE sentences_fts MATCH 'budget'").get() as { n: number };
  expect(hit.n).toBe(1);
  db.close();
});

test("importDb refuses a source whose embed model or dim differs from the config", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source, { model: "voyage-3" });

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 })).toThrow(ImportError);
  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 })).toThrow(/voyage-3/);
  expect(existsSync(target)).toBe(false);
});

test("importDb refuses an existing target without --force and replaces it with --force", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 })).toThrow(/--force/);

  const again = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true });
  expect(again.mismatches).toEqual([]);
  expect(again.target?.calls).toBe(2);
});

test("importDb rejects a file that is not our schema and leaves no target behind", () => {
  const dir = tmp();
  const source = join(dir, "junk.db");
  const target = join(dir, "new.db");
  writeFileSync(source, "not a database");

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 })).toThrow(ImportError);
  expect(existsSync(target)).toBe(false);
});

test("importDb rejects a missing source", () => {
  const dir = tmp();
  expect(() => importDb({ source: join(dir, "nope.db"), target: join(dir, "new.db"), expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(/not found/);
});

test("importDb refuses when source and target resolve to the same database, even with --force", () => {
  const dir = tmp();
  const source = join(dir, "calls.db");
  seedSource(source);
  const before = new Database(source, { readonly: true });
  const beforeCounts = readCounts(before);
  before.close();

  expect(() => importDb({
    source,
    target: join(dir, ".", "calls.db"),
    expectModel: "voyage-4",
    expectDim: 1024,
    force: true,
  })).toThrow(/same database/);

  const after = new Database(source, { readonly: true });
  expect(readCounts(after)).toEqual(beforeCounts);
  after.close();
});

test("importDb refuses a symlink target that resolves to the source", () => {
  const dir = tmp();
  const source = join(dir, "calls.db");
  const target = join(dir, "alias.db");
  seedSource(source);
  symlinkSync(source, target);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(/same database/);
});

test("importDb --dry-run reports the source and writes nothing", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, dryRun: true });
  expect(report.dryRun).toBe(true);
  expect(report.target).toBeNull();
  expect(report.source.calls).toBe(2);
  expect(existsSync(target)).toBe(false);
});

test("IMPORT_FIELDS covers every DbCounts key — a forgotten field would hide a mismatch", () => {
  const dir = tmp();
  const db = openDb(join(dir, "bare.db"));
  migrate(db);
  const keys = Object.keys(readCounts(db)).sort();
  db.close();
  expect(IMPORT_FIELDS.map((field) => String(field.key)).sort()).toEqual(keys);
});

test("readCounts tolerates a database with no embed_meta row", () => {
  const dir = tmp();
  const path = join(dir, "bare.db");
  const db = openDb(path);
  migrate(db);
  const c = readCounts(db);
  expect(c.calls).toBe(0);
  expect(c.embedModel).toBeNull();
  expect(c.embedDim).toBeNull();
  expect(c.vecVersion).toBeNull();
  db.close();
});

test("formatImportReport prints a source → target table and flags mismatches", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const out = formatImportReport(importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }));
  expect(out).toContain("calls");
  expect(out).toContain("query_cache");
  expect(out).toContain("2");
  expect(out).toContain("OK");
});


test("VACUUM INTO quotes apostrophes in the target path", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new'user.db");
  seedSource(source);

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });
  expect(report.mismatches).toEqual([]);
  expect(existsSync(target)).toBe(true);
});

test("importDb detects hard-linked source and target as the same file", () => {
  const dir = tmp();
  const source = join(dir, "calls.db");
  const target = join(dir, "hard-link.db");
  seedSource(source);
  linkSync(source, target);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(/same database/);
});

test("importDb allows a forward user_version migration", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  db.exec("PRAGMA user_version = 6");
  db.close();

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });
  expect(report.source.userVersion).toBe(6);
  expect(report.target?.userVersion).toBe(CURRENT_SCHEMA_VERSION);
  expect(report.mismatches).toEqual([]);
});

test("a comparison mismatch preserves an existing target and cleans import temp files", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  db.exec(`CREATE TRIGGER mutate_temp_during_migration BEFORE INSERT ON sync_state BEGIN
             DELETE FROM calls WHERE id = 'C2';
           END`);
  // An older schema version, so the import's migrate runs its steps (schema.sql inserts into sync_state) instead of
  // taking the up-to-date fast path.
  db.exec("PRAGMA user_version = 8");
  db.close();
  writeFileSync(target, "existing target");

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true });

  expect(report.mismatches).toContain("calls: source 2 → target 1");
  expect(readFileSync(target, "utf8")).toBe("existing target");
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
  expect(existsSync(`${target}.import-tmp-wal`)).toBe(false);
  expect(existsSync(`${target}.import-tmp-shm`)).toBe(false);
});

test("successful force promotion removes stale target WAL and SHM sidecars", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  writeFileSync(target, "existing target");
  writeFileSync(`${target}-wal`, "stale wal");
  writeFileSync(`${target}-shm`, "stale shm");

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true });

  expect(report.mismatches).toEqual([]);
  expect(existsSync(`${target}-wal`)).toBe(false);
  expect(existsSync(`${target}-shm`)).toBe(false);
  const imported = new Database(target, { readonly: true });
  expect(readCounts(imported).calls).toBe(2);
  imported.close();
});

test("a successful import does not change the source main database", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const before = readFileSync(source);

  importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

  expect(readFileSync(source)).toEqual(before);
});

test("importDb never uses the source path as its temporary snapshot path", () => {
  const dir = tmp();
  const target = join(dir, "new.db");
  const source = `${target}.import-tmp`;
  seedSource(source);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(ImportError);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(target)).toBe(false);
});

test("VACUUM INTO snapshots committed rows that still live in the source WAL", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const writer = openDb(source);
  try {
    writer.exec(`INSERT INTO calls (id, title, meeting_date, synced_at)
                 VALUES ('C3', 'From WAL', '2026-05-05T10:00:00.000Z', '2026-05-06T00:00:00.000Z')`);
    writer.prepare("INSERT INTO sentences (call_id, idx, speaker_name, text) VALUES (?, ?, ?, ?)")
      .run("C3", 0, "Test User", "row still in WAL");
    expect(existsSync(`${source}-wal`)).toBe(true);

    const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

    expect(report.source.calls).toBe(3);
    expect(report.source.sentences).toBe(4);
    expect(report.target).toEqual(report.source);
  } finally {
    writer.close();
  }
});

test("importDb reserves a nonexistent source WAL path from target promotion", () => {
  const dir = tmp();
  const source = join(dir, "calls.db");
  const target = `${source}-wal`;
  seedSource(source);
  if (existsSync(target)) unlinkSync(target);
  expect(existsSync(target)).toBe(false);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb reserves an existing source SHM path from target promotion", () => {
  const dir = tmp();
  const source = join(dir, "calls.db");
  const target = `${source}-shm`;
  seedSource(source);
  writeFileSync(target, "source sidecar");
  const sourceBefore = readFileSync(source);
  const sidecarBefore = readFileSync(target);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);
  expect(readFileSync(source)).toEqual(sourceBefore);
  expect(readFileSync(target)).toEqual(sidecarBefore);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb detects an existing hard-link alias to a source sidecar", () => {
  const dir = tmp();
  const source = join(dir, "calls.db");
  const sourceShm = `${source}-shm`;
  const target = join(dir, "sidecar-alias.db");
  seedSource(source);
  writeFileSync(sourceShm, "source sidecar");
  linkSync(sourceShm, target);
  const sidecarBefore = readFileSync(sourceShm);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);
  expect(readFileSync(sourceShm)).toEqual(sidecarBefore);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb reserves sidecars beside the realpath base of a symlink source", () => {
  const dir = tmp();
  const realSource = join(dir, "calls.db");
  const sourceAlias = join(dir, "calls-alias.db");
  const target = `${realSource}-wal`;
  seedSource(realSource);
  symlinkSync(realSource, sourceAlias);
  if (existsSync(target)) unlinkSync(target);
  const sourceBefore = readFileSync(realSource);

  expect(() => importDb({ source: sourceAlias, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);
  expect(readFileSync(realSource)).toEqual(sourceBefore);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

const CURRENT_REQUIRED_TABLES = [
  "calls",
  "speakers",
  "sentences",
  "participants",
  "sync_state",
  "sentences_fts",
  "calls_fts",
  "sentences_trigram",
  "chunks",
  "summary_vectors",
  "embed_meta",
  "query_cache",
  "headline_vectors",
  "summary_bullets",
] as const;

for (const table of CURRENT_REQUIRED_TABLES) {
  test(`importDb rejects a current v7 source missing ${table}`, () => {
    const dir = tmp();
    const source = join(dir, "old.db");
    const target = join(dir, "new.db");
    seedSource(source);
    const db = new Database(source);
    db.exec(`DROP TABLE ${table}`);
    db.close();

    expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
      .toThrow(ImportError);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(`${target}.import-tmp`)).toBe(false);
  });
}

test("importDb allows a v3 source to omit tables introduced by later versions", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  for (const table of [
    "chunks",
    "summary_vectors",
    "embed_meta",
    "query_cache",
    "headline_vectors",
    "summary_bullets",
  ]) {
    db.exec(`DROP TABLE ${table}`);
  }
  db.exec("PRAGMA user_version = 3");
  db.close();

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

  expect(report.mismatches).toEqual([]);
  expect(report.source.userVersion).toBe(3);
  expect(report.target?.userVersion).toBe(CURRENT_SCHEMA_VERSION);
  expect(report.source.queryCache).toBe(0);
});

for (const component of ["model", "dim", "vec_version"] as const) {
  test(`importDb rejects stored vectors when embed_meta.${component} is null`, () => {
    const dir = tmp();
    const source = join(dir, "old.db");
    const target = join(dir, "new.db");
    seedSource(source);
    const db = new Database(source);
    if (component === "vec_version") {
      db.exec("DROP TABLE embed_meta");
      db.exec(`CREATE TABLE embed_meta (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 model TEXT,
                 dim INTEGER,
                 vec_version INTEGER
               )`);
      db.exec("INSERT INTO embed_meta (id, model, dim, vec_version) VALUES (1, 'voyage-4', 1024, NULL)");
    } else {
      db.exec(`UPDATE embed_meta SET ${component} = NULL WHERE id = 1`);
    }
    db.close();

    expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
      .toThrow(ImportError);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(`${target}.import-tmp`)).toBe(false);
  });
}

test("importDb rejects a query-cache-only orphan without embed metadata", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  const db = openDb(source);
  migrate(db);
  const vec = Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer);
  db.prepare("INSERT INTO query_cache (query, model, embedding) VALUES (?, ?, ?)")
    .run("budget", "voyage-4", vec);
  db.exec("DELETE FROM embed_meta");
  db.close();

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(ImportError);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb canonicalizes a nonexistent target through a symlinked parent", () => {
  const dir = tmp();
  const realDir = join(dir, "real");
  const aliasDir = join(dir, "alias");
  mkdirSync(realDir);
  symlinkSync(realDir, aliasDir);
  const source = join(realDir, "calls.db");
  const seeded = join(realDir, "seed.db");
  const target = join(aliasDir, "calls.db-wal");
  seedSource(seeded);
  writeFileSync(source, readFileSync(seeded));
  if (existsSync(target)) unlinkSync(target);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb rejects an unknown future schema before creating a target", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
  db.close();
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(ImportError);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb rejects a dangling temp symlink aimed at an absent source WAL", () => {
  const dir = tmp();
  const seeded = join(dir, "seed.db");
  const source = join(dir, "calls.db");
  const target = join(dir, "new.db");
  const tempPath = `${target}.import-tmp`;
  seedSource(seeded);
  writeFileSync(source, readFileSync(seeded));
  const sourceDb = new Database(source);
  sourceDb.query("PRAGMA journal_mode = DELETE").get();
  sourceDb.close();
  const sourceWal = `${source}-wal`;
  expect(existsSync(sourceWal)).toBe(false);
  symlinkSync(sourceWal, tempPath);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(/reserved source sidecar/);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(sourceWal)).toBe(false);
  expect(existsSync(target)).toBe(false);
});

test("importDb unlinks an unrelated dangling temp symlink before snapshotting", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  const tempPath = `${target}.import-tmp`;
  seedSource(source);
  symlinkSync(join(dir, "unrelated-missing.db"), tempPath);
  expect(lstatSync(tempPath).isSymbolicLink()).toBe(true);

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

  expect(report.mismatches).toEqual([]);
  expect(() => lstatSync(tempPath)).toThrow();
  expect(existsSync(target)).toBe(true);
  expect(lstatSync(target).isSymbolicLink()).toBe(false);
});

test("importDb treats a dangling target symlink as an existing target entry", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  symlinkSync(join(dir, "unrelated-missing.db"), target);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(/--force/);
  expect(lstatSync(target).isSymbolicLink()).toBe(true);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb migrates a valid v5 embed_meta without vec_version", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  replaceEmbedMetaWithoutVersion(db);
  db.exec("PRAGMA user_version = 5");
  db.close();

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });

  expect(report.mismatches).toEqual([]);
  expect(report.source.userVersion).toBe(5);
  expect(report.source.vecVersion).toBe(0);
  expect(report.target?.userVersion).toBe(CURRENT_SCHEMA_VERSION);
  expect(report.target?.vecVersion).toBe(0);
  expect(report.target?.chunks).toBe(report.source.chunks);
  expect(report.target?.queryCache).toBe(report.source.queryCache);
});

test("importDb rejects v6 embed_meta missing vec_version", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  replaceEmbedMetaWithoutVersion(db);
  db.exec("PRAGMA user_version = 6");
  db.close();

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(ImportError);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb rejects a target nested beneath an absent source sidecar path", () => {
  const dir = tmp();
  const source = join(dir, "calls.db");
  const sourceWal = `${source}-wal`;
  const target = join(sourceWal, "new.db");
  seedDeleteJournalSource(source);
  expect(existsSync(sourceWal)).toBe(false);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(/reserved source sidecar/);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(sourceWal)).toBe(false);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb preserves a source path nested beneath a managed directory symlink", () => {
  const dir = tmp();
  const realSourceDir = join(dir, "real-source");
  const target = join(dir, "new.db");
  const tempPath = `${target}.import-tmp`;
  mkdirSync(realSourceDir);
  const realSource = join(realSourceDir, "calls.db");
  seedSource(realSource);
  symlinkSync(realSourceDir, tempPath);
  const source = join(tempPath, "calls.db");
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(/reserved source sidecar|same database/);
  expect(readFileSync(source)).toEqual(before);
  expect(lstatSync(tempPath).isSymbolicLink()).toBe(true);
  expect(existsSync(target)).toBe(false);
});

test("importDb conservatively reserves case variants of absent source sidecars on Darwin", () => {
  if (process.platform !== "darwin") return;
  const dir = tmp();
  const source = join(dir, "Calls.db");
  const target = join(dir, "calls.db-wal");
  seedDeleteJournalSource(source);
  expect(existsSync(target)).toBe(false);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(/reserved source sidecar/);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb rejects a post-migration target missing a current schema column", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  db.exec("ALTER TABLE participants DROP COLUMN email");
  db.close();
  writeFileSync(target, "existing target");

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);
  expect(readFileSync(target, "utf8")).toBe("existing target");
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("importDb wraps a target-parent setup failure as ImportError", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const parentFile = join(dir, "not-a-directory");
  const target = join(parentFile, "new.db");
  seedSource(source);
  writeFileSync(parentFile, "regular file");
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(ImportError);
  expect(readFileSync(source)).toEqual(before);
  expect(readFileSync(parentFile, "utf8")).toBe("regular file");
  expect(existsSync(target)).toBe(false);
});

test("importDb wraps stale-temp unlink failure without replacing source or target", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  const tempPath = `${target}.import-tmp`;
  seedSource(source);
  writeFileSync(target, "existing target");
  mkdirSync(tempPath);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);
  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(/^database import failed:/);
  expect(readFileSync(source)).toEqual(before);
  expect(readFileSync(target, "utf8")).toBe("existing target");
  expect(lstatSync(tempPath).isDirectory()).toBe(true);
});

test("importDb never uses the source as the temp rollback journal", () => {
  const dir = tmp();
  const target = join(dir, "new.db");
  const source = `${target}.import-tmp-journal`;
  seedSource(source);
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 }))
    .toThrow(/reserved source sidecar/);
  expect(readFileSync(source)).toEqual(before);
  expect(existsSync(target)).toBe(false);
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

test("successful force import removes stale temp and target rollback journals", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  writeFileSync(target, "existing target");
  writeFileSync(`${target}.import-tmp-journal`, "stale temp journal");
  writeFileSync(`${target}-journal`, "stale target journal");

  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true });

  expect(report.mismatches).toEqual([]);
  expect(existsSync(`${target}.import-tmp-journal`)).toBe(false);
  expect(existsSync(`${target}-journal`)).toBe(false);
  const imported = new Database(target, { readonly: true });
  expect(readCounts(imported).calls).toBe(2);
  imported.close();
});

for (const invalidTarget of ["", "   ", ":memory:", "file::memory:", "file:calls.db?mode=memory"]) {
  test(`importDb rejects non-filesystem target ${JSON.stringify(invalidTarget)}`, () => {
    const dir = tmp();
    const source = join(dir, "old.db");
    seedSource(source);
    const before = readFileSync(source);
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      expect(() => importDb({ source, target: invalidTarget, expectModel: "voyage-4", expectDim: 1024, force: true }))
        .toThrow(ImportError);
    } finally {
      process.chdir(previousCwd);
    }
    expect(readFileSync(source)).toEqual(before);
  });
}

test("importDb rejects a directory target before touching its sibling sidecars", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "target-dir");
  seedSource(source);
  mkdirSync(target);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    writeFileSync(target + suffix, `sentinel ${suffix}`);
  }
  const before = readFileSync(source);

  expect(() => importDb({ source, target, expectModel: "voyage-4", expectDim: 1024, force: true }))
    .toThrow(ImportError);

  expect(readFileSync(source)).toEqual(before);
  expect(lstatSync(target).isDirectory()).toBe(true);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    expect(readFileSync(target + suffix, "utf8")).toBe(`sentinel ${suffix}`);
  }
  expect(existsSync(`${target}.import-tmp`)).toBe(false);
});

// ---- schema checks by column name --------------------------------------------------------------------------------------

const V9_COLUMNS_NEWEST_FIRST = [
  "gaps", "summary_usage", "summary_error_kind", "summary_next_at", "summary_attempts", "summary_hash", "transcript_hash",
  "duplicate_of", "hidden_reason", "hidden", "meeting_code", "language", "source",
];

test("schemaProblems compares columns by name: extra tables and columns and another order are fine, gaps are not", () => {
  const db = openDb(":memory:");
  migrate(db);
  expect(schemaProblems(db)).toEqual([]);
  db.exec("ALTER TABLE calls ADD COLUMN from_a_newer_release TEXT");
  db.exec("CREATE TABLE from_a_newer_release (x TEXT)");
  expect(schemaProblems(db)).toEqual([]);
  db.exec("ALTER TABLE calls DROP COLUMN gaps");
  db.exec("DROP TABLE headline_vectors");
  expect(schemaProblems(db)).toEqual(["table calls lacks column(s) gaps", "missing table headline_vectors"]);
  // The same columns in another order (a table rebuilt by hand) are fine.
  const shuffled = openDb(":memory:");
  migrate(shuffled);
  shuffled.exec("CREATE TABLE embed_meta_new (provider TEXT, vec_version INTEGER NOT NULL DEFAULT 0, dim INTEGER, model TEXT, id INTEGER PRIMARY KEY CHECK (id = 1))");
  shuffled.exec("DROP TABLE embed_meta");
  shuffled.exec("ALTER TABLE embed_meta_new RENAME TO embed_meta");
  expect(schemaProblems(shuffled)).toEqual([]);
});

test("importDb accepts a source whose tables carry columns this code does not know", () => {
  const dir = tmp();
  const source = join(dir, "old.db");
  const target = join(dir, "new.db");
  seedSource(source);
  const db = new Database(source);
  db.exec("ALTER TABLE calls ADD COLUMN re_added_by_old_code TEXT");
  db.exec("ALTER TABLE embed_meta ADD COLUMN from_the_future TEXT");
  db.close();
  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });
  expect(report.mismatches).toEqual([]);
  expect(report.target?.userVersion).toBe(CURRENT_SCHEMA_VERSION);
  const imported = new Database(target, { readonly: true });
  const columns = (imported.query("PRAGMA table_info(calls)").all() as { name: string }[]).map((c) => c.name);
  expect(columns).toContain("re_added_by_old_code");
  expect(columns).toContain("hidden");
  imported.close();
});

test("import-db --force refuses while a live daemon holds the data root's instance lock; a stale lock or --dry-run does not stop it", async () => {
  // Found in review 2026-09-27: after install created calls.db, `import-db <src> --force` replaced it under the running
  // daemon, whose connection kept writing into the replaced file while db.json said "ingested".
  const dir = tmp();
  const source = join(dir, "old.db");
  seedSource(source);
  const env = { MEET_ASSISTANT_HOME: join(dir, "data"), MEET_ASSISTANT_CONFIG_DIR: join(dir, "config") };
  const target = join(dir, "data", "calls.db");
  mkdirSync(join(dir, "data"), { recursive: true });
  const existing = openDb(target);
  migrate(existing);
  existing.close();
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    env, home: join(dir, "home"),
    loadConfig: () => loadConfig({ env, home: join(dir, "home") }),
    importDb,
  } as unknown as CliDeps;
  const calls = () => {
    const db = new Database(target, { readonly: true });
    try {
      return readCounts(db).calls;
    } finally {
      db.close();
    }
  };
  // The daemon of this data root, alive (this very process), its heartbeat fresh.
  const lock = join(dir, "data", "locks", "daemon.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "t", version: "0.9.0", startedAt: new Date().toISOString() }));
  expect(await runCli(["import-db", source, "--force"], deps)).toBe(1);
  expect(err.join("\n")).toContain(`a meet-assistant daemon (pid ${process.pid}, version 0.9.0) runs on ${join(dir, "data")} and has the database open: stop it first (meet-assistant stop)`);
  expect(calls()).toBe(0); // untouched
  // A dry run writes nothing: allowed.
  expect(await runCli(["import-db", source, "--force", "--dry-run"], deps)).toBe(0);
  // The daemon stopped (its pid gone): the import replaces the database.
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: 4_000_000, token: "t", version: "0.9.0", startedAt: new Date().toISOString() }));
  expect(await runCli(["import-db", source, "--force"], deps)).toBe(0);
  expect(out.join("\n")).toContain("OK: every count matches");
  expect(calls()).toBe(2);
});

test("a v8 source imports into v9 with its rows backfilled", () => {
  const dir = tmp();
  const source = join(dir, "v8.db");
  const target = join(dir, "v9.db");
  seedSource(source);
  const db = new Database(source);
  db.exec("DROP INDEX IF EXISTS idx_calls_hidden");
  for (const column of V9_COLUMNS_NEWEST_FIRST) db.exec("ALTER TABLE calls DROP COLUMN " + column);
  db.exec("UPDATE calls SET meeting_link = 'https://meet.google.com/abc-defg-hij' WHERE id = 'C1'");
  db.exec("PRAGMA user_version = 8");
  db.close();
  const report = importDb({ source, target, expectModel: "voyage-4", expectDim: 1024 });
  expect(report.mismatches).toEqual([]);
  expect(report.source.userVersion).toBe(8);
  const imported = new Database(target, { readonly: true });
  expect(imported.query("SELECT id, source, meeting_code, hidden FROM calls ORDER BY id").all()).toEqual([
    { id: "C1", source: "fireflies", meeting_code: "abc-defg-hij", hidden: 0 },
    { id: "C2", source: "fireflies", meeting_code: null, hidden: 0 },
  ]);
  imported.close();
});
