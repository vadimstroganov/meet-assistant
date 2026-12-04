// `meet-assistant.js __selftest [--source-db <live db>] --db <copy> --data <data root>`: what a prepared release proves
// before the updater renames it into place (docs/design-v2.md §3.2). It runs from the NEW bundle, on the Bun it will
// run on, against a VACUUM INTO copy of the user's real database. With `--source-db` the selftest makes that copy
// itself (the updater passes it, so the daemon that asked never blocks on a large database); without it `--db` is used
// as it is:
//
//   release    release.json next to the bundle names this bundle's own version
//   modules    the daemon, the recorder's pipeline child and the MCP server load (a bundle that cannot import fails here,
//              not in the service)
//   database   the copy (made from --source-db when given) migrates to this release's schema and has every table and
//              column it needs (real data, real duration)
//   config     the user's config file still parses with this release's rules
//   prompts    the shipped prompts are there
//   extension  the template is complete: manifest, every file it references, the placeholders the fill replaces
//   codec      a FLAC round trip is exact
//
// Prints one JSON line {ok, version, checks[], ms}; exit 0 only when every check passed. Touches nothing but the copy:
// the source database is only read.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { CURRENT_SCHEMA_VERSION, migrate, openDb } from "../db";
import { schemaProblems } from "../db/import";
import { appRoot } from "../paths";
import { decodeFlac, encodeFlac } from "../recorder/flac";
import { VERSION } from "../version";
import { templateProblems } from "./extension-fill";
import { readReleaseInfo } from "./release-info";
import { removeDatabaseFiles, vacuumInto } from "./snapshot";

export interface SelftestCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SelftestOptions {
  /** The release directory (the bundle's own); defaults to appRoot(). */
  appDir?: string;
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
  /** Loads the entry modules; injectable so a unit test need not load the whole product. */
  loadModules?: () => Promise<void>;
}

function flagValue(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name);
  const value = index === -1 ? undefined : argv[index + 1];
  return value === undefined || value.startsWith("--") ? null : value;
}

async function check(name: string, run: () => Promise<string> | string): Promise<SelftestCheck> {
  try {
    return { name, ok: true, detail: await run() };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function loadEntryModules(): Promise<void> {
  await import("../daemon/main");
  await import("../recorder/job");
  await import("../mcp/serve");
}

export async function runSelftest(argv: readonly string[], opts: SelftestOptions = {}): Promise<number> {
  const started = Date.now();
  const out = opts.out ?? ((line: string) => console.log(line));
  const appDir = opts.appDir ?? appRoot();
  const dbPath = flagValue(argv, "--db");
  const sourceDb = flagValue(argv, "--source-db");
  const dataRoot = flagValue(argv, "--data");
  const checks: SelftestCheck[] = [];

  checks.push(await check("release", () => {
    const info = readReleaseInfo(appDir);
    if (info === null) throw new Error(`no valid release.json in ${appDir}`);
    if (info.version !== VERSION) throw new Error(`release.json says ${info.version}, the bundle is ${VERSION}`);
    if (info.schemaVersion !== CURRENT_SCHEMA_VERSION) throw new Error(`release.json says schema ${info.schemaVersion}, the code migrates to ${CURRENT_SCHEMA_VERSION}`);
    return `${info.version}, schema ${info.schemaVersion}, Bun ${info.bun} (running ${Bun.version})`;
  }));
  checks.push(await check("modules", async () => {
    await (opts.loadModules ?? loadEntryModules)();
    return "daemon, pipeline child and MCP server load";
  }));
  checks.push(await check("database", () => {
    if (dbPath === null) throw new Error("--db <copy> is required");
    let copied = "";
    if (sourceDb !== null) {
      if (sourceDb === dbPath) throw new Error("--source-db and --db must differ (the copy is migrated)");
      const copyStarted = Date.now();
      removeDatabaseFiles(dbPath);
      vacuumInto(sourceDb, dbPath);
      copied = `copied in ${Date.now() - copyStarted} ms, `;
    }
    const db = openDb(dbPath);
    try {
      const migrateStarted = Date.now();
      migrate(db, { log: () => {} });
      const version = Number((db.query("PRAGMA user_version").get() as { user_version: number }).user_version);
      if (version < CURRENT_SCHEMA_VERSION) throw new Error(`migrated only to ${version}`);
      const problems = schemaProblems(db);
      if (problems.length > 0) throw new Error(problems.join("; "));
      const calls = (db.query("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n;
      return `${copied}schema ${version}, ${calls} calls, migrated in ${Date.now() - migrateStarted} ms`;
    } finally {
      db.close();
    }
  }));
  checks.push(await check("config", () => {
    const env = { ...(opts.env ?? process.env), ...(dataRoot === null ? {} : { MEET_ASSISTANT_HOME: dataRoot }) };
    const cfg = loadConfig({ env });
    if (cfg.error !== null) throw new Error(cfg.error);
    return cfg.warnings.length === 0 ? `${cfg.configPath} reads cleanly` : `${cfg.configPath}: ${cfg.warnings.length} warning(s)`;
  }));
  checks.push(await check("prompts", () => {
    const dir = join(appDir, "prompts");
    const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".md")) : [];
    if (!names.includes("summary.md")) throw new Error(`${dir} has no summary.md`);
    for (const name of names) if (readFileSync(join(dir, name), "utf8").trim() === "") throw new Error(`${name} is empty`);
    return `${names.length} prompt(s)`;
  }));
  checks.push(await check("extension", () => {
    const problems = templateProblems(join(appDir, "extension"));
    if (problems.length > 0) throw new Error(problems.join("; "));
    return "template complete";
  }));
  checks.push(await check("codec", async () => {
    const pcm = new Int16Array(16_000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(8000 * Math.sin(i / 7));
    const decoded = await decodeFlac(await encodeFlac(pcm));
    if (decoded.samples.length !== pcm.length || decoded.samples.some((sample, i) => sample !== pcm[i])) throw new Error("FLAC round trip is not exact");
    return "FLAC round trip exact";
  }));

  const ok = checks.every((c) => c.ok);
  out(JSON.stringify({ ok, version: VERSION, checks, ms: Date.now() - started }));
  return ok ? 0 : 1;
}
