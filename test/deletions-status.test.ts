import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "../src/cli/args";
import { makeDoctorCommand } from "../src/cli/commands/doctor";
import { loadConfig } from "../src/config";
import { migrate, openDb } from "../src/db";
import { runInstallChecks } from "../src/install/checks";
import { resolvePaths } from "../src/paths";
import { deletionStore } from "../src/recorder/removal-store";
import { collectStatus, formatStatus } from "../src/status";
import { cliDeps, fakeDaemon, noDaemon, seams } from "./lifecycle/cli-helpers";

const root = mkdtempSync(join(tmpdir(), "ma-deletions-status-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const now = () => new Date("2026-01-01T10:00:00Z");
const run = async () => { throw new Error("Unexpected process invocation"); };

function setup() {
  const home = mkdtempSync(join(root, "home-"));
  const env = { MEET_ASSISTANT_HOME: join(home, "data"), MEET_ASSISTANT_CONFIG_DIR: join(home, "config") };
  const paths = resolvePaths(env, home);
  const config = loadConfig({ env, home, readFile: () => null });
  const db = openDb(":memory:");
  migrate(db);
  afterAll(() => db.close());
  db.run("INSERT INTO calls (id, source) VALUES ('meet:page', 'recorder')");
  const store = deletionStore(db);
  const stage = join(paths.recordingsDir, ".delete-commit-blocked");
  const dir = join(stage, "page");
  mkdirSync(dir, { recursive: true });
  const identity = "adaef447-6416-40ce-a8bc-1638f72452a1";
  writeFileSync(join(dir, "recording-id.json"), JSON.stringify({ id: identity }));
  const journal = JSON.stringify({ version: 3, at: now().getTime(), members: [{ name: "page", identity }],
    database: { identity: "0".repeat(32), rows: [store.row("meet:page")] } });
  writeFileSync(join(stage, "delete.json"), journal);
  return { home, env, paths, config, db, stage, journal };
}

test("doctor checks staged archive ownership without changing rows or the journal", async () => {
  const s = setup();
  const checks = await runInstallChecks({ ...s, run, fetch: noDaemon, uid: 501, now, deep: false });
  expect(checks.find(check => check.name === "deletions")).toMatchObject({ ok: false, fatal: false,
    detail: expect.stringContaining("different archive") });
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:page" }]);
  expect(readFileSync(join(s.stage, "delete.json"), "utf8")).toBe(s.journal);
});

test("status checks the staged archive when offline and prefers the live recovery report", async () => {
  for (const live of [false, true]) {
    const s = setup();
    mkdirSync(dirname(s.config.dbPath), { recursive: true });
    writeFileSync(s.config.dbPath, "database access is injected");
    mkdirSync(dirname(s.paths.secretFile), { recursive: true });
    const secret = "ab".repeat(32);
    writeFileSync(s.paths.secretFile, secret);
    const daemon = fakeDaemon(s.config.port, secret, { "GET /v2/status": () => Response.json({
      disk: null, apiKey: false, finishing: { current: null, queued: 0 }, deletionProblems: ["Live deletion could not be rolled back"],
    }) });
    const report = await collectStatus({ ...s, run, fetch: live ? daemon : noDaemon, uid: 501, platform: "linux",
      now, version: "0.9.11", openDbReadonly: () => s.db });
    expect(report.deletions).toMatchObject({ level: "warn", text: expect.stringContaining(live ? "Live deletion" : "different archive") });
    expect(formatStatus(report)).toContain("deletions");
    expect(readFileSync(join(s.stage, "delete.json"), "utf8")).toBe(s.journal);
  }
});

test("doctor command passes its read-only database to staged deletion diagnostics", async () => {
  const s = setup();
  const c = cliDeps(s.env, s.home, { now, loadConfig: () => s.config, openDbReadonly: () => s.db });
  const command = makeDoctorCommand(seams({ run, fetch: noDaemon }));
  await command.run(parseArgs(["doctor"], command.booleanFlags), c.deps);
  expect(c.out.join("\n")).toContain("different archive");
  expect(readFileSync(join(s.stage, "delete.json"), "utf8")).toBe(s.journal);
});
