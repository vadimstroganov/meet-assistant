// The CLI's seam: every effect a command has (config, database, LLM, embeddings, filesystem, output) comes through
// CliDeps, so each command is tested with fakes and never touches the network, the user's config or data.

import type { Database } from "bun:sqlite";
import {
  accessSync, constants, readFileSync, realpathSync, statSync, type Stats,
} from "node:fs";
import { loadConfig, summaryPromptFile, type Config } from "../config";
import { renderPromptTemplate } from "../core/prompt";
import { migrate, openDb, openDbReadonly } from "../db";
import { importDb, readCounts, type ImportOpts, type ImportReport } from "../db/import";
import type { DoctorDeps } from "../doctor";
import { makeEmbedder, type Embedder } from "../embed";
import { parseManifest, resolveMode, type Manifest } from "../install/manifest";
import type { VersionDeps } from "../install/version";
import { exitOnInterrupt } from "../llm/process";
import { defaultProviderDeps, makeProvider, ResolvingSummarizer } from "../llm/select";
import { appRoot, resolvePaths, type Env } from "../paths";
import { acquireAiLock, type AiLockResult } from "../summarize/ai-lock";
import type { Summarizer } from "../summarize/schema";
import { VERSION } from "../version";
import { CliError } from "./args";
import { consoleOutput, type Output } from "./output";

export type { Env };

export interface CliDeps {
  io: Output;
  env: Env;
  home: string;
  now: () => Date;
  /**
   * The effective configuration, `error` included (doctor reports a broken file; every other command stops on it
   * through commandConfig). `configPath` is the global `--config` flag, when given.
   */
  loadConfig: (opts?: { configPath?: string }) => Config;
  openDb: (path: string) => Database;
  openDbReadonly: (path: string) => Database;
  migrate: (db: Database) => void;
  importDb: (opts: ImportOpts) => ImportReport;
  makeDoctorDeps: () => DoctorDeps;
  makeSummarizer: (cfg: Config) => Summarizer;
  makeEmbedder: (cfg: Config) => Embedder | null;
  /** The summary prompt with the configured output language filled in. */
  readPrompt: (cfg: Config) => string;
  /** What `version` reports about the installation and the database. */
  versionSources: (cfg: Config) => VersionDeps;
  /**
   * The `ai` lock shared with the daemon's AI worker (summarize and index run one at a time across processes). Absent:
   * no locking (tests).
   */
  aiLock?: () => AiLockResult;
  /**
   * While summarize/index run: Ctrl-C (SIGINT), SIGTERM or SIGHUP kill the AI children (detached, so the terminal's
   * signal never reaches them), run `cleanup` (release the lock) and exit 130/143/129. Returns the uninstaller.
   * Absent: no handlers (tests).
   */
  guardInterrupt?: (cleanup: () => void) => () => void;
}

/**
 * The summarizer for `llm_provider`: claude, codex or an OpenAI-compatible API; `auto` resolves on first use (Claude
 * Code when it is logged in, else Codex); `none` turns AI notes off. CLI children run in `<data>/state/llm-work`.
 */
export function makeSummarizer(cfg: Config, env: Env = process.env as Env, home: string = env.HOME ?? "/"): Summarizer {
  if (cfg.llmProvider === "none") throw new CliError("AI notes are off (llm_provider is none)");
  const providerDeps = defaultProviderDeps(resolvePaths(env, home).llmWorkDir, { baseEnv: env });
  if (cfg.llmProvider === "auto") return new ResolvingSummarizer(cfg, providerDeps);
  const made = makeProvider(cfg, cfg.llmProvider, providerDeps);
  if ("error" in made) throw new CliError(made.error);
  return made;
}

/** The configuration a command runs on: a config file that cannot be read or parsed stops it. */
export function commandConfig(deps: CliDeps): Config {
  const cfg = deps.loadConfig();
  if (cfg.error !== null) throw new CliError(`${cfg.error} Fix the file, or see \`meet-assistant doctor\`.`);
  return cfg;
}

export function makeConfiguredEmbedder(cfg: Config): Embedder | null {
  return makeEmbedder({
    embedProvider: cfg.embedProvider,
    embedBaseUrl: cfg.embedBaseUrl,
    embedModel: cfg.embedModel,
    embedDim: cfg.embedDim,
    voyageApiKey: cfg.voyageApiKey,
    embedApiKey: cfg.embedApiKey,
  });
}

function errorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : null;
}

function makeDoctorDeps(env: Env, home: string): DoctorDeps {
  return {
    platform: process.platform,
    bunVersion: Bun.version,
    home,
    realpath: (path) => realpathSync(path),
    env,
    projectRoot: appRoot(),
    which: (bin) => Bun.which(bin),
    readTextFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch (error) {
        if (errorCode(error) === "ENOENT") return null;
        throw error;
      }
    },
    statFile: (path) => {
      let stat: Stats;
      try {
        stat = statSync(path);
      } catch (error) {
        return errorCode(error) === "ENOENT" ? "missing" : "unreadable";
      }
      if (!stat.isFile()) return "not-executable";
      try {
        accessSync(path, constants.X_OK);
        return "executable";
      } catch (error) {
        return errorCode(error) === "ENOENT" ? "missing" : "not-executable";
      }
    },
    inspectDirectory: (path) => {
      let stat: Stats;
      try {
        stat = statSync(path);
      } catch (error) {
        return errorCode(error) === "ENOENT" ? "missing" : "unreadable";
      }
      if (!stat.isDirectory()) return "not-directory";
      try {
        accessSync(path, constants.R_OK);
        return "readable";
      } catch {
        return "unreadable";
      }
    },
    directoryMtimeMs: (path) => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return null;
      }
    },
    now: () => new Date(),
  };
}

async function runGit(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(["git", ...args], { cwd: appRoot(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    return { code: 127, stdout: "", stderr: `git: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function versionSources(cfg: Config, env: Env, home: string): VersionDeps {
  let manifest: Manifest | null = null;
  let manifestError: string | null = null;
  const path = resolvePaths(env, home).installJson;
  try {
    manifest = parseManifest(readFileSync(path, "utf8"));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") manifestError = `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`;
  }
  let schemaVersion = 0;
  try {
    const db = openDbReadonly(cfg.dbPath);
    try {
      schemaVersion = readCounts(db).userVersion;
    } finally {
      db.close();
    }
  } catch {
    // no database yet (or unreadable): doctor says why
  }
  return {
    mode: resolveMode(manifest, appRoot(), realpathSync),
    git: runGit,
    projectRoot: appRoot(),
    bunVersion: Bun.version,
    packageVersion: VERSION,
    schemaVersion,
    configPath: cfg.configPath,
    manifestError,
  };
}

export function defaultDeps(): CliDeps {
  const env = process.env as Env;
  const home = env.HOME ?? "/";
  return {
    io: consoleOutput,
    env,
    home,
    now: () => new Date(),
    // Missing keys are never fatal at load: each command checks what it needs.
    loadConfig: (opts) => loadConfig({ env, home, ...(opts?.configPath ? { configPath: opts.configPath } : {}) }),
    openDb,
    openDbReadonly,
    migrate,
    importDb,
    makeDoctorDeps: () => makeDoctorDeps(env, home),
    makeSummarizer: (cfg) => makeSummarizer(cfg, env, home),
    makeEmbedder: makeConfiguredEmbedder,
    readPrompt: (cfg) => renderPromptTemplate(readFileSync(summaryPromptFile(cfg), "utf8"), cfg.outputLanguage),
    versionSources: (cfg) => versionSources(cfg, env, home),
    aiLock: () => acquireAiLock(resolvePaths(env, home).locksDir),
    guardInterrupt: (cleanup) => exitOnInterrupt(cleanup),
  };
}

/** Opens the configured database read-write and brings its schema up to date (every command that reads calls). */
export function openStore(deps: CliDeps, cfg: Config): Database {
  const db = deps.openDb(cfg.dbPath);
  deps.migrate(db);
  return db;
}
