import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION } from "../../src/db";
import { runSelftest } from "../../src/install/selftest";
import { VERSION } from "../../src/version";
import { buildTemplate } from "../../scripts/build-extension";
import { buildDist, verifyBundle } from "../../scripts/release";
import { REPO_ROOT } from "../helpers";
import { scratchDir } from "./fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function releaseDir(): Promise<string> {
  const dir = join(scratchDir("ma-selftest-", dirs), "release");
  mkdirSync(dir, { recursive: true });
  cpSync(join(REPO_ROOT, "prompts"), join(dir, "prompts"), { recursive: true });
  await buildTemplate(join(dir, "extension"));
  writeFileSync(join(dir, "release.json"), JSON.stringify({ version: VERSION, schemaVersion: CURRENT_SCHEMA_VERSION, indexScheme: "v2", bun: "1.3.14" }));
  return dir;
}

function run(appDir: string, argv: string[], env: Record<string, string> = {}) {
  const lines: string[] = [];
  return runSelftest(argv, { appDir, env: { ...env }, out: (line) => lines.push(line), loadModules: async () => {} })
    .then((code) => ({ code, report: JSON.parse(lines[0]!) as { ok: boolean; version: string; checks: { name: string; ok: boolean; detail: string }[] } }));
}

test("a complete release passes: it migrates a copy of the database, reads the config, finds prompts, template and codec", async () => {
  const app = await releaseDir();
  const home = scratchDir("ma-selftest-home-", dirs);
  const db = join(home, "copy.db");
  const legacy = new Database(db);
  legacy.close();
  const { code, report } = await run(app, ["--db", db, "--data", join(home, "data")], { HOME: home, MEET_ASSISTANT_CONFIG_DIR: join(home, "config") });
  expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  expect(code).toBe(0);
  expect(report.ok).toBe(true);
  expect(report.version).toBe(VERSION);
  expect(report.checks.map((c) => c.name)).toEqual(["release", "modules", "database", "config", "prompts", "extension", "codec"]);
  const migrated = new Database(db, { readonly: true });
  expect((migrated.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(CURRENT_SCHEMA_VERSION);
  migrated.close();
}, 60_000);

test("with --source-db the selftest makes the copy itself and never changes the source", async () => {
  const app = await releaseDir();
  const home = scratchDir("ma-selftest-home-", dirs);
  const live = join(home, "calls.db");
  const source = new Database(live);
  source.run("PRAGMA journal_mode = WAL");
  source.run("CREATE TABLE notes (id TEXT)");
  source.run("INSERT INTO notes VALUES ('kept')");
  source.close();
  const copy = join(home, "copy.db");
  writeFileSync(copy, "stale leftover");
  const { code, report } = await run(app, ["--source-db", live, "--db", copy, "--data", join(home, "data")], { HOME: home, MEET_ASSISTANT_CONFIG_DIR: join(home, "config") });
  expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  expect(code).toBe(0);
  expect(report.checks.find((c) => c.name === "database")?.detail).toStartWith("copied in ");
  const migrated = new Database(copy, { readonly: true });
  expect((migrated.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(CURRENT_SCHEMA_VERSION);
  expect((migrated.query("SELECT id FROM notes").get() as { id: string }).id).toBe("kept");
  migrated.close();
  const untouched = new Database(live, { readonly: true });
  expect((untouched.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
  expect(untouched.query("SELECT name FROM sqlite_master WHERE name = 'calls'").get()).toBeNull();
  untouched.close();
  expect((await run(app, ["--source-db", copy, "--db", copy])).report.checks.find((c) => c.name === "database")?.detail).toContain("must differ");
}, 60_000);

test("each broken part fails its own check, and the exit code says so", async () => {
  const app = await releaseDir();
  const home = scratchDir("ma-selftest-home-", dirs);
  writeFileSync(join(app, "release.json"), JSON.stringify({ version: "0.0.1", schemaVersion: CURRENT_SCHEMA_VERSION, indexScheme: "v2", bun: "1.3.14" }));
  rmSync(join(app, "extension", "worker.js"));
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "config.json"), "{ not json");
  const { code, report } = await run(app, ["--data", join(home, "data")], { HOME: home, MEET_ASSISTANT_CONFIG_DIR: join(home, "config") });
  expect(code).toBe(1);
  const failed = Object.fromEntries(report.checks.filter((c) => !c.ok).map((c) => [c.name, c.detail]));
  expect(failed.release).toContain("release.json says 0.0.1");
  expect(failed.database).toContain("--db <copy> is required");
  expect(failed.config).toContain("not valid JSON");
  expect(failed.extension).toContain("worker.js");
  expect(failed.prompts).toBeUndefined();
}, 60_000);

test("the bundled selftest passes on a built release, run by its own Bun from another directory", async () => {
  const out = join(scratchDir("ma-selftest-bundle-", dirs), "dist");
  await buildDist({ root: REPO_ROOT, outDir: out, version: VERSION, log: () => {} });
  const home = scratchDir("ma-selftest-home-", dirs);
  const live = new Database(join(home, "calls.db"));
  live.run("CREATE TABLE notes (id TEXT)");
  live.close();
  // The same arguments the updater passes: the bundle copies the live database itself.
  const run = Bun.spawnSync([process.execPath, join(out, "meet-assistant.js"), "__selftest", "--source-db", join(home, "calls.db"), "--db", join(home, "copy.db"), "--data", join(home, "data")], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, MEET_ASSISTANT_CONFIG_DIR: join(home, "config"), HTTPS_PROXY: "http://127.0.0.1:9" },
    stdout: "pipe", stderr: "pipe",
  });
  const report = JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!) as { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] };
  expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  expect(run.exitCode).toBe(0);
  expect(report.checks.map((c) => c.name)).toEqual(["release", "modules", "database", "config", "prompts", "extension", "codec"]);
  verifyBundle(out);
}, 120_000);

test("the entry modules load (the real ones)", async () => {
  const app = await releaseDir();
  const home = scratchDir("ma-selftest-home-", dirs);
  const lines: string[] = [];
  await runSelftest(["--db", join(home, "x.db")], { appDir: app, env: { HOME: home, MEET_ASSISTANT_CONFIG_DIR: join(home, "c") }, out: (line) => lines.push(line) });
  const modules = (JSON.parse(lines[0]!) as { checks: { name: string; ok: boolean }[] }).checks.find((c) => c.name === "modules");
  expect(modules?.ok).toBe(true);
}, 60_000);
