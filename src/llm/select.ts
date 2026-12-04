// Which AI provider writes the notes: `llm_provider` names one, `none` turns notes off, and `auto` takes Claude Code
// when it is logged in, else Codex when it is (docs/design-v2.md §5, §7). When neither is logged in but one is
// installed, auto still resolves to it with its failed check, so the notes show as paused with the fix ("log in
// again"), never as off; off is only for a machine with neither CLI.

import type { Config } from "../config";
import { bundledPrompt } from "../paths";
import type { AiProvider, ProviderCheck, SummaryRequest, SummaryResult, Summarizer } from "../summarize/schema";
import { summaryFailure } from "../summarize/schema";
import { ClaudeCliProvider, defaultCliDeps, type CliProviderDeps } from "./claude-cli";
import { CodexCliProvider } from "./codex-cli";
import { OpenAiSummarizer, type FetchLike } from "./openai";

export type ProviderConfig = Pick<Config,
  | "llmProvider" | "claudePath" | "claudeModel" | "claudeEffort" | "claudeConfigDir" | "codexPath" | "codexModel"
  | "codexEffort" | "codexHome" | "aiEnv" | "allowPaidModels" | "llmBaseUrl" | "llmApiKey" | "llmModel" | "llmTimeoutMs">;

export interface ProviderDeps extends CliProviderDeps {
  fetch: FetchLike;
  /** cwd of AI CLI children: paths.llmWorkDir. */
  workDir: string;
  /** prompts/llm-system.md */
  systemPromptFile: string;
}

export function defaultProviderDeps(workDir: string, over: Partial<ProviderDeps> = {}): ProviderDeps {
  return { ...defaultCliDeps(), fetch, workDir, systemPromptFile: bundledPrompt("llm-system.md"), ...over };
}

export type Resolution =
  /**
   * `check`: the provider's check, when choosing it already ran one (auto): the caller need not run it again. It may
   * have failed (auto found the CLI logged out): the caller records it as the provider's state, with its fix.
   */
  | { kind: "ok"; provider: AiProvider; check?: ProviderCheck }
  /** Notes are off on purpose (none) or because neither CLI is installed (auto). */
  | { kind: "off"; provider: "none" | "auto"; reason: string }
  /** The configuration cannot work as it is (openai without its key). */
  | { kind: "error"; provider: string; reason: string };

export function makeProvider(cfg: ProviderConfig, name: "claude" | "codex" | "openai", deps: ProviderDeps): AiProvider | { error: string } {
  switch (name) {
    case "claude":
      return new ClaudeCliProvider({
        path: cfg.claudePath, model: cfg.claudeModel, effort: cfg.claudeEffort, configDir: cfg.claudeConfigDir, aiEnv: cfg.aiEnv,
        allowPaidModels: cfg.allowPaidModels, workDir: deps.workDir, systemPromptFile: deps.systemPromptFile, timeoutMs: cfg.llmTimeoutMs,
      }, deps);
    case "codex":
      return new CodexCliProvider({
        path: cfg.codexPath, model: cfg.codexModel, effort: cfg.codexEffort, codexHome: cfg.codexHome, aiEnv: cfg.aiEnv,
        workDir: deps.workDir, systemPromptFile: deps.systemPromptFile, timeoutMs: cfg.llmTimeoutMs,
      }, deps);
    case "openai":
      if (!cfg.llmApiKey || !cfg.llmModel) return { error: "llm_provider openai needs llm_api_key and llm_model" };
      return new OpenAiSummarizer({ baseUrl: cfg.llmBaseUrl, apiKey: cfg.llmApiKey, model: cfg.llmModel, timeoutMs: cfg.llmTimeoutMs }, deps.fetch, deps.now);
  }
}

export const NO_AI_FOUND = "Neither Claude Code nor Codex is installed: install one, run it in a terminal and log in";

/**
 * The provider for this configuration; `auto` asks `claude auth status`, then `codex login status` (no model call):
 * the first one logged in; else the first one installed, with its failed check (logged out: paused with the fix);
 * else off.
 */
export async function resolveProvider(cfg: ProviderConfig, deps: ProviderDeps): Promise<Resolution> {
  if (cfg.llmProvider === "none") return { kind: "off", provider: "none", reason: "AI notes are off (llm_provider is none)" };
  if (cfg.llmProvider !== "auto") {
    const made = makeProvider(cfg, cfg.llmProvider, deps);
    return "error" in made ? { kind: "error", provider: cfg.llmProvider, reason: made.error } : { kind: "ok", provider: made };
  }
  const claude = makeProvider(cfg, "claude", deps) as AiProvider;
  const claudeCheck = await claude.check();
  // Anything but "absent" or "logged out" is claude's to report (too old, a paid model): never switch silently.
  if (claudeCheck.ok || (claudeCheck.failure.kind !== "auth" && claudeCheck.failure.kind !== "not_installed")) {
    return { kind: "ok", provider: claude, check: claudeCheck };
  }
  const codex = makeProvider(cfg, "codex", deps) as AiProvider;
  const codexCheck = await codex.check();
  if (codexCheck.ok || (codexCheck.failure.kind !== "auth" && codexCheck.failure.kind !== "not_installed")) {
    return { kind: "ok", provider: codex, check: codexCheck };
  }
  // Nobody is logged in. An installed CLI that is only logged out is still the provider: its login expired, and the
  // user must hear "log in again", not that notes are off (Claude first, as above).
  if (claudeCheck.failure.kind === "auth") return { kind: "ok", provider: claude, check: claudeCheck };
  if (codexCheck.failure.kind === "auth") return { kind: "ok", provider: codex, check: codexCheck };
  return { kind: "off", provider: "auto", reason: NO_AI_FOUND };
}

/** A Summarizer that resolves `llm_provider` on first use (the CLI builds it synchronously). */
export class ResolvingSummarizer implements Summarizer {
  readonly managesAttempts = true as const;
  private resolution: Promise<Resolution> | null = null;

  constructor(private cfg: ProviderConfig, private deps: ProviderDeps) {}

  resolve(): Promise<Resolution> {
    this.resolution ??= resolveProvider(this.cfg, this.deps);
    return this.resolution;
  }

  async run(req: SummaryRequest): Promise<SummaryResult> {
    const r = await this.resolve();
    // A logged-out CLI fails like one found at run time: the provider-level failure with its fix, no child started.
    if (r.kind === "ok") return r.check !== undefined && !r.check.ok ? r.check.failure : r.provider.run(req);
    return summaryFailure(r.reason, r.kind === "off" ? "not_installed" : "cli_error");
  }
}
