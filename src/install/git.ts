// Git for the updater, which runs in the background (launchd, systemd) with nobody to answer a prompt
// (docs/design-v2.md §3.1, review finding 3). Every call:
//
// - can never ask: GIT_TERMINAL_PROMPT=0, GIT_ASKPASS and SSH_ASKPASS empty (which also disables core.askPass and GUI
//   helpers), SSH_ASKPASS_REQUIRE=never, GCM_INTERACTIVE=never (Git Credential Manager's browser sign-in);
// - keeps the user's ssh identity: `-o BatchMode=yes -o ConnectTimeout=15` is APPENDED to their core.sshCommand
//   (GIT_SSH_COMMAND would otherwise replace it);
// - may carry the update token (an access token that can read the repository, or a deploy token as
//   `username:token`) as an HTTP header for an HTTPS remote, passed in the environment (GIT_CONFIG_COUNT) rather than
//   argv, so it never shows in `ps`; with it, the HTTPS address is kept as it is, past a user's
//   `url.<ssh>.insteadOf https://…` rule that would send it back to ssh (a longer insteadOf wins);
// - has a timeout (90 s).
//
// Failures are classified: offline (DNS, connect, timeout: silent until 3 days without a successful check), auth
// (surfaced at once, with the fix) and anything else.

import type { Env, ProcResult, Run } from "../platform/process";

export const GIT_TIMEOUT_MS = 90_000;
export const SSH_BATCH_OPTIONS = "-o BatchMode=yes -o ConnectTimeout=15";

export type GitFailure = "offline" | "auth" | "error";

/**
 * The fix for a service that cannot read the release repository without a prompt (no ssh-agent under launchd or
 * systemd, a locked key). Anyone with access can create a personal access token; a deploy token needs the project's
 * maintainer.
 */
export const UPDATE_TOKEN_HINT = "create an access token that can read the repository and run "
  + "`meet-assistant config set update_token <token>`; a deploy token from the project's maintainer works too, as `<username>:<token>`";

/**
 * The environment every background git call runs in. `sshCommand` is the user's own (core.sshCommand), if any; `url`,
 * the HTTPS address a token is for.
 */
export function hardenedGitEnv(base: Env, sshCommand: string | null, token: string | null = null, url: string | null = null): Env {
  const ssh = (base.GIT_SSH_COMMAND?.trim() || sshCommand?.trim() || "ssh");
  const env: Env = {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: ssh.includes("BatchMode=yes") ? ssh : `${ssh} ${SSH_BATCH_OPTIONS}`,
    LC_ALL: "C",
  };
  if (token !== null && token.trim() !== "") {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = tokenHeader(token.trim());
    if (url !== null && url.startsWith("https://")) {
      env.GIT_CONFIG_COUNT = "2";
      env.GIT_CONFIG_KEY_1 = `url.${url}.insteadOf`;
      env.GIT_CONFIG_VALUE_1 = url;
    }
  }
  return env;
}

/**
 * `Authorization: Basic …` for an access token: `username:token` for a deploy token (GitLab's username is
 * `gitlab+deploy-token-N`), a bare token otherwise (a personal or project access token, which GitHub and GitLab take
 * under any username).
 */
export function tokenHeader(token: string): string {
  const credentials = token.includes(":") ? token : `oauth2:${token}`;
  return `Authorization: Basic ${Buffer.from(credentials).toString("base64")}`;
}

/** The HTTPS form of an ssh remote (`git@host:group/repo.git`, `ssh://git@host[:port]/group/repo.git`), else null. */
export function httpsUrlFor(remote: string): string | null {
  const text = remote.trim();
  if (/^https:\/\//i.test(text)) return text;
  const scp = /^[\w.-]+@([\w.-]+):(?!\/)(.+)$/.exec(text);
  if (scp !== null) return `https://${scp[1]}/${scp[2]}`;
  const ssh = /^ssh:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/(.+)$/i.exec(text);
  if (ssh !== null) return `https://${ssh[1]}/${ssh[2]}`;
  return null;
}

/** Removes credentials from URLs in a text meant for logs and status (`https://user:secret@host` → `https://***@host`). */
export function maskCredentials(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}

const OFFLINE = [
  /could not resolve host/i, /could not resolve hostname/i, /temporary failure in name resolution/i,
  /name or service not known/i, /nodename nor servname/i, /network is unreachable/i, /no route to host/i,
  /connection timed out/i, /operation timed out/i, /timed out/i, /connection refused/i, /failed to connect/i,
  /couldn't connect to server/i, /connection reset/i, /network is down/i,
];
const AUTH = [
  /authentication failed/i, /permission denied/i, /could not read (username|password)/i, /terminal prompts disabled/i,
  /access denied/i, /http basic/i, /\b40[13]\b/, /host key verification failed/i, /repository not found/i,
  /the requested url returned error: 40[134]/i, /invalid username or password/i,
];

export function classifyGitError(result: ProcResult): GitFailure {
  if (result.timedOut) return "offline";
  const text = `${result.stderr}\n${result.stdout}`;
  if (AUTH.some((re) => re.test(text))) return "auth";
  if (OFFLINE.some((re) => re.test(text))) return "offline";
  return "error";
}

export interface GitContext {
  run: Run;
  /** The bare repository (repo.git). */
  gitDir: string;
  /** The daemon's or the terminal's environment, plus the captured ai_env (PATH, proxies). */
  env: Env;
  token: string | null;
  timeoutMs?: number;
}

/**
 * The user's core.sshCommand as git applies it to the release mirror: read INSIDE repo.git, so per-repository config
 * and `includeIf "hasconfig:remote.*.url:..."` sections (a work identity keyed on the remote's host) count, not only
 * the global file.
 */
export async function userSshCommand(ctx: GitContext): Promise<string | null> {
  const result = await git(ctx, ["config", "--get", "core.sshCommand"]);
  return result.code === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : null;
}

/**
 * Runs `git --git-dir <repo.git> <args>` hardened; `network` calls get the token and the long timeout. `url`: the
 * address a network call goes to.
 */
export async function git(ctx: GitContext, args: readonly string[], opts: { network?: boolean; sshCommand?: string | null; url?: string } = {}): Promise<ProcResult> {
  const env = hardenedGitEnv(ctx.env, opts.sshCommand ?? null, opts.network ? ctx.token : null, opts.url ?? null);
  return ctx.run(["git", "--git-dir", ctx.gitDir, ...args], { env, timeoutMs: opts.network ? ctx.timeoutMs ?? GIT_TIMEOUT_MS : 30_000 });
}

/** `git ls-remote --tags --refs` output → [{tag, sha}]. */
export function parseRemoteTags(stdout: string): { tag: string; sha: string }[] {
  const out: { tag: string; sha: string }[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^([0-9a-f]{40,64})\s+refs\/tags\/(.+)$/.exec(line.trim());
    if (match !== null) out.push({ sha: match[1]!, tag: match[2]! });
  }
  return out;
}
