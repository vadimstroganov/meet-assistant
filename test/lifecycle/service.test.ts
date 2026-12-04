import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "../../src/platform/process";
import {
  describeServiceState, launchdJobDiffers, launchdLoad, launchdPlistPath, LAUNCHD_LABEL, loadedDefinitionDiffers, parseLaunchctlPrint,
  renderLaunchdPlist, renderShim, renderSystemdUnit, restartService, serviceState, startService, stopService, systemdLoad,
  systemdUnitPath,
} from "../../src/platform/service";
import { scratchDir } from "./fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const INPUTS = {
  dataRoot: "/Users/u/.local/share/meet-assistant",
  bun: "/Users/u/.local/share/meet-assistant/runtime/bun",
  bootJs: "/Users/u/.local/share/meet-assistant/boot.js",
  serviceLog: "/Users/u/.local/share/meet-assistant/logs/service.out",
};

test("the LaunchAgent runs the launcher through the runtime link, at load, kept alive, throttled to 10 s", () => {
  const plist = renderLaunchdPlist(INPUTS);
  expect(plist).toContain(`<key>Label</key>\n  <string>${LAUNCHD_LABEL}</string>`);
  expect(plist).toContain(`<array>\n    <string>${INPUTS.bun}</string>\n    <string>${INPUTS.bootJs}</string>\n    <string>daemon</string>\n  </array>`);
  expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
  expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
  expect(plist).toContain("<key>ThrottleInterval</key>\n  <integer>10</integer>");
  expect(plist).toContain(`<key>StandardOutPath</key>\n  <string>${INPUTS.serviceLog}</string>`);
  expect(plist).not.toContain("versions/");
  expect(renderLaunchdPlist({ ...INPUTS, dataRoot: "/Users/a&b/<x>" })).toContain("/Users/a&amp;b/&lt;x&gt;");
  expect(launchdPlistPath("/Users/u")).toBe("/Users/u/Library/LaunchAgents/com.github.vadimstroganov.meet-assistant.plist");
});

test("the plist is valid for plutil (when this machine has it)", () => {
  const plutil = Bun.which("plutil");
  if (plutil === null) {
    console.log("Skipping plutil -lint: plutil is not installed here.");
    return;
  }
  const dir = scratchDir("ma-service-", dirs);
  const path = join(dir, "com.github.vadimstroganov.meet-assistant.plist");
  writeFileSync(path, renderLaunchdPlist({ ...INPUTS, dataRoot: "/tmp/with space & ampersand" }));
  const lint = Bun.spawnSync([plutil, "-lint", path], { stdout: "pipe", stderr: "pipe" });
  expect(lint.stdout.toString() + lint.stderr.toString()).toContain("OK");
  expect(lint.exitCode).toBe(0);
});

test("the systemd user unit restarts always, never latches failed, and quotes its paths", () => {
  const unit = renderSystemdUnit(INPUTS);
  for (const line of [
    "StartLimitIntervalSec=0", "Type=simple", "Restart=always", "RestartSec=5", "KillMode=mixed", "WantedBy=default.target",
    `ExecStart="${INPUTS.bun}" "${INPUTS.bootJs}" daemon`, `StandardOutput=append:${INPUTS.serviceLog}`,
    `WorkingDirectory=${INPUTS.dataRoot}`,
  ]) expect(unit).toContain(`${line}\n`);
  expect(unit.indexOf("StartLimitIntervalSec=0")).toBeLessThan(unit.indexOf("[Service]"));
  const odd = renderSystemdUnit({ ...INPUTS, bun: '/home/u/100%/b"u$n' });
  expect(odd).toContain('ExecStart="/home/u/100%%/b\\"u$$n"');
  expect(systemdUnitPath("/home/u")).toBe("/home/u/.config/systemd/user/meet-assistant.service");
  expect(systemdUnitPath("/home/u", "/home/u/.xdg")).toBe("/home/u/.xdg/systemd/user/meet-assistant.service");
});

test("systemd-analyze accepts the unit (when this machine has it)", () => {
  const analyze = Bun.which("systemd-analyze");
  if (analyze === null) {
    console.log("Skipping systemd-analyze verify: not a systemd machine.");
    return;
  }
  const dir = scratchDir("ma-service-", dirs);
  const path = join(dir, "meet-assistant.service");
  writeFileSync(path, renderSystemdUnit({ ...INPUTS, bun: "/bin/true", bootJs: "/etc/hostname", dataRoot: dir, serviceLog: join(dir, "out.log") }));
  const verify = Bun.spawnSync([analyze, "--user", "verify", path], { stdout: "pipe", stderr: "pipe" });
  expect(verify.stderr.toString()).not.toContain("Unknown key");
});

test("the shim is version-independent and quotes its paths", () => {
  expect(renderShim("/d/runtime/bun", "/d/boot.js")).toBe(`#!/bin/sh\n# Meet Assistant: written by \`meet-assistant install\`; runs whatever version is current.\nexec '/d/runtime/bun' '/d/boot.js' "$@"\n`);
  expect(renderShim("/it's/bun", "/b.js")).toContain(`exec '/it'"'"'s/bun'`);
});

function recordingRun(answers: (cmd: readonly string[]) => { code: number; stdout?: string; stderr?: string }): Run & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (cmd) => {
    calls.push(cmd.join(" "));
    const a = answers(cmd);
    return { code: a.code, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
  }) as Run & { calls: string[] };
  fn.calls = calls;
  return fn;
}

test("loading the agent retries bootstrap while launchd still answers EIO after the bootout", async () => {
  let bootstraps = 0;
  const run = recordingRun((cmd) => {
    if (cmd[1] === "bootstrap") return ++bootstraps < 3 ? { code: 5, stderr: "Bootstrap failed: 5: Input/output error" } : { code: 0 };
    return { code: 0 };
  });
  await launchdLoad({ run, uid: 501, sleep: async () => {} }, "/Users/u/Library/LaunchAgents/x.plist");
  expect(run.calls).toEqual([
    `launchctl bootout gui/501/${LAUNCHD_LABEL}`,
    "launchctl bootstrap gui/501 /Users/u/Library/LaunchAgents/x.plist",
    "launchctl bootstrap gui/501 /Users/u/Library/LaunchAgents/x.plist",
    "launchctl bootstrap gui/501 /Users/u/Library/LaunchAgents/x.plist",
  ]);
  const never = recordingRun((cmd) => (cmd[1] === "bootstrap" ? { code: 5, stderr: "Input/output error" } : { code: 0 }));
  await expect(launchdLoad({ run: never, uid: 501, sleep: async () => {} }, "/p.plist")).rejects.toThrow("Login Items");
});

test("systemd: daemon-reload, enable, restart; start/stop/restart map to systemctl and launchctl", async () => {
  const run = recordingRun(() => ({ code: 0 }));
  const deps = { run, uid: 501, sleep: async () => {} };
  await systemdLoad(deps);
  await startService("systemd", deps, "/home/u");
  await stopService("systemd", deps);
  await restartService("systemd", deps, "/home/u");
  await restartService("launchd", deps, "/Users/u");
  await startService("launchd", deps, "/Users/u");
  expect(run.calls).toEqual([
    "systemctl --user daemon-reload",
    "systemctl --user enable meet-assistant.service",
    "systemctl --user restart meet-assistant.service",
    // start and restart re-read the unit files first: a release may have rewritten the unit.
    "systemctl --user daemon-reload",
    "systemctl --user start meet-assistant.service",
    "systemctl --user stop meet-assistant.service",
    "systemctl --user daemon-reload",
    "systemctl --user restart meet-assistant.service",
    `launchctl print gui/501/${LAUNCHD_LABEL}`,
    `launchctl kickstart -k gui/501/${LAUNCHD_LABEL}`,
    `launchctl print gui/501/${LAUNCHD_LABEL}`,
    `launchctl kickstart gui/501/${LAUNCHD_LABEL}`,
  ]);
  await expect(startService("none", deps, "/h")).rejects.toThrow("--no-service");
});

test("service state: running, not loaded (Login Items hint), disabled, failed", async () => {
  const deps = (answers: Record<string, { code: number; stdout?: string; stderr?: string }>) => ({
    uid: 501,
    run: recordingRun((cmd) => answers[cmd.slice(0, 3).join(" ")] ?? { code: 1 }),
  });
  const running = await serviceState("launchd", deps({ "launchctl print gui/501/com.github.vadimstroganov.meet-assistant": { code: 0, stdout: "\tstate = running\n\tpid = 4242\n" } }), true);
  expect(running).toEqual({ state: "running", pid: 4242 });
  expect(describeServiceState(running)).toBe("running (pid 4242)");
  const notLoaded = await serviceState("launchd", deps({ "launchctl print-disabled gui/501": { code: 0, stdout: "disabled services = {\n}\n" } }), true);
  expect(notLoaded.state).toBe("not_loaded");
  expect(describeServiceState(notLoaded)).toContain("Login Items");
  const disabled = await serviceState("launchd", deps({ "launchctl print-disabled gui/501": { code: 0, stdout: `\t"${LAUNCHD_LABEL}" => disabled\n` } }), true);
  expect(disabled.state).toBe("disabled");
  const failed = await serviceState("systemd", deps({ "systemctl --user is-active": { code: 3, stdout: "failed\n" } }), true);
  expect(failed.state).toBe("failed");
  const active = await serviceState("systemd", deps({ "systemctl --user is-active": { code: 0, stdout: "active\n" } }), true);
  expect(active).toEqual({ state: "running", pid: null });
  expect(await serviceState("none", deps({}), false)).toEqual({ state: "none" });
});

/** What `launchctl print gui/501/<label>` says of the agent (macOS 14/15 layout, trimmed). */
function printed(o: { state?: string; args?: string[]; runs?: number; lastExit?: string; env?: Record<string, string>; pid?: number } = {}): string {
  const args = o.args ?? [INPUTS.bun, INPUTS.bootJs, "daemon"];
  const env = { XPC_SERVICE_NAME: LAUNCHD_LABEL, ...o.env };
  return [
    `gui/501/${LAUNCHD_LABEL} = {`,
    "\tactive count = 1",
    `\tpath = /Users/u/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`,
    "\ttype = LaunchAgent",
    `\tstate = ${o.state ?? "running"}`,
    "",
    `\tprogram = ${args[0]}`,
    "\targuments = {",
    ...args.map((arg) => `\t\t${arg}`),
    "\t}",
    "",
    `\tworking directory = ${INPUTS.dataRoot}`,
    "",
    `\tstdout path = ${INPUTS.serviceLog}`,
    "\tinherited environment = {",
    "\t\tSSH_AUTH_SOCK => /private/tmp/com.apple.launchd.x/Listeners",
    "\t}",
    "",
    "\tdefault environment = {",
    "\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin",
    "\t}",
    "",
    "\tenvironment = {",
    ...Object.entries(env).map(([key, value]) => `\t\t${key} => ${value}`),
    "\t}",
    "",
    "\tdomain = gui/501 [100005]",
    `\truns = ${o.runs ?? 1}`,
    ...(o.pid !== undefined ? [`\tpid = ${o.pid}`] : []),
    `\tlast exit code = ${o.lastExit ?? "(never exited)"}`,
    "\tendpoints = {",
    '\t\t"com.example.endpoint" = {',
    "\t\t\tport = 0x1234",
    "\t\t\tactive = 0",
    "\t\t}",
    "\t}",
    "\tproperties = keepalive | runatload | inferred program",
    "}",
    "",
  ].join("\n");
}

test("launchctl print is read for the job's state, arguments, environment and last exit", () => {
  const job = parseLaunchctlPrint(printed({ state: "not running", runs: 5, lastExit: "78: EX_CONFIG", env: { HTTPS_PROXY: "http://proxy:3128" } }));
  expect(job).toEqual({
    state: "not running", pid: null, arguments: [INPUTS.bun, INPUTS.bootJs, "daemon"], workingDirectory: INPUTS.dataRoot,
    environment: { XPC_SERVICE_NAME: LAUNCHD_LABEL, HTTPS_PROXY: "http://proxy:3128" }, runs: 5, lastExitCode: 78, lastSignal: null,
  });
  expect(parseLaunchctlPrint(printed({ pid: 4242 }))).toMatchObject({ state: "running", pid: 4242, lastExitCode: null });
  // The plist on disk against the loaded job: the same program, or another one (a release changed the plist).
  const plist = renderLaunchdPlist(INPUTS);
  expect(launchdJobDiffers(parseLaunchctlPrint(printed()), plist)).toBe(false);
  expect(launchdJobDiffers(parseLaunchctlPrint(printed({ args: [INPUTS.bun, "/old/boot.js", "daemon"] })), plist)).toBe(true);
  const withEnv = plist.replace("<key>RunAtLoad</key>", "<key>EnvironmentVariables</key>\n  <dict>\n    <key>HTTPS_PROXY</key>\n    <string>http://proxy:3128</string>\n  </dict>\n  <key>RunAtLoad</key>");
  expect(launchdJobDiffers(parseLaunchctlPrint(printed()), withEnv)).toBe(true);
  expect(launchdJobDiffers(parseLaunchctlPrint(printed({ env: { HTTPS_PROXY: "http://proxy:3128" } })), withEnv)).toBe(false);
  // Output this code does not understand: cannot tell.
  expect(launchdJobDiffers(parseLaunchctlPrint("something else\n"), plist)).toBeNull();
});

test("restart and start load the plist on disk again when the loaded job runs an older one, else kickstart", async () => {
  const plist = renderLaunchdPlist(INPUTS);
  const answer = (print: string) => recordingRun((cmd) => (cmd[1] === "print" ? { code: 0, stdout: print } : { code: 0 }));
  const readFile = (path: string) => (path === launchdPlistPath("/Users/u") ? plist : null);
  const stale = answer(printed({ args: [INPUTS.bun, "/old/boot.js", "daemon"] }));
  await restartService("launchd", { run: stale, uid: 501, sleep: async () => {}, readFile }, "/Users/u");
  expect(stale.calls).toEqual([
    `launchctl print gui/501/${LAUNCHD_LABEL}`,
    `launchctl bootout gui/501/${LAUNCHD_LABEL}`,
    `launchctl bootstrap gui/501 ${launchdPlistPath("/Users/u")}`,
  ]);
  const staleStart = answer(printed({ args: [INPUTS.bun, "/old/boot.js", "daemon"] }));
  await startService("launchd", { run: staleStart, uid: 501, sleep: async () => {}, readFile }, "/Users/u");
  expect(staleStart.calls.slice(1)).toEqual([`launchctl bootout gui/501/${LAUNCHD_LABEL}`, `launchctl bootstrap gui/501 ${launchdPlistPath("/Users/u")}`]);
  const current = answer(printed());
  await restartService("launchd", { run: current, uid: 501, sleep: async () => {}, readFile }, "/Users/u");
  expect(current.calls).toEqual([`launchctl print gui/501/${LAUNCHD_LABEL}`, `launchctl kickstart -k gui/501/${LAUNCHD_LABEL}`]);
  // Not loaded at all (stopped, or off in Login Items): loaded from the file.
  const unloaded = recordingRun((cmd) => (cmd[1] === "print" ? { code: 113, stderr: "Could not find service" } : { code: 0 }));
  await restartService("launchd", { run: unloaded, uid: 501, sleep: async () => {}, readFile }, "/Users/u");
  expect(unloaded.calls.slice(1)).toEqual([`launchctl bootout gui/501/${LAUNCHD_LABEL}`, `launchctl bootstrap gui/501 ${launchdPlistPath("/Users/u")}`]);
});

test("the loaded definition: launchd's job against the plist, systemd's NeedDaemonReload", async () => {
  const plist = renderLaunchdPlist(INPUTS);
  const readFile = () => plist;
  const launchd = (print: { code: number; stdout?: string }) => ({ uid: 501, readFile, run: recordingRun(() => print) });
  expect(await loadedDefinitionDiffers("launchd", launchd({ code: 0, stdout: printed() }), "/Users/u")).toBe(false);
  expect(await loadedDefinitionDiffers("launchd", launchd({ code: 0, stdout: printed({ args: ["/old/bun", INPUTS.bootJs, "daemon"] }) }), "/Users/u")).toBe(true);
  expect(await loadedDefinitionDiffers("launchd", launchd({ code: 113 }), "/Users/u")).toBeNull();
  const systemd = (stdout: string) => ({ uid: 501, run: recordingRun(() => ({ code: 0, stdout })) });
  const reload = systemd("NeedDaemonReload=yes\n");
  expect(await loadedDefinitionDiffers("systemd", reload, "/home/u")).toBe(true);
  expect(reload.run.calls).toEqual(["systemctl --user show -p NeedDaemonReload meet-assistant.service"]);
  expect(await loadedDefinitionDiffers("systemd", systemd("NeedDaemonReload=no\n"), "/home/u")).toBe(false);
  expect(await loadedDefinitionDiffers("none", systemd(""), "/home/u")).toBeNull();
});

test("a daemon the service manager restarts for ever is reported as crashing, with its exit and restarts", async () => {
  const launchd = (stdout: string) => ({ uid: 501, run: recordingRun((cmd) => (cmd[1] === "print" ? { code: 0, stdout } : { code: 1 })) });
  const crashing = await serviceState("launchd", launchd(printed({ state: "not running", runs: 5, lastExit: "1" })), true);
  expect(crashing).toMatchObject({ state: "crashing", exitCode: 1, restarts: 4 });
  expect(describeServiceState(crashing)).toBe("keeps crashing (exit 1, 4 restarts): see meet-assistant logs --service");
  const signalled = await serviceState("launchd", launchd(printed({ state: "spawn scheduled", runs: 2 }).replace("\tlast exit code = (never exited)", "\tlast terminating signal = Segmentation fault: 11")), true);
  expect(describeServiceState(signalled)).toBe("keeps crashing (Segmentation fault: 11, 1 restart): see meet-assistant logs --service");
  // Waiting to start after a clean exit (an update's activation exits 0): starting, not crashing.
  expect(await serviceState("launchd", launchd(printed({ state: "not running", runs: 2, lastExit: "0" })), true)).toEqual({ state: "loaded" });

  const systemd = (show: string) => ({
    uid: 501,
    run: recordingRun((cmd) => (cmd[2] === "is-active" ? { code: 3, stdout: "activating\n" } : cmd[2] === "show" ? { code: 0, stdout: show } : { code: 1 })),
  });
  const loop = systemd("ActiveState=activating\nSubState=auto-restart\nNRestarts=12\nExecMainStatus=1\nExecMainCode=1\n");
  const state = await serviceState("systemd", loop, true);
  expect(describeServiceState(state)).toBe("keeps crashing (exit 1, 12 restarts): see meet-assistant logs --service");
  expect(loop.run.calls).toContain("systemctl --user show -p ActiveState,SubState,NRestarts,ExecMainStatus,ExecMainCode meet-assistant.service");
  expect(await serviceState("systemd", systemd("ActiveState=activating\nSubState=start\nNRestarts=0\nExecMainStatus=0\n"), true)).toEqual({ state: "loaded" });
});
