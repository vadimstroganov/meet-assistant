// Meet Assistant launcher: the source of <data>/boot.js (docs/design-v2.md §2-§3).
//
// The service unit and the `meet-assistant` shim both run `<data>/runtime/bun <data>/boot.js <args>`, so neither ever
// names a version. This file is copied next to the data it serves by install/repair only; updates never rewrite it,
// which is why it is plain JavaScript on node:* modules alone and stays small:
//
// - The data root is the directory this file is in. Background processes never read XDG_* or MEET_ASSISTANT_HOME from
//   their environment: the root is pinned here, and the config directory comes from install.json.
// - `daemon`: when an update is being activated (state/activation.json without confirmedAt), each start counts an
//   attempt; after more than 3 attempts, or 3 minutes, without the new daemon confirming itself, `current` is flipped
//   back to the previous version, the failed one is blocked from automatic updates, and the old version starts.
// - `rollback [--to <version>]`: handled here, never by the release in `current`, so it works when that release is
//   broken: flip `current` to the previous version, block the one left (noted as `lastRollback`), restart the service.
// - Anything else: import `current/meet-assistant.js` and run its `main()` with the arguments unchanged. The bundle's
//   resolved path is exported as MEET_ASSISTANT_ENTRY first, so a process that spawns itself (the daemon's pipeline
//   child) runs its own version, not whatever `current` points to by then.

import { spawnSync } from "node:child_process";
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAX_ATTEMPTS = 3;
export const MAX_PENDING_MS = 3 * 60 * 1000;
export const LAUNCHD_LABEL = "com.github.vadimstroganov.meet-assistant";
export const SYSTEMD_UNIT = "meet-assistant.service";
const BUNDLE = "meet-assistant.js";

export function layout(root) {
  return {
    root,
    current: join(root, "current"),
    versions: join(root, "versions"),
    runtimeBun: join(root, "runtime", "bun"),
    activation: join(root, "state", "activation.json"),
    update: join(root, "state", "update.json"),
    installJson: join(root, "install.json"),
    log: join(root, "logs", "daemon.log"),
  };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

let sequence = 0;
function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${sequence++}.tmp`);
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

function relink(target, link) {
  mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
  const temp = join(dirname(link), `.${basename(link)}.${process.pid}.${sequence++}.tmp`);
  symlinkSync(target, temp);
  try {
    renameSync(temp, link);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function linkTarget(link) {
  try {
    return lstatSync(link).isSymbolicLink() ? readlinkSync(link) : null;
  } catch {
    return null;
  }
}

export function log(paths, line) {
  try {
    mkdirSync(dirname(paths.log), { recursive: true, mode: 0o700 });
    appendFileSync(paths.log, `${new Date().toISOString()} boot: ${line}\n`);
  } catch {
    // logging never stops the launcher
  }
}

/** The version `current` points to (the name of its `versions/<v>` directory), or null. */
export function currentVersion(paths) {
  const target = linkTarget(paths.current);
  return target === null ? null : basename(target);
}

function isComplete(paths, version) {
  return typeof version === "string" && version !== "" && existsSync(join(paths.versions, version, BUNDLE));
}

function flipCurrent(paths, version) {
  relink(join("versions", version), paths.current);
}

function releaseBun(paths, version) {
  const release = readJson(join(paths.versions, version, "release.json"));
  return release !== null && typeof release.bun === "string" ? release.bun : null;
}

/**
 * Points runtime/bun at the private Bun `version` pins, when that Bun is installed and runtime/bun is ours (a
 * MEET_ASSISTANT_BUN link, dev or nix, is left alone).
 */
function relinkBunFor(paths, version, exact) {
  const target = linkTarget(paths.runtimeBun);
  if (target === null) return;
  const privateTarget = !isAbsolute(target) || target.startsWith(join(paths.root, "runtime"));
  if (!privateTarget) return;
  if (typeof exact === "string" && exact !== "") {
    relink(exact, paths.runtimeBun);
    return;
  }
  const bun = releaseBun(paths, version);
  if (bun === null) return;
  const candidate = join("bun-" + bun, "bin", "bun");
  if (existsSync(join(paths.root, "runtime", candidate))) relink(candidate, paths.runtimeBun);
}

function blockedVersions(paths) {
  const update = readJson(paths.update) ?? {};
  return Array.isArray(update.blocked) ? update.blocked.filter((v) => typeof v === "string") : [];
}

/**
 * Blocks `version` from automatic updates and notes why for status and doctor: `lastRevert` (an update that did not
 * start) or `lastRollback` (the user went back). The last check's state and error are left alone: neither is a failed
 * check.
 */
function block(paths, version, note) {
  const update = readJson(paths.update) ?? {};
  const blocked = blockedVersions(paths);
  if (!blocked.includes(version)) blocked.push(version);
  writeJson(paths.update, { ...update, blocked, pending: null, ...note });
}

/** Takes `version` off the blocked list (the user chose it explicitly). Returns whether it was there. */
function unblock(paths, version) {
  const blocked = blockedVersions(paths);
  if (!blocked.includes(version)) return false;
  writeJson(paths.update, { ...(readJson(paths.update) ?? {}), blocked: blocked.filter((v) => v !== version) });
  return true;
}

/**
 * The activation check `daemon` runs before anything else. Returns what it did: "none" (nothing pending), "pending"
 * (one more attempt at the new version) or "reverted" (back on the previous version).
 */
export function checkActivation(paths, now = Date.now()) {
  const activation = readJson(paths.activation);
  if (activation === null || typeof activation !== "object") return { action: "none" };
  if (activation.confirmedAt || activation.revertedAt) return { action: "none" };
  if (typeof activation.to !== "string" || typeof activation.from !== "string") return { action: "none" };
  if (currentVersion(paths) !== activation.to) return { action: "none" };
  const attempts = (Number.isInteger(activation.attempts) ? activation.attempts : 0) + 1;
  const started = Date.parse(activation.startedAt);
  const age = Number.isFinite(started) ? now - started : Infinity;
  if (attempts <= MAX_ATTEMPTS && age <= MAX_PENDING_MS) {
    writeJson(paths.activation, { ...activation, attempts });
    log(paths, `starting ${activation.to}, attempt ${attempts} of ${MAX_ATTEMPTS} (update from ${activation.from})`);
    return { action: "pending", attempts };
  }
  if (!isComplete(paths, activation.from)) {
    writeJson(paths.activation, { ...activation, attempts });
    log(paths, `${activation.to} has not confirmed, but ${activation.from} is gone: staying on ${activation.to}`);
    return { action: "pending", attempts };
  }
  const reason = attempts > MAX_ATTEMPTS
    ? `${activation.to} did not start (${attempts - 1} attempts)`
    : `${activation.to} did not confirm within ${Math.round(MAX_PENDING_MS / 60000)} minutes`;
  flipCurrent(paths, activation.from);
  relinkBunFor(paths, activation.from, activation.fromBun);
  const revertedAt = new Date(now).toISOString();
  block(paths, activation.to, { lastRevert: { version: activation.to, from: activation.from, reason, at: revertedAt } });
  writeJson(paths.activation, { ...activation, attempts, revertedAt, revertReason: reason });
  log(paths, `${reason}: reverted to ${activation.from} and blocked ${activation.to} from automatic updates`);
  return { action: "reverted", reason };
}

function versionKey(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? null];
}

function compareVersions(a, b) {
  const ka = versionKey(a);
  const kb = versionKey(b);
  if (ka === null || kb === null) return (ka === null ? 0 : 1) - (kb === null ? 0 : 1);
  for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
  if (ka[3] === kb[3]) return 0;
  if (ka[3] === null) return 1;
  if (kb[3] === null) return -1;
  return String(ka[3]).localeCompare(String(kb[3]), "en", { numeric: true });
}

/**
 * The version `rollback` goes back to: the explicit one (any installed version), else the pending or last activation's
 * `from`, install.json's previous version, or the newest older one on disk. Without `--to` it only ever goes BACK: a
 * candidate must be older than `current` and not blocked (a version that failed to start or was rolled back from), so
 * a rollback after an automatic revert, or a second rollback, never moves forward into the version just left. The one
 * exception is the `from` of the confirmed update that brought `current`: it ran right before, so it is a target even
 * when an older record still lists it as blocked (it was taken again with --allow-blocked since).
 */
export function rollbackTarget(paths, current, explicit) {
  if (explicit) return isComplete(paths, explicit) && explicit !== current ? explicit : null;
  const blocked = blockedVersions(paths);
  const older = (version) => typeof version === "string" && version !== current && isComplete(paths, version)
    && (current === null || compareVersions(version, current) < 0);
  const acceptable = (version) => older(version) && !blocked.includes(version);
  const activation = readJson(paths.activation);
  if (activation && activation.to === current) {
    const confirmedUpdate = Boolean(activation.confirmedAt) && !activation.rollback && !activation.revertedAt;
    if (confirmedUpdate ? older(activation.from) : acceptable(activation.from)) return activation.from;
  }
  const install = readJson(paths.installJson);
  if (install && acceptable(install.previousVersion)) return install.previousVersion;
  let versions = [];
  try {
    versions = readdirSync(paths.versions).filter((name) => !name.endsWith(".partial") && acceptable(name));
  } catch {
    return null;
  }
  versions.sort(compareVersions);
  return versions.length > 0 ? versions[versions.length - 1] : null;
}

const unxml = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** A plist's ProgramArguments, or null. */
export function plistArguments(text) {
  const match = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text ?? "");
  return match === null ? null : [...match[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1]));
}

/** The loaded job's program arguments from `launchctl print`, or null. */
export function printedArguments(text) {
  const match = /\n\s*arguments = \{\n([\s\S]*?)\n\s*\}/.exec(text ?? "");
  return match === null ? null : match[1].split("\n").map((line) => line.trim()).filter((line) => line !== "");
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Restarts the service with the unit file on disk: `kickstart -k` restarts only the definition launchd has loaded, so
 * a job that is not loaded, or was loaded from another plist than the one on disk, is booted out and bootstrapped
 * again; systemd re-reads its unit files first. `spawn` is spawnSync (tests pass a fake).
 */
export function restartService(paths, out, spawn = spawnSync, home = process.env.HOME || homedir()) {
  const install = readJson(paths.installJson) ?? {};
  const fail = (what, result) => out(`Could not restart the service (${what}): ${((result && result.stderr) || "").trim()}. Run: meet-assistant restart`);
  if (install.serviceKind === "launchd") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const job = `gui/${uid}/${LAUNCHD_LABEL}`;
    const plist = join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    const printed = spawn("launchctl", ["print", job], { encoding: "utf8" });
    const loaded = printed.status === 0 ? printedArguments(printed.stdout) : null;
    const wanted = plistArguments(existsSync(plist) ? readFileSync(plist, "utf8") : null);
    const stale = loaded !== null && wanted !== null && JSON.stringify(loaded) !== JSON.stringify(wanted);
    if (printed.status === 0 && !stale) {
      const result = spawn("launchctl", ["kickstart", "-k", job], { encoding: "utf8" });
      if (result.status !== 0) fail("launchctl kickstart", result);
      else out("Service restarted.");
      return;
    }
    if (wanted === null) {
      out(`The service is not loaded and ${plist} is missing: run meet-assistant install --repair`);
      return;
    }
    spawn("launchctl", ["bootout", job], { encoding: "utf8" });
    let result = null;
    // launchd answers EIO for a moment after a bootout.
    for (let attempt = 0; attempt < 6; attempt++) {
      result = spawn("launchctl", ["bootstrap", `gui/${uid}`, plist], { encoding: "utf8" });
      if (result.status === 0) {
        out("Service restarted.");
        return;
      }
      sleepSync(250 * (attempt + 1));
    }
    fail("launchctl bootstrap", result);
  } else if (install.serviceKind === "systemd") {
    spawn("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
    const result = spawn("systemctl", ["--user", "restart", SYSTEMD_UNIT], { encoding: "utf8" });
    if (result.status !== 0) fail("systemctl", result);
    else out("Service restarted.");
  } else {
    out("No service is installed; the next `meet-assistant` command runs the version rolled back to.");
  }
}

/** `meet-assistant rollback [--to <version>]`. Returns the exit code. */
export function rollback(paths, args, out = (line) => console.log(line), now = Date.now()) {
  const toIndex = args.indexOf("--to");
  const explicit = toIndex === -1 ? null : args[toIndex + 1] ?? null;
  const current = currentVersion(paths);
  const target = rollbackTarget(paths, current, explicit);
  if (target === null) {
    out(explicit ? `Version ${explicit} is not installed (see ${paths.versions}).` : "There is no previous version to go back to (an older one that is not blocked); name one with --to <version>.");
    return 1;
  }
  flipCurrent(paths, target);
  relinkBunFor(paths, target, null);
  const stamp = new Date(now).toISOString();
  if (current !== null) block(paths, current, { lastRollback: { from: current, to: target, at: stamp } });
  // A version named with --to is the user's choice: it is not blocked any more.
  if (explicit && unblock(paths, target)) log(paths, `rollback: ${target} is no longer blocked (chosen with --to)`);
  writeJson(paths.activation, { from: current, to: target, startedAt: stamp, attempts: 0, rollback: true, confirmedAt: stamp });
  const install = readJson(paths.installJson);
  if (install !== null && install.schema === 2) writeJson(paths.installJson, { ...install, version: target, previousVersion: current, updatedAt: stamp });
  log(paths, `rollback: ${current ?? "(none)"} -> ${target}`);
  out(`Rolled back from ${current ?? "(none)"} to ${target}.${current === null ? "" : ` ${current} will not be installed automatically again (\`meet-assistant update --allow-blocked\` takes it).`}`);
  restartService(paths, out);
  return 0;
}

/** Pins the environment the release runs in: the data root, the config directory recorded at install. */
export function pinEnvironment(paths, command, env = process.env) {
  env.MEET_ASSISTANT_HOME = paths.root;
  const install = readJson(paths.installJson);
  if (install !== null && install.schema === 2 && typeof install.configDir === "string" && isAbsolute(install.configDir)) {
    env.MEET_ASSISTANT_CONFIG_DIR = install.configDir;
  }
  if (command === "daemon") delete env.MEET_ASSISTANT_CONFIG;
}

/**
 * The data root: the directory this file is in. Bun reports it with symlinks resolved; when install.json names the
 * same directory through a symlink (a home-manager ~/.local/share), that spelling is kept, like every recorded path.
 */
export function dataRootOf(url) {
  const here = dirname(fileURLToPath(url));
  const install = readJson(join(here, "install.json"));
  if (install !== null && typeof install.dataRoot === "string" && isAbsolute(install.dataRoot)) {
    try {
      if (realpathSync(install.dataRoot) === realpathSync(here)) return install.dataRoot;
    } catch {
      // a stale dataRoot: the file's own location wins
    }
  }
  return here;
}

async function run() {
  const paths = layout(dataRootOf(import.meta.url));
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command === "rollback") process.exit(rollback(paths, argv.slice(1)));
  if (command === "daemon") {
    try {
      checkActivation(paths);
    } catch (error) {
      log(paths, `activation check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  pinEnvironment(paths, command);
  const bundle = join(paths.current, BUNDLE);
  if (!existsSync(bundle)) {
    const message = `Meet Assistant is not installed completely: ${bundle} is missing. Run ./install.sh from your clone again.`;
    if (command === "daemon") log(paths, message);
    console.error(message);
    process.exit(1);
  }
  try {
    process.env.MEET_ASSISTANT_ENTRY = realpathSync(bundle);
  } catch {
    // the import below reports it
  }
  let entry;
  try {
    entry = await import(pathToFileURL(bundle).href);
  } catch (error) {
    const message = `cannot load ${bundle}: ${error instanceof Error ? error.message : String(error)}`;
    log(paths, message);
    console.error(message);
    process.exit(1);
  }
  const result = await entry.main(argv);
  if (result && typeof result === "object" && "exitCode" in result) process.exit(result.exitCode);
}

if (import.meta.main) {
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
