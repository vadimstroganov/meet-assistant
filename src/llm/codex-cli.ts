// `codex exec` on the user's ChatGPT subscription (docs/design-v2.md §7; scratchpad ai-cli-probe §3, §4.3). Ephemeral,
// without the user's config.toml, rules, skills, environment/permission/app blocks or project docs, read-only sandbox,
// our own base instructions, the output constrained by --output-schema and read from the -o file. Codex cannot drop
// the global $CODEX_HOME/AGENTS.md (an isolated `codex_home` can) or its tools, so the --json event stream is watched:
// any item other than a message, reasoning or an error makes the result invalid. Only `turn.failed` or a non-zero exit
// is fatal; "Reconnecting..." errors are noise. `codex login status` runs first: a logged-out codex otherwise retries
// for ~18 s before failing.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  adaptiveTimeoutMs, decodeSummary, PROBE_PROMPT, PROBE_SCHEMA, summaryFailure, SUMMARY_SCHEMA,
  type AiProvider, type ProviderCheck, type SummaryFailure, type SummaryRequest, type SummaryResult, type SummaryUsage,
} from "../summarize/schema";
import { classifyErrorText, classifyFailure, failureOf } from "./classify";
import { defaultCliDeps, parseVersion, spawnFailure, type CliProviderDeps } from "./claude-cli";
import { buildChildEnv } from "./env";
import { runWithModelFallback } from "./models";
import type { ChildResult } from "./process";

export interface CodexCliOpts {
  path: string;
  /** null: the CLI's own default model. */
  model: string | null;
  effort: string;
  /** An isolated CODEX_HOME (its own login, no global AGENTS.md); null: the user's. */
  codexHome: string | null;
  aiEnv: Record<string, string>;
  workDir: string;
  systemPromptFile: string;
  timeoutMs: number | null;
}

export const CODEX_REQUIRED_FLAGS = ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--output-schema", "--output-last-message", "--json", "--sandbox", "--color"] as const;

/** Context blocks and features switched off with -c (unknown keys are ignored by codex, unknown --disable names are fatal). */
const CODEX_CONFIG = [
  'web_search="disabled"',
  "skills.include_instructions=false",
  "include_environment_context=false",
  "include_permissions_instructions=false",
  "include_apps_instructions=false",
  "include_collaboration_mode_instructions=false",
  "project_doc_max_bytes=0",
  "features.plugins=false", "features.apps=false", "features.memories=false", "features.multi_agent=false",
  "features.hooks=false", "features.shell_snapshot=false", "features.goals=false", "features.image_generation=false",
  "features.browser_use=false", "features.computer_use=false", "features.tool_suggest=false",
];

const CHECK_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 120_000;
const ALLOWED_ITEMS = new Set(["agent_message", "reasoning", "error"]);

export interface CodexEvents {
  usage: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number } | null;
  turnFailed: string | null;
  lastError: string | null;
  lastMessage: string | null;
  /** Item types other than messages, reasoning and errors (tool use attempted). */
  unexpectedItems: string[];
}

export function parseCodexEvents(stdout: string): CodexEvents {
  const events: CodexEvents = { usage: null, turnFailed: null, lastError: null, lastMessage: null, unexpectedItems: [] };
  for (const line of stdout.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = event.type;
    if (type === "turn.completed" && typeof event.usage === "object" && event.usage !== null) events.usage = event.usage as CodexEvents["usage"];
    else if (type === "turn.failed") {
      const error = event.error as { message?: unknown } | undefined;
      events.turnFailed = typeof error?.message === "string" ? error.message : JSON.stringify(event.error ?? "turn failed");
    } else if (type === "error" && typeof event.message === "string") events.lastError = event.message;
    else if (type === "item.completed" && typeof event.item === "object" && event.item !== null) {
      const item = event.item as { type?: unknown; text?: unknown; message?: unknown };
      const itemType = typeof item.type === "string" ? item.type : "unknown";
      if (itemType === "agent_message" && typeof item.text === "string") events.lastMessage = item.text;
      else if (itemType === "error" && typeof item.message === "string") events.lastError = item.message;
      else if (!ALLOWED_ITEMS.has(itemType)) events.unexpectedItems.push(itemType);
    }
  }
  return events;
}

/** A failed turn's message is often a JSON document itself: its status and error code, when it is. */
function structuredOf(message: string): { status: number | null; code: string | null; text: string } {
  const start = message.indexOf("{");
  if (start >= 0) {
    try {
      const doc = JSON.parse(message.slice(start)) as { status?: unknown; error?: { code?: unknown; type?: unknown; message?: unknown } };
      const code = typeof doc.error?.code === "string" ? doc.error.code : typeof doc.error?.type === "string" ? doc.error.type : null;
      return { status: typeof doc.status === "number" ? doc.status : null, code, text: message };
    } catch {
      // not JSON after all
    }
  }
  const status = /\b(?:status|unexpected status)\s*:?\s*(\d{3})\b/i.exec(message);
  return { status: status ? Number(status[1]) : null, code: null, text: message };
}

type Structured = { ok: true; value: unknown; model: string | null; usage: SummaryUsage } | SummaryFailure;

let runSequence = 0;

export class CodexCliProvider implements AiProvider {
  readonly managesAttempts = true as const;
  readonly name = "codex" as const;

  constructor(readonly opts: CodexCliOpts, private readonly deps: CliProviderDeps = defaultCliDeps()) {}

  get configKey(): string {
    const o = this.opts;
    return ["codex", o.path, o.model ?? "", o.effort, o.codexHome ?? ""].join("|");
  }

  private env(): Record<string, string> {
    return buildChildEnv({ aiEnv: this.opts.aiEnv, claudeConfigDir: null, codexHome: this.opts.codexHome }, "codex", this.deps.baseEnv);
  }

  private quick(args: string[]): Promise<ChildResult> {
    return this.deps.run({ cmd: this.opts.path, args, cwd: this.opts.workDir, env: this.env(), timeoutMs: CHECK_TIMEOUT_MS });
  }

  private notInstalled(result: ChildResult): SummaryFailure {
    return spawnFailure("Codex", "codex_path", this.opts.path, result);
  }

  async check(): Promise<ProviderCheck> {
    const versionRun = await this.quick(["--version"]);
    if (versionRun.spawnError) return { ok: false, failure: this.notInstalled(versionRun) };
    const version = parseVersion(versionRun.stdout);
    if (versionRun.code !== 0 || version === null) {
      const detail = (versionRun.stderr || versionRun.stdout).trim().slice(0, 200);
      return { ok: false, failure: summaryFailure(`\`${this.opts.path} --version\` failed${detail ? `: ${detail}` : ""}`, "cli_error") };
    }
    const key = `${this.opts.path}\0${version}`;
    let missing = this.deps.features.get(key);
    if (missing === undefined) {
      const help = await this.quick(["exec", "--help"]);
      const text = `${help.stdout}\n${help.stderr}`;
      missing = CODEX_REQUIRED_FLAGS.filter((flag) => !text.includes(flag));
      this.deps.features.set(key, missing);
    }
    if (missing.length > 0) {
      return { ok: false, version, failure: summaryFailure(`Codex ${version} lacks ${missing.join(", ")}: update the Codex CLI`, "cli_error") };
    }
    const status = await this.quick(["login", "status"]);
    if (status.spawnError) return { ok: false, version, failure: this.notInstalled(status) };
    const said = `${status.stdout}\n${status.stderr}`.trim();
    const where = this.opts.codexHome ? ` (CODEX_HOME ${this.opts.codexHome})` : "";
    if (status.code !== 0 || /not logged in/i.test(said)) {
      return { ok: false, version, failure: summaryFailure(`Codex is not logged in${where}: run \`codex login\` in a terminal`, "auth") };
    }
    const identity = /chatgpt/i.test(said) ? "ChatGPT" : /api key/i.test(said) ? "API key: billed to the API" : said.split("\n")[0]?.slice(0, 80) || null;
    return { ok: true, version, identity };
  }

  async call(prompt: string, schema: unknown, model: string | null, effort: string, timeoutMs: number, callId: string | null): Promise<Structured> {
    const dir = join(this.opts.workDir, `codex-${process.pid}-${Date.now()}-${runSequence++}`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const schemaFile = join(dir, "schema.json");
      const lastFile = join(dir, "last.json");
      writeFileSync(schemaFile, JSON.stringify(schema), { mode: 0o600 });
      const args = [
        "exec",
        "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
        "--sandbox", "read-only", "--color", "never", "--json",
        "--output-schema", schemaFile,
        "-o", lastFile,
        ...(model ? ["-m", model] : []),
        "-c", `model_reasoning_effort=${JSON.stringify(effort)}`,
        "-c", `model_instructions_file=${JSON.stringify(this.opts.systemPromptFile)}`,
        ...CODEX_CONFIG.flatMap((entry) => ["-c", entry]),
        "-",
      ];
      const r = await this.deps.run({
        cmd: this.opts.path, args, stdin: prompt, cwd: this.opts.workDir, env: this.env(), timeoutMs,
        track: { workDir: this.opts.workDir, callId },
      });
      const now = this.deps.now();
      if (r.spawnError) return this.notInstalled(r);
      if (r.timedOut) return summaryFailure(`codex did not finish within ${Math.round(timeoutMs / 1000)} s`, "timeout");
      const events = parseCodexEvents(r.stdout);
      const usage: SummaryUsage = { provider: "codex", model: model ?? null, durationMs: r.durationMs };
      if (events.usage) {
        if (events.usage.input_tokens !== undefined) usage.inputTokens = events.usage.input_tokens;
        if (events.usage.cached_input_tokens !== undefined) usage.cachedInputTokens = events.usage.cached_input_tokens;
        if (events.usage.output_tokens !== undefined) usage.outputTokens = events.usage.output_tokens;
        if (events.usage.reasoning_output_tokens !== undefined) usage.thinkingTokens = events.usage.reasoning_output_tokens;
      }
      if (events.turnFailed !== null || r.code !== 0) {
        const message = events.turnFailed ?? [events.lastError, r.stderr.trim()].filter(Boolean).join("\n");
        const s = structuredOf(message);
        const c = s.status !== null || s.code !== null
          ? classifyFailure({ status: s.status, code: s.code, text: `${message}\n${r.stderr}` }, now)
          : classifyErrorText(`${message}\n${r.stderr}`, now) ?? { kind: "unknown" as const }; // cli_error only when the CLI said so
        return failureOf(`codex exited ${r.code ?? r.signal ?? "?"}${message ? `: ${message.slice(0, 300)}` : " with no output"}`, c);
      }
      if (events.unexpectedItems.length > 0) {
        return summaryFailure(`codex attempted ${[...new Set(events.unexpectedItems)].join(", ")} instead of answering`, "output_invalid");
      }
      let raw: string | null = null;
      try {
        raw = readFileSync(lastFile, "utf8");
      } catch {
        raw = events.lastMessage;
      }
      if (raw === null || raw.trim() === "") return summaryFailure("codex returned no final message", "output_invalid");
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        return summaryFailure(`codex output was not JSON: ${raw.trim().slice(0, 200)}`, "output_invalid");
      }
      return { ok: true, value, model: model ?? "codex", usage };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async run(req: SummaryRequest): Promise<SummaryResult> {
    const checked = await this.check();
    if (!checked.ok) return checked.failure;
    const effort = req.effort ?? this.opts.effort;
    const timeoutMs = adaptiveTimeoutMs(req.transcriptChars, this.opts.timeoutMs);
    const ask = async (model: string | null): Promise<SummaryResult> => {
      const res = await this.call(req.prompt, SUMMARY_SCHEMA, model, effort, timeoutMs, req.callId ?? null);
      if (!res.ok) return res;
      const summary = decodeSummary(res.value);
      if (summary === null) return summaryFailure("codex returned output that does not match the summary schema", "output_invalid");
      return { ok: true, summary, model: res.model, usage: res.usage };
    };
    return runWithModelFallback({
      key: JSON.stringify([this.configKey, checked.version, checked.identity]), primary: this.opts.model,
      fallback: this.opts.model === null ? undefined : null, beforeAttempt: req.beforeAttempt,
      deferred: this.deps.deferredFallback, run: ask,
    });
  }

  async probe(beforeAttempt?: () => void): Promise<{ ok: true } | SummaryFailure> {
    const checked = await this.check();
    if (!checked.ok) return checked.failure;
    beforeAttempt?.();
    const res = await this.call(PROBE_PROMPT, PROBE_SCHEMA, this.opts.model, "low", PROBE_TIMEOUT_MS, null);
    return res.ok ? { ok: true } : res;
  }
}

export { defaultCliDeps };
