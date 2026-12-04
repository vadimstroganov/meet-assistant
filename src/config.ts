// Configuration: one flat JSON object of snake_case keys (docs/design-v2.md §5). Each key resolves in this order:
// environment variable, config file, built-in default. Loading never fails on a missing or unknown key: unknown and
// retired keys, and values of the wrong type, become `warnings` (the default is used instead), and every feature
// checks for itself what it needs (no DeepInfra key: the recorder waits and status says so). An unreadable file or
// invalid JSON is `error`: values then come from the environment and the defaults, and a CLI command refuses to run
// on it. The daemon keeps recording and reports it, on the last configuration that loaded (createConfigReader).
//
// Where the file is: MEET_ASSISTANT_CONFIG, else <config dir>/config.json (src/paths.ts). Nothing depends on the
// process's cwd or on the checkout the code runs from; a relative path value in the file is relative to the file.
//
// Environment variables are MEET_ASSISTANT_ and the upper-case key name (MEET_ASSISTANT_DEEPINFRA_API_KEY for
// deepinfra_api_key), for every key. The plain names (EMBED_DIM, LLM_PROVIDER, DEEPINFRA_API_KEY, PORT, LANGUAGE) are
// never read: other software sets them (RAG and LiteLLM shells, gettext), and the CLI and the MCP server inherit
// whatever shell they are started from. An EMBED_DIM meant for another tool once re-indexed the whole corpus.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { LANGUAGES } from "../extension/src/shared";
import { bundledPrompt, resolveConfigFile, resolvePaths, type Env } from "./paths";

/** The languages a call can be in and notes can be written in: the extension's list (ru, en). */
export const LANGUAGE_CODES: readonly string[] = LANGUAGES.map((language) => language.code);

export type LlmProvider = "auto" | "claude" | "codex" | "openai" | "none";
export type EmbedProvider = "voyage" | "openai" | "none";
export type SttProviderName = "deepinfra" | "openai";

export interface ConfigValues {
  dbPath: string;
  outputLanguage: string;
  /** null: the prompt shipped with the code (`bundledPrompt("summary.md")`). */
  summaryPromptPath: string | null;
  llmProvider: LlmProvider;
  claudePath: string;
  claudeModel: string;
  claudeEffort: string;
  claudeConfigDir: string | null;
  codexPath: string;
  /** null: the Codex CLI's own default model. */
  codexModel: string | null;
  codexEffort: string;
  codexHome: string | null;
  /** Environment for AI CLI child processes, captured from the user's login shell at install. */
  aiEnv: Record<string, string>;
  allowPaidModels: boolean;
  aiMaxSummariesPerHour: number;
  llmBaseUrl: string;
  llmApiKey: string | null;
  llmModel: string | null;
  /** null: adaptive (the AI workstream derives it from the transcript length). */
  llmTimeoutMs: number | null;
  embedProvider: EmbedProvider;
  embedBaseUrl: string;
  embedModel: string;
  embedDim: number;
  embedMaxBatch: number;
  voyageApiKey: string | null;
  embedApiKey: string | null;
  sttProvider: SttProviderName;
  sttModel: string;
  /** null: the provider's own endpoint. */
  sttBaseUrl: string | null;
  deepinfraApiKey: string | null;
  sttApiKey: string | null;
  /** The default language calls are spoken in (the popup can choose another per meeting). */
  language: string;
  /** The user's display name, for calls whose join did not carry one. */
  selfName: string | null;
  port: number;
  /** null: `<data root>/extension`. */
  extensionDir: string | null;
  extensionKey: boolean;
  autoUpdate: boolean;
  autoUpdateDelayHours: number;
  updateToken: string | null;
  audioRetentionDays: number;
  mergeGapMinutes: number;
}

export type ConfigSource = "explicit" | "file" | "none";

export interface Config extends ConfigValues {
  /** The file consulted (whether or not it exists): where `config set` writes. */
  configPath: string;
  /** explicit: MEET_ASSISTANT_CONFIG or --config; file: the default location, present; none: no file. */
  configSource: ConfigSource;
  /** Unknown and retired keys, values of the wrong type (each replaced by its default). Never fatal. */
  warnings: string[];
  /** The file exists but could not be read or parsed; the values are env + defaults. */
  error: string | null;
}

/** When a changed key takes effect: at once, after a daemon restart, or once the extension is rebuilt. */
export type KeyApplies = "live" | "restart" | "extension";

type KeyType = "string" | "path" | "command" | "number" | "integer" | "boolean" | "enum" | "language" | "env-map";

export interface ConfigKey {
  key: string;
  field: keyof ConfigValues;
  env: string;
  type: KeyType;
  values?: readonly string[];
  min?: number;
  max?: number;
  secret?: boolean;
  /** May be empty/null (then the default applies). */
  nullable?: boolean;
  applies: KeyApplies;
}

/** The environment variable that overrides a key: MEET_ASSISTANT_<KEY>, for every key. */
export const envNameOf = (key: string): string => `MEET_ASSISTANT_${key.toUpperCase()}`;

const k = (key: string, field: keyof ConfigValues, type: KeyType, applies: KeyApplies, extra: Partial<Omit<ConfigKey, "env">> = {}): ConfigKey =>
  ({ key, field, env: envNameOf(key), type, applies, ...extra });

/** Every key the product reads, in documentation order. */
export const CONFIG_KEYS: readonly ConfigKey[] = [
  // recorder and speech-to-text
  k("language", "language", "language", "live"),
  k("self_name", "selfName", "string", "live"),
  k("stt_provider", "sttProvider", "enum", "live", { values: ["deepinfra", "openai"] }),
  k("stt_model", "sttModel", "string", "live"),
  k("stt_base_url", "sttBaseUrl", "string", "live"),
  k("deepinfra_api_key", "deepinfraApiKey", "string", "live", { secret: true }),
  k("stt_api_key", "sttApiKey", "string", "live", { secret: true }),
  k("audio_retention_days", "audioRetentionDays", "number", "live", { min: 0 }),
  k("merge_gap_minutes", "mergeGapMinutes", "integer", "live", { min: 0 }),
  // the service and the extension
  k("port", "port", "integer", "extension", { min: 1, max: 65535 }),
  k("extension_dir", "extensionDir", "path", "extension"),
  k("extension_key", "extensionKey", "boolean", "extension"),
  k("db_path", "dbPath", "path", "restart"),
  // AI notes
  k("output_language", "outputLanguage", "language", "live"),
  k("summary_prompt_path", "summaryPromptPath", "path", "live"),
  k("llm_provider", "llmProvider", "enum", "live", { values: ["auto", "claude", "codex", "openai", "none"] }),
  k("claude_path", "claudePath", "command", "live"),
  k("claude_model", "claudeModel", "string", "live"),
  k("claude_effort", "claudeEffort", "string", "live"),
  k("claude_config_dir", "claudeConfigDir", "path", "live"),
  k("codex_path", "codexPath", "command", "live"),
  k("codex_model", "codexModel", "string", "live"),
  k("codex_effort", "codexEffort", "string", "live"),
  k("codex_home", "codexHome", "path", "live"),
  k("ai_env", "aiEnv", "env-map", "live"),
  k("allow_paid_models", "allowPaidModels", "boolean", "live"),
  k("ai_max_summaries_per_hour", "aiMaxSummariesPerHour", "integer", "live", { min: 0 }),
  k("llm_base_url", "llmBaseUrl", "string", "live"),
  k("llm_api_key", "llmApiKey", "string", "live", { secret: true }),
  k("llm_model", "llmModel", "string", "live"),
  k("llm_timeout_ms", "llmTimeoutMs", "number", "live", { min: 1 }),
  // search
  k("embed_provider", "embedProvider", "enum", "live", { values: ["voyage", "openai", "none"] }),
  k("embed_base_url", "embedBaseUrl", "string", "live"),
  k("embed_model", "embedModel", "string", "live"),
  k("embed_dim", "embedDim", "integer", "live", { min: 1 }),
  k("embed_max_batch", "embedMaxBatch", "integer", "live", { min: 1 }),
  k("voyage_api_key", "voyageApiKey", "string", "live", { secret: true }),
  k("embed_api_key", "embedApiKey", "string", "live", { secret: true }),
  // updates
  k("auto_update", "autoUpdate", "boolean", "live"),
  k("auto_update_delay_hours", "autoUpdateDelayHours", "number", "live", { min: 0 }),
  k("update_token", "updateToken", "string", "live", { secret: true }),
];

// The prefix matters most for claude_config_dir and codex_home: CLAUDE_CONFIG_DIR and CODEX_HOME belong to the CLIs
// themselves, and a command run from inside a Claude or Codex session must not silently repoint the summarizer.

const KEY_BY_NAME = new Map(CONFIG_KEYS.map((spec) => [spec.key, spec]));

/** Keys of the products this one replaced: reported as retired rather than as typos. */
export const RETIRED_KEYS: readonly string[] = [
  "transcript_provider", "files_dir", "fireflies_api_key",
  "webhook_url", "webhook_token", "webhook_auth_header", "webhook_health_url", "webhook_timeout_ms",
  "promise_extract_model", "promise_extract_effort", "promise_extract_prompt_path", "promise_exclude_titles",
  "promise_user_name", "promise_user_aliases", "promise_user_decoys",
];

export const DEFAULT_PORT = 27190;
export const VOYAGE_EMBED_URL = "https://api.voyageai.com/v1/embeddings";
export const OPENAI_EMBED_URL = "https://api.openai.com/v1/embeddings";
export const OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions";

/** The defaults that do not depend on the machine (db_path does: `<data root>/calls.db`). */
export const DEFAULTS = {
  outputLanguage: "ru",
  summaryPromptPath: null,
  llmProvider: "auto",
  claudePath: "claude",
  claudeModel: "sonnet",
  claudeEffort: "medium",
  claudeConfigDir: null,
  codexPath: "codex",
  codexModel: null,
  codexEffort: "medium",
  codexHome: null,
  aiEnv: {},
  allowPaidModels: false,
  aiMaxSummariesPerHour: 6,
  llmBaseUrl: OPENAI_CHAT_URL,
  llmApiKey: null,
  llmModel: null,
  llmTimeoutMs: null,
  embedProvider: "voyage",
  embedModel: "voyage-4",
  embedDim: 1024,
  embedMaxBatch: 128,
  voyageApiKey: null,
  embedApiKey: null,
  sttProvider: "deepinfra",
  sttModel: "openai/whisper-large-v3",
  sttBaseUrl: null,
  deepinfraApiKey: null,
  sttApiKey: null,
  language: "ru",
  selfName: null,
  port: DEFAULT_PORT,
  extensionDir: null,
  extensionKey: true,
  autoUpdate: true,
  autoUpdateDelayHours: 12,
  updateToken: null,
  audioRetentionDays: 3,
  mergeGapMinutes: 20,
} as const satisfies Omit<ConfigValues, "dbPath" | "embedBaseUrl">;

export class ConfigError extends Error {}

export interface LoadOpts {
  env?: Env;
  home?: string;
  /** An explicit config file (absolute), e.g. from `--config`; wins over MEET_ASSISTANT_CONFIG. */
  configPath?: string;
  /** Reads a file, or returns null when it does not exist. Throws for any other failure. Injectable for tests. */
  readFile?: (path: string) => string | null;
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ENOENT") return null;
    throw error;
  }
}

const describe = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : String(JSON.stringify(value)));

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

/**
 * One key's value as the config holds it, or an error text. `raw` comes from the file (typed JSON) or from the
 * environment (always a string, `fromEnv`). Path values resolve against `baseDir` (the config file's directory).
 */
function coerce(spec: ConfigKey, raw: unknown, fromEnv: boolean, ctx: { home: string; baseDir: string }): { value: unknown } | { problem: string } {
  const bad = (expected: string) => ({ problem: `${spec.key} must be ${expected}, got ${describe(raw)}` });
  switch (spec.type) {
    case "string": {
      if (typeof raw !== "string") return bad("a string");
      const text = raw.trim();
      return { value: text === "" ? null : text };
    }
    case "path":
    case "command": {
      if (typeof raw !== "string") return bad("a path");
      const text = expandHome(raw.trim(), ctx.home);
      if (text === "") return { value: null };
      if (spec.field === "dbPath" && text === ":memory:") return { value: text };
      // A command name without a slash is looked up on PATH; anything else is a path.
      if (spec.type === "command" && !text.includes("/")) return { value: text };
      return { value: isAbsolute(text) ? normalize(text) : resolve(ctx.baseDir, text) };
    }
    case "number":
    case "integer": {
      const n = fromEnv ? (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN) : raw;
      if (typeof n !== "number" || !Number.isFinite(n)) return bad(spec.type === "integer" ? "an integer" : "a number");
      if (spec.type === "integer" && !Number.isInteger(n)) return bad("an integer");
      if (spec.min !== undefined && n < spec.min) return bad(`at least ${spec.min}`);
      if (spec.max !== undefined && n > spec.max) return bad(`at most ${spec.max}`);
      return { value: n };
    }
    case "boolean": {
      if (typeof raw === "boolean") return { value: raw };
      if (fromEnv && typeof raw === "string") {
        const text = raw.trim().toLowerCase();
        if (["1", "true", "yes", "on"].includes(text)) return { value: true };
        if (["0", "false", "no", "off"].includes(text)) return { value: false };
      }
      return bad("true or false");
    }
    case "enum": {
      const text = typeof raw === "string" ? raw.trim() : raw;
      if (typeof text !== "string" || !spec.values!.includes(text)) return bad(`one of ${spec.values!.join(", ")}`);
      return { value: text };
    }
    case "language": {
      // A language the product knows (the extension's list: Whisper, Meet's captions and the notes' checks handle
      // them); a region is dropped (ru-RU is ru). Anything else would be transcribed and summarized unchecked.
      if (typeof raw !== "string") return bad("a string");
      const text = raw.trim().toLowerCase();
      if (text === "") return { value: null };
      const code = text.split(/[-_]/u)[0] ?? "";
      if (!LANGUAGE_CODES.includes(code)) return bad(`one of ${LANGUAGE_CODES.join(", ")}`);
      return { value: code };
    }
    case "env-map": {
      let value: unknown = raw;
      if (fromEnv) {
        try {
          value = JSON.parse(String(raw));
        } catch {
          return bad("a JSON object of strings");
        }
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) return bad("an object of strings");
      const entries = Object.entries(value);
      if (!entries.every(([, v]) => typeof v === "string")) return bad("an object of strings");
      return { value: Object.fromEntries(entries) as Record<string, string> };
    }
  }
}

function envAndHome(opts: LoadOpts): { env: Env; home: string } {
  const env = opts.env ?? (process.env as Env);
  return { env, home: opts.home ?? env.HOME ?? process.env.HOME ?? "/" };
}

/** The config file `loadConfig(opts)` reads, and whether it was named explicitly. */
export function configFileFor(opts: LoadOpts = {}): { path: string; explicit: boolean } {
  const { env, home } = envAndHome(opts);
  const explicit = opts.configPath?.trim() || env.MEET_ASSISTANT_CONFIG?.trim() || null;
  if (explicit === null) return { path: resolveConfigFile(env, home), explicit: false };
  if (!isAbsolute(explicit)) throw new ConfigError(`MEET_ASSISTANT_CONFIG must be an absolute path, got "${explicit}"`);
  return { path: normalize(explicit), explicit: true };
}

/** Resolves the effective configuration. Never throws for the file's content; see the module comment. */
export function loadConfig(opts: LoadOpts = {}): Config {
  const { env, home } = envAndHome(opts);
  const readFile = opts.readFile ?? defaultReadFile;
  const { path: configPath, explicit } = configFileFor(opts);
  const paths = resolvePaths(env, home);
  const warnings: string[] = [];
  let error: string | null = null;

  let text: string | null = null;
  try {
    text = readFile(configPath);
  } catch (readError) {
    error = `cannot read ${configPath}: ${readError instanceof Error ? readError.message : String(readError)}`;
  }
  let file: Record<string, unknown> = {};
  if (text !== null) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      file = parsed as Record<string, unknown>;
    } catch {
      error = `Config file at ${configPath} is not valid JSON (an object of settings).`;
    }
  }
  if (explicit && text === null && error === null) warnings.push(`config file ${configPath} does not exist: using defaults`);
  for (const key of Object.keys(file)) {
    if (KEY_BY_NAME.has(key)) continue;
    warnings.push(RETIRED_KEYS.includes(key) ? `${key} is no longer used; remove it from ${configPath}` : `unknown key ${key} in ${configPath} is ignored`);
  }

  const ctx = { home, baseDir: dirname(configPath) };
  const values: Record<string, unknown> = {};
  for (const spec of CONFIG_KEYS) {
    const fromEnv = env[spec.env];
    let chosen: unknown = undefined;
    if (fromEnv !== undefined && fromEnv.trim() !== "") {
      const result = coerce(spec, fromEnv, true, ctx);
      if ("value" in result) chosen = result.value;
      else warnings.push(`${result.problem} (from ${spec.env}); using the default`);
    }
    if (chosen === undefined && spec.key in file && file[spec.key] !== null) {
      const result = coerce(spec, file[spec.key], false, ctx);
      if ("value" in result) chosen = result.value;
      else warnings.push(`${result.problem} (in ${configPath}); using the default`);
    }
    if (chosen !== undefined && chosen !== null) values[spec.field] = chosen;
  }

  const embedProvider = (values.embedProvider as EmbedProvider | undefined) ?? DEFAULTS.embedProvider;
  const config: Config = {
    ...DEFAULTS,
    aiEnv: {},
    dbPath: paths.dbPath,
    embedBaseUrl: embedProvider === "openai" ? OPENAI_EMBED_URL : VOYAGE_EMBED_URL,
    ...(values as Partial<ConfigValues>),
    configPath,
    configSource: explicit ? "explicit" : text !== null || error !== null ? "file" : "none",
    warnings,
    error,
  };
  return config;
}

/** The key the configured speech-to-text provider uses, or null when there is none. */
export function sttApiKey(cfg: Pick<ConfigValues, "sttProvider" | "deepinfraApiKey" | "sttApiKey">): string | null {
  return cfg.sttProvider === "deepinfra" ? cfg.deepinfraApiKey ?? cfg.sttApiKey : cfg.sttApiKey;
}

/**
 * The daemon's view of the configuration. Calling it gives the configuration to act on: the file as it is now, or,
 * while the file cannot be read or parsed, the last configuration that loaded without an error (a trailing comma left
 * by `config edit` must not turn llm_provider none into auto, shorten audio retention or move the port). Only when no
 * good configuration was ever seen is it the environment and the defaults (`error` set), and `good()` says so.
 */
export interface ConfigReader {
  (): Config;
  /** The file's problem right now (it cannot be read or is not a JSON object), or null. */
  error(): string | null;
  /** Whether a configuration without an error has been loaded: false means the values are env + defaults. */
  good(): boolean;
  /** Reads the file now, whatever its stat says (POST /v2/config/reload); keeps the last good configuration. */
  reload(): Config;
}

/**
 * A config reader for a long-lived process: re-reads the file only when it changed (inode, size, mtime), so the
 * daemon picks up a new key or name on the next request without a restart and without reading the file each time.
 */
export function createConfigReader(opts: LoadOpts & { stat?: (path: string) => string | null } = {}): ConfigReader {
  const stat = opts.stat ?? ((path: string) => {
    try {
      const s = statSync(path);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return null;
    }
  });
  const path = configFileFor(opts).path;
  let cached: { stamp: string | null; loaded: Config } | null = null;
  let lastGood: Config | null = null;
  const refresh = (force: boolean): Config => {
    const stamp = stat(path);
    if (force || cached === null || cached.stamp !== stamp) {
      const loaded = loadConfig(opts);
      if (loaded.error === null) lastGood = loaded;
      cached = { stamp, loaded };
    }
    return cached.loaded.error !== null && lastGood !== null ? lastGood : cached.loaded;
  };
  const reader = (() => refresh(false)) as ConfigReader;
  reader.error = () => {
    refresh(false);
    return cached?.loaded.error ?? null;
  };
  reader.good = () => {
    refresh(false);
    return lastGood !== null;
  };
  reader.reload = () => refresh(true);
  return reader;
}

// ---- writing ------------------------------------------------------------------------------------------------------

/** The error text for a value of `key` that a config file must not hold, or null when it is fine. */
export function validateConfigValue(key: string, value: unknown): string | null {
  const spec = KEY_BY_NAME.get(key);
  if (spec === undefined || value === null) return null;
  const result = coerce(spec, value, false, { home: "/", baseDir: "/" });
  return "problem" in result ? result.problem : null;
}

/** A value typed on the command line (`config set port 27191`) as the JSON the file stores. "null" unsets. */
export function parseConfigValue(key: string, text: string): unknown {
  const spec = KEY_BY_NAME.get(key);
  if (text.trim() === "null") return null;
  if (spec === undefined) return text;
  const result = coerce(spec, text, true, { home: "/", baseDir: "/" });
  if ("problem" in result) throw new ConfigError(result.problem);
  // Paths are stored as typed: resolution against the file's directory happens when the file is read.
  return spec.type === "path" || spec.type === "command" ? text.trim() : result.value;
}

let tempSequence = 0;

/**
 * Merges `patch` into the config file at `path` (a null value removes the key) and writes it atomically: a 0600 temp
 * file in the same directory, fsync, rename, then the directory fsync; the directory is created 0700. Known keys must
 * have valid values; unknown keys are written and returned as warnings. Refuses to overwrite a file that is not a JSON
 * object, so a hand-edited file with a typo is never lost.
 */
export function saveConfig(path: string, patch: Record<string, unknown>): { path: string; warnings: string[] } {
  if (!isAbsolute(path)) throw new ConfigError(`config path must be absolute, got "${path}"`);
  const problems = Object.entries(patch)
    .map(([key, value]) => validateConfigValue(key, value))
    .filter((problem): problem is string => problem !== null);
  if (problems.length > 0) throw new ConfigError(problems.join("; "));
  const warnings = Object.keys(patch)
    .filter((key) => !KEY_BY_NAME.has(key))
    .map((key) => (RETIRED_KEYS.includes(key) ? `${key} is no longer used` : `${key} is not a known key`));

  let current: Record<string, unknown> = {};
  const existing = defaultReadFile(path);
  if (existing !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new ConfigError(`${path} is not valid JSON; fix or remove it before changing settings`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ConfigError(`${path} is not a JSON object; fix or remove it before changing settings`);
    }
    current = parsed as Record<string, unknown>;
  }
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }

  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.config.json.${process.pid}.${tempSequence++}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, `${JSON.stringify(next, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp, path);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  const dirFd = openSync(dir, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
  return { path, warnings };
}

/** The summary prompt file: `summary_prompt_path`, else the one shipped with the code. */
export function summaryPromptFile(cfg: Pick<ConfigValues, "summaryPromptPath">): string {
  return cfg.summaryPromptPath ?? bundledPrompt("summary.md");
}

/** Where the extension is built: `extension_dir`, else `<data root>/extension`. */
export function extensionDirOf(cfg: Pick<ConfigValues, "extensionDir">, defaultExtensionDir: string): string {
  return cfg.extensionDir ?? defaultExtensionDir;
}
