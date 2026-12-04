// Fakes for the AI CLIs: an in-memory RunChild for unit tests, and small executable shell scripts standing in for
// `claude` and `codex` for the tests that go through a real process (never the real CLIs: no model call, no network).

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildResult, ChildSpec, RunChild } from "../src/llm/process";
import type { CliProviderDeps } from "../src/llm/claude-cli";

export const DEAD_PROXY = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" };

export type FakeRun = RunChild & { specs: ChildSpec[] };

/** A RunChild answering from a handler; every spec is recorded. */
export function fakeRun(handler: (spec: ChildSpec) => Partial<ChildResult> | Promise<Partial<ChildResult>>): FakeRun {
  const specs: ChildSpec[] = [];
  const run = (async (spec: ChildSpec) => {
    specs.push(spec);
    const r = await handler(spec);
    return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, durationMs: 5, ...r };
  }) as FakeRun;
  run.specs = specs;
  return run;
}

export function cliDeps(run: RunChild, over: Partial<CliProviderDeps> = {}): CliProviderDeps {
  return { run, now: () => new Date("2026-09-26T10:00:00.000Z"), baseEnv: { HOME: "/home/u", PATH: "/usr/bin:/bin" }, features: new Map(), ...over };
}

export const CLAUDE_HELP = "Usage: claude [options]\n  --safe-mode\n  --no-session-persistence\n  --system-prompt-file <file>\n";

export const SUMMARY = {
  overview: "- **Billing**: the migration plan",
  short_summary: "The team planned the billing migration.",
  action_items: [{ owner: "Test User", task: "write the plan", due: "2026-10-02" }],
  decisions: ["migrate in October"],
  open_questions: [],
  keywords: ["billing"],
};

export function claudeEnvelope(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "result", subtype: "success", is_error: false, api_error_status: null, result: JSON.stringify(SUMMARY),
    structured_output: SUMMARY, duration_ms: 1234, total_cost_usd: 0.05,
    usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 } },
    modelUsage: { "claude-haiku-4-5": { outputTokens: 1 }, "claude-opus-5-5": { outputTokens: 49 } },
    ...over,
  });
}

/** The in-memory claude: version, help, auth status and runs answered from `state`. */
export function claudeHandler(state: {
  version?: string;
  help?: string;
  auth?: Record<string, unknown> | null;
  run?: (spec: ChildSpec) => Partial<ChildResult>;
} = {}) {
  return (spec: ChildSpec): Partial<ChildResult> => {
    const [first, second] = spec.args;
    if (first === "--version") return { stdout: `${state.version ?? "2.1.280"} (Claude Code)\n` };
    if (first === "--help") return { stdout: state.help ?? CLAUDE_HELP };
    if (first === "auth" && second === "status") {
      const auth = state.auth === undefined ? { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "user@example.com" } : state.auth;
      return auth === null ? { code: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }) } : { stdout: JSON.stringify(auth) };
    }
    return state.run ? state.run(spec) : { stdout: claudeEnvelope() };
  };
}

export interface ScriptCli {
  dir: string;
  path: string;
  set(name: string, content: string): void;
  read(name: string): string | null;
}

function writeScript(dir: string, name: string, body: string): ScriptCli {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return {
    dir,
    path,
    set: (file, content) => writeFileSync(join(dir, file), content),
    read: (file) => {
      try {
        return readFileSync(join(dir, file), "utf8");
      } catch {
        return null;
      }
    },
  };
}

/**
 * A `claude` script: --version, --help, `auth status` and `-p` (records args one per line, stdin, env and cwd, then
 * prints envelope.json; `sleep.txt` makes it hang with a grandchild whose pid lands in grandchild.pid).
 */
export function scriptClaude(dir: string): ScriptCli {
  const cli = writeScript(dir, "claude", `#!/bin/sh
D="$(cd "$(dirname "$0")" && pwd)"
case "$1" in
  --version) echo "2.1.280 (Claude Code)"; exit 0;;
  --help) printf '%s\\n' "  --safe-mode" "  --no-session-persistence" "  --system-prompt-file <file>"; exit 0;;
  auth) cat "$D/auth.json"; exit 0;;
esac
for a in "$@"; do printf '%s\\n' "$a"; done > "$D/args.txt"
cat > "$D/stdin.txt"
env > "$D/env.txt"
pwd > "$D/cwd.txt"
if [ -f "$D/sleep.txt" ]; then
  sleep "$(cat "$D/sleep.txt")" &
  echo $! > "$D/grandchild.pid"
  wait
fi
cat "$D/envelope.json"
`);
  cli.set("auth.json", JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro", email: "colleague@example.com" }));
  cli.set("envelope.json", claudeEnvelope());
  return cli;
}

/** A `codex` script: --version, `exec --help`, `login status` and `exec` (records args/stdin/env, writes the -o file). */
export function scriptCodex(dir: string): ScriptCli {
  const cli = writeScript(dir, "codex", `#!/bin/sh
D="$(cd "$(dirname "$0")" && pwd)"
case "$1" in
  --version) echo "codex-cli 0.154.0"; exit 0;;
  login) echo "Logged in using ChatGPT" >&2; exit 0;;
esac
if [ "$2" = "--help" ]; then
  printf '%s\\n' "--ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --output-schema" "--output-last-message --json --sandbox --color"
  exit 0
fi
for a in "$@"; do printf '%s\\n' "$a"; done > "$D/args.txt"
cat > "$D/stdin.txt"
env > "$D/env.txt"
OUT=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "-o" ]; then OUT="$a"; fi
  PREV="$a"
done
cat "$D/last.json" > "$OUT"
cat "$D/events.jsonl"
`);
  cli.set("last.json", JSON.stringify(SUMMARY));
  cli.set("events.jsonl", [
    JSON.stringify({ type: "thread.started", thread_id: "t" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify(SUMMARY) } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 50 } }),
  ].join("\n"));
  return cli;
}

/** `env` output as a map. */
export function parseEnv(text: string | null): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of (text ?? "").split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return env;
}
