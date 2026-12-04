import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeCliProvider, claudeIdentity, envelopeModel, envelopeUsage, parseClaudeAuth, parseClaudeEnvelope, type ClaudeCliOpts,
} from "../src/llm/claude-cli";
import { runChild } from "../src/llm/process";
import { SUMMARY_SCHEMA } from "../src/summarize/schema";
import {
  claudeEnvelope, claudeHandler, cliDeps, DEAD_PROXY, fakeRun, parseEnv, scriptClaude, SUMMARY,
} from "./ai-fakes";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-claude-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const OPTS: ClaudeCliOpts = {
  path: "/opt/claude/bin/claude", model: "opus", effort: "medium", configDir: "/home/u/.claude-work",
  aiEnv: { PATH: "/custom/bin", ANTHROPIC_API_KEY: "sk-must-not-leak", ...DEAD_PROXY }, allowPaidModels: false,
  workDir: "/data/state/llm-work", systemPromptFile: "/app/prompts/llm-system.md", timeoutMs: null,
};
const REQ = { prompt: "THE PROMPT", transcriptChars: 25_000, callId: "meet:abc" };

test("the run uses exactly the isolated argv of docs/design-v2.md §7, the prompt on stdin, llm-work as cwd", async () => {
  const run = fakeRun(claudeHandler());
  const result = await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: true, summary: SUMMARY, model: "claude-opus-5-5" });
  const main = run.specs.find((s) => s.args[0] === "-p")!;
  expect(main.cmd).toBe("/opt/claude/bin/claude");
  expect(main.args).toEqual([
    "-p", "--output-format", "json", "--model", "opus", "--fallback-model", "sonnet", "--effort", "medium",
    "--safe-mode", "--no-session-persistence", "--system-prompt-file", "/app/prompts/llm-system.md",
    "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands",
    "--json-schema", JSON.stringify(SUMMARY_SCHEMA),
  ]);
  expect(main.stdin).toBe("THE PROMPT");
  expect(main.cwd).toBe("/data/state/llm-work");
  expect(main.track).toEqual({ workDir: "/data/state/llm-work", callId: "meet:abc" });
  expect(main.timeoutMs).toBe(180_000 + 25 * 4_000); // adaptive: 180 s + 4 s per 1000 characters
  // the checks before it: version, help (once per path+version), auth status
  expect(run.specs.map((s) => s.args.slice(0, 2).join(" "))).toEqual(["--version", "--help", "auth status", `-p --output-format`]);
});

test("the child environment: ai_env on top of a neutral base, CLAUDE_CONFIG_DIR from config, API keys stripped", async () => {
  const run = fakeRun(claudeHandler());
  await new ClaudeCliProvider(OPTS, cliDeps(run, { baseEnv: { HOME: "/home/u", PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/inherited", ANTHROPIC_AUTH_TOKEN: "t", CLAUDECODE: "1" } })).run(REQ);
  const env = run.specs.find((s) => s.args[0] === "-p")!.env;
  expect(env.HOME).toBe("/home/u");
  expect(env.PATH.startsWith("/custom/bin:")).toBe(true);
  expect(env.CLAUDE_CONFIG_DIR).toBe("/home/u/.claude-work");
  expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  expect(env.HTTPS_PROXY).toBe(DEAD_PROXY.HTTPS_PROXY);
  for (const leaked of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE"]) expect(env[leaked]).toBeUndefined();
  // the same environment for the checks
  expect(run.specs[0]!.env).toEqual(env);
});

test("llm_timeout_ms overrides the adaptive timeout, which is capped at 30 minutes", async () => {
  const fixed = fakeRun(claudeHandler());
  await new ClaudeCliProvider({ ...OPTS, timeoutMs: 42_000 }, cliDeps(fixed)).run(REQ);
  expect(fixed.specs.find((s) => s.args[0] === "-p")!.timeoutMs).toBe(42_000);
  const huge = fakeRun(claudeHandler());
  await new ClaudeCliProvider(OPTS, cliDeps(huge)).run({ ...REQ, transcriptChars: 5_000_000 });
  expect(huge.specs.find((s) => s.args[0] === "-p")!.timeoutMs).toBe(30 * 60_000);
});

test("feature detection is cached per path and version and redone when the CLI updates", async () => {
  let version = "2.1.280";
  const run = fakeRun((spec) => claudeHandler({ version })(spec));
  const deps = cliDeps(run);
  const provider = new ClaudeCliProvider(OPTS, deps);
  await provider.run(REQ);
  await provider.run(REQ);
  expect(run.specs.filter((s) => s.args[0] === "--help")).toHaveLength(1);
  version = "2.1.300";
  await provider.run(REQ);
  expect(run.specs.filter((s) => s.args[0] === "--help")).toHaveLength(2);
});

test("a CLI without the isolation flags refuses with 'update Claude Code' and never runs a summary", async () => {
  const run = fakeRun((spec) => {
    if (spec.args[0] === "-p" && spec.stdin === "") return { code: 1, stderr: "error: unknown option '--safe-mode'" };
    return claudeHandler({ version: "2.0.1", help: "  --no-session-persistence\n  --system-prompt-file <file>\n" })(spec);
  });
  const result = await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "cli_error", scope: "provider" });
  if (!result.ok) expect(result.message).toBe("Claude Code 2.0.1 lacks --safe-mode: update Claude Code (run `claude update`)");
  expect(run.specs.some((s) => s.args[0] === "-p" && s.stdin === "THE PROMPT")).toBe(false);
});

test("a flag missing from --help but accepted by a dry run (no prompt, no model call) counts as present", async () => {
  const run = fakeRun((spec) => {
    if (spec.args[0] === "-p" && spec.stdin === "") return { code: 1, stderr: "Error: Input must be provided either through stdin or as a prompt argument when using --print" };
    return claudeHandler({ help: "  --no-session-persistence\n  --system-prompt-file <file>\n" })(spec);
  });
  const result = await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ);
  expect(result.ok).toBe(true);
  const dry = run.specs.find((s) => s.args[0] === "-p" && s.stdin === "")!;
  expect(dry.args).toEqual(["-p", "--output-format", "json", "--safe-mode"]);
});

test("logged out: an auth failure from `claude auth status`, before any model call", async () => {
  const run = fakeRun(claudeHandler({ auth: null }));
  const result = await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "auth", scope: "provider" });
  if (!result.ok) expect(result.message).toBe("Claude is not logged in (CLAUDE_CONFIG_DIR /home/u/.claude-work): run `claude` in a terminal and log in");
  expect(run.specs.some((s) => s.args[0] === "-p")).toBe(false);
});

test("not installed: ENOENT is not_installed with the fix", async () => {
  const run = fakeRun(() => ({ code: null, spawnError: { code: "ENOENT", message: "no such file" } }));
  const result = await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "not_installed", scope: "provider" });
  if (!result.ok) expect(result.message).toContain("set claude_path");
});

test("a spawn failure other than a missing binary is a cli_error that says what happened", async () => {
  const run = fakeRun(() => ({ code: null, spawnError: { code: "EMFILE", message: "too many open files" } }));
  const result = await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "cli_error", scope: "provider" });
  if (!result.ok) expect(result.message).toBe('cannot start Claude Code at "/opt/claude/bin/claude": too many open files');
});

test("paid-only models are refused before anything runs unless allow_paid_models", async () => {
  for (const model of ["best", "fable", "opus[1m]", "sonnet[1m]", "opusplan"]) {
    const run = fakeRun(claudeHandler());
    const result = await new ClaudeCliProvider({ ...OPTS, model }, cliDeps(run)).run(REQ);
    expect(result).toMatchObject({ ok: false, kind: "model_unavailable", scope: "provider" });
    expect(run.specs).toHaveLength(0);
  }
  const allowed = fakeRun(claudeHandler());
  expect((await new ClaudeCliProvider({ ...OPTS, model: "opus[1m]", allowPaidModels: true }, cliDeps(allowed)).run(REQ)).ok).toBe(true);
});

test("error envelopes are classified from their structured fields and error text", async () => {
  const cases: { envelope: Record<string, unknown>; kind: string; scope: string }[] = [
    { envelope: { subtype: "success", is_error: true, result: "Not logged in · Please run /login", structured_output: null }, kind: "auth", scope: "provider" },
    { envelope: { subtype: "success", is_error: true, api_error_status: 401, result: "Failed to authenticate: OAuth session expired and could not be refreshed", structured_output: null }, kind: "auth", scope: "provider" },
    { envelope: { subtype: "error_max_structured_output_retries", is_error: true, result: "", structured_output: null }, kind: "structured_output_exhausted", scope: "call" },
    { envelope: { subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your session limit · resets 3:30pm (Europe/Moscow)", structured_output: null }, kind: "quota", scope: "provider" },
    { envelope: { subtype: "success", is_error: true, api_error_status: 529, result: "API Error: 529 overloaded_error", structured_output: null }, kind: "overloaded", scope: "provider" },
    { envelope: { subtype: "success", is_error: true, result: "Prompt is too long", structured_output: null }, kind: "prompt_too_long", scope: "call" },
    { envelope: { subtype: "error_during_execution", is_error: true, result: "Your computer went to sleep mid-response", structured_output: null }, kind: "overloaded", scope: "provider" },
    { envelope: { subtype: "success", is_error: true, result: "something nobody has seen before", structured_output: null }, kind: "unknown", scope: "provider" },
  ];
  for (const c of cases) {
    const run = fakeRun(claudeHandler({ run: () => ({ code: 1, stdout: claudeEnvelope(c.envelope) }) }));
    const result = await new ClaudeCliProvider({ ...OPTS, model: "sonnet" }, cliDeps(run)).run(REQ);
    expect(result).toMatchObject({ ok: false, kind: c.kind, scope: c.scope });
  }
});

test("a quota failure carries the reset time from the message, in the zone it names", async () => {
  const run = fakeRun(claudeHandler({ run: () => ({ code: 1, stdout: claudeEnvelope({ is_error: true, api_error_status: 429, result: "You've hit your session limit · resets 3:30pm (Europe/Moscow)", structured_output: null }) }) }));
  const result = await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ);
  // now is 2026-09-26T10:00Z = 13:00 in Moscow; 15:30 Moscow is 12:30Z
  expect(result).toMatchObject({ ok: false, kind: "quota", retryAt: Date.parse("2026-09-26T12:30:00.000Z") });
});

test("the words 'usage limit' or '503' in a meeting are model output, never an error", async () => {
  const talk = { ...SUMMARY, overview: "- **Limits**: we hit the usage limit and got 503 errors; rate limit reached" };
  const run = fakeRun(claudeHandler({ run: () => ({ stdout: claudeEnvelope({ structured_output: talk, result: JSON.stringify(talk) }) }) }));
  expect((await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ)).ok).toBe(true);
});

test("a timeout is per call; a missing or malformed structured_output is output_invalid", async () => {
  const timeout = await new ClaudeCliProvider(OPTS, cliDeps(fakeRun(claudeHandler({ run: () => ({ code: null, signal: "SIGTERM", timedOut: true }) })))).run(REQ);
  expect(timeout).toMatchObject({ ok: false, kind: "timeout", scope: "call" });
  const missing = await new ClaudeCliProvider(OPTS, cliDeps(fakeRun(claudeHandler({ run: () => ({ stdout: claudeEnvelope({ structured_output: null }) }) })))).run(REQ);
  expect(missing).toMatchObject({ ok: false, kind: "output_invalid", scope: "call" });
  const shape = await new ClaudeCliProvider(OPTS, cliDeps(fakeRun(claudeHandler({ run: () => ({ stdout: claudeEnvelope({ structured_output: { overview: 1 } }) }) })))).run(REQ);
  expect(shape).toMatchObject({ ok: false, kind: "output_invalid", scope: "call" });
  const garbage = await new ClaudeCliProvider(OPTS, cliDeps(fakeRun(claudeHandler({ run: () => ({ stdout: "Segmentation fault" }) })))).run(REQ);
  expect(garbage).toMatchObject({ ok: false, kind: "output_invalid", scope: "call" });
  const empty = await new ClaudeCliProvider(OPTS, cliDeps(fakeRun(claudeHandler({ run: () => ({ code: 1, stderr: "error: unknown option '--disable-slash-commands'" }) })))).run(REQ);
  expect(empty).toMatchObject({ ok: false, kind: "cli_error", scope: "provider" });
  // a crash nothing recognises is unknown: transient, 5 min / 15 min / 1 h / 3 h, not a 6-hour pause
  const crash = await new ClaudeCliProvider(OPTS, cliDeps(fakeRun(claudeHandler({ run: () => ({ code: 1, stderr: "Error: Cannot read properties of undefined (reading 'x')" }) })))).run(REQ);
  expect(crash).toMatchObject({ ok: false, kind: "unknown", scope: "provider" });
  const silent = await new ClaudeCliProvider(OPTS, cliDeps(fakeRun(claudeHandler({ run: () => ({ code: 1 }) })))).run(REQ);
  expect(silent).toMatchObject({ ok: false, kind: "unknown", scope: "provider" });
});

test("an unavailable model is retried once with sonnet", async () => {
  const models: string[] = [];
  const run = fakeRun(claudeHandler({
    run: (spec) => {
      const model = spec.args[spec.args.indexOf("--model") + 1]!;
      models.push(model);
      return model === "opus"
        ? { code: 1, stdout: claudeEnvelope({ is_error: true, api_error_status: 404, result: "There's an issue with the selected model (opus).", structured_output: null }) }
        : { stdout: claudeEnvelope() };
    },
  }));
  expect((await new ClaudeCliProvider(OPTS, cliDeps(run)).run(REQ)).ok).toBe(true);
  expect(models).toEqual(["opus", "sonnet"]);
  const sonnet = fakeRun(claudeHandler());
  await new ClaudeCliProvider({ ...OPTS, model: "sonnet" }, cliDeps(sonnet)).run(REQ);
  expect(sonnet.specs.find((s) => s.args[0] === "-p")!.args).not.toContain("--fallback-model");
});

test("an effort override (a call that timed out twice) replaces the configured effort", async () => {
  const run = fakeRun(claudeHandler());
  await new ClaudeCliProvider(OPTS, cliDeps(run)).run({ ...REQ, effort: "low" });
  const args = run.specs.find((s) => s.args[0] === "-p")!.args;
  expect(args[args.indexOf("--effort") + 1]).toBe("low");
});

test("check() reports the account the CLI is logged into; the probe is one tiny low-effort call", async () => {
  const run = fakeRun(claudeHandler({ auth: { loggedIn: true, authMethod: "console", subscriptionType: "pro", email: "a@b.c" } }));
  const provider = new ClaudeCliProvider(OPTS, cliDeps(run));
  expect(await provider.check()).toEqual({ ok: true, version: "2.1.280", identity: "a@b.c (pro), console: billed to the API" });
  const probe = fakeRun(claudeHandler({ run: () => ({ stdout: claudeEnvelope({ structured_output: { ok: true } }) }) }));
  expect(await new ClaudeCliProvider(OPTS, cliDeps(probe)).probe()).toEqual({ ok: true });
  const call = probe.specs.find((s) => s.args[0] === "-p")!;
  expect(call.args[call.args.indexOf("--effort") + 1]).toBe("low");
  expect(call.timeoutMs).toBe(120_000);
});

test("envelope helpers: the model with the most output, usage with cache and thinking tokens", () => {
  const env = parseClaudeEnvelope(`noise\n${claudeEnvelope()}`)!;
  expect(envelopeModel(env)).toBe("claude-opus-5-5");
  expect(envelopeUsage(env, 999)).toEqual({
    provider: "claude", model: "claude-opus-5-5", durationMs: 1234, inputTokens: 115, cachedInputTokens: 5, outputTokens: 50, thinkingTokens: 20, costUsd: 0.05,
  });
  expect(parseClaudeEnvelope("")).toBeNull();
  expect(parseClaudeAuth("not json")).toBeNull();
  expect(claudeIdentity({ loggedIn: true, email: "x@y.z", subscriptionType: "max", authMethod: "claude.ai" })).toBe("x@y.z (max)");
});

test("through a real process: a fake `claude` script gets the argv, stdin, environment and cwd", async () => {
  const cli = scriptClaude(join(root, "bin"));
  const workDir = join(root, "llm-work");
  const provider = new ClaudeCliProvider({ ...OPTS, path: cli.path, workDir }, cliDeps(runChild, { baseEnv: { HOME: join(root, "home"), PATH: "/usr/bin:/bin" } }));
  expect(await provider.check()).toEqual({ ok: true, version: "2.1.280", identity: "colleague@example.com (pro)" });
  const result = await provider.run({ prompt: "Прошу подготовить итоги", transcriptChars: 100, callId: "meet:x" });
  expect(result).toMatchObject({ ok: true, summary: SUMMARY });
  expect(cli.read("stdin.txt")).toBe("Прошу подготовить итоги");
  expect(cli.read("args.txt")!.split("\n").slice(0, 3)).toEqual(["-p", "--output-format", "json"]);
  expect(cli.read("cwd.txt")!.trim().endsWith("llm-work")).toBe(true);
  const env = parseEnv(cli.read("env.txt"));
  expect(env.CLAUDE_CONFIG_DIR).toBe("/home/u/.claude-work");
  expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.HTTPS_PROXY).toBe(DEAD_PROXY.HTTPS_PROXY);
});
