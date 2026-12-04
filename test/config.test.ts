import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_KEYS, ConfigError, DEFAULT_PORT, LANGUAGE_CODES, OPENAI_EMBED_URL, RETIRED_KEYS, VOYAGE_EMBED_URL, configFileFor, createConfigReader,
  extensionDirOf, loadConfig, parseConfigValue, saveConfig, sttApiKey, summaryPromptFile, validateConfigValue, type LoadOpts,
} from "../src/config";
import { REPO_ROOT } from "./helpers";

const HOME = "/home/u";
const DEFAULT_FILE = "/home/u/.config/meet-assistant/config.json";

/** loadConfig over an in-memory file system: `files` maps absolute paths to contents; nothing real is read. */
function load(opts: { env?: Record<string, string | undefined>; files?: Record<string, string>; configPath?: string } = {}) {
  const reads: string[] = [];
  const files = opts.files ?? {};
  const loadOpts: LoadOpts = {
    env: opts.env ?? {},
    home: HOME,
    readFile: (path) => {
      reads.push(path);
      return files[path] ?? null;
    },
    ...(opts.configPath === undefined ? {} : { configPath: opts.configPath }),
  };
  return { cfg: loadConfig(loadOpts), reads };
}

const file = (values: Record<string, unknown>, path = DEFAULT_FILE) => ({ [path]: JSON.stringify(values) });

// ---- defaults ---------------------------------------------------------------------------------------------------------

test("with no env and no file every key has the documented default and nothing is fatal", () => {
  const { cfg, reads } = load();
  expect(reads).toEqual([DEFAULT_FILE]);
  expect(cfg).toMatchObject({
    llmProvider: "auto", claudePath: "claude", claudeModel: "sonnet", claudeEffort: "medium",
    codexPath: "codex", codexModel: null, codexEffort: "medium", codexHome: null, claudeConfigDir: null, aiEnv: {},
    allowPaidModels: false, aiMaxSummariesPerHour: 6, outputLanguage: "ru", language: "ru", selfName: null,
    summaryPromptPath: null, llmBaseUrl: "https://api.openai.com/v1/chat/completions", llmApiKey: null, llmModel: null,
    llmTimeoutMs: null, embedProvider: "voyage", embedBaseUrl: VOYAGE_EMBED_URL, embedModel: "voyage-4", embedDim: 1024,
    embedMaxBatch: 128, voyageApiKey: null, embedApiKey: null, sttProvider: "deepinfra", sttModel: "openai/whisper-large-v3",
    sttBaseUrl: null, deepinfraApiKey: null, sttApiKey: null, port: 27190, extensionDir: null, extensionKey: true,
    autoUpdate: true, autoUpdateDelayHours: 12, updateToken: null, audioRetentionDays: 3,
    dbPath: "/home/u/.local/share/meet-assistant/calls.db",
    configPath: DEFAULT_FILE, configSource: "none", warnings: [], error: null,
  });
  expect(DEFAULT_PORT).toBe(27190);
});

test("every documented key is in the key table exactly once, with a distinct env name", () => {
  const keys = CONFIG_KEYS.map((spec) => spec.key);
  expect(new Set(keys).size).toBe(keys.length);
  expect(new Set(CONFIG_KEYS.map((spec) => spec.env)).size).toBe(keys.length);
  expect([...keys].sort()).toEqual([
    "ai_env", "ai_max_summaries_per_hour", "allow_paid_models", "audio_retention_days", "auto_update", "auto_update_delay_hours",
    "claude_config_dir", "claude_effort", "claude_model", "claude_path", "codex_effort", "codex_home", "codex_model", "codex_path",
    "db_path", "deepinfra_api_key", "embed_api_key", "embed_base_url", "embed_dim", "embed_max_batch", "embed_model",
    "embed_provider", "extension_dir", "extension_key", "language", "llm_api_key", "llm_base_url", "llm_model", "llm_provider",
    "llm_timeout_ms", "merge_gap_minutes", "output_language", "port", "self_name", "stt_api_key", "stt_base_url", "stt_model", "stt_provider",
    "summary_prompt_path", "update_token", "voyage_api_key",
  ]);
  for (const retired of ["transcript_provider", "files_dir", "fireflies_api_key", "webhook_url", "promise_user_name"]) {
    expect(keys).not.toContain(retired);
  }
});

test("every key's env name is MEET_ASSISTANT_ and the upper-case key name", () => {
  for (const spec of CONFIG_KEYS) expect([spec.key, spec.env]).toEqual([spec.key, `MEET_ASSISTANT_${spec.key.toUpperCase()}`]);
  const env = Object.fromEntries(CONFIG_KEYS.map((spec) => [spec.key, spec.env]));
  expect(env.deepinfra_api_key).toBe("MEET_ASSISTANT_DEEPINFRA_API_KEY");
  expect(env.embed_dim).toBe("MEET_ASSISTANT_EMBED_DIM");
  expect(env.claude_config_dir).toBe("MEET_ASSISTANT_CLAUDE_CONFIG_DIR");
  expect(env.port).toBe("MEET_ASSISTANT_PORT");
});

test("generic names in the environment (EMBED_DIM, LLM_PROVIDER, DEEPINFRA_API_KEY, PORT, LANGUAGE...) never reconfigure the product", () => {
  // A RAG or LiteLLM shell sets these for other tools; the CLI and the MCP server inherit that shell. EMBED_DIM=512 once
  // made `meet-assistant index` wipe and re-embed the whole corpus at another dimension.
  const generic: Record<string, string> = {
    PORT: "3000", LANGUAGE: "en_US:en", DB_PATH: "/tmp/other.db", EMBED_DIM: "512", EMBED_MODEL: "text-embedding-3-small",
    EMBED_PROVIDER: "openai", EMBED_BASE_URL: "http://127.0.0.1:9/v1/embeddings", LLM_PROVIDER: "openai", LLM_MODEL: "gpt-x",
    LLM_API_KEY: "sk-other", OUTPUT_LANGUAGE: "en", DEEPINFRA_API_KEY: "di-other", AUDIO_RETENTION_DAYS: "0", AUTO_UPDATE: "false",
    EXTENSION_DIR: "/tmp/ext", CLAUDE_CONFIG_DIR: "/tmp/claude", CODEX_HOME: "/tmp/codex", AI_ENV: '{"PATH":"/x"}',
  };
  const { cfg } = load({ env: generic, files: file({ embed_dim: 1024, llm_provider: "none" }) });
  expect(cfg).toMatchObject({
    port: 27190, language: "ru", dbPath: "/home/u/.local/share/meet-assistant/calls.db", embedDim: 1024, embedModel: "voyage-4",
    embedProvider: "voyage", embedBaseUrl: VOYAGE_EMBED_URL, llmProvider: "none", llmModel: null, llmApiKey: null, outputLanguage: "ru",
    deepinfraApiKey: null, audioRetentionDays: 3, autoUpdate: true, extensionDir: null, claudeConfigDir: null, codexHome: null, aiEnv: {},
  });
  expect(cfg.warnings).toEqual([]);
  // Every key, by its generic name: nothing changes.
  const every = Object.fromEntries(CONFIG_KEYS.map((spec) => [spec.key.toUpperCase(), "1"]));
  expect(load({ env: every }).cfg).toEqual(load().cfg);
  // The prefixed names do.
  expect(load({ env: { MEET_ASSISTANT_EMBED_DIM: "512", MEET_ASSISTANT_LLM_PROVIDER: "openai" } }).cfg).toMatchObject({ embedDim: 512, llmProvider: "openai" });
});

// ---- precedence ---------------------------------------------------------------------------------------------------------

test("each key resolves env, then file, then default", () => {
  const files = file({ claude_model: "opus", claude_effort: "high", self_name: "Vadim Test", port: 47190 });
  const { cfg } = load({ env: { MEET_ASSISTANT_CLAUDE_MODEL: "haiku", MEET_ASSISTANT_PORT: "27191" }, files });
  expect(cfg.claudeModel).toBe("haiku"); // env wins
  expect(cfg.claudeEffort).toBe("high"); // file
  expect(cfg.selfName).toBe("Vadim Test");
  expect(cfg.port).toBe(27191);
  expect(cfg.codexEffort).toBe("medium"); // default
  expect(cfg.configSource).toBe("file");
});

test("a blank env value is unset, a null file value is unset", () => {
  const { cfg } = load({ env: { MEET_ASSISTANT_CLAUDE_MODEL: "  ", MEET_ASSISTANT_DEEPINFRA_API_KEY: "" }, files: file({ claude_model: null, llm_model: null, deepinfra_api_key: "di-file" }) });
  expect(cfg.claudeModel).toBe("sonnet");
  expect(cfg.llmModel).toBeNull();
  expect(cfg.deepinfraApiKey).toBe("di-file");
});

test("typed env values: numbers, booleans and the ai_env JSON object", () => {
  const { cfg } = load({
    env: {
      MEET_ASSISTANT_EMBED_DIM: "512", MEET_ASSISTANT_AUTO_UPDATE: "false", MEET_ASSISTANT_EXTENSION_KEY: "0", MEET_ASSISTANT_ALLOW_PAID_MODELS: "yes",
      MEET_ASSISTANT_AUDIO_RETENTION_DAYS: "0.5", MEET_ASSISTANT_AI_ENV: '{"PATH":"/opt/bin:/usr/bin","HTTPS_PROXY":"http://proxy:3128"}',
      MEET_ASSISTANT_LLM_TIMEOUT_MS: "90000",
    },
  });
  expect(cfg).toMatchObject({
    embedDim: 512, autoUpdate: false, extensionKey: false, allowPaidModels: true, audioRetentionDays: 0.5, llmTimeoutMs: 90000,
    aiEnv: { PATH: "/opt/bin:/usr/bin", HTTPS_PROXY: "http://proxy:3128" },
  });
});

test("the embeddings endpoint defaults to the chosen provider's", () => {
  expect(load().cfg.embedBaseUrl).toBe(VOYAGE_EMBED_URL);
  expect(load({ files: file({ embed_provider: "openai" }) }).cfg.embedBaseUrl).toBe(OPENAI_EMBED_URL);
  expect(load({ files: file({ embed_provider: "openai", embed_base_url: "https://llm.example.test/v1/embeddings" }) }).cfg.embedBaseUrl)
    .toBe("https://llm.example.test/v1/embeddings");
  expect(load({ env: { MEET_ASSISTANT_EMBED_PROVIDER: "none" } }).cfg.embedProvider).toBe("none");
});

// ---- warnings, never fatal ------------------------------------------------------------------------------------------------

test("unknown and retired keys are warnings; the rest of the file still applies", () => {
  const { cfg } = load({ files: file({ fireflies_api_key: "ff", webhook_url: "https://x", colour: "blue", claude_model: "opus" }) });
  expect(cfg.error).toBeNull();
  expect(cfg.claudeModel).toBe("opus");
  expect(cfg.warnings).toEqual([
    `fireflies_api_key is no longer used; remove it from ${DEFAULT_FILE}`,
    `webhook_url is no longer used; remove it from ${DEFAULT_FILE}`,
    `unknown key colour in ${DEFAULT_FILE} is ignored`,
  ]);
  expect(RETIRED_KEYS).toContain("promise_exclude_titles");
});

test("a value of the wrong type or out of range is a warning and the default is used", () => {
  const { cfg } = load({
    env: { MEET_ASSISTANT_EMBED_DIM: "lots", MEET_ASSISTANT_PORT: "70000" },
    files: file({ llm_provider: "gpt", auto_update: "yes", ai_max_summaries_per_hour: 2.5, ai_env: { PATH: 1 }, language: 7 }),
  });
  expect(cfg).toMatchObject({ embedDim: 1024, port: 27190, llmProvider: "auto", autoUpdate: true, aiMaxSummariesPerHour: 6, aiEnv: {}, language: "ru" });
  expect(cfg.warnings).toEqual([
    `language must be a string, got 7 (in ${DEFAULT_FILE}); using the default`,
    "port must be at most 65535, got \"70000\" (from MEET_ASSISTANT_PORT); using the default",
    `llm_provider must be one of auto, claude, codex, openai, none, got "gpt" (in ${DEFAULT_FILE}); using the default`,
    `ai_env must be an object of strings, got {"PATH":1} (in ${DEFAULT_FILE}); using the default`,
    `ai_max_summaries_per_hour must be an integer, got 2.5 (in ${DEFAULT_FILE}); using the default`,
    "embed_dim must be an integer, got \"lots\" (from MEET_ASSISTANT_EMBED_DIM); using the default",
    `auto_update must be true or false, got "yes" (in ${DEFAULT_FILE}); using the default`,
  ]);
});

test("the call and notes languages are ones the product knows (ru, en); a region is dropped, anything else is a warning", () => {
  expect(LANGUAGE_CODES).toEqual(["ru", "en"]);
  const known = load({ env: { MEET_ASSISTANT_LANGUAGE: " EN " }, files: file({ output_language: "ru-RU" }) }).cfg;
  expect(known).toMatchObject({ language: "en", outputLanguage: "ru" });
  expect(known.warnings).toEqual([]);
  // The extension could neither ask Meet's captions nor offer the picker in it, and the notes' language check would
  // not know it: the default, with a warning.
  const unknown = load({ files: file({ language: "de", output_language: "Spanish" }) }).cfg;
  expect(unknown).toMatchObject({ language: "ru", outputLanguage: "ru" });
  expect(unknown.warnings).toEqual([
    `language must be one of ru, en, got "de" (in ${DEFAULT_FILE}); using the default`,
    `output_language must be one of ru, en, got "Spanish" (in ${DEFAULT_FILE}); using the default`,
  ]);
  expect(load({ env: { MEET_ASSISTANT_LANGUAGE: "fr" } }).cfg.warnings).toEqual(["language must be one of ru, en, got \"fr\" (from MEET_ASSISTANT_LANGUAGE); using the default"]);
  // `config set` refuses it outright.
  expect(() => parseConfigValue("language", "de")).toThrow("language must be one of ru, en");
  expect(parseConfigValue("output_language", "en")).toBe("en");
  expect(validateConfigValue("language", "uk")).toContain("one of ru, en");
});

test("a bad env value falls back to the file's value before the default", () => {
  const { cfg } = load({ env: { MEET_ASSISTANT_PORT: "abc" }, files: file({ port: 47190 }) });
  expect(cfg.port).toBe(47190);
  expect(cfg.warnings).toHaveLength(1);
});

test("missing keys are never fatal: no STT key, no AI, no search key", () => {
  const { cfg } = load({ files: file({ llm_provider: "openai" }) });
  expect(cfg.error).toBeNull();
  expect(cfg.warnings).toEqual([]);
  expect(cfg.llmApiKey).toBeNull();
  expect(sttApiKey(cfg)).toBeNull();
});

test("invalid JSON or a non-object file is an error; values then come from env and defaults", () => {
  for (const text of ["{ not json", "[1, 2]", "42"]) {
    const { cfg } = load({ env: { MEET_ASSISTANT_CLAUDE_MODEL: "opus" }, files: { [DEFAULT_FILE]: text } });
    expect(cfg.error).toBe(`Config file at ${DEFAULT_FILE} is not valid JSON (an object of settings).`);
    expect(cfg.claudeModel).toBe("opus");
    expect(cfg.port).toBe(27190);
    expect(cfg.configSource).toBe("file");
  }
});

test("an unreadable file is an error, not a silent fallback", () => {
  const cfg = loadConfig({ env: {}, home: HOME, readFile: () => { throw new Error("EACCES: permission denied"); } });
  expect(cfg.error).toBe(`cannot read ${DEFAULT_FILE}: EACCES: permission denied`);
  expect(cfg.configSource).toBe("file");
});

// ---- where the file is ---------------------------------------------------------------------------------------------------

test("the default file follows MEET_ASSISTANT_CONFIG_DIR, then an absolute XDG_CONFIG_HOME, then ~/.config", () => {
  expect(load({ env: { XDG_CONFIG_HOME: "/xdg" } }).reads).toEqual(["/xdg/meet-assistant/config.json"]);
  expect(load({ env: { XDG_CONFIG_HOME: "relative/xdg" } }).reads).toEqual([DEFAULT_FILE]);
  expect(load({ env: { MEET_ASSISTANT_CONFIG_DIR: "/box/config", XDG_CONFIG_HOME: "/xdg" } }).reads).toEqual(["/box/config/config.json"]);
});

test("MEET_ASSISTANT_CONFIG names the file; --config wins over it; neither falls back to another candidate", () => {
  const explicit = load({ env: { MEET_ASSISTANT_CONFIG: " /etc/ma.json " }, files: file({ port: 1234 }, "/etc/ma.json") });
  expect(explicit.reads).toEqual(["/etc/ma.json"]);
  expect(explicit.cfg).toMatchObject({ port: 1234, configPath: "/etc/ma.json", configSource: "explicit" });
  const flag = load({ env: { MEET_ASSISTANT_CONFIG: "/etc/ma.json" }, configPath: "/tmp/flag.json", files: file({ port: 4321 }, "/tmp/flag.json") });
  expect(flag.reads).toEqual(["/tmp/flag.json"]);
  expect(flag.cfg.port).toBe(4321);
  const missing = load({ env: { MEET_ASSISTANT_CONFIG: "/nowhere/config.json" } });
  expect(missing.reads).toEqual(["/nowhere/config.json"]);
  expect(missing.cfg.warnings).toEqual(["config file /nowhere/config.json does not exist: using defaults"]);
  expect(missing.cfg.configSource).toBe("explicit");
});

test("a relative MEET_ASSISTANT_CONFIG is refused rather than resolved against the cwd", () => {
  expect(() => load({ env: { MEET_ASSISTANT_CONFIG: "config.json" } })).toThrow(ConfigError);
  expect(() => configFileFor({ env: { MEET_ASSISTANT_CONFIG: "./x.json" }, home: HOME })).toThrow("must be an absolute path");
  expect(configFileFor({ env: { MEET_ASSISTANT_CONFIG: "" }, home: HOME })).toEqual({ path: DEFAULT_FILE, explicit: false });
});

test("the loader never looks at the process cwd or the checkout", () => {
  const { reads, cfg } = load({ files: file({ db_path: "data/calls.db" }) });
  // One candidate only: no project-root config.json, nothing relative to the cwd.
  expect(reads).toEqual([DEFAULT_FILE]);
  expect(reads.some((path) => path.startsWith(REPO_ROOT) || path.startsWith(process.cwd()))).toBe(false);
  expect(cfg.dbPath).toBe("/home/u/.config/meet-assistant/data/calls.db");
});

// ---- paths in values --------------------------------------------------------------------------------------------------------

test("path values: absolute kept (normalized), ~ expanded, relative resolved against the config file's directory", () => {
  const { cfg } = load({
    files: file({
      db_path: "/data/../data/calls.db", summary_prompt_path: "~/prompts/mine.md", extension_dir: "ext",
      claude_config_dir: "~", codex_home: "../codex",
    }),
  });
  expect(cfg).toMatchObject({
    dbPath: "/data/calls.db", summaryPromptPath: "/home/u/prompts/mine.md", extensionDir: "/home/u/.config/meet-assistant/ext",
    claudeConfigDir: "/home/u", codexHome: "/home/u/.config/codex",
  });
});

test("a command is looked up on PATH unless it names a path", () => {
  expect(load({ files: file({ claude_path: "claude-beta" }) }).cfg.claudePath).toBe("claude-beta");
  expect(load({ files: file({ codex_path: "~/bin/codex" }) }).cfg.codexPath).toBe("/home/u/bin/codex");
  expect(load({ files: file({ claude_path: "bin/claude" }) }).cfg.claudePath).toBe("/home/u/.config/meet-assistant/bin/claude");
});

test("db_path keeps the in-memory sentinel and follows MEET_ASSISTANT_HOME / XDG_DATA_HOME by default", () => {
  expect(load({ env: { MEET_ASSISTANT_DB_PATH: ":memory:" } }).cfg.dbPath).toBe(":memory:");
  expect(load({ env: { MEET_ASSISTANT_HOME: "/box" } }).cfg.dbPath).toBe("/box/calls.db");
  expect(load({ env: { XDG_DATA_HOME: "/xdg-data" } }).cfg.dbPath).toBe("/xdg-data/meet-assistant/calls.db");
});

test("summaryPromptFile falls back to the shipped prompt; extensionDirOf to the data root's", () => {
  expect(summaryPromptFile({ summaryPromptPath: null })).toBe(join(REPO_ROOT, "prompts", "summary.md"));
  expect(existsSync(summaryPromptFile({ summaryPromptPath: null }))).toBe(true);
  expect(summaryPromptFile({ summaryPromptPath: "/mine.md" })).toBe("/mine.md");
  expect(extensionDirOf({ extensionDir: null }, "/data/extension")).toBe("/data/extension");
  expect(extensionDirOf({ extensionDir: "/opt/ext" }, "/data/extension")).toBe("/opt/ext");
});

test("sttApiKey: deepinfra uses deepinfra_api_key, then stt_api_key; openai only stt_api_key", () => {
  expect(sttApiKey({ sttProvider: "deepinfra", deepinfraApiKey: "di", sttApiKey: "stt" })).toBe("di");
  expect(sttApiKey({ sttProvider: "deepinfra", deepinfraApiKey: null, sttApiKey: "stt" })).toBe("stt");
  expect(sttApiKey({ sttProvider: "openai", deepinfraApiKey: "di", sttApiKey: null })).toBeNull();
  expect(load({ env: { MEET_ASSISTANT_DEEPINFRA_API_KEY: " di-env " } }).cfg.deepinfraApiKey).toBe("di-env");
});

// ---- the live reader ----------------------------------------------------------------------------------------------------------

test("createConfigReader re-reads the file only when it changed", () => {
  let text = JSON.stringify({ self_name: "First" });
  let stamp = "a";
  let reads = 0;
  const reader = createConfigReader({
    env: {}, home: HOME,
    readFile: () => (reads++, text),
    stat: () => stamp,
  });
  expect(reader().selfName).toBe("First");
  expect(reader().selfName).toBe("First");
  expect(reads).toBe(1);
  text = JSON.stringify({ self_name: "Second" });
  stamp = "b";
  expect(reader().selfName).toBe("Second");
  expect(reads).toBe(2);
});

test("createConfigReader keeps the last good configuration while the file does not parse, and says why", () => {
  // good -> a trailing comma left by `config edit` -> fixed. Meanwhile the daemon acts on the last good values: never
  // llm_provider auto instead of none, 3 days of audio instead of 30, or the default port.
  const good = JSON.stringify({ llm_provider: "none", audio_retention_days: 30, port: 47190, language: "en", auto_update: false });
  let text = good;
  let stamp = "1";
  const reader = createConfigReader({ env: {}, home: HOME, readFile: () => text, stat: () => stamp });
  expect(reader()).toMatchObject({ llmProvider: "none", audioRetentionDays: 30, port: 47190, language: "en", autoUpdate: false, error: null });
  expect([reader.error(), reader.good()]).toEqual([null, true]);
  text = `${good.slice(0, -1)},}`;
  stamp = "2";
  expect(reader()).toMatchObject({ llmProvider: "none", audioRetentionDays: 30, port: 47190, language: "en", autoUpdate: false, error: null });
  expect(reader.error()).toBe(`Config file at ${DEFAULT_FILE} is not valid JSON (an object of settings).`);
  expect(reader.good()).toBe(true);
  expect(reader.reload().audioRetentionDays).toBe(30); // a forced re-read keeps it too
  text = JSON.stringify({ llm_provider: "none", audio_retention_days: 14 });
  stamp = "3";
  expect(reader()).toMatchObject({ audioRetentionDays: 14, port: 27190, error: null });
  expect(reader.error()).toBeNull();

  // A daemon that starts on a broken file has nothing better than env + defaults, and knows it.
  const broken = createConfigReader({ env: {}, home: HOME, readFile: () => "{ nope", stat: () => "x" });
  expect(broken()).toMatchObject({ llmProvider: "auto", error: `Config file at ${DEFAULT_FILE} is not valid JSON (an object of settings).` });
  expect([broken.good(), broken.error() !== null]).toEqual([false, true]);
});

test("createConfigReader notices a real file appearing and changing", () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-assistant-config-live-"));
  try {
    const reader = createConfigReader({ env: { MEET_ASSISTANT_CONFIG_DIR: dir }, home: HOME });
    expect(reader().deepinfraApiKey).toBeNull();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ deepinfra_api_key: "one" }));
    expect(reader().deepinfraApiKey).toBe("one");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ deepinfra_api_key: "two!" }));
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, "config.json"), later, later);
    expect(reader().deepinfraApiKey).toBe("two!");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- writing --------------------------------------------------------------------------------------------------------------------

test("saveConfig creates the directory 0700 and the file 0600, atomically, and loadConfig reads it back", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-assistant-config-save-"));
  try {
    const dir = join(root, "nested", "meet-assistant");
    const path = join(dir, "config.json");
    expect(saveConfig(path, { deepinfra_api_key: "di-secret", port: 27191, ai_env: { PATH: "/usr/bin" } })).toEqual({ path, warnings: [] });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["config.json"]);
    expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify({ deepinfra_api_key: "di-secret", port: 27191, ai_env: { PATH: "/usr/bin" } }, null, 2)}\n`);
    const cfg = loadConfig({ env: { MEET_ASSISTANT_CONFIG: path }, home: HOME });
    expect(cfg).toMatchObject({ deepinfraApiKey: "di-secret", port: 27191, aiEnv: { PATH: "/usr/bin" }, error: null, warnings: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("saveConfig merges into the existing file, keeps unknown keys, and a null removes a key", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-assistant-config-merge-"));
  try {
    const path = join(root, "config.json");
    writeFileSync(path, JSON.stringify({ claude_model: "opus", hand_note: "keep me", port: 1 }), { mode: 0o644 });
    const result = saveConfig(path, { port: null, self_name: "Vadim Test", fireflies_api_key: "x", mystery: 1 });
    expect(result.warnings).toEqual(["fireflies_api_key is no longer used", "mystery is not a known key"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ claude_model: "opus", hand_note: "keep me", self_name: "Vadim Test", fireflies_api_key: "x", mystery: 1 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual(["config.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("saveConfig validates known keys' types and never overwrites a broken file", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-assistant-config-invalid-"));
  try {
    const path = join(root, "config.json");
    expect(() => saveConfig(path, { port: "27191" })).toThrow('port must be an integer, got "27191"');
    expect(() => saveConfig(path, { llm_provider: "gpt", auto_update: 1 })).toThrow("llm_provider must be one of");
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, "{ hand-edited, broken");
    expect(() => saveConfig(path, { port: 27191 })).toThrow("is not valid JSON");
    expect(readFileSync(path, "utf8")).toBe("{ hand-edited, broken");
    expect(() => saveConfig("relative/config.json", {})).toThrow("config path must be absolute");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validateConfigValue and parseConfigValue: what a config file may hold, from command-line text", () => {
  expect(validateConfigValue("port", 27191)).toBeNull();
  expect(validateConfigValue("port", 0)).toBe("port must be at least 1, got 0");
  expect(validateConfigValue("self_name", null)).toBeNull();
  expect(validateConfigValue("unknown_key", { any: "thing" })).toBeNull();
  expect(parseConfigValue("port", "27191")).toBe(27191);
  expect(parseConfigValue("auto_update", "off")).toBe(false);
  expect(parseConfigValue("ai_env", '{"PATH":"/bin"}')).toEqual({ PATH: "/bin" });
  expect(parseConfigValue("extension_dir", " ~/ext ")).toBe("~/ext");
  expect(parseConfigValue("self_name", "null")).toBeNull();
  expect(parseConfigValue("mystery", "value")).toBe("value");
  expect(() => parseConfigValue("embed_dim", "big")).toThrow(ConfigError);
});

test("config.example.json holds only known keys with valid values", () => {
  const example = JSON.parse(readFileSync(join(REPO_ROOT, "config.example.json"), "utf8")) as Record<string, unknown>;
  const known = new Set(CONFIG_KEYS.map((spec) => spec.key));
  for (const [key, value] of Object.entries(example)) {
    expect(known.has(key)).toBe(true);
    expect(validateConfigValue(key, value)).toBeNull();
  }
});

test("the rejoin window is live, accepts zero and warns on invalid values", () => {
  expect(load().cfg.mergeGapMinutes).toBe(20);
  expect(load({ files: file({ merge_gap_minutes: 30 }), env: { MEET_ASSISTANT_MERGE_GAP_MINUTES: "0" } }).cfg.mergeGapMinutes).toBe(0);
  const invalid = load({ files: file({ merge_gap_minutes: 2.5 }) }).cfg;
  expect(invalid.mergeGapMinutes).toBe(20);
  expect(invalid.warnings.join("\n")).toContain("merge_gap_minutes");
  expect(CONFIG_KEYS.find(k => k.key === "merge_gap_minutes")?.applies).toBe("live");
});
