import { expect, test } from "bun:test";
import { classifyErrorText, classifyFailure, parseRetryAt, parseRetryAfterHeader, zonedTimeToEpoch } from "../src/llm/classify";
import { buildChildEnv } from "../src/llm/env";
import { claudeFallbackModel, paidModelProblem } from "../src/llm/models";
import { NO_AI_FOUND, ResolvingSummarizer, resolveProvider, type ProviderDeps } from "../src/llm/select";
import { adaptiveTimeoutMs, scopeOf } from "../src/summarize/schema";
import { testConfig } from "./helpers";
import { claudeHandler, cliDeps, fakeRun, type FakeRun } from "./ai-fakes";

const NOW = new Date("2026-09-26T10:00:00.000Z"); // 13:00 in Moscow

test("error texts from the CLIs and the production log map onto kinds", () => {
  const cases: [string, string][] = [
    ["Not logged in · Please run /login", "auth"],
    ["Failed to authenticate: OAuth session expired and could not be refreshed", "auth"],
    ["Failed to authenticate. API Error: 403 Request not allowed", "auth"],
    ["OAuth token revoked · Please run /login", "auth"],
    ["Run in another terminal: security unlock-keychain", "auth"],
    ["Your access token could not be refreshed. Please log out and sign in again.", "auth"],
    ["unexpected status 401 Unauthorized: Missing bearer or basic authentication in header", "auth"],
    ["Could not refresh your login because another Claude Code process is refreshing it (or exited mid-refresh) · Try again in a minute", "overloaded"],
    ["You've hit your session limit · resets 3:30pm (Europe/Moscow)", "quota"],
    ["Usage limit reached", "quota"],
    ["You're out of extra usage", "quota"],
    ["You've hit your usage limit for gpt-6-astra. Switch to another model now", "quota"],
    ["To use Codex with your ChatGPT plan, upgrade to Plus", "plan_unsupported"],
    ["Fable 5 requires usage credits", "plan_unsupported"],
    ["Rate limit reached for requests", "rate_limited"],
    ['{"type":"error","error":{"type":"rate_limit_error"}}', "rate_limited"],
    ["Connection lost mid-response", "overloaded"],
    ["Connection closed mid-response", "overloaded"],
    ["Your computer went to sleep mid-response", "overloaded"],
    ["API Error: 529 {\"type\":\"overloaded_error\"}", "overloaded"],
    ["stream disconnected before completion", "overloaded"],
    ["We're currently experiencing high demand", "overloaded"],
    ["There's an issue with the selected model (claude-opus-9).", "model_unavailable"],
    ["The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.", "model_unavailable"],
    ["Prompt is too long", "prompt_too_long"],
    ["Error: --json-schema is not a valid JSON Schema: foo", "schema_rejected"],
    ["error: unknown option '--safe-mode'", "cli_error"],
    ["Error: System prompt file not found: /x/llm-system.md", "cli_error"],
  ];
  for (const [text, kind] of cases) expect([text, classifyErrorText(text, NOW)?.kind]).toEqual([text, kind]);
  expect(classifyErrorText("the model wrote a poem", NOW)).toBeNull();
  expect(classifyErrorText("", NOW)).toBeNull();
});

test("structured fields come first; an unmatched failure is unknown (transient, provider-level)", () => {
  expect(classifyFailure({ subtype: "error_max_structured_output_retries", text: "Usage limit reached" }).kind).toBe("structured_output_exhausted");
  expect(classifyFailure({ status: 401, text: "" }).kind).toBe("auth");
  expect(classifyFailure({ status: 429, text: "You've hit your weekly limit" }).kind).toBe("quota");
  expect(classifyFailure({ status: 429, text: "slow down" }).kind).toBe("rate_limited");
  expect(classifyFailure({ status: 404, text: "" }).kind).toBe("model_unavailable");
  expect(classifyFailure({ status: 529, text: "" }).kind).toBe("overloaded");
  expect(classifyFailure({ code: "usage_limit_reached", text: "" }).kind).toBe("quota");
  expect(classifyFailure({ code: "context_length_exceeded", text: "" }).kind).toBe("prompt_too_long");
  expect(classifyFailure({ text: "never seen before" }).kind).toBe("unknown");
  expect(classifyFailure({ status: 429, text: "busy", retryAfter: "30" }, NOW)).toEqual({ kind: "rate_limited", retryAt: NOW.getTime() + 30_000 });
});

test("scopes: only output, structured retries, prompt length and timeouts are the call's", () => {
  for (const kind of ["output_invalid", "structured_output_exhausted", "prompt_too_long", "timeout"] as const) expect(scopeOf(kind)).toBe("call");
  for (const kind of ["auth", "quota", "plan_unsupported", "rate_limited", "overloaded", "cli_error", "schema_rejected", "model_unavailable", "not_installed", "unknown"] as const) {
    expect(scopeOf(kind)).toBe("provider");
  }
});

test("reset times: relative, wall clock in a named zone, the next occurrence, and a date", () => {
  expect(parseRetryAt("try again in 20s", NOW)).toBe(NOW.getTime() + 20_000);
  expect(parseRetryAt("Please try again in 5 minutes", NOW)).toBe(NOW.getTime() + 300_000);
  expect(parseRetryAt("resets in 2 hours", NOW)).toBe(NOW.getTime() + 7_200_000);
  expect(parseRetryAt("You've hit your session limit · resets 3:30pm (Europe/Moscow)", NOW)).toBe(Date.parse("2026-09-26T12:30:00.000Z"));
  // already past today in Moscow (16:00 there): tomorrow
  expect(parseRetryAt("resets 3:30pm (Europe/Moscow)", new Date("2026-09-26T13:00:00.000Z"))).toBe(Date.parse("2026-09-27T12:30:00.000Z"));
  expect(parseRetryAt("resets Oct 1, 3pm (Europe/Moscow)", NOW)).toBe(Date.parse("2026-10-01T12:00:00.000Z"));
  expect(parseRetryAt("or try again at 3:45 PM.", NOW, "UTC")).toBe(Date.parse("2026-09-26T15:45:00.000Z"));
  expect(parseRetryAt("resets 9am (America/New_York)", NOW)).toBe(Date.parse("2026-09-26T13:00:00.000Z"));
  expect(parseRetryAt("try again 2 times", NOW)).toBeUndefined();
  expect(parseRetryAt("no time here", NOW)).toBeUndefined();
  expect(parseRetryAfterHeader("120", NOW)).toBe(NOW.getTime() + 120_000);
  expect(parseRetryAfterHeader(null, NOW)).toBeUndefined();
  // DST: 2:30 on the night New York springs forward does not exist; the conversion still lands within the hour
  const dst = zonedTimeToEpoch(2026, 3, 8, 3, 30, "America/New_York");
  expect(new Date(dst).toISOString()).toBe("2026-03-08T07:30:00.000Z");
});

test("codex usage limits with a date, or a compound wait, are quota with a reset; never a plan problem", () => {
  const dated = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 27th, 2026 3:05 PM.";
  expect(parseRetryAt(dated, NOW, "UTC")).toBe(Date.parse("2026-09-27T15:05:00.000Z"));
  expect(classifyErrorText(dated, NOW, "UTC")).toEqual({ kind: "quota", retryAt: Date.parse("2026-09-27T15:05:00.000Z") });
  expect(parseRetryAt("try again at Sep 27th, 2026 3:05 PM", NOW, "Europe/Moscow")).toBe(Date.parse("2026-09-27T12:05:00.000Z"));
  // a date already past says nothing about the next reset
  expect(parseRetryAt("try again at Sep 20th, 2026 3:05 PM", NOW, "UTC")).toBeUndefined();
  expect(parseRetryAt("try again in 2 days 3 hours", NOW)).toBe(NOW.getTime() + 2 * 86_400_000 + 3 * 3_600_000);
  expect(parseRetryAt("Please try again in 1 day, 4 hours and 30 minutes.", NOW)).toBe(NOW.getTime() + 86_400_000 + 4 * 3_600_000 + 30 * 60_000);
  expect(parseRetryAt("try again in 4h 30m", NOW)).toBe(NOW.getTime() + 4.5 * 3_600_000);
  expect(parseRetryAt("try again in 500ms", NOW)).toBe(NOW.getTime() + 500);
  expect(classifyErrorText("You've hit your usage limit. Upgrade to Plus to continue using Codex, or try again in 2 days 3 hours.", NOW))
    .toEqual({ kind: "quota", retryAt: NOW.getTime() + 2 * 86_400_000 + 3 * 3_600_000 });
  // no time given at all: still a usage limit that resets (1 h guess), not a plan to change
  expect(classifyErrorText("You've hit your usage limit. Upgrade to Pro to keep going.", NOW)).toEqual({ kind: "quota" });
  expect(classifyErrorText("To use Codex with your ChatGPT plan, upgrade to Plus", NOW)?.kind).toBe("plan_unsupported");
});

test("the adaptive timeout: 180 s + 4 s per 1000 characters, capped at 30 min, overridable", () => {
  expect(adaptiveTimeoutMs(0)).toBe(180_000);
  expect(adaptiveTimeoutMs(23_500)).toBe(180_000 + 24 * 4_000);
  expect(adaptiveTimeoutMs(10_000_000)).toBe(1_800_000);
  expect(adaptiveTimeoutMs(10_000, 5_000)).toBe(5_000);
});

test("buildChildEnv: one environment for claude and codex, from ai_env and config, never the caller's CLI settings", () => {
  const base = { HOME: "/home/u", USER: "u", PATH: "/usr/bin", LANG: "en_US.UTF-8", CLAUDE_CONFIG_DIR: "/from-shell", CODEX_HOME: "/from-shell", SECRET: "x", ANTHROPIC_API_KEY: "k" };
  const cfg = { aiEnv: { PATH: "/nix/bin:/usr/bin", HTTPS_PROXY: "http://proxy:3128", NODE_EXTRA_CA_CERTS: "/ca.pem", CLAUDE_CONFIG_DIR: "/captured", ANTHROPIC_API_KEY: "k2" }, claudeConfigDir: null, codexHome: "/codex-home" };
  const claude = buildChildEnv(cfg, "claude", base);
  expect(claude).toMatchObject({ HOME: "/home/u", USER: "u", LANG: "en_US.UTF-8", HTTPS_PROXY: "http://proxy:3128", NODE_EXTRA_CA_CERTS: "/ca.pem", CLAUDE_CONFIG_DIR: "/captured", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  expect(claude.PATH.split(":").slice(0, 2)).toEqual(["/nix/bin", "/usr/bin"]);
  expect(claude.PATH).toContain("/home/u/.local/bin");
  expect(claude.SECRET).toBeUndefined();
  expect(claude.ANTHROPIC_API_KEY).toBeUndefined();
  expect(claude.CODEX_HOME).toBeUndefined();
  expect(buildChildEnv({ ...cfg, claudeConfigDir: "/config-key" }, "claude", base).CLAUDE_CONFIG_DIR).toBe("/config-key");
  const codex = buildChildEnv({ aiEnv: { OPENAI_API_KEY: "o" }, claudeConfigDir: null, codexHome: "/codex-home" }, "codex", base);
  expect(codex.CODEX_HOME).toBe("/codex-home");
  expect(codex.OPENAI_API_KEY).toBeUndefined();
  expect(codex.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
});

test("the paid-model allowlist and the fallback model", () => {
  for (const model of ["best", "fable", "Fable", "fable[1m]", "opus[1m]", "sonnet[1m]", "opusplan"]) expect(paidModelProblem(model, false)).not.toBeNull();
  for (const model of ["opus", "sonnet", "haiku", "claude-opus-5-5"]) expect(paidModelProblem(model, false)).toBeNull();
  expect(paidModelProblem("best", true)).toBeNull();
  expect(claudeFallbackModel("opus")).toBe("sonnet");
  expect(claudeFallbackModel("sonnet")).toBeNull();
});

function providerDeps(claudeAuth: Record<string, unknown> | null | "missing", codexLogin: "in" | "out" | "missing"): ProviderDeps {
  const run = fakeRun((spec) => {
    if (spec.cmd === "claude") {
      if (claudeAuth === "missing") return { code: null, spawnError: { code: "ENOENT", message: "none" } };
      return claudeHandler({ auth: claudeAuth })(spec);
    }
    if (codexLogin === "missing") return { code: null, spawnError: { code: "ENOENT", message: "none" } };
    if (spec.args[0] === "--version") return { stdout: "codex-cli 0.154.0" };
    if (spec.args[0] === "exec") return { stdout: "--ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --output-schema --output-last-message --json --sandbox --color" };
    return codexLogin === "in" ? { stderr: "Logged in using ChatGPT" } : { code: 1, stderr: "Not logged in" };
  });
  return { ...cliDeps(run), fetch: (async () => new Response("")) as unknown as typeof fetch, workDir: "/w", systemPromptFile: "/s" };
}

test("llm_provider auto: claude when logged in, else codex when logged in, else off; none is off; openai needs its key", async () => {
  const cfg = testConfig();
  expect(cfg.llmProvider).toBe("auto");
  const claude = await resolveProvider(cfg, providerDeps(undefined as never, "in"));
  expect(claude.kind === "ok" && claude.provider.name).toBe("claude");
  const codex = await resolveProvider(cfg, providerDeps(null, "in"));
  expect(codex.kind === "ok" && codex.provider.name).toBe("codex");
  const codexOnly = await resolveProvider(cfg, providerDeps("missing", "in"));
  expect(codexOnly.kind === "ok" && codexOnly.provider.name).toBe("codex");
  expect(await resolveProvider(cfg, providerDeps("missing", "missing"))).toEqual({ kind: "off", provider: "auto", reason: NO_AI_FOUND });
  expect(await resolveProvider(testConfig({ llmProvider: "none" }), providerDeps(null, "in"))).toMatchObject({ kind: "off", provider: "none" });
  expect(await resolveProvider(testConfig({ llmProvider: "openai" }), providerDeps(null, "in"))).toEqual({ kind: "error", provider: "openai", reason: "llm_provider openai needs llm_api_key and llm_model" });
  const explicit = await resolveProvider(testConfig({ llmProvider: "codex" }), providerDeps(null, "out"));
  expect(explicit.kind === "ok" && explicit.provider.name).toBe("codex"); // named explicitly: its own check reports the login
});

test("llm_provider auto with an expired login: the installed CLI with its failed check (paused, with the fix), never off", async () => {
  const cfg = testConfig();
  const outcome = async (claude: Record<string, unknown> | null | "missing", codex: "in" | "out" | "missing") => {
    const r = await resolveProvider(cfg, providerDeps(claude, codex));
    return r.kind !== "ok" ? r : { kind: r.kind, provider: r.provider.name, check: r.check?.ok ? "ok" : r.check?.failure.kind, message: r.check?.ok ? null : r.check?.failure.message };
  };
  // claude logged out, no codex: claude, paused
  expect(await outcome(null, "missing")).toEqual({ kind: "ok", provider: "claude", check: "auth", message: "Claude is not logged in: run `claude` in a terminal and log in" });
  // both logged out: claude first
  expect(await outcome(null, "out")).toMatchObject({ kind: "ok", provider: "claude", check: "auth" });
  // no claude, codex logged out: codex, paused
  expect(await outcome("missing", "out")).toMatchObject({ kind: "ok", provider: "codex", check: "auth", message: expect.stringContaining("codex login") });
  // a logged-in one still wins over a logged-out one
  expect(await outcome(null, "in")).toMatchObject({ kind: "ok", provider: "codex", check: "ok" });
  // the CLI's summarizer fails at once with the fix, without starting a child
  const deps = providerDeps(null, "missing");
  const summarizer = new ResolvingSummarizer(cfg, deps);
  const before = (deps.run as FakeRun).specs.length;
  expect(await summarizer.run({ prompt: "p", transcriptChars: 1 })).toMatchObject({ ok: false, kind: "auth", scope: "provider" });
  expect((deps.run as FakeRun).specs.slice(before).some((spec) => spec.args.includes("-p"))).toBe(false);
});
