// The environment of an AI CLI child (claude, codex), built by one function so the daemon, the CLI and doctor run the
// CLIs the same way (review providers-ai finding 4). A launchd/systemd daemon inherits almost nothing from the user's
// shell, so what matters is captured at install into `ai_env` (PATH, proxies, CA bundles) and the config keys
// `claude_config_dir` / `codex_home`. From the calling process only a few neutral variables pass through: a command
// run from inside a Claude Code or Codex session must not repoint the summarizer at that session's account.

import type { Env } from "../paths";

export type AiTool = "claude" | "codex";

/** Variables taken from the calling process: identity, temp dir, locale, time zone and a PATH fallback. */
const PASS_THROUGH = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TZ", "PATH"];

/** Removed whatever their source: they would switch the CLI from the subscription to API billing. */
export const STRIPPED_ENV: Record<AiTool, readonly string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  codex: ["CODEX_API_KEY", "OPENAI_API_KEY", "RUST_LOG"],
};

export interface ChildEnvConfig {
  aiEnv: Record<string, string>;
  claudeConfigDir: string | null;
  codexHome: string | null;
}

/** Where CLIs usually live, appended to PATH so a node-launcher shebang (`#!/usr/bin/env node`) or a nix wrapper resolves. */
function extraPathDirs(home: string | undefined): string[] {
  const dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  if (home) dirs.unshift(`${home}/.local/bin`, `${home}/.nix-profile/bin`, `${home}/.bun/bin`);
  return dirs;
}

export function buildChildEnv(cfg: ChildEnvConfig, tool: AiTool, base: Env = process.env as Env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASS_THROUGH) {
    const value = base[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  for (const [name, value] of Object.entries(cfg.aiEnv)) env[name] = value;
  const path = (env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of extraPathDirs(env.HOME)) if (!path.includes(dir)) path.push(dir);
  env.PATH = path.join(":");
  if (tool === "claude") {
    if (cfg.claudeConfigDir) env.CLAUDE_CONFIG_DIR = cfg.claudeConfigDir;
    // No autoupdater, telemetry or error reporting from a background job.
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  } else if (cfg.codexHome) {
    env.CODEX_HOME = cfg.codexHome;
  }
  for (const name of STRIPPED_ENV[tool]) delete env[name];
  return env;
}
