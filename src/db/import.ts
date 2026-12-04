import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { CURRENT_SCHEMA_VERSION, migrate } from "./index";

export interface DbCounts {
  userVersion: number;
  calls: number;
  summarized: number;
  sentences: number;
  chunks: number;
  summaryVectors: number;
  summaryBullets: number;
  headlineVectors: number;
  queryCache: number;
  embedModel: string | null;
  embedDim: number | null;
  vecVersion: number | null;
  lastSyncedAt: string | null;
}

export interface ImportOpts {
  /** Existing database to import. It is opened read-only. */
  source: string;
  /** Snapshot destination, normally db_path from the target config. */
  target: string;
  /** Target config embedding model; a source mismatch is fatal. */
  expectModel: string;
  /** Target config embedding dimension. */
  expectDim: number;
  force?: boolean;
  dryRun?: boolean;
}

export interface ImportReport {
  source: DbCounts;
  target: DbCounts | null;
  /** Human-readable source-to-target differences. Empty means a verified copy. */
  mismatches: string[];
  dryRun: boolean;
}

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportError";
  }
}

const SIDECARS = ["-wal", "-shm", "-journal"] as const;
const REQUIRED_TABLES_BY_VERSION = [
  { from: 1, tables: ["calls", "speakers", "sentences", "participants", "sync_state", "sentences_fts"] },
  { from: 2, tables: ["calls_fts"] },
  { from: 3, tables: ["sentences_trigram"] },
  { from: 4, tables: ["chunks", "summary_vectors", "embed_meta", "query_cache"] },
  { from: 7, tables: ["headline_vectors", "summary_bullets"] },
  { from: 12, tables: ["archive_identity"] },
] as const;

export const CURRENT_REQUIRED_TABLES = REQUIRED_TABLES_BY_VERSION.flatMap((requirement) => [...requirement.tables]);

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      (err.code === "ENOENT" || err.code === "ENOTDIR")
    ) {
      return false;
    }
    throw err;
  }
}

function removeIfExists(paths: string[]): void {
  for (const path of paths) {
    if (pathEntryExists(path)) unlinkSync(path);
  }
}

function one<T extends Record<string, unknown>>(db: Database, sql: string): T | null {
  return db.query(sql).get() as T | null;
}

function count(db: Database, table: string): number {
  const row = one<{ n: number }>(db, `SELECT count(*) n FROM ${table}`);
  if (row === null) throw new Error(`count query returned no row for table \"${table}\"`);
  return Number(row.n);
}

function countIfPresent(db: Database, table: string): number {
  return hasTable(db, table) ? count(db, table) : 0;
}

function hasTable(db: Database, name: string): boolean {
  return db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

function tableColumns(db: Database, table: string): string[] {
  const rows = db.query(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[];
  return rows.map((row) => row.name);
}

export function readCounts(db: Database): DbCounts {
  const version = one<{ user_version: number }>(db, "PRAGMA user_version");
  if (version === null) throw new Error("database user_version query returned no row");
  const userVersion = Number(version.user_version);

  let meta: { model: string | null; dim: number | null; vec_version: number | null } | null = null;
  if (hasTable(db, "embed_meta")) {
    const columns = new Set(tableColumns(db, "embed_meta"));
    if (columns.has("vec_version")) {
      meta = one(db, "SELECT model, dim, vec_version FROM embed_meta WHERE id = 1");
    } else {
      if (userVersion >= 6) throw new Error(`embed_meta has no vec_version column at user_version ${userVersion}`);
      const legacy = one<{ model: string | null; dim: number | null }>(
        db,
        "SELECT model, dim FROM embed_meta WHERE id = 1"
      );
      meta = legacy === null ? null : { ...legacy, vec_version: 0 };
    }
  }
  const sync = one<{ last_synced_at: string | null }>(db, "SELECT last_synced_at FROM sync_state WHERE id = 1");
  const summarized = one<{ n: number }>(db, "SELECT count(*) n FROM calls WHERE summarized_at IS NOT NULL");
  if (summarized === null) throw new Error("database summary count query returned no row");
  return {
    userVersion,
    calls: count(db, "calls"),
    summarized: Number(summarized.n),
    sentences: count(db, "sentences"),
    chunks: countIfPresent(db, "chunks"),
    summaryVectors: countIfPresent(db, "summary_vectors"),
    summaryBullets: countIfPresent(db, "summary_bullets"),
    headlineVectors: countIfPresent(db, "headline_vectors"),
    queryCache: countIfPresent(db, "query_cache"),
    embedModel: meta?.model ?? null,
    embedDim: meta?.dim ?? null,
    vecVersion: meta?.vec_version ?? null,
    lastSyncedAt: sync?.last_synced_at ?? null,
  };
}

function openSourceReadonly(path: string): Database {
  if (!existsSync(path)) throw new ImportError(`source database not found: ${path}`);

  let db: Database;
  try {
    db = new Database(path, { readonly: true });
  } catch (err) {
    throw new ImportError(`cannot open source database ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const versionRow = one<{ user_version: number }>(db, "PRAGMA user_version");
    if (versionRow === null) throw new ImportError("source database has no user_version");
    const version = Number(versionRow.user_version);
    if (version < 1) {
      throw new ImportError(`source database user_version is ${version} — not a migrated meet-assistant database`);
    }
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new ImportError(
        `source database user_version is ${version}, newer than supported version ${CURRENT_SCHEMA_VERSION}`
      );
    }
    for (const requirement of REQUIRED_TABLES_BY_VERSION) {
      if (version < requirement.from) continue;
      for (const table of requirement.tables) {
        if (!hasTable(db, table)) {
          throw new ImportError(`source database has no table "${table}" required since version ${requirement.from}`);
        }
      }
    }
  } catch (err) {
    const primaryError = asImportError(err, "source database is unreadable");
    try {
      db.close();
    } catch {
      // Preserve the validation failure; close was still attempted.
    }
    throw primaryError;
  }
  return db;
}

let expectedColumnsCache: Map<string, string[]> | null = null;

/** The columns every required table has in a database this code migrated itself, by table. */
function expectedColumns(): Map<string, string[]> {
  if (expectedColumnsCache !== null) return expectedColumnsCache;
  const reference = new Database(":memory:");
  try {
    migrate(reference);
    expectedColumnsCache = new Map(CURRENT_REQUIRED_TABLES.map((table) => [table, tableColumns(reference, table)]));
  } finally {
    reference.close();
  }
  return expectedColumnsCache;
}

/**
 * What a database lacks compared with the current schema: missing tables, and missing columns BY NAME. Extra tables
 * and columns are fine (a newer version may have added them, and migrations are additive), and so is column order.
 */
export function schemaProblems(db: Database): string[] {
  const problems: string[] = [];
  for (const [table, expected] of expectedColumns()) {
    if (!hasTable(db, table)) {
      problems.push(`missing table ${table}`);
      continue;
    }
    const actual = new Set(tableColumns(db, table));
    const missing = expected.filter((column) => !actual.has(column));
    if (missing.length > 0) problems.push(`table ${table} lacks column(s) ${missing.join(", ")}`);
  }
  return problems;
}

function validateCurrentSchema(db: Database): void {
  const problems = schemaProblems(db);
  if (problems.length > 0) throw new ImportError(`target schema after migration: ${problems.join("; ")}`);
}

/** The single report-field descriptor list used by both comparison and formatting. */
export interface ImportField {
  key: keyof DbCounts;
  label: string;
  /** false means display-only: a forward migration may increase user_version. */
  compared: boolean;
}

export const IMPORT_FIELDS: ImportField[] = [
  { key: "userVersion", label: "user_version", compared: false },
  { key: "calls", label: "calls", compared: true },
  { key: "summarized", label: "summarized", compared: true },
  { key: "sentences", label: "sentences", compared: true },
  { key: "chunks", label: "chunks", compared: true },
  { key: "summaryVectors", label: "summary_vectors", compared: true },
  { key: "summaryBullets", label: "summary_bullets", compared: true },
  { key: "headlineVectors", label: "headline_vectors", compared: true },
  { key: "queryCache", label: "query_cache", compared: true },
  { key: "embedModel", label: "embed_model", compared: true },
  { key: "embedDim", label: "embed_dim", compared: true },
  { key: "vecVersion", label: "vec_version", compared: true },
  { key: "lastSyncedAt", label: "last_synced_at", compared: true },
];

function compare(source: DbCounts, target: DbCounts): string[] {
  const mismatches: string[] = [];
  for (const field of IMPORT_FIELDS) {
    if (!field.compared) continue;
    if (source[field.key] !== target[field.key]) {
      mismatches.push(`${field.label}: source ${String(source[field.key])} → target ${String(target[field.key])}`);
    }
  }
  if (target.userVersion < source.userVersion) {
    mismatches.push(`user_version: source ${source.userVersion} → target ${target.userVersion} (went backwards)`);
  }
  return mismatches;
}

function sameExistingFile(first: string, second: string): boolean {
  if (!existsSync(first) || !existsSync(second)) return false;
  const firstStat = statSync(first);
  const secondStat = statSync(second);
  return firstStat.dev === secondStat.dev && firstStat.ino === secondStat.ino;
}

function canonicalizePotentialPath(path: string, seenSymlinks = new Set<string>()): string {
  let existingAncestor = resolve(path);
  const missingSuffix: string[] = [];
  while (!pathEntryExists(existingAncestor)) {
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) break;
    missingSuffix.unshift(basename(existingAncestor));
    existingAncestor = parent;
  }

  const entry = lstatSync(existingAncestor);
  if (entry.isSymbolicLink()) {
    const symlinkPath = resolve(existingAncestor);
    if (seenSymlinks.has(symlinkPath)) throw new ImportError(`symlink loop while resolving ${path}`);
    seenSymlinks.add(symlinkPath);
    const target = resolve(dirname(symlinkPath), readlinkSync(symlinkPath), ...missingSuffix);
    return canonicalizePotentialPath(target, seenSymlinks);
  }
  return resolve(realpathSync(existingAncestor), ...missingSuffix);
}

function normalizeIdentity(path: string): string {
  const normalized = resolve(path).normalize("NFC");
  return process.platform === "darwin" || process.platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

function sameOrAncestor(ancestor: string, descendant: string): boolean {
  const relation = relative(ancestor, descendant);
  return (
    relation === "" ||
    (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
  );
}

/**
 * Adopts an existing database through a verified temporary snapshot. The source
 * stays read-only; only a fully migrated, matching snapshot is promoted.
 */
function asImportError(err: unknown, context: string): ImportError {
  if (err instanceof ImportError) return err;
  return new ImportError(`${context}: ${err instanceof Error ? err.message : String(err)}`);
}

function validateTargetPath(path: string): void {
  try {
    const sqliteSpec = path.trim().toLowerCase();
    const isMemoryUri =
      sqliteSpec.startsWith("file:") &&
      (sqliteSpec.startsWith("file::memory:") || /(?:[?&])mode=memory(?:&|$)/.test(sqliteSpec));
    if (sqliteSpec.length === 0 || sqliteSpec === ":memory:" || isMemoryUri) {
      throw new ImportError(`import target must be a normal filesystem database path, got "${path}"`);
    }

    const absolute = resolve(path);
    if (pathEntryExists(absolute) && existsSync(absolute) && !statSync(absolute).isFile()) {
      throw new ImportError(`import target is not a regular file: ${path}`);
    }

    let ancestor = dirname(absolute);
    while (!pathEntryExists(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (!existsSync(ancestor) || !statSync(ancestor).isDirectory()) {
      throw new ImportError(`import target parent is not a directory: ${ancestor}`);
    }
  } catch (err) {
    throw asImportError(err, `invalid import target ${path}`);
  }
}

export function importDb(opts: ImportOpts): ImportReport {
  if (!existsSync(opts.source)) throw new ImportError(`source database not found: ${opts.source}`);
  validateTargetPath(opts.target);

  const tempPath = `${opts.target}.import-tmp`;
  const managedPaths = [
    opts.target,
    tempPath,
    ...SIDECARS.map((suffix) => tempPath + suffix),
    ...SIDECARS.map((suffix) => opts.target + suffix),
  ];
  try {
    const sourceReal = realpathSync(opts.source);
    const suppliedSource = resolve(opts.source);
    const protectedSourcePaths = [
      suppliedSource,
      sourceReal,
      ...SIDECARS.map((suffix) => suppliedSource + suffix),
      ...SIDECARS.map((suffix) => sourceReal + suffix),
    ];
    const protectedIdentities = [
      ...new Set(
        protectedSourcePaths.flatMap((path) => [
          normalizeIdentity(path),
          normalizeIdentity(canonicalizePotentialPath(path)),
        ])
      ),
    ];
    for (const candidate of managedPaths) {
      const candidateIdentities = [
        normalizeIdentity(candidate),
        normalizeIdentity(canonicalizePotentialPath(candidate)),
      ];
      const componentCollision = candidateIdentities.some((managedIdentity) =>
        protectedIdentities.some(
          (protectedIdentity) =>
            sameOrAncestor(protectedIdentity, managedIdentity) ||
            sameOrAncestor(managedIdentity, protectedIdentity)
        )
      );
      const inodeCollision = protectedSourcePaths.some((protectedPath) => sameExistingFile(protectedPath, candidate));
      if (!componentCollision && !inodeCollision) continue;
      throw new ImportError(
        `source and target refer to same database or reserved source sidecar: ${candidate} — refusing to overwrite source`
      );
    }
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError(`cannot resolve import paths: ${err instanceof Error ? err.message : String(err)}`);
  }

  const src = openSourceReadonly(opts.source);
  let ownedTmp: string | null = null;
  let report: ImportReport | undefined;
  let primaryError: ImportError | null = null;
  try {
    let source: DbCounts;
    try {
      source = readCounts(src);
    } catch (err) {
      throw asImportError(err, "source database is unreadable");
    }

    const storedVectors =
      source.chunks +
      source.summaryVectors +
      source.summaryBullets +
      source.headlineVectors +
      source.queryCache;
    if (
      storedVectors > 0 &&
      (source.embedModel === null || source.embedDim === null || source.vecVersion === null)
    ) {
      throw new ImportError(
        `embedding metadata is incomplete for ${storedVectors} stored vectors: ` +
          `model=${String(source.embedModel)}, dim=${String(source.embedDim)}, vec_version=${String(source.vecVersion)}`
      );
    }

    if (source.embedModel !== null && (source.embedModel !== opts.expectModel || source.embedDim !== opts.expectDim)) {
      throw new ImportError(
        `embedding mismatch: source has ${source.embedModel}/${source.embedDim}, config expects ${opts.expectModel}/${opts.expectDim}. ` +
          "Importing would wipe every vector and re-embed the whole corpus. Align embed_model/embed_dim in the config first."
      );
    }
    if (opts.dryRun) {
      report = { source, target: null, mismatches: [], dryRun: true };
    } else {
      if (pathEntryExists(opts.target) && !opts.force) {
        throw new ImportError(`target already exists: ${opts.target} — pass --force to replace it`);
      }

      mkdirSync(dirname(opts.target), { recursive: true });
      removeIfExists([tempPath, ...SIDECARS.map((suffix) => tempPath + suffix)]);
      ownedTmp = tempPath;
      src.exec(`VACUUM INTO '${ownedTmp.replace(/'/g, "''")}'`);

      const targetDb = new Database(ownedTmp);
      let target: DbCounts | undefined;
      let targetError: unknown = null;
      try {
        targetDb.exec("PRAGMA busy_timeout = 5000;");
        targetDb.exec("PRAGMA foreign_keys = ON;");
        migrate(targetDb);
        validateCurrentSchema(targetDb);
        target = readCounts(targetDb);
        targetDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch (err) {
        targetError = err;
      }
      try {
        targetDb.close();
      } catch (err) {
        if (targetError === null) targetError = err;
      }
      if (targetError !== null) throw targetError;
      if (target === undefined) throw new ImportError("database import failed: migrated target has no counts");

      const mismatches = compare(source, target);
      removeIfExists(SIDECARS.map((suffix) => ownedTmp! + suffix));
      if (mismatches.length > 0) {
        report = { source, target, mismatches, dryRun: false };
      } else {
        removeIfExists(SIDECARS.map((suffix) => opts.target + suffix));
        renameSync(ownedTmp, opts.target);
        ownedTmp = null;
        report = { source, target, mismatches, dryRun: false };
      }
    }
  } catch (err) {
    primaryError = asImportError(err, "database import failed");
  }

  const finalizationFailures: string[] = [];
  try {
    src.close();
  } catch (err) {
    finalizationFailures.push(`closing source: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (ownedTmp !== null) {
    for (const path of [ownedTmp, ...SIDECARS.map((suffix) => ownedTmp! + suffix)]) {
      try {
        removeIfExists([path]);
      } catch (err) {
        finalizationFailures.push(`removing ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (primaryError !== null) throw primaryError;
  if (finalizationFailures.length > 0) {
    throw new ImportError(`database import cleanup failed: ${finalizationFailures.join("; ")}`);
  }
  if (report === undefined) throw new ImportError("database import failed without a report");
  return report;
}

export function formatImportReport(report: ImportReport): string {
  const width = Math.max(...IMPORT_FIELDS.map((field) => field.label.length));
  const body = IMPORT_FIELDS
    .map((field) => `  ${field.label.padEnd(width)}  ${String(report.source[field.key])}${report.dryRun ? "" : ` → ${String(report.target?.[field.key])}`}`)
    .join("\n");
  const head = report.dryRun ? "import-db (dry run) — source only" : "import-db — source → target";
  const tail = report.dryRun
    ? "nothing written"
    : report.mismatches.length === 0
      ? "OK: every count matches"
      : `MISMATCH:\n${report.mismatches.map((mismatch) => `  ${mismatch}`).join("\n")}`;
  return `${head}\n${body}\n${tail}`;
}
