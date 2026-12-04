import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args";
import type { Command } from "../../src/cli/command";
import { makeConfigCommand, maskSecret } from "../../src/cli/commands/config";
import { makeDoctorCommand } from "../../src/cli/commands/doctor";
import { makeExtensionCommand } from "../../src/cli/commands/extension";
import { followLog, lastLines, makeLogsCommand } from "../../src/cli/commands/logs";
import { makeRestartCommand } from "../../src/cli/commands/restart";
import { makeStartCommand } from "../../src/cli/commands/start";
import { makeStatusCommand } from "../../src/cli/commands/status";
import { makeStopCommand } from "../../src/cli/commands/stop";
import { makeVersionCommand } from "../../src/cli/commands/version";
import { daemonChecks, standbyCheck } from "../../src/install/checks";
import { installedBuildId } from "../../src/install/extension-fill";
import { maskSecrets } from "../../src/install/report";
import { patchUpdateState } from "../../src/install/update-state";
import type { LifecycleSeams } from "../../src/install/seams";
import { LAUNCHD_LABEL } from "../../src/platform/service";
import { cliDeps, fakeDaemon, seams } from "./cli-helpers";
import { box as makeBox, install, installRun, UNATTENDED, type Box } from "./install-helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function installed(extra: string[] = []): Promise<Box> {
  const b = await makeBox(dirs);
  const result = await install(b, [...UNATTENDED, b.upstream.dir, "--no-verify", ...extra]);
  if (result.code !== 0) throw new Error(result.err);
  return b;
}

async function run(b: Box, command: (s: LifecycleSeams) => Command, argv: string[], over: Partial<LifecycleSeams> = {}) {
  const c = cliDeps(b.env, b.home);
  const cmd = command(seams({ run: installRun(), releaseDir: join(b.paths.versionsDir, "0.9.1"), version: "0.9.1", ...over }));
  const code = await cmd.run(parseArgs([cmd.name, ...argv], cmd.booleanFlags ?? []), c.deps);
  return { code, out: c.out.join("\n"), err: c.err.join("\n") };
}

const secretOf = (b: Box) => readFileSync(b.paths.secretFile, "utf8").trim();

test("status with the service down explains it from local facts, never asking a port it does not own", async () => {
  const b = await installed();
  const asked: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    asked.push(String(input instanceof Request ? input.url : input));
    throw new TypeError("connection refused");
  }) as unknown as typeof fetch;
  const result = await run(b, makeStatusCommand, [], { fetch: fetchFn });
  expect(result.code).toBe(0);
  expect(result.out).toContain("Meet Assistant 0.9.1");
  expect(result.out).toContain("service    not running: no service (installed with --no-service)");
  // Installed without an AI CLI (llm_provider none): no call waits for notes, and no model is named.
  expect(result.out).toContain("calls      0 total, 0 today, AI notes off");
  expect(result.out).toContain("- AI notes   off (llm_provider none)");
  expect(result.out).toContain("speech     no key");
  expect(asked.every((url) => url.startsWith("http://127.0.0.1:27190/v2/hello"))).toBe(true);

  const json = await run(b, makeStatusCommand, ["--json"], { fetch: fetchFn });
  expect(JSON.parse(json.out)).toMatchObject({ version: "0.9.1", service: { daemon: "down" }, calls: { total: 0 } });

  const nothing = await makeBox(dirs);
  const none = await run(nothing, makeStatusCommand, [], { fetch: fetchFn, releaseDir: nothing.release });
  expect(none.out).toContain("not installed: run ./install.sh");
  expect(asked.filter((url) => url.includes("27190")).length).toBe(2);
});

test("status reports what the daemon itself sees", async () => {
  const b = await installed();
  const fetchFn = fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({
      disk: null, apiKey: true, finishing: { current: "abc-defg-hij", queued: 1 }, version: "0.9.1",
      stt: { provider: "deepinfra", key: "rejected" },
      ai: { provider: "claude", identity: "u@example.invalid, max", state: "paused", message: "log in again: claude" },
      update: { current: "0.9.1", state: "available", available: "0.9.2" },
      extension: { build: "0.9.0-aaaaaaaa", current: false, lastSeen: Date.now() - 60_000 },
    }),
  });
  const result = await run(b, makeStatusCommand, [], { fetch: fetchFn });
  expect(result.out).toContain("service    running on 127.0.0.1:27190");
  expect(result.out).toContain("extension  connected with build 0.9.0-aaaaaaaa; it reloads itself");
  expect(result.out).toContain("recording  transcribing abc-defg-hij");
  expect(result.out).toContain("speech     the provider refuses the key");
  expect(result.out).toContain("AI notes   claude (u@example.invalid, max)");
  expect(result.out).toContain("paused — log in again: claude");
  expect(result.out).toContain("updates    0.9.2 available");

  // An extension that only says hello (no bearer) is not connected, whatever build it names.
  const knocking = fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, extension: { unverified: { build: "0.9.1-bbbbbbbb", lastSeen: Date.now() } } }),
  });
  const unverified = await run(b, makeStatusCommand, [], { fetch: knocking });
  expect(unverified.out).toContain("! extension  not connected: an extension (build 0.9.1-bbbbbbbb, unverified) knocks without the service's secret");

  // The daemon's search and store parts: a stopped index, calls the database refused.
  const stopped = fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({
      disk: null, apiKey: true, finishing: { current: null, queued: 0 },
      search: { provider: "voyage", state: "error", message: "Voyage refused the key" }, store: { state: "ok", failed: 2 },
    }),
  });
  const parts = await run(b, makeStatusCommand, [], { fetch: stopped });
  expect(parts.out).toContain("! search     voyage: Voyage refused the key; search matches words only until this is fixed");
  expect(parts.out).toContain("! calls      0 total, 0 today, AI notes off; 2 recorded call(s) the database refused (see meet-assistant logs, then meet-assistant retry)");
});

test("status: AI notes turned off name no model and leave no call waiting; with AI on, calls wait for notes", async () => {
  const b = await installed();
  const statusWith = (ai: Record<string, unknown>) => fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version: "0.9.1", ai }),
  });
  const off = await run(b, makeStatusCommand, [], { fetch: statusWith({ provider: "none", state: "off", message: "AI notes are off (llm_provider is none)" }) });
  expect(off.out).toContain("- AI notes   off (llm_provider none)");
  expect(off.out).not.toContain("sonnet");
  expect(off.out).toContain("calls      0 total, 0 today, AI notes off");
  // The daemon's own view wins over this terminal's configuration: it writes the notes.
  const on = await run(b, makeStatusCommand, [], { fetch: statusWith({ provider: "claude", state: "ok" }) });
  expect(on.out).toContain("calls      0 total, 0 today, 0 waiting for notes, 0 failed");
});

test("status: the recording line is the daemon's own view when it answers, the files' only when it does not", async () => {
  const b = await installed();
  // A finished call (call.ended) waiting on a refused key: its attempts.json was just rewritten.
  const dir = join(b.paths.recordingsDir, "waiting-page");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "attempts.json"), JSON.stringify({ n: 1, nextAt: Date.now() + 3_600_000, account: true }));
  const statusWith = (recording: string[] | undefined) => fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version: "0.9.1", ...(recording ? { recording } : {}) }),
  });
  const idle = await run(b, makeStatusCommand, [], { fetch: statusWith([]) });
  expect(idle.out).toContain("  recording  idle");
  const live = await run(b, makeStatusCommand, [], { fetch: statusWith(["live-page"]) });
  expect(live.out).toContain("  recording  recording live-page");
  // An older daemon that does not say, or none at all: the files.
  const older = await run(b, makeStatusCommand, [], { fetch: statusWith(undefined) });
  expect(older.out).toContain("  recording  recording waiting-page");
  const down = await run(b, makeStatusCommand, [], { fetch: (async () => { throw new TypeError("connection refused"); }) as unknown as typeof fetch });
  expect(down.out).toContain("  recording  recording waiting-page");
});

test("a rollback by the user, and a revert, are said as such in status and doctor, never as a failed check", async () => {
  const b = await installed();
  const noDaemon = (async () => { throw new TypeError("connection refused"); }) as unknown as typeof fetch;
  const doctorRun = () => run(b, makeDoctorCommand, [], { fetch: noDaemon, run: installRun((cmd) => (cmd[1] === "--version" ? { code: 0, stdout: "1.3.14\n" } : null)) });
  // What boot.js writes now: the last check stays as it was, the rollback is its own note.
  patchUpdateState(b.paths.stateDir, {
    state: "up_to_date", error: null, checkedAt: new Date().toISOString(), blocked: ["0.9.2"],
    lastRollback: { from: "0.9.2", to: "0.9.1", at: new Date(Date.now() - 600_000).toISOString() },
  });
  let status = await run(b, makeStatusCommand, [], { fetch: noDaemon });
  expect(status.out).toContain("  updates    up to date; checked 0 s ago; rolled back from 0.9.2 to 0.9.1 by you 10 min ago (0.9.2 is not installed automatically; `meet-assistant update --allow-blocked` takes it)");
  expect(status.out).not.toContain("check failed");
  let doctor = await doctorRun();
  expect(doctor.out).toContain("ok   updates");
  expect(doctor.out).toContain("ok   rollback");
  expect(doctor.out).toContain("rolled back from 0.9.2 to 0.9.1 by you at ");
  expect(doctor.out).not.toContain("updates error");
  // What an older boot.js wrote: the rollback as the check's error. Read the same way.
  patchUpdateState(b.paths.stateDir, { state: "error", error: "rolled back from 0.9.2 to 0.9.1", lastRollback: null });
  status = await run(b, makeStatusCommand, [], { fetch: noDaemon });
  expect(status.out).toContain("  updates    checked 0 s ago; rolled back from 0.9.2 to 0.9.1 by you (0.9.2 is not installed automatically");
  expect(status.out).not.toContain("check failed");
  doctor = await doctorRun();
  expect(doctor.out).not.toContain("warn updates");
  expect(doctor.out).toContain("ok   rollback");
  // An older boot.js's revert: its error repeated what lastRevert says. Said once, not as a failed check.
  patchUpdateState(b.paths.stateDir, {
    state: "error", error: "0.9.2 did not start (3 attempts); back on 0.9.1",
    lastRevert: { version: "0.9.2", from: "0.9.1", reason: "0.9.2 did not start (3 attempts)", at: new Date(Date.now() - 1_800_000).toISOString() },
  });
  status = await run(b, makeStatusCommand, [], { fetch: noDaemon });
  expect(status.out).toContain("! updates    checked 0 s ago; 0.9.2 did not start (3 attempts) and was reverted to 0.9.1 30 min ago");
  expect(status.out.match(/did not start/gu)).toHaveLength(1);
  expect(status.out).not.toContain("check failed");
  // A real check failure is still one.
  patchUpdateState(b.paths.stateDir, { state: "error", error: "git ls-remote: Permission denied (publickey)", lastRevert: null });
  status = await run(b, makeStatusCommand, [], { fetch: noDaemon });
  expect(status.out).toContain("! updates    check failed: git ls-remote: Permission denied (publickey)");
});

test("doctor checks the installation and writes a masked report", async () => {
  const b = await installed(["--deepinfra-key", "di-secret-key-123"]);
  mkdirSync(b.paths.logsDir, { recursive: true });
  const secret = secretOf(b);
  writeFileSync(join(b.paths.logsDir, "daemon.log"), `2026-09-26T10:00:00.000Z stt with di-secret-key-123\n2026-09-26T10:00:01.000Z bearer Bearer ${secret}\n`);
  const result = await run(b, makeDoctorCommand, ["--report"], {
    run: installRun((cmd) => (cmd[1] === "--version" ? { code: 0, stdout: "1.3.14\n" } : null)),
  });
  for (const line of [
    "ok   install", "ok   release", "ok   launcher", "ok   bun", "ok   command", "warn port", "ok   extension", "ok   codec",
  ]) expect(result.out).toContain(line);
  expect(result.out).toContain("nothing answers on 127.0.0.1:27190");
  const reportFile = readdirSync(b.paths.logsDir).find((name) => name.startsWith("report-"));
  expect(reportFile).toBeDefined();
  const report = readFileSync(join(b.paths.logsDir, reportFile!), "utf8");
  expect(report).toContain("== doctor");
  expect(report).toContain("== last 2 log lines");
  expect(report).toContain("version  0.9.1");
  expect(report).not.toContain("di-secret-key-123");
  expect(report).not.toContain(secret);
  expect(result.out).toContain("Report written to");
});

test("doctor shows what the daemon says of its store and search, and a second daemon standing by", async () => {
  const b = await installed();
  const fetchFn = fakeDaemon(27190, secretOf(b), {
    "GET /v2/status": () => Response.json({
      disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version: "0.9.1",
      store: { state: "ok", pending: 2, failed: 1 },
      search: { provider: "voyage", state: "error", message: "Voyage refused the key" },
    }),
  });
  mkdirSync(b.paths.stateDir, { recursive: true });
  writeFileSync(join(b.paths.stateDir, "daemon.json"), JSON.stringify({
    pid: 4242, version: "0.9.1", startedAt: "2026-09-26T09:00:00.000Z",
    standby: { pid: 999999999, version: "0.9.1", since: "2026-09-26T10:00:00.000Z", holder: { pid: 4242, token: "t", version: "0.9.1", startedAt: "2026-09-26T09:00:00.000Z" } },
  }));
  const doctor = await run(b, makeDoctorCommand, [], { fetch: fetchFn, run: installRun((cmd) => (cmd[1] === "--version" ? { code: 0, stdout: "1.3.14\n" } : null)) });
  expect(doctor.out).toContain("warn store");
  expect(doctor.out).toContain("1 call(s) the database refused, 2 call(s) waiting to be ingested: see meet-assistant logs, then meet-assistant retry");
  expect(doctor.out).toContain("warn search");
  expect(doctor.out).toContain("voyage: Voyage refused the key; search matches words only until this is fixed");
  // The standby's pid is not alive on this machine (a leftover entry): not reported.
  expect(doctor.out).not.toContain("standby");
  expect(standbyCheck(b.paths.stateDir, b.paths.dataRoot, (pid) => pid === 999999999)).toMatchObject({
    name: "standby", ok: false, fatal: false,
    detail: expect.stringContaining("a second daemon (pid 999999999, 0.9.1) has waited since 2026-09-26T10:00:00.000Z"),
  });
  expect(standbyCheck(b.paths.stateDir, b.paths.dataRoot, () => false)).toBeNull();
  expect(daemonChecks({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, store: { state: "ok" }, search: { provider: "voyage", state: "ok" } }, Date.now()))
    .toEqual([{ name: "store", ok: true, fatal: false, detail: "ok" }, { name: "search", ok: true, fatal: false, detail: "voyage: ok" }]);
  // A live one (this very process stands in for it) is, in doctor and in status.
  const state = JSON.parse(readFileSync(join(b.paths.stateDir, "daemon.json"), "utf8"));
  writeFileSync(join(b.paths.stateDir, "daemon.json"), JSON.stringify({ ...state, standby: { ...state.standby, pid: process.pid, since: new Date(Date.now() - 120_000).toISOString() } }));
  const live = await run(b, makeDoctorCommand, [], { fetch: fetchFn, run: installRun((cmd) => (cmd[1] === "--version" ? { code: 0, stdout: "1.3.14\n" } : null)) });
  expect(live.out).toContain(`warn standby`);
  expect(live.out).toContain(`a second daemon (pid ${process.pid}, 0.9.1) has waited since`);
  const status = await run(b, makeStatusCommand, [], { fetch: fetchFn });
  expect(status.out).toContain(`! service    running on 127.0.0.1:27190 (`);
  expect(status.out).toContain(`; a second daemon (pid ${process.pid}) stands by for this data root since 2 min ago`);
});

test("an automatic revert stays in status and doctor after the old daemon's next check", async () => {
  const b = await installed();
  patchUpdateState(b.paths.stateDir, {
    state: "up_to_date", error: null, checkedAt: new Date().toISOString(), blocked: ["0.9.2"],
    lastRevert: { version: "0.9.2", from: "0.9.1", reason: "0.9.2 did not start (3 attempts)", at: new Date(Date.now() - 2 * 3600_000).toISOString() },
  });
  const noDaemon = (async () => { throw new TypeError("connection refused"); }) as unknown as typeof fetch;
  const status = await run(b, makeStatusCommand, [], { fetch: noDaemon });
  expect(status.out).toContain("! updates    up to date; checked 0 s ago; 0.9.2 did not start (3 attempts) and was reverted to 0.9.1 2 h ago");
  const doctor = await run(b, makeDoctorCommand, [], {
    fetch: noDaemon,
    run: installRun((cmd) => (cmd[1] === "--version" ? { code: 0, stdout: "1.3.14\n" } : null)),
  });
  expect(doctor.out).toContain("warn last update");
  expect(doctor.out).toContain("0.9.2 did not start (3 attempts) and was reverted to 0.9.1");
  expect(doctor.out).toContain("--allow-blocked");
});

test("doctor names a broken launcher, runtime and a foreign port owner", async () => {
  const b = await installed();
  rmSync(b.paths.bootJs);
  const foreign = (async () => Response.json({ proof: "nope" })) as unknown as typeof fetch;
  const result = await run(b, makeDoctorCommand, [], {
    fetch: foreign,
    run: installRun((cmd) => (cmd[1] === "--version" ? { code: 1, stderr: "Illegal instruction" } : null)),
  });
  expect(result.code).toBe(1);
  expect(result.out).toContain("FAIL launcher");
  expect(result.out).toContain("FAIL bun");
  expect(result.out).toContain("Illegal instruction");
  expect(result.out).toContain("FAIL port");
  expect(result.out).toContain("another program answers on 127.0.0.1:27190");
});

test("config: list, get (masked unless --reveal), set with validation and what it needs, unset, path, edit", async () => {
  const b = await installed(["--deepinfra-key", "di-secret-key-123"]);
  const list = await run(b, makeConfigCommand, []);
  expect(list.out).toMatch(/deepinfra_api_key\s+\*{8}-123\s+\(file\)/);
  expect(list.out).toMatch(/audio_retention_days\s+3\s+\(default\)/);
  expect((await run(b, makeConfigCommand, ["get", "deepinfra_api_key"])).out).toBe("********-123");
  expect((await run(b, makeConfigCommand, ["get", "deepinfra_api_key", "--reveal"])).out).toBe("di-secret-key-123");
  const setLang = await run(b, makeConfigCommand, ["set", "language", "en"]);
  expect(setLang.out).toBe("language = en. Applies at once.");
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8")).language).toBe("en");
  expect((await run(b, makeConfigCommand, ["set", "port", "28000"])).out).toContain("reload Meet Assistant in chrome://extensions");
  expect((await run(b, makeConfigCommand, ["set", "self_name", "Test", "User"])).out).toContain("self_name = Test User");
  await expect(run(b, makeConfigCommand, ["set", "port", "abc"])).rejects.toThrow("port must be an integer");
  await expect(run(b, makeConfigCommand, ["set", "nonsense", "1"])).rejects.toThrow("unknown key nonsense");
  expect((await run(b, makeConfigCommand, ["unset", "language"])).out).toBe("language = ru. Applies at once.");
  expect((await run(b, makeConfigCommand, ["path"])).out).toBe(b.paths.configFile);
  expect(maskSecret("short")).toBe("********");

  const edited = await run(b, makeConfigCommand, ["edit"], {
    runOnTerminal: async (cmd) => {
      expect(cmd).toEqual(["vi", b.paths.configFile]);
      writeFileSync(b.paths.configFile, "{ broken");
      return 0;
    },
  });
  expect(edited.code).toBe(1);
  expect(edited.err).toContain("not valid JSON");
});

test("config set tells a running daemon to reload", async () => {
  const b = await installed();
  const reloads: string[] = [];
  const fetchFn = fakeDaemon(27190, secretOf(b), { "POST /v2/config/reload": () => { reloads.push("reload"); return Response.json({ ok: true }); } });
  expect((await run(b, makeConfigCommand, ["set", "self_name", "Ann"], { fetch: fetchFn })).code).toBe(0);
  expect(reloads).toEqual(["reload"]);
});

test("logs prints the last lines across rotations, and follows appended ones", async () => {
  const b = await installed();
  mkdirSync(b.paths.logsDir, { recursive: true });
  const log = join(b.paths.logsDir, "daemon.log");
  writeFileSync(`${log}.1`, "old 1\nold 2\n");
  writeFileSync(log, "new 1\nnew 2\n");
  expect(lastLines(log, 3)).toEqual(["old 2", "new 1", "new 2"]);
  expect((await run(b, makeLogsCommand, ["-n", "1"])).out).toBe("new 2");
  expect((await run(b, makeLogsCommand, ["--lines", "4"])).out).toBe("old 1\nold 2\nnew 1\nnew 2");
  const followed: string[] = [];
  let polls = 0;
  await followLog(log, { out: (line) => followed.push(line), err: () => {} }, {
    sleep: async () => {
      polls++;
      if (polls === 1) writeFileSync(log, "new 1\nnew 2\nnew 3\n");
      if (polls === 2) writeFileSync(log, "rotated\n");
    },
    stop: () => polls >= 3,
  });
  expect(followed).toEqual(["new 3", "rotated"]);
  const none = await makeBox(dirs);
  expect((await run(none, makeLogsCommand, [])).err).toContain("No log yet");
});

test("extension: path, where and how to load it, and a rebuild for a new port", async () => {
  const b = await installed();
  expect((await run(b, makeExtensionCommand, ["path"])).out).toBe(b.paths.defaultExtensionDir);
  const copied: string[] = [];
  const shown = await run(b, makeExtensionCommand, [], {
    platform: "darwin",
    run: installRun((cmd) => (cmd[0] === "pbcopy" ? (copied.push("pbcopy"), { code: 0 }) : null)),
  });
  expect(shown.out).toContain("(copied to the clipboard)");
  expect(shown.out).toContain("Cmd+Shift+G");
  expect(copied).toEqual(["pbcopy"]);
  await run(b, makeConfigCommand, ["set", "port", "28001"]);
  const stale = await run(b, makeExtensionCommand, []);
  expect(stale.out).toContain("run meet-assistant extension rebuild");
  const rebuilt = await run(b, makeExtensionCommand, ["rebuild"]);
  expect(rebuilt.out).toContain("Rebuilt");
  expect(readFileSync(join(b.paths.defaultExtensionDir, "worker.js"), "utf8")).toContain("http://127.0.0.1:28001");
  expect(installedBuildId(b.paths.defaultExtensionDir)).toStartWith("0.9.1-");
});

test("start, stop and restart drive launchctl and wait for the daemon", async () => {
  const b = await installed();
  writeFileSync(b.paths.installJson, readFileSync(b.paths.installJson, "utf8").replace('"serviceKind": "none"', '"serviceKind": "launchd"'));
  const calls: string[] = [];
  const launchctl = installRun((cmd) => (cmd[0] === "launchctl" ? (calls.push(cmd.slice(1).join(" ")), { code: 0 }) : null));
  const daemon = fakeDaemon(27190, secretOf(b), {});
  expect((await run(b, makeStartCommand, [], { run: launchctl, fetch: daemon, platform: "darwin" })).out).toContain("Started");
  expect((await run(b, makeRestartCommand, [], { run: launchctl, fetch: daemon, platform: "darwin" })).out).toContain("Restarted");
  expect((await run(b, makeStopCommand, [], { run: launchctl, fetch: daemon, platform: "darwin" })).out).toContain("Stopped");
  expect(calls).toEqual([
    `print gui/501/${LAUNCHD_LABEL}`,
    `kickstart gui/501/${LAUNCHD_LABEL}`,
    `print gui/501/${LAUNCHD_LABEL}`,
    `kickstart -k gui/501/${LAUNCHD_LABEL}`,
    `bootout gui/501/${LAUNCHD_LABEL}`,
  ]);
  const down = await run(b, makeStartCommand, [], { run: launchctl, platform: "darwin" });
  expect(down.code).toBe(1);
  expect(down.err).toContain("does not answer");
});

test("version reports the installed release, its commit, the runtime link and the schemas", async () => {
  const b = await installed();
  const result = await run(b, makeVersionCommand, ["--json"]);
  const report = JSON.parse(result.out);
  expect(report).toMatchObject({
    version: "0.9.1", channel: "stable", data_root: b.paths.dataRoot, runtime_bun: b.fakeBun,
    schema: { code: 12, database: 12 }, installed: { version: "0.9.1", previous: null, service: "none" },
  });
  expect(existsSync(join(b.paths.versionsDir, "0.9.1", "source.json"))).toBe(true);
});

test("masking catches keys, bearer tokens, basic auth and URL credentials", () => {
  const text = "key sk-abcdefgh12345 token glpat-xyzxyzxyz12 Bearer abc.def Authorization: Basic Zm9vOmJhcg== https://u:p@host/x secret-value-9";
  const masked = maskSecrets(text, ["secret-value-9"]);
  expect(masked).toBe("key sk-*** token glpat-*** Bearer *** Authorization: Basic *** https://***@host/x ***");
});
