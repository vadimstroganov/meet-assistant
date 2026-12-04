// `claude -p` on the user's Claude subscription (docs/design-v2.md §7; scratchpad ai-cli-probe §2, §4.2). Every run is
// isolated from the user's Claude Code setup: --safe-mode (no CLAUDE.md, skills, plugins, hooks), no session file, our
// own system prompt, no tools, no MCP servers, no slash commands, and the output constrained by --json-schema and read
// only from `structured_output`. Before each run: `--version` (feature detection is cached per path and version) and
// `claude auth status`, so a logged-out CLI costs nothing and a too-old one says "update Claude Code" instead of
// silently running without isolation.

import type { Env } from "../paths";
import {
  adaptiveTimeoutMs, decodeSummary, PROBE_PROMPT, PROBE_SCHEMA, summaryFailure, SUMMARY_SCHEMA,
  type AiProvider, type ProviderCheck, type SummaryFailure, type SummaryRequest, type SummaryResult, type SummaryUsage,
} from "../summarize/schema";
import { classifyErrorText, classifyFailure, failureOf } from "./classify";
import { buildChildEnv } from "./env";
import { claudeFallbackModel, paidModelProblem, runWithModelFallback, type DeferredModelFallback } from "./models";
import { runChild as defaultRunChild, type ChildResult, type RunChild } from "./process";

export interface ClaudeCliOpts {
  path: string;
  model: string;
  effort: string;
  configDir: string | null;
  aiEnv: Record<string, string>;
  allowPaidModels: boolean;
  /** cwd of every run (`state/llm-work`): never the user's project, never `/`. */
  workDir: string;
  /** prompts/llm-system.md */
  systemPromptFile: string;
  /** llm_timeout_ms; null: adaptive. */
  timeoutMs: number | null;
}

export interface CliProviderDeps {
  /** Shared by successive providers in the daemon, which checks current configuration on each pass. */
  deferredFallback?: DeferredModelFallback;
  run: RunChild;
  now: () => Date;
  /** The environment the child's neutral variables come from. */
  baseEnv: Env;
  /** Feature detection results per `<path>\0<version>`: the flags that are missing. */
  features: Map<string, string[]>;
}

/** The isolation flags a run cannot do without. */
export const CLAUDE_REQUIRED_FLAGS = ["--safe-mode", "--no-session-persistence", "--system-prompt-file"] as const;

const CHECK_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 120_000;
const sharedFeatures = new Map<string, string[]>();

export function defaultCliDeps(over: Partial<CliProviderDeps> = {}): CliProviderDeps {
  return { run: defaultRunChild, now: () => new Date(), baseEnv: process.env as Env, features: sharedFeatures, ...over };
}

/** A child that could not start: not installed (missing, not executable) or something else about the machine. */
export function spawnFailure(product: string, key: string, path: string, result: ChildResult): SummaryFailure {
  const code = result.spawnError?.code ?? "error";
  if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") {
    return summaryFailure(`${product} was not found at "${path}" (${code}): install it, or set ${key}`, "not_installed");
  }
  return summaryFailure(`cannot start ${product} at "${path}": ${result.spawnError?.message ?? code}`, "cli_error");
}

export function parseVersion(text: string): string | null {
  return /\d+\.\d+\.\d+(?:[-+.\w]*)?/.exec(text)?.[0] ?? null;
}

export interface ClaudeAuth {
  loggedIn: boolean;
  email?: string;
  subscriptionType?: string;
  authMethod?: string;
  orgName?: string;
}

/** `claude auth status` JSON, or null when it is not JSON. */
export function parseClaudeAuth(stdout: string): ClaudeAuth | null {
  try {
    const value = JSON.parse(stdout.trim()) as Record<string, unknown>;
    if (typeof value !== "object" || value === null || typeof value.loggedIn !== "boolean") return null;
    const str = (key: string) => (typeof value[key] === "string" && value[key] !== "" ? value[key] as string : undefined);
    return { loggedIn: value.loggedIn, email: str("email"), subscriptionType: str("subscriptionType"), authMethod: str("authMethod"), orgName: str("orgName") };
  } catch {
    return null;
  }
}

/** "a@b.c (max)", with a note when the login bills the API instead of a subscription. */
export function claudeIdentity(auth: ClaudeAuth): string {
  let text = auth.email ?? "unknown account";
  if (auth.subscriptionType) text += ` (${auth.subscriptionType})`;
  if (auth.authMethod && auth.authMethod !== "claude.ai") text += `, ${auth.authMethod}: billed to the API`;
  return text;
}

export interface ClaudeEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  api_error_status?: number | null;
  result?: unknown;
  structured_output?: unknown;
  duration_ms?: number;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
    output_tokens_details?: { thinking_tokens?: number };
  };
  modelUsage?: Record<string, { outputTokens?: number }>;
  model?: string;
}

/** The `--output-format json` result object: the whole stdout, or the last line that is a `result` object. */
export function parseClaudeEnvelope(stdout: string): ClaudeEnvelope | null {
  const text = stdout.trim();
  if (!text) return null;
  const asEnvelope = (candidate: string): ClaudeEnvelope | null => {
    try {
      const value = JSON.parse(candidate) as unknown;
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value as ClaudeEnvelope : null;
    } catch {
      return null;
    }
  };
  const whole = asEnvelope(text);
  if (whole !== null) return whole;
  for (const line of text.split("\n").reverse()) {
    const candidate = asEnvelope(line.trim());
    if (candidate !== null && candidate.type === "result") return candidate;
  }
  return null;
}

/** The model that did the work: the modelUsage key with the most output (a fallback run lists two). */
export function envelopeModel(env: ClaudeEnvelope): string | null {
  const entries = Object.entries(env.modelUsage ?? {});
  if (entries.length === 0) return typeof env.model === "string" ? env.model : null;
  entries.sort((a, b) => (b[1]?.outputTokens ?? 0) - (a[1]?.outputTokens ?? 0));
  return entries[0]![0];
}

export function envelopeUsage(env: ClaudeEnvelope, measuredMs: number): SummaryUsage {
  const u = env.usage ?? {};
  const usage: SummaryUsage = { provider: "claude", model: envelopeModel(env), durationMs: env.duration_ms ?? measuredMs };
  if (u.input_tokens !== undefined) usage.inputTokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  if (u.cache_read_input_tokens !== undefined) usage.cachedInputTokens = u.cache_read_input_tokens;
  if (u.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
  if (u.output_tokens_details?.thinking_tokens !== undefined) usage.thinkingTokens = u.output_tokens_details.thinking_tokens;
  if (typeof env.total_cost_usd === "number") usage.costUsd = env.total_cost_usd;
  return usage;
}

type Structured = { ok: true; value: unknown; model: string | null; usage: SummaryUsage } | SummaryFailure;

export class ClaudeCliProvider implements AiProvider {
  readonly managesAttempts = true as const;
  readonly name = "claude" as const;

  constructor(readonly opts: ClaudeCliOpts, private readonly deps: CliProviderDeps = defaultCliDeps()) {}

  get configKey(): string {
    const o = this.opts;
    return ["claude", o.path, o.model, o.effort, o.configDir ?? "", o.allowPaidModels ? "paid" : ""].join("|");
  }

  private env(): Record<string, string> {
    return buildChildEnv({ aiEnv: this.opts.aiEnv, claudeConfigDir: this.opts.configDir, codexHome: null }, "claude", this.deps.baseEnv);
  }

  private quick(args: string[], stdin?: string): Promise<ChildResult> {
    return this.deps.run({ cmd: this.opts.path, args, stdin, cwd: this.opts.workDir, env: this.env(), timeoutMs: CHECK_TIMEOUT_MS });
  }

  private notInstalled(result: ChildResult): SummaryFailure {
    return spawnFailure("Claude Code", "claude_path", this.opts.path, result);
  }

  /** The required flags this CLI lacks: `--help` first, then a dry run with no input for any flag help did not list. */
  private async missingFlags(version: string): Promise<string[]> {
    const key = `${this.opts.path}\0${version}`;
    const cached = this.deps.features.get(key);
    if (cached !== undefined) return cached;
    const help = await this.quick(["--help"]);
    let missing: string[] = CLAUDE_REQUIRED_FLAGS.filter((flag) => !`${help.stdout}\n${help.stderr}`.includes(flag));
    if (missing.length > 0) {
      // Hidden flags are not in --help. With no prompt the CLI stops before any model call, after parsing the options.
      const args = ["-p", "--output-format", "json"];
      for (const flag of missing) args.push(...(flag === "--system-prompt-file" ? [flag, this.opts.systemPromptFile] : [flag]));
      const dry = await this.quick(args, "");
      const refused = `${dry.stdout}\n${dry.stderr}`;
      missing = missing.filter((flag) => new RegExp(`unknown option '?${flag}`, "i").test(refused));
    }
    this.deps.features.set(key, missing);
    return missing;
  }

  async check(): Promise<ProviderCheck> {
    const paid = paidModelProblem(this.opts.model, this.opts.allowPaidModels);
    if (paid !== null) return { ok: false, failure: summaryFailure(paid, "model_unavailable") };
    const versionRun = await this.quick(["--version"]);
    if (versionRun.spawnError) return { ok: false, failure: this.notInstalled(versionRun) };
    const version = parseVersion(versionRun.stdout);
    if (versionRun.code !== 0 || version === null) {
      const detail = (versionRun.stderr || versionRun.stdout).trim().slice(0, 200);
      return { ok: false, failure: summaryFailure(`\`${this.opts.path} --version\` failed${detail ? `: ${detail}` : ""}`, "cli_error") };
    }
    const missing = await this.missingFlags(version);
    if (missing.length > 0) {
      return {
        ok: false,
        version,
        failure: summaryFailure(`Claude Code ${version} lacks ${missing.join(", ")}: update Claude Code (run \`claude update\`)`, "cli_error"),
      };
    }
    const status = await this.quick(["auth", "status"]);
    if (status.spawnError) return { ok: false, version, failure: this.notInstalled(status) };
    const auth = parseClaudeAuth(status.stdout);
    const where = this.opts.configDir ? ` (CLAUDE_CONFIG_DIR ${this.opts.configDir})` : "";
    if ((auth !== null && !auth.loggedIn) || (auth === null && status.code !== 0)) {
      return { ok: false, version, failure: summaryFailure(`Claude is not logged in${where}: run \`claude\` in a terminal and log in`, "auth") };
    }
    return { ok: true, version, identity: auth === null ? null : claudeIdentity(auth) };
  }

  /** One `claude -p` run with a schema; the value is the raw structured_output. */
  async call(prompt: string, schema: unknown, model: string, effort: string, timeoutMs: number, callId: string | null, internalFallback = true): Promise<Structured> {
    const fallback = claudeFallbackModel(model);
    const args = [
      "-p",
      "--output-format", "json",
      "--model", model,
      ...(internalFallback && fallback ? ["--fallback-model", fallback] : []),
      "--effort", effort,
      "--safe-mode",
      "--no-session-persistence",
      "--system-prompt-file", this.opts.systemPromptFile,
      "--tools", "",
      "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}',
      "--disable-slash-commands",
      "--json-schema", JSON.stringify(schema),
    ];
    const r = await this.deps.run({
      cmd: this.opts.path, args, stdin: prompt, cwd: this.opts.workDir, env: this.env(), timeoutMs,
      track: { workDir: this.opts.workDir, callId },
    });
    const now = this.deps.now();
    if (r.spawnError) return this.notInstalled(r);
    if (r.timedOut) return summaryFailure(`claude did not finish within ${Math.round(timeoutMs / 1000)} s`, "timeout");
    const env = parseClaudeEnvelope(r.stdout);
    if (env === null) {
      const text = `${r.stderr}\n${r.code === 0 ? "" : r.stdout}`.trim();
      if (r.code === 0 && r.stdout.trim()) return summaryFailure(`claude output was not JSON: ${r.stdout.trim().slice(0, 200)}`, "output_invalid");
      const found = classifyErrorText(text, now);
      const message = `claude exited ${r.code ?? r.signal ?? "?"}${text ? `: ${text.slice(0, 300)}` : " with no output"}`;
      // An exit nothing recognises is `unknown` (transient: 5 min, 15 min...); cli_error (6 h) needs the CLI to have
      // said so (unknown option, unexpected argument...).
      return failureOf(message, found ?? { kind: "unknown" });
    }
    if (env.is_error === true || (env.subtype !== undefined && env.subtype !== "success")) {
      const errorText = [typeof env.result === "string" ? env.result : "", r.stderr].filter(Boolean).join("\n");
      const c = classifyFailure({ status: env.api_error_status ?? null, subtype: env.subtype ?? null, text: errorText }, now);
      return failureOf(errorText || `claude reported ${env.subtype ?? "an error"}`, c);
    }
    const value = env.structured_output;
    if (typeof value !== "object" || value === null) return summaryFailure("claude did not return structured_output", "output_invalid");
    return { ok: true, value, model: envelopeModel(env), usage: envelopeUsage(env, r.durationMs) };
  }

  async run(req: SummaryRequest): Promise<SummaryResult> {
    const checked = await this.check();
    if (!checked.ok) return checked.failure;
    const effort = req.effort ?? this.opts.effort;
    const timeoutMs = adaptiveTimeoutMs(req.transcriptChars, this.opts.timeoutMs);
    const ask = async (model: string): Promise<SummaryResult> => {
      const res = await this.call(req.prompt, SUMMARY_SCHEMA, model, effort, timeoutMs, req.callId ?? null, !req.beforeAttempt);
      if (!res.ok) return res;
      const summary = decodeSummary(res.value);
      if (summary === null) return summaryFailure("claude returned output that does not match the summary schema", "output_invalid");
      return { ok: true, summary, model: res.model, usage: res.usage };
    };
    return runWithModelFallback({
      key: JSON.stringify([this.configKey, checked.version, checked.identity]), primary: this.opts.model,
      fallback: claudeFallbackModel(this.opts.model) ?? undefined, beforeAttempt: req.beforeAttempt,
      deferred: this.deps.deferredFallback, fallbackOnOverload: !!req.beforeAttempt, run: ask,
    });
  }

  async probe(beforeAttempt?: () => void): Promise<{ ok: true } | SummaryFailure> {
    const checked = await this.check();
    if (!checked.ok) return checked.failure;
    beforeAttempt?.();
    const res = await this.call(PROBE_PROMPT, PROBE_SCHEMA, this.opts.model, "low", PROBE_TIMEOUT_MS, null, !beforeAttempt);
    return res.ok ? { ok: true } : res;
  }
}
