// `meet-assistant uninstall [--purge] [--yes]` (docs/design-v2.md §4). In this order:
//
//   1. the Chrome step first: a loaded extension keeps capturing calls into a port nobody listens on, so the user
//      removes it in chrome://extensions (Enter to continue; --yes skips the wait)
//   2. the service stopped and its unit removed: every unit file of ours that exists, whatever install.json recorded
//      (a later `install --no-service` may have recorded "none" over a loaded one)
//   3. the MCP entries that run our shim (asked; --yes removes them)
//   4. the program: the shim, versions/, current, runtime/, boot.js, repo.git, install.json, state/, locks/
//   5. the extension directory, only when it carries our marker file (a directory we did not write is never deleted)
//   6. kept unless --purge --yes: the settings and the secret, the database, the recordings, backups and logs
//      (--purge warns about recorded audio that has no transcript yet)
//
// Steps 2-5 hold the install lock: while an install or a repair holds it, uninstall refuses instead of racing
// it. The lock directory itself (locks/), and with --purge the data root that holds it, go after it is released.

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { CALL_ID } from "../../extension/src/shared";
import type { Output } from "../cli/output";
import { loadConfig } from "../config";
import type { Env, Paths } from "../paths";
import { resolvePaths } from "../paths";
import {
  defaultServiceKind, launchdPlistPath, launchdUnload, systemdUnitPath, systemdUnload, type ServiceKind,
} from "../platform/service";
import { whichOn } from "../platform/shell-env";
import { EXTENSION_MARKER } from "./extension-fill";
import { errorText } from "./fsutil";
import { LockBusyError, withLock } from "./locks";
import { describeMcp, unregisterMcp, type McpClient } from "./mcp";
import { installRecordOrNull } from "./record";
import type { LifecycleSeams } from "./seams";

export interface UninstallOptions {
  purge: boolean;
  yes: boolean;
}

export interface UninstallDeps {
  io: Output;
  env: Env;
  home: string;
  seams: LifecycleSeams;
}

/** Call directories whose audio was never turned into a transcript (a purge would lose those calls). */
export function audioWithoutTranscript(recordingsDir: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(recordingsDir);
  } catch {
    return [];
  }
  return names.filter((name) => {
    if (!CALL_ID.test(name)) return false;
    const dir = join(recordingsDir, name);
    try {
      if (!statSync(dir).isDirectory()) return false;
      const files = readdirSync(dir);
      return files.some((file) => /\.(pcm|flac)$/.test(file)) && !files.includes("transcript.json");
    } catch {
      return false;
    }
  }).sort();
}

function ownShim(path: string, paths: Paths): boolean {
  try {
    return readFileSync(path, "utf8").includes(paths.bootJs);
  } catch {
    return false;
  }
}

export async function runUninstall(opts: UninstallOptions, deps: UninstallDeps): Promise<number> {
  const { io, env, home, seams } = deps;
  const paths = resolvePaths(env, home);
  const record = installRecordOrNull(paths.installJson);
  const cfg = loadConfig({ env, home });
  const extensionDir = record?.extensionDir ?? cfg.extensionDir ?? paths.defaultExtensionDir;
  // The recorded service, the platform's own when nothing is recorded, and any unit file of ours that exists.
  const kinds = new Set<ServiceKind>([record?.serviceKind ?? defaultServiceKind(seams.platform)]);
  if (existsSync(launchdPlistPath(home))) kinds.add("launchd");
  if (existsSync(systemdUnitPath(home))) kinds.add("systemd");
  kinds.delete("none");
  const ask = seams.interactive && !opts.yes;

  if (opts.purge && !opts.yes) {
    io.err("--purge deletes your calls for good: the database, the recordings, the settings and keys:");
    for (const path of [paths.dataRoot, paths.configDir]) io.err(`  ${path}`);
    const orphans = audioWithoutTranscript(paths.recordingsDir);
    if (orphans.length > 0) io.err(`  including ${orphans.length} recorded call(s) without a transcript yet: ${orphans.slice(0, 5).join(", ")}${orphans.length > 5 ? ", …" : ""}`);
    io.err("Run `meet-assistant uninstall --purge --yes` to do that.");
    return 1;
  }

  // 1. Chrome first.
  io.out("First remove the extension from Chrome: open chrome://extensions, find Meet Assistant, click Remove.");
  io.out("(Otherwise it keeps capturing your calls with nobody receiving them.)");
  if (ask) await seams.prompt("Press Enter when it is removed", { default: "" });

  const removed: string[] = [];
  const kept: string[] = [];
  const problems: string[] = [];
  const remove = (path: string) => {
    if (!existsSync(path)) return;
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch (error) {
      problems.push(`${path}: ${errorText(error)}`);
    }
  };

  const locked = async (): Promise<void> => {
    // 2. The service.
    const service = { run: seams.run, uid: seams.uid, sleep: seams.sleep };
    for (const kind of kinds) {
      try {
        if (kind === "launchd") {
          await launchdUnload(service);
          remove(launchdPlistPath(home));
        } else if (kind === "systemd") {
          await systemdUnload(service);
          remove(systemdUnitPath(home));
          await seams.run(["systemctl", "--user", "daemon-reload"], { timeoutMs: 30_000 });
        }
      } catch (error) {
        problems.push(`service (${kind}): ${errorText(error)}`);
      }
    }

    // 3. MCP entries that run our shim.
    const aiEnv: Env = { ...env, ...cfg.aiEnv };
    const clients: McpClient[] = [];
    const claude = cfg.claudePath.startsWith("/") ? cfg.claudePath : whichOn(cfg.claudePath, aiEnv.PATH);
    const codex = cfg.codexPath.startsWith("/") ? cfg.codexPath : whichOn(cfg.codexPath, aiEnv.PATH);
    if (claude !== null && existsSync(claude)) clients.push({ name: "claude", path: claude });
    if (codex !== null && existsSync(codex)) clients.push({ name: "codex", path: codex });
    if (clients.length > 0) {
      let yes = opts.yes;
      if (ask) yes = /^y(es)?$/i.test((await seams.prompt("Remove the meet-assistant MCP server from Claude Code / Codex? (y/N)", { default: "n" })).trim());
      if (yes) for (const client of clients) io.out(describeMcp(client, await unregisterMcp(seams.run, aiEnv, client, paths.shimPath)));
      else kept.push("the MCP entries (claude mcp remove meet-assistant / codex mcp remove meet-assistant)");
    }

    // 4. The program.
    if (ownShim(paths.shimPath, paths)) remove(paths.shimPath);
    for (const path of [paths.currentLink, paths.versionsDir, paths.runtimeDir, paths.bootJs, paths.repoGit, paths.stateDir, paths.installJson]) remove(path);

    // 5. The extension directory, only when it is ours.
    if (existsSync(join(extensionDir, EXTENSION_MARKER))) remove(extensionDir);
    else if (existsSync(extensionDir)) kept.push(`${extensionDir} (no ${EXTENSION_MARKER} marker: not deleted)`);
  };
  try {
    if (existsSync(paths.dataRoot)) await withLock(paths.locksDir, "install", "uninstall", locked);
    else await locked();
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    io.err(`error: ${error.message}: wait for the install or update to finish, then run uninstall again`);
    return 1;
  }
  remove(paths.locksDir);

  // 6. The data.
  if (opts.purge) {
    const orphans = audioWithoutTranscript(paths.recordingsDir);
    if (orphans.length > 0) io.out(`Deleting ${orphans.length} recorded call(s) that had no transcript yet.`);
    remove(paths.dataRoot);
    remove(paths.configDir);
    if (cfg.dbPath !== ":memory:" && !cfg.dbPath.startsWith(paths.dataRoot)) {
      for (const suffix of ["", "-wal", "-shm"]) remove(`${cfg.dbPath}${suffix}`);
    }
  } else {
    kept.push(`your calls and settings: ${paths.dataRoot} (database, recordings, logs, backups) and ${paths.configDir} (settings, keys, secret)`);
  }

  for (const path of removed) io.out(`removed  ${path}`);
  for (const item of kept) io.out(`kept     ${item}`);
  for (const problem of problems) io.err(`problem  ${problem}`);
  io.out(problems.length === 0 ? "Meet Assistant is uninstalled." : "Uninstalled, with the problems above.");
  if (!opts.purge) io.out("To install again: ./install.sh from a clone (your calls and settings are picked up).");
  return problems.length === 0 ? 0 : 1;
}
