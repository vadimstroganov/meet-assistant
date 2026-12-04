// The environment of the user's login shell, captured once at install (docs/design-v2.md §4.3, review finding 7).
// launchd and systemd start the daemon with a bare environment (PATH=/usr/bin:/bin…, no rc files), so the AI CLIs
// (`#!/usr/bin/env node` scripts from nvm/volta/mise), their config directories and the user's proxy settings would be
// missing exactly where they run. Only an allowlist is kept (config `ai_env`); secrets never are.

import type { Env, Run } from "./process";

export const CAPTURED_ENV_KEYS = [
  "PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
] as const;

const START = "__MEET_ASSISTANT_ENV_START__";
const END = "__MEET_ASSISTANT_ENV_END__";

/** `env` output between the sentinels, reduced to the allowlist (rc-file noise before and after is ignored). */
export function parseCapturedEnv(stdout: string): Record<string, string> {
  const start = stdout.indexOf(`${START}\n`);
  const end = stdout.indexOf(`\n${END}`, start);
  if (start === -1 || end === -1) return {};
  const body = stdout.slice(start + START.length + 1, end);
  const out: Record<string, string> = {};
  for (const line of body.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    if ((CAPTURED_ENV_KEYS as readonly string[]).includes(key)) out[key] = line.slice(eq + 1);
  }
  return out;
}

/** The shell's argv for a login + interactive run of `script` (fish spells the flags apart). */
export function loginShellCommand(shell: string, script: string): string[] {
  return /(^|\/)fish$/.test(shell) ? [shell, "-l", "-i", "-c", script] : [shell, "-lic", script];
}

/**
 * Runs the user's login shell (`$SHELL -lic`) and returns the allowlisted variables it ends up with. Falls back to
 * this process's own values when the shell fails (a broken rc file must not stop the install).
 */
export async function captureLoginEnv(run: Run, env: Env): Promise<{ values: Record<string, string>; fromShell: boolean }> {
  const shell = env.SHELL?.trim() || "/bin/sh";
  const script = `printf '%s\\n' '${START}'; env; printf '\\n%s\\n' '${END}'`;
  const result = await run(loginShellCommand(shell, script), { env, timeoutMs: 20_000 });
  const values = result.code === 0 ? parseCapturedEnv(result.stdout) : {};
  if (values.PATH !== undefined) return { values, fromShell: true };
  const fallback: Record<string, string> = {};
  for (const key of CAPTURED_ENV_KEYS) if (env[key] !== undefined) fallback[key] = env[key]!;
  return { values: fallback, fromShell: false };
}

/** The absolute path of `bin` on `path` (a PATH string), or null. */
export function whichOn(bin: string, path: string | undefined): string | null {
  if (bin.includes("/")) return bin;
  return Bun.which(bin, { PATH: path ?? "" });
}
