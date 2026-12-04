// Every location Meet Assistant uses on a machine, derived from the environment and the home directory by one pure
// function. Nothing here reads the process's cwd or the checkout the code runs from: a daemon, a CLI run from any
// directory and a test with a tmp home all agree on the same layout (docs/design-v2.md §2).
//
//   MEET_ASSISTANT_HOME        data root (absolute); else $XDG_DATA_HOME/meet-assistant, else ~/.local/share/meet-assistant
//   MEET_ASSISTANT_CONFIG_DIR  config dir (absolute); else $XDG_CONFIG_HOME/meet-assistant, else ~/.config/meet-assistant
//   MEET_ASSISTANT_CONFIG      the config file itself (absolute); else <config dir>/config.json
//
// A relative XDG_* value is ignored, as the XDG spec says. A relative MEET_ASSISTANT_* value is an error rather than
// something silently resolved against whatever directory the process happens to start in.

import { existsSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

export const APP_DIR_NAME = "meet-assistant";

export interface Paths {
  /** settings and keys (0700) */
  configDir: string;
  /** config.json (0600) */
  configFile: string;
  /** extension↔daemon secret (0600); created only by install/repair */
  secretFile: string;
  /** everything else (0700) */
  dataRoot: string;
  /** the default `db_path` */
  dbPath: string;
  /** one directory per recorded page: `<page>[~n]/` */
  recordingsDir: string;
  /** activation.json, update.json, llm-status.json, stt-status.json, extension.json, llm-work/ */
  stateDir: string;
  /** daemon.log (rotating) and service.out */
  logsDir: string;
  /** mkdir locks */
  locksDir: string;
  /** VACUUM INTO snapshots taken before schema migrations */
  backupsDir: string;
  /** extracted release `dist/` directories, one per version */
  versionsDir: string;
  /** symlink to the active `versions/<version>` */
  currentLink: string;
  /** private Bun installs */
  runtimeDir: string;
  /** symlink to the pinned Bun binary */
  runtimeBun: string;
  /** bare mirror of the release repository */
  repoGit: string;
  /** stable launcher written by install/repair */
  bootJs: string;
  /** pinned install facts (paths, version, port, extension dir, service kind) */
  installJson: string;
  /** where the extension is built when `extension_dir` is not configured */
  defaultExtensionDir: string;
  /** the `meet-assistant` command on PATH */
  shimPath: string;
  /** cwd of AI CLI child processes */
  llmWorkDir: string;
}

export type Env = Record<string, string | undefined>;

function absoluteOverride(env: Env, name: string): string | null {
  const value = env[name]?.trim();
  if (!value) return null;
  if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
  return normalize(value);
}

function xdgBase(env: Env, name: string, home: string, fallback: string[]): string {
  const value = env[name]?.trim();
  return value && isAbsolute(value) ? normalize(value) : join(home, ...fallback);
}

function checkedHome(home: string): string {
  const trimmed = home.trim();
  if (!isAbsolute(trimmed)) throw new Error("HOME must be an absolute path");
  return normalize(trimmed);
}

/** The config directory alone: what the config loader needs before anything else is known. */
export function resolveConfigDir(env: Env, home: string): string {
  return absoluteOverride(env, "MEET_ASSISTANT_CONFIG_DIR")
    ?? join(xdgBase(env, "XDG_CONFIG_HOME", checkedHome(home), [".config"]), APP_DIR_NAME);
}

/** The config file: MEET_ASSISTANT_CONFIG, else `<config dir>/config.json`. */
export function resolveConfigFile(env: Env, home: string): string {
  return absoluteOverride(env, "MEET_ASSISTANT_CONFIG") ?? join(resolveConfigDir(env, home), "config.json");
}

/** The data root alone. */
export function resolveDataRoot(env: Env, home: string): string {
  return absoluteOverride(env, "MEET_ASSISTANT_HOME")
    ?? join(xdgBase(env, "XDG_DATA_HOME", checkedHome(home), [".local", "share"]), APP_DIR_NAME);
}

export function resolvePaths(env: Env, home: string): Paths {
  const configDir = resolveConfigDir(env, home);
  const dataRoot = resolveDataRoot(env, home);
  const stateDir = join(dataRoot, "state");
  const runtimeDir = join(dataRoot, "runtime");
  return {
    configDir,
    configFile: resolveConfigFile(env, home),
    secretFile: join(configDir, "secret"),
    dataRoot,
    dbPath: join(dataRoot, "calls.db"),
    recordingsDir: join(dataRoot, "recordings"),
    stateDir,
    logsDir: join(dataRoot, "logs"),
    locksDir: join(dataRoot, "locks"),
    backupsDir: join(dataRoot, "backups"),
    versionsDir: join(dataRoot, "versions"),
    currentLink: join(dataRoot, "current"),
    runtimeDir,
    runtimeBun: join(runtimeDir, "bun"),
    repoGit: join(dataRoot, "repo.git"),
    bootJs: join(dataRoot, "boot.js"),
    installJson: join(dataRoot, "install.json"),
    defaultExtensionDir: join(dataRoot, "extension"),
    shimPath: join(checkedHome(home), ".local", "bin", APP_DIR_NAME),
    llmWorkDir: join(stateDir, "llm-work"),
  };
}

/**
 * The directory the running code ships its assets from (`prompts/`, the extension sources): the repository root in a
 * checkout (this file is `src/paths.ts`), the bundle's own directory in a release (`versions/<v>/meet-assistant.js`
 * next to `versions/<v>/prompts/`). This is the only place that looks at where the code lives, and it is never used
 * for user data.
 */
export function appRoot(moduleDir: string = import.meta.dir): string {
  for (const candidate of [moduleDir, join(moduleDir, "..")]) {
    if (existsSync(join(candidate, "prompts", "summary.md"))) return normalize(candidate);
  }
  return normalize(join(moduleDir, ".."));
}

/** A prompt shipped with the code, e.g. `bundledPrompt("summary.md")`. */
export function bundledPrompt(name: string): string {
  return join(appRoot(), "prompts", name);
}
