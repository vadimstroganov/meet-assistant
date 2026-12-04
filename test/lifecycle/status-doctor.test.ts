// status and doctor as a colleague meets them: the port a restarted daemon binds, a service that keeps crashing, the
// daemon's own view of its STT key, AI provider and settings, the call counts the AI worker uses, an extension that
// said hello next to a verified one, and `doctor --deep` probing the provider the way the service runs it.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "../../src/cli/args";
import type { Command } from "../../src/cli/command";
import { makeConfigCommand } from "../../src/cli/commands/config";
import { makeDoctorCommand } from "../../src/cli/commands/doctor";
import { makeRestartCommand } from "../../src/cli/commands/restart";
import { makeStatusCommand } from "../../src/cli/commands/status";
import { runInstallChecks } from "../../src/install/checks";
import { expectedUnit } from "../../src/install/reconcile";
import type { LifecycleSeams } from "../../src/install/seams";
import { launchdPlistPath, LAUNCHD_LABEL } from "../../src/platform/service";
import { claudeHandler, fakeRun } from "../ai-fakes";
import { cliDeps, configOf, fakeDaemon, seams } from "./cli-helpers";
import { box as makeBox, install, installRun, UNATTENDED, type Box } from "./install-helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function installed(): Promise<Box> {
  const b = await makeBox(dirs);
  const result = await install(b, [...UNATTENDED, b.upstream.dir, "--no-verify"]);
  if (result.code !== 0) throw new Error(result.err);
  return b;
}

/** install.json as if the install had set up a LaunchAgent (the tests install with --no-service). */
function asLaunchd(b: Box): void {
  writeFileSync(b.paths.installJson, readFileSync(b.paths.installJson, "utf8").replace('"serviceKind": "none"', '"serviceKind": "launchd"'));
  const plist = launchdPlistPath(b.home);
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, expectedUnit("launchd", b.paths)!);
}

async function run(b: Box, command: (s: LifecycleSeams) => Command, argv: string[], over: Partial<LifecycleSeams> = {}) {
  const c = cliDeps(b.env, b.home);
  const cmd = command(seams({ run: installRun(), releaseDir: join(b.paths.versionsDir, "0.9.1"), version: "0.9.1", ...over }));
  const code = await cmd.run(parseArgs([cmd.name, ...argv], cmd.booleanFlags ?? []), c.deps);
  return { code, out: c.out.join("\n"), err: c.err.join("\n") };
}

const secretOf = (b: Box) => readFileSync(b.paths.secretFile, "utf8").trim();
const bunVersion = (cmd: readonly string[]) => (cmd[1] === "--version" ? { code: 0, stdout: "1.3.14\n" } : null);
const idle = { disk: null, apiKey: true, finishing: { current: null, queued: 0 } };

/** `launchctl print` of an agent that is not running and last exited with `exit` after `runs` starts. */
function crashedJob(b: Box, exit: number, runs: number): string {
  return [
    `gui/501/${LAUNCHD_LABEL} = {`, "\tstate = not running", "\targuments = {", `\t\t${b.paths.runtimeBun}`, `\t\t${b.paths.bootJs}`, "\t\tdaemon", "\t}",
    `\tworking directory = ${b.paths.dataRoot}`, `\truns = ${runs}`, `\tlast exit code = ${exit}`, "}", "",
  ].join("\n");
}

test("after `config set port N`, restart waits for the daemon on N, and status and doctor ask N", async () => {
  const b = await installed();
  asLaunchd(b);
  // The running daemon (still on 27190 until it restarts) is told to re-read the file there.
  const reloads: string[] = [];
  const before = fakeDaemon(27190, secretOf(b), { "POST /v2/config/reload": () => (reloads.push("27190"), Response.json({ ok: true })) });
  expect((await run(b, makeConfigCommand, ["set", "port", "28000"], { fetch: before })).code).toBe(0);
  expect(reloads).toEqual(["27190"]);
  // install.json still names 27190 until the restarted daemon's reconcile rewrites it.
  expect(JSON.parse(readFileSync(b.paths.installJson, "utf8")).port).toBe(27190);
  const daemon = fakeDaemon(28000, secretOf(b), { "GET /v2/status": () => Response.json({ ...idle, version: "0.9.1" }) });
  const launchctl = installRun((cmd) => (cmd[0] === "launchctl" ? { code: 0 } : bunVersion(cmd)));
  const restarted = await run(b, makeRestartCommand, [], { run: launchctl, fetch: daemon, platform: "darwin" });
  expect(restarted.err).toBe("");
  expect(restarted.out).toBe("Restarted: the service answers on 127.0.0.1:28000.");
  const status = await run(b, makeStatusCommand, [], { run: launchctl, fetch: daemon, platform: "darwin" });
  expect(status.out).toContain("service    running on 127.0.0.1:28000");
  const doctor = await run(b, makeDoctorCommand, [], { run: launchctl, fetch: daemon, platform: "darwin" });
  expect(doctor.out).toContain("ok   port        127.0.0.1:28000 answers with the shared secret");
});

test("a service the service manager restarts for ever: status and doctor say it keeps crashing and where to look", async () => {
  const b = await installed();
  asLaunchd(b);
  const launchctl = installRun((cmd) => (cmd[0] === "launchctl" && cmd[1] === "print" ? { code: 0, stdout: crashedJob(b, 1, 5) } : bunVersion(cmd)));
  const down = (async () => { throw new TypeError("connection refused"); }) as unknown as typeof fetch;
  const status = await run(b, makeStatusCommand, [], { run: launchctl, fetch: down, platform: "darwin" });
  expect(status.out).toContain("x service    not running: keeps crashing (exit 1, 4 restarts): see meet-assistant logs --service");
  const doctor = await run(b, makeDoctorCommand, [], { run: launchctl, fetch: down, platform: "darwin" });
  expect(doctor.code).toBe(1);
  expect(doctor.out).toContain("FAIL service");
  expect(doctor.out).toContain("keeps crashing (exit 1, 4 restarts): see meet-assistant logs --service");
});

test("doctor: a unit file the running service has not loaded yet is named, with the restart that applies it", async () => {
  const b = await installed();
  asLaunchd(b);
  const loadedOld = [
    `gui/501/${LAUNCHD_LABEL} = {`, "\tstate = running", "\tpid = 4242", "\targuments = {", "\t\t/old/bun", `\t\t${b.paths.bootJs}`, "\t\tdaemon", "\t}", "}", "",
  ].join("\n");
  const launchctl = installRun((cmd) => (cmd[0] === "launchctl" && cmd[1] === "print" ? { code: 0, stdout: loadedOld } : bunVersion(cmd)));
  const doctor = await run(b, makeDoctorCommand, [], { run: launchctl, platform: "darwin" });
  expect(doctor.out).toContain("warn service");
  expect(doctor.out).toContain("the service still runs its previous definition (meet-assistant restart)");
});

test("doctor takes the service's own view of the STT key, the AI provider and its settings over presence checks", async () => {
  const b = await installed();
  const daemon = fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({
      ...idle, version: "0.9.1",
      stt: { provider: "deepinfra", key: "rejected" },
      ai: { provider: "claude", identity: "u@example.invalid, max", state: "paused", message: "log in again: run claude" },
      config: { error: "config.json is not valid JSON" },
      search: { provider: "voyage", state: "error", message: "Voyage refused the key" },
    }),
  });
  const doctor = await run(b, makeDoctorCommand, [], { fetch: daemon, run: installRun(bunVersion) });
  expect(doctor.code).toBe(1);
  expect(doctor.out).toContain("FAIL stt");
  expect(doctor.out).toContain("deepinfra refuses the service's key or the balance is empty: recorded calls wait with their audio; check the key or top up the balance, then meet-assistant retry");
  expect(doctor.out).toContain("warn llm");
  expect(doctor.out).toContain("claude (u@example.invalid, max): paused — log in again: run claude; calls wait for notes (after the fix: meet-assistant retry)");
  expect(doctor.out).toContain("FAIL service config");
  expect(doctor.out).toContain("config.json is not valid JSON");
  expect(doctor.out).toContain("warn search");
  // The configuration's presence-only lines give way to what the service itself saw.
  expect(doctor.out).not.toContain("presence only");
  expect(doctor.out.match(/^\S+\s+stt\s/gmu)).toHaveLength(1);

  const fine = fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({ ...idle, version: "0.9.1", stt: { provider: "deepinfra", key: "ok" }, ai: { provider: "none", state: "off" } }),
  });
  const ok = await run(b, makeDoctorCommand, [], { fetch: fine, run: installRun(bunVersion) });
  expect(ok.out).toContain("ok   stt");
  expect(ok.out).toContain("ok   llm");
  expect(ok.out).not.toContain("service config");
});

test("status counts notes the way the AI worker does, and a call whose index input was refused is not indexed", async () => {
  const b = await installed();
  const db = new Database(b.paths.dbPath);
  const call = (id: string, cols: Record<string, string | number | null>, sentences = true) => {
    const names = ["id", "meeting_date", ...Object.keys(cols)];
    db.query(`INSERT INTO calls (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(id, "2026-09-20T10:00:00.000Z", ...Object.values(cols));
    if (sentences) db.query("INSERT INTO sentences (call_id, idx, text) VALUES (?, 0, 'hello')").run(id);
  };
  call("archived", { summarized_at: "2026-09-20T11:00:00.000Z" }); // an imported call with notes, no hashes: ready
  call("never", {}); // an imported call never summarized, no hashes: waiting (the old count missed it)
  call("changed", { summarized_at: "2026-09-20T11:00:00.000Z", transcript_hash: "h2", summary_hash: "h1" });
  call("gave-up", { transcript_hash: "h", summary_attempts: 3, summary_error_kind: "output_invalid" });
  call("empty", {}, false); // nothing to summarize
  call("indexed", { summarized_at: "2026-09-20T11:00:00.000Z", indexed_at: "2026-09-20T12:00:00.000Z", indexed_hash: "abc" });
  call("refused", { summarized_at: "2026-09-20T11:00:00.000Z", indexed_at: "2026-09-20T12:00:00.000Z", indexed_hash: "skipped:voyage-4|1024" });
  db.close();
  const daemon = fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({ ...idle, version: "0.9.1", ai: { provider: "claude", state: "ok" }, search: { provider: "voyage", state: "ok" } }),
  });
  const status = await run(b, makeStatusCommand, ["--json"], { fetch: daemon });
  const report = JSON.parse(status.out) as { calls: { total: number; pending: number; failed: number } };
  expect(report.calls).toMatchObject({ total: 7, pending: 2, failed: 1 });
  // The index count, with a key configured: the refused call is not counted as indexed.
  writeFileSync(b.paths.configFile, JSON.stringify({ ...JSON.parse(readFileSync(b.paths.configFile, "utf8")), embed_provider: "voyage", voyage_api_key: "vo-key" }));
  const text = await run(b, makeStatusCommand, [], { fetch: daemon });
  expect(text.out).toContain("search     voyage: 1 of 7 calls indexed");
});

test("an extension is unverified only while nothing verified is known", async () => {
  const b = await installed();
  const statusWith = (extension: Record<string, unknown>) => fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({ ...idle, version: "0.9.1", extension }),
  });
  const knock = { unverified: { build: "0.9.1-bbbbbbbb", lastSeen: Date.now() } };
  // A verified worker that names its build, caught between its hello and its bearer request: connected.
  const named = await run(b, makeStatusCommand, [], { fetch: statusWith({ build: "0.9.1-aaaaaaaa", current: true, lastSeen: Date.now() - 1000, ...knock }) });
  expect(named.out).toContain("  extension  connected (seen ");
  expect(named.out).not.toContain("unverified");
  // An older worker that holds the secret but does not name its build: connected, not "knocks without the secret".
  const legacy = await run(b, makeStatusCommand, [], { fetch: statusWith({ current: false, lastSeen: Date.now() - 1000, ...knock }) });
  expect(legacy.out).toContain("! extension  connected (seen 1 s ago) with an older build that does not name itself; it reloads itself onto");
  expect(legacy.out).not.toContain("unverified");
  const doctor = await run(b, makeDoctorCommand, [], { fetch: statusWith({ current: false, lastSeen: Date.now() - 1000, ...knock }), run: installRun(bunVersion) });
  expect(doctor.out).toContain("the daemon last heard from an older build that does not name itself");
  expect(doctor.out).not.toContain("unverified");
  // Nothing verified at all: the hello is all there is.
  const only = await run(b, makeStatusCommand, [], { fetch: statusWith(knock) });
  expect(only.out).toContain("not connected: an extension (build 0.9.1-bbbbbbbb, unverified) knocks without the service's secret");
});

test("doctor --deep probes the provider the service would use: its model, isolated, without the terminal's keys", async () => {
  const b = await installed();
  const specs = fakeRun(claudeHandler({ run: () => ({ stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { ok: true } }) }) }));
  const config = { ...configOf(b.env, b.home), llmProvider: "claude" as const, claudePath: "/opt/claude/bin/claude", claudeModel: "opus", claudeEffort: "medium" };
  const env = { ...b.env, ANTHROPIC_API_KEY: "sk-ant-terminal", CLAUDE_CONFIG_DIR: "/terminal/claude" };
  const checks = await runInstallChecks({
    paths: b.paths, config, home: b.home, env, run: installRun(bunVersion), fetch: (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch,
    uid: 501, now: () => new Date(), deep: true, aiDeps: { run: specs, features: new Map() },
  });
  expect(checks.find((check) => check.name === "llm probe")).toEqual({ name: "llm probe", ok: true, fatal: false, detail: "claude answered" });
  const call = specs.specs.find((spec) => spec.args[0] === "-p")!;
  expect(call.cmd).toBe("/opt/claude/bin/claude");
  expect(call.args).toEqual(expect.arrayContaining(["--model", "opus", "--safe-mode", "--no-session-persistence", "--system-prompt-file", "--strict-mcp-config"]));
  expect(call.args).not.toContain("haiku");
  expect(call.env?.ANTHROPIC_API_KEY).toBeUndefined();
  expect(call.env?.CLAUDE_CONFIG_DIR).toBeUndefined();

  // Signed out: a failed probe, classified like the service's own breaker would see it.
  const signedOut = fakeRun(claudeHandler({ auth: null }));
  const failed = await runInstallChecks({
    paths: b.paths, config, home: b.home, env, run: installRun(bunVersion), fetch: (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch,
    uid: 501, now: () => new Date(), deep: true, aiDeps: { run: signedOut, features: new Map() },
  });
  expect(failed.find((check) => check.name === "llm probe")).toMatchObject({ ok: false, fatal: true, detail: expect.stringContaining("not logged in") });
  expect(signedOut.specs.some((spec) => spec.args[0] === "-p")).toBe(false);
});
