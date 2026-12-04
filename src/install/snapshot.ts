// Database copies for updates: a `VACUUM INTO` copy is a consistent snapshot even while the daemon writes (WAL), and
// it is compact. The selftest migrates such a copy (real data, real duration; the selftest child makes it, so the
// daemon's event loop never blocks on it), and whatever is about to migrate the real database to a newer schema (an
// activation, an install that switches versions) keeps one in <data>/backups first (the newest two are kept).

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export const SNAPSHOT_HEADROOM_BYTES = 5 * 1024 ** 3;
export const KEPT_SNAPSHOTS = 2;

/** Copies the database at `source` into `target` (which must not exist) with VACUUM INTO. */
export function vacuumInto(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  rmSync(target, { force: true });
  const db = new Database(source, { readwrite: true, create: false });
  try {
    db.run("PRAGMA busy_timeout = 10000");
    db.run("VACUUM INTO ?", [target]);
  } finally {
    db.close();
  }
}

/** The database's user_version (schema), or null when it cannot be read. */
export function databaseUserVersion(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    const db = new Database(path, { readonly: true });
    try {
      const row = db.query("PRAGMA user_version").get() as { user_version: number } | null;
      return row === null ? null : Number(row.user_version);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Removes a database file and its WAL companions. */
export function removeDatabaseFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${path}${suffix}`, { force: true });
}

/** The size of a database with its WAL, or 0 when there is none. */
export function databaseBytes(path: string): number {
  let total = 0;
  for (const suffix of ["", "-wal"]) {
    try {
      total += statSync(`${path}${suffix}`).size;
    } catch {
      // absent
    }
  }
  return total;
}

/** Deletes all but the newest `keep` snapshots (`calls-*.db`) in the backups directory. */
export function pruneSnapshots(backupsDir: string, keep = KEPT_SNAPSHOTS): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(backupsDir).filter((name) => /^calls-.*\.db$/.test(name));
  } catch {
    return [];
  }
  const byAge = names
    .map((name) => ({ path: join(backupsDir, name), mtime: statSync(join(backupsDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  const removed = byAge.slice(keep).map((entry) => entry.path);
  for (const path of removed) removeDatabaseFiles(path);
  return removed;
}

/** Free bytes on the volume holding `path`, or null when unknown. */
export function freeBytesAt(path: string): number | null {
  try {
    const stats = statfsSync(path);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export interface UpgradeSnapshotOptions {
  dbPath: string;
  backupsDir: string;
  /** The schema the code about to run migrates to. */
  targetSchema: number;
  /** `<from>-to-<to>`: names the snapshot file. */
  label: string;
  /** Free bytes where the snapshot goes (null: unknown, go ahead). */
  freeBytes: number | null;
  now: Date;
  log: (line: string) => void;
}

/**
 * Before the real database migrates to a newer schema: a VACUUM INTO copy in the backups directory (the newest two are
 * kept), or a refusal when there is no room for it (the database's size plus 5 GB of headroom). Nothing to do for a
 * missing or empty database, or one already at (or past) the target schema.
 */
export function snapshotIfSchemaGrows(o: UpgradeSnapshotOptions): { ok: true; snapshot: string | null } | { ok: false; error: string } {
  if (o.dbPath === ":memory:") return { ok: true, snapshot: null };
  const current = databaseUserVersion(o.dbPath);
  if (current === null || current === 0 || o.targetSchema <= current) return { ok: true, snapshot: null };
  const needed = databaseBytes(o.dbPath) + SNAPSHOT_HEADROOM_BYTES;
  if (o.freeBytes !== null && o.freeBytes < needed) {
    return { ok: false, error: `not enough free disk for a snapshot before the schema upgrade (${Math.round(o.freeBytes / 1e9)} GB free, ${Math.ceil(needed / 1e9)} GB needed)` };
  }
  const stamp = o.now.toISOString().replaceAll(":", "").replace(/\.\d+Z$/, "Z");
  const snapshot = join(o.backupsDir, `calls-${o.label}-${stamp}.db`);
  try {
    vacuumInto(o.dbPath, snapshot);
  } catch (error) {
    removeDatabaseFiles(snapshot);
    return { ok: false, error: `database snapshot failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  for (const removed of pruneSnapshots(o.backupsDir)) o.log(`removed old snapshot ${removed}`);
  return { ok: true, snapshot };
}
