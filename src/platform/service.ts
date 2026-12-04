// The background service on each OS (docs/design-v2.md §2): a launchd LaunchAgent on macOS, a systemd user unit on
// Linux. Both run `<data>/runtime/bun <data>/boot.js daemon`, so they never name a version and updates never rewrite
// them; only install/repair (from a terminal) write and load them. Both restart the daemon whenever it exits (an
// update's activation exits 0 on purpose), and neither gives up on a crash loop.
//
// Loading and unloading happen from a terminal only: `launchctl bootout` run by the daemon itself would kill it before
// the matching bootstrap, and the agent would stay unloaded until the next login.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "./process";
import { failure } from "./process";

export const LAUNCHD_LABEL = "com.github.vadimstroganov.meet-assistant";
export const SYSTEMD_UNIT = "meet-assistant.service";

export type ServiceKind = "launchd" | "systemd" | "none";

export interface UnitInputs {
  dataRoot: string;
  /** `<data>/runtime/bun`. */
  bun: string;
  /** `<data>/boot.js`. */
  bootJs: string;
  /** `<data>/logs/service.out`: what the process prints (the daemon's own log is logs/daemon.log). */
  serviceLog: string;
}

export function defaultServiceKind(platform: string): ServiceKind {
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  return "none";
}

export function launchdPlistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function systemdUnitPath(home: string, xdgConfigHome?: string): string {
  return join(xdgConfigHome && xdgConfigHome.startsWith("/") ? xdgConfigHome : join(home, ".config"), "systemd", "user", SYSTEMD_UNIT);
}

export function unitPath(kind: ServiceKind, home: string): string | null {
  if (kind === "launchd") return launchdPlistPath(home);
  if (kind === "systemd") return systemdUnitPath(home);
  return null;
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

/** The LaunchAgent: loaded at login (RunAtLoad), restarted whenever it exits (KeepAlive), at most every 10 s. */
export function renderLaunchdPlist(o: UnitInputs): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(o.bun)}</string>
    <string>${xml(o.bootJs)}</string>
    <string>daemon</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(o.dataRoot)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Standard</string>
  <key>StandardOutPath</key>
  <string>${xml(o.serviceLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(o.serviceLog)}</string>
</dict>
</plist>
`;
}

/** systemd quoting for one ExecStart word: `"` and `\` escaped, `%` and `$` doubled (specifiers, variables). */
function systemdWord(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
}

/** A path in a directive that takes no quotes (WorkingDirectory=, StandardOutput=append:): `%` doubled. */
function systemdPath(value: string): string {
  return value.replaceAll("%", "%%");
}

/**
 * The user unit: restarted whenever it exits (Restart=always, also after an update's clean exit), 5 s apart, and never
 * latched in `failed` by a crash loop (StartLimitIntervalSec=0). KillMode=mixed: SIGTERM to the daemon, which stops
 * its children; anything left is killed after the timeout.
 */
export function renderSystemdUnit(o: UnitInputs): string {
  return `[Unit]
Description=Meet Assistant (records the Google Meet calls you join)
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory=${systemdPath(o.dataRoot)}
ExecStart=${systemdWord(o.bun)} ${systemdWord(o.bootJs)} daemon
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=20
StandardOutput=append:${systemdPath(o.serviceLog)}
StandardError=inherit

[Install]
WantedBy=default.target
`;
}

export function renderUnit(kind: ServiceKind, o: UnitInputs): string | null {
  if (kind === "launchd") return renderLaunchdPlist(o);
  if (kind === "systemd") return renderSystemdUnit(o);
  return null;
}

/** The shim on PATH: version-independent, like the unit. */
export function renderShim(bun: string, bootJs: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
  return `#!/bin/sh\n# Meet Assistant: written by \`meet-assistant install\`; runs whatever version is current.\nexec ${quote(bun)} ${quote(bootJs)} "$@"\n`;
}

// ---- what the service manager has loaded ---------------------------------------------------------------------------

/** What `launchctl print gui/<uid>/<label>` says about the loaded job (null: the line was not there). */
export interface LaunchdJob {
  /** "running", "not running", "spawn scheduled", ... */
  state: string | null;
  pid: number | null;
  arguments: string[] | null;
  workingDirectory: string | null;
  /** The job's own environment block (the plist's EnvironmentVariables, plus what launchd adds). */
  environment: Record<string, string> | null;
  /** How many times launchd started it since it was loaded. */
  runs: number | null;
  /** null: never exited (or not said). */
  lastExitCode: number | null;
  /** e.g. "Segmentation fault: 11" when the last run was killed by a signal. */
  lastSignal: string | null;
}

/**
 * Reads the parts of `launchctl print` that matter here. The output nests `name = {` blocks; the job's own values sit
 * one level in, the program arguments and the environment one level deeper.
 */
export function parseLaunchctlPrint(text: string): LaunchdJob {
  const job: LaunchdJob = { state: null, pid: null, arguments: null, workingDirectory: null, environment: null, runs: null, lastExitCode: null, lastSignal: null };
  const stack: string[] = [];
  // The blocks inside the job's own (`gui/<uid>/<label> = {`, which a trimmed excerpt may leave out).
  const inner = (): string[] => (stack.length > 0 && stack[0]!.includes("/") ? stack.slice(1) : stack);
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const open = /^(.*?) = \{$/.exec(line);
    if (open !== null) {
      stack.push(open[1]!);
      const blocks = inner();
      if (blocks.length === 1 && blocks[0] === "arguments") job.arguments = [];
      if (blocks.length === 1 && blocks[0] === "environment") job.environment = {};
      continue;
    }
    if (line === "}") {
      stack.pop();
      continue;
    }
    const blocks = inner();
    if (blocks.length === 1 && blocks[0] === "arguments") job.arguments!.push(line);
    else if (blocks.length === 1 && blocks[0] === "environment") {
      const pair = /^(.+?) => (.*)$/.exec(line);
      if (pair !== null) job.environment![pair[1]!] = pair[2]!;
    } else if (blocks.length === 0) {
      const pair = /^(.+?) = (.*)$/.exec(line);
      if (pair === null) continue;
      const [, key, value] = pair as unknown as [string, string, string];
      if (key === "state") job.state = value;
      else if (key === "pid") job.pid = Number.parseInt(value, 10);
      else if (key === "working directory") job.workingDirectory = value;
      else if (key === "runs") job.runs = Number.parseInt(value, 10);
      else if (key === "last exit code") {
        const code = /^(-?\d+)/.exec(value);
        job.lastExitCode = code === null ? null : Number(code[1]);
      } else if (key === "last terminating signal") job.lastSignal = value;
    }
  }
  return job;
}

function unxml(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

/** What a LaunchAgent plist asks for: its program arguments, working directory and environment (null: not in it). */
export function plistJob(text: string): { arguments: string[] | null; workingDirectory: string | null; environment: Record<string, string> } {
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  const cwd = /<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text);
  const envBlock = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text);
  const environment: Record<string, string> = {};
  if (envBlock !== null) {
    for (const pair of envBlock[1]!.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)) environment[unxml(pair[1]!)] = unxml(pair[2]!);
  }
  return {
    arguments: args === null ? null : [...args[1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1]!)),
    workingDirectory: cwd === null ? null : unxml(cwd[1]!),
    environment,
  };
}

/**
 * Whether the job launchd has loaded runs something else than the plist asks for (a release changed the plist and
 * nothing reloaded it: `kickstart` restarts the loaded definition, not the file). null: cannot tell.
 */
export function launchdJobDiffers(job: LaunchdJob, plistText: string): boolean | null {
  const wanted = plistJob(plistText);
  if (job.arguments === null || wanted.arguments === null) return null;
  if (job.arguments.length !== wanted.arguments.length || job.arguments.some((arg, i) => arg !== wanted.arguments![i])) return true;
  if (job.workingDirectory !== null && wanted.workingDirectory !== null && job.workingDirectory !== wanted.workingDirectory) return true;
  for (const [key, value] of Object.entries(wanted.environment)) if (job.environment !== null && job.environment[key] !== value) return true;
  return false;
}

/** `systemctl show -p A,B` output (`Key=value` lines). */
export function parseSystemctlShow(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

// ---- service manager operations (terminal only) -------------------------------------------------------------------

export interface ServiceDeps {
  run: Run;
  uid: number;
  sleep: (ms: number) => Promise<void>;
  /** The unit file's text (null: missing); the real file by default. */
  readFile?: (path: string) => string | null;
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

const NOT_LOADED = /could not find|not find service|no such process|not loaded|does not exist|not-found|no such file/i;

/** Loads (or reloads) the agent: bootout, then bootstrap with retries (launchd answers EIO right after a bootout). */
export async function launchdLoad(deps: ServiceDeps, plist: string): Promise<void> {
  const domain = `gui/${deps.uid}`;
  await deps.run(["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`], { timeoutMs: 30_000 });
  let last = "";
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await deps.run(["launchctl", "bootstrap", domain, plist], { timeoutMs: 30_000 });
    if (result.code === 0) return;
    last = failure(result, "launchctl bootstrap");
    await deps.sleep(250 * (attempt + 1));
  }
  throw new Error(`${last}. If you turned Meet Assistant off in System Settings > General > Login Items, turn it on and run meet-assistant start.`);
}

export async function launchdUnload(deps: ServiceDeps): Promise<void> {
  const result = await deps.run(["launchctl", "bootout", `gui/${deps.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 30_000 });
  if (result.code !== 0 && !NOT_LOADED.test(`${result.stderr}${result.stdout}`) && result.code !== 3 && result.code !== 113) {
    throw new Error(failure(result, "launchctl bootout"));
  }
}

async function systemctl(deps: ServiceDeps, args: string[]): Promise<void> {
  const result = await deps.run(["systemctl", "--user", ...args], { timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(failure(result, `systemctl --user ${args.join(" ")}`));
}

export async function systemdLoad(deps: ServiceDeps): Promise<void> {
  await systemctl(deps, ["daemon-reload"]);
  await systemctl(deps, ["enable", SYSTEMD_UNIT]);
  await systemctl(deps, ["restart", SYSTEMD_UNIT]);
}

export async function systemdUnload(deps: ServiceDeps): Promise<void> {
  const result = await deps.run(["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT], { timeoutMs: 60_000 });
  if (result.code !== 0 && !NOT_LOADED.test(`${result.stderr}${result.stdout}`)) throw new Error(failure(result, "systemctl --user disable --now"));
  await deps.run(["systemctl", "--user", "reset-failed", SYSTEMD_UNIT], { timeoutMs: 30_000 });
}

/** Whether the user's systemd instance answers (it does not in containers, WSL without systemd, some su shells). */
export async function systemdUserAvailable(run: Run): Promise<boolean> {
  const result = await run(["systemctl", "--user", "show-environment"], { timeoutMs: 15_000 });
  return result.code === 0;
}

/**
 * Whether the loaded service runs an older definition than its unit file: launchd's loaded job against the plist on
 * disk (program arguments, working directory, environment), systemd's NeedDaemonReload. null: cannot tell (not loaded,
 * no unit file, an answer this code does not understand).
 */
export async function loadedDefinitionDiffers(kind: ServiceKind, deps: Pick<ServiceDeps, "run" | "uid" | "readFile">, home: string): Promise<boolean | null> {
  if (kind === "launchd") {
    const printed = await deps.run(["launchctl", "print", `gui/${deps.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 15_000 });
    return printed.code === 0 ? launchdPrintDiffers(printed.stdout, deps, home) : null;
  }
  if (kind === "systemd") {
    const shown = await deps.run(["systemctl", "--user", "show", "-p", "NeedDaemonReload", SYSTEMD_UNIT], { timeoutMs: 15_000 });
    const value = shown.code === 0 ? parseSystemctlShow(shown.stdout).NeedDaemonReload : undefined;
    return value === "yes" ? true : value === "no" ? false : null;
  }
  return null;
}

function launchdPrintDiffers(printed: string, deps: Pick<ServiceDeps, "readFile">, home: string): boolean | null {
  const plist = (deps.readFile ?? readTextFile)(launchdPlistPath(home));
  return plist === null ? null : launchdJobDiffers(parseLaunchctlPrint(printed), plist);
}

/**
 * Starts the service with the definition on disk: systemd re-reads its unit files first; launchd loads the agent when
 * it is not loaded, and loads it again (bootout + bootstrap) when the loaded job differs from the plist, since
 * `kickstart` only ever restarts the definition it has.
 */
export async function startService(kind: ServiceKind, deps: ServiceDeps, home: string): Promise<void> {
  if (kind === "launchd") {
    const printed = await deps.run(["launchctl", "print", `gui/${deps.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 15_000 });
    if (printed.code !== 0 || launchdPrintDiffers(printed.stdout, deps, home) === true) return launchdLoad(deps, launchdPlistPath(home));
    const kicked = await deps.run(["launchctl", "kickstart", `gui/${deps.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 30_000 });
    if (kicked.code !== 0) throw new Error(failure(kicked, "launchctl kickstart"));
    return;
  }
  if (kind === "systemd") {
    await systemctl(deps, ["daemon-reload"]);
    return systemctl(deps, ["start", SYSTEMD_UNIT]);
  }
  throw new Error("no service is installed (installed with --no-service): run `meet-assistant daemon` yourself");
}

export async function stopService(kind: ServiceKind, deps: ServiceDeps): Promise<void> {
  if (kind === "launchd") return launchdUnload(deps);
  if (kind === "systemd") return systemctl(deps, ["stop", SYSTEMD_UNIT]);
  throw new Error("no service is installed (installed with --no-service)");
}

/** Restarts the service with the definition on disk (see startService). */
export async function restartService(kind: ServiceKind, deps: ServiceDeps, home: string): Promise<void> {
  if (kind === "launchd") {
    const printed = await deps.run(["launchctl", "print", `gui/${deps.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 15_000 });
    if (printed.code === 0 && launchdPrintDiffers(printed.stdout, deps, home) !== true) {
      const kicked = await deps.run(["launchctl", "kickstart", "-k", `gui/${deps.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 30_000 });
      if (kicked.code === 0) return;
    }
    // Not loaded (stopped, or turned off in Login Items), or loaded from an older plist: load the file on disk.
    return launchdLoad(deps, launchdPlistPath(home));
  }
  if (kind === "systemd") {
    await systemctl(deps, ["daemon-reload"]);
    return systemctl(deps, ["restart", SYSTEMD_UNIT]);
  }
  throw new Error("no service is installed (installed with --no-service)");
}

export type ServiceState =
  | { state: "running"; pid: number | null }
  | { state: "loaded" }
  /** The service manager keeps restarting a daemon that exits with an error (KeepAlive, Restart=always). */
  | { state: "crashing"; exitCode: number | null; signal: string | null; restarts: number | null; hint: string }
  | { state: "not_loaded"; hint: string }
  | { state: "disabled"; hint: string }
  | { state: "failed"; hint: string }
  | { state: "stopped" }
  | { state: "unknown"; hint: string }
  | { state: "none" };

const CRASH_HINT = "see meet-assistant logs --service";

function crashing(exitCode: number | null, signal: string | null, restarts: number | null): ServiceState {
  return { state: "crashing", exitCode, signal, restarts, hint: CRASH_HINT };
}

/** What the service manager says about the service (status, doctor). */
export async function serviceState(kind: ServiceKind, deps: Pick<ServiceDeps, "run" | "uid">, unitExists: boolean): Promise<ServiceState> {
  if (kind === "none") return { state: "none" };
  if (kind === "launchd") {
    const printed = await deps.run(["launchctl", "print", `gui/${deps.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 15_000 });
    if (printed.code === 0) {
      const job = parseLaunchctlPrint(printed.stdout);
      if (job.state === "running") return { state: "running", pid: job.pid !== null && Number.isFinite(job.pid) ? job.pid : null };
      // Not running and the last run ended badly: KeepAlive restarts it every 10 s, for ever.
      if (job.lastSignal !== null || (job.lastExitCode !== null && job.lastExitCode !== 0)) {
        return crashing(job.lastExitCode, job.lastSignal, job.runs === null || !Number.isFinite(job.runs) ? null : Math.max(0, job.runs - 1));
      }
      return { state: "loaded" };
    }
    const disabled = await deps.run(["launchctl", "print-disabled", `gui/${deps.uid}`], { timeoutMs: 15_000 });
    const escaped = LAUNCHD_LABEL.replaceAll(".", "\\.");
    if (new RegExp(`"${escaped}"\\s*=>\\s*(true|disabled)`).test(disabled.stdout)) {
      return { state: "disabled", hint: "turned off: System Settings > General > Login Items, allow Meet Assistant (bun), then meet-assistant start" };
    }
    return unitExists
      ? { state: "not_loaded", hint: "not loaded: if you turned it off in System Settings > General > Login Items, turn it on; then meet-assistant start" }
      : { state: "not_loaded", hint: "not installed: run ./install.sh (or meet-assistant install --repair)" };
  }
  const active = await deps.run(["systemctl", "--user", "is-active", SYSTEMD_UNIT], { timeoutMs: 15_000 });
  const word = active.stdout.trim();
  if (word === "active" || word === "reloading") return { state: "running", pid: null };
  if (word === "activating" || word === "failed") {
    // Restart=always with StartLimitIntervalSec=0: a daemon that exits with an error sits in auto-restart for ever.
    const shown = await deps.run(["systemctl", "--user", "show", "-p", "ActiveState,SubState,NRestarts,ExecMainStatus,ExecMainCode", SYSTEMD_UNIT], { timeoutMs: 15_000 });
    const props = shown.code === 0 ? parseSystemctlShow(shown.stdout) : {};
    const status = props.ExecMainStatus !== undefined && /^\d+$/.test(props.ExecMainStatus) ? Number(props.ExecMainStatus) : null;
    const restarts = props.NRestarts !== undefined && /^\d+$/.test(props.NRestarts) ? Number(props.NRestarts) : null;
    // ExecMainCode 1 is an exit; 2 and 3 are a kill and a core dump by the signal ExecMainStatus names.
    const signal = status !== null && (props.ExecMainCode === "2" || props.ExecMainCode === "3") ? `signal ${status}` : null;
    // A clean exit (status 0, e.g. the updater's switch to a new version) waits RestartSec in auto-restart: that is a
    // restart, not a crash.
    const failedExit = signal !== null || (status ?? 0) !== 0;
    if ((props.SubState === "auto-restart" && failedExit) || (word === "activating" && (restarts ?? 0) > 0 && failedExit)) {
      return crashing(signal === null ? status : null, signal, restarts);
    }
    if (word === "failed") return { state: "failed", hint: `see: systemctl --user status ${SYSTEMD_UNIT}` };
    return { state: "loaded" };
  }
  if (active.code === 127 || /failed to connect|no medium|bus/i.test(active.stderr)) {
    return { state: "unknown", hint: "systemctl --user does not answer in this session" };
  }
  const enabled = await deps.run(["systemctl", "--user", "is-enabled", SYSTEMD_UNIT], { timeoutMs: 15_000 });
  if (enabled.stdout.trim() === "disabled") return { state: "disabled", hint: "disabled: meet-assistant start (or install --repair)" };
  return unitExists ? { state: "stopped" } : { state: "not_loaded", hint: "not installed: run ./install.sh (or meet-assistant install --repair)" };
}

export function describeServiceState(s: ServiceState): string {
  switch (s.state) {
    case "running": return s.pid === null ? "running" : `running (pid ${s.pid})`;
    case "loaded": return "starting";
    case "stopped": return "stopped (meet-assistant start)";
    case "none": return "no service (installed with --no-service)";
    case "crashing": {
      const how = s.signal ?? (s.exitCode === null ? null : `exit ${s.exitCode}`);
      const detail = [how, s.restarts !== null && s.restarts > 0 ? `${s.restarts} restart${s.restarts === 1 ? "" : "s"}` : null].filter((part) => part !== null);
      return `keeps crashing${detail.length > 0 ? ` (${detail.join(", ")})` : ""}: ${s.hint}`;
    }
    default: return `${s.state.replace("_", " ")}: ${s.hint}`;
  }
}
