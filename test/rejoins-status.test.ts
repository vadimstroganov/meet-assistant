import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config";
import { runInstallChecks } from "../src/install/checks";
import { resolvePaths } from "../src/paths";
import { collectStatus, formatStatus } from "../src/status";
import { fakeDaemon } from "./lifecycle/cli-helpers";

const root = mkdtempSync(join(tmpdir(), "ma-rejoins-status-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const env = { MEET_ASSISTANT_HOME: join(root, "data"), MEET_ASSISTANT_CONFIG_DIR: join(root, "config") };
const paths = resolvePaths(env, root);
const now = () => new Date("2026-01-01T10:00:00Z");
const run = async () => { throw new Error("Unexpected process invocation"); };
const offline = (async () => { throw new Error("Unexpected request"); }) as unknown as typeof fetch;

test.each([-1, 0.5, "invalid"])("doctor reports an invalid rejoin window (%s) before installation", async value => {
  const config = loadConfig({ env, home: root, readFile: () => JSON.stringify({ merge_gap_minutes: value }) });
  const checks = await runInstallChecks({ paths, config, home: root, env, run, fetch: offline, uid: 501, now, deep: false });
  expect(checks.find(check => check.name === "rejoins")).toMatchObject({ ok: false, fatal: false,
    detail: expect.stringContaining("merge_gap_minutes") });
});

test.each([0, 35, undefined])("status shows the live rejoin window only when the daemon reports it (%s)", async mergeGapMinutes => {
  const config = loadConfig({ env, home: root, readFile: () => null });
  mkdirSync(dirname(paths.secretFile), { recursive: true });
  const secret = "ab".repeat(32);
  writeFileSync(paths.secretFile, secret);
  const daemon = fakeDaemon(config.port, secret, { "GET /v2/status": () => Response.json({
    disk: null, apiKey: false, finishing: { current: null, queued: 0 }, mergeGapMinutes,
  }) });
  const report = await collectStatus({ paths, config, home: root, run, fetch: daemon, uid: 501, platform: "linux",
    now, version: "0.9.11", openDbReadonly: () => { throw new Error("Unexpected database open"); } });
  if (mergeGapMinutes === undefined) {
    expect(report.rejoins).toBeUndefined();
    expect(formatStatus(report)).not.toContain("rejoins    ");
  } else {
    expect(report.rejoins).toEqual({ mergeGapMinutes, level: mergeGapMinutes > 0 ? "ok" : "off",
      text: mergeGapMinutes > 0 ? "group within 35 min" : "automatic grouping off" });
    expect(formatStatus(report)).toContain(`rejoins    ${report.rejoins!.text}`);
  }
});
