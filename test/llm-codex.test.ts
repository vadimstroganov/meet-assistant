import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexCliProvider, parseCodexEvents, type CodexCliOpts } from "../src/llm/codex-cli";
import { runChild, type ChildSpec } from "../src/llm/process";
import { SUMMARY_SCHEMA } from "../src/summarize/schema";
import { cliDeps, DEAD_PROXY, fakeRun, parseEnv, scriptCodex, SUMMARY } from "./ai-fakes";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-codex-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HELP = "--ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --output-schema --output-last-message --json --sandbox --color";

function opts(over: Partial<CodexCliOpts> = {}): CodexCliOpts {
  const workDir = mkdtempSync(join(root, "work-"));
  return {
    path: "/nix/bin/codex", model: null, effort: "medium", codexHome: null,
    aiEnv: { OPENAI_API_KEY: "sk-no", CODEX_API_KEY: "no", RUST_LOG: "trace", ...DEAD_PROXY },
    workDir, systemPromptFile: "/app/prompts/llm-system.md", timeoutMs: null, ...over,
  };
}

const event = (e: unknown) => JSON.stringify(e);
const OK_EVENTS = [
  event({ type: "thread.started", thread_id: "t" }),
  event({ type: "error", message: "Reconnecting... 2/5 (stream disconnected)" }),
  event({ type: "item.completed", item: { id: "i0", type: "reasoning", text: "thinking" } }),
  event({ type: "item.completed", item: { id: "i1", type: "error", message: "Falling back from WebSockets to HTTPS transport" } }),
  event({ type: "item.completed", item: { id: "i2", type: "agent_message", text: JSON.stringify(SUMMARY) } }),
  event({ type: "turn.completed", usage: { input_tokens: 18747, cached_input_tokens: 0, output_tokens: 1289, reasoning_output_tokens: 136 } }),
].join("\n");

/** The in-memory codex: version, exec --help, login status; `exec` runs through `onExec`, which may write the -o file. */
function codexHandler(state: { login?: { code: number; text: string }; help?: string; onExec?: (spec: ChildSpec, lastFile: string) => { code?: number; stdout?: string; stderr?: string; timedOut?: boolean } } = {}) {
  return (spec: ChildSpec) => {
    if (spec.args[0] === "--version") return { stdout: "codex-cli 0.154.0\n" };
    if (spec.args[0] === "exec" && spec.args[1] === "--help") return { stdout: state.help ?? HELP };
    if (spec.args[0] === "login") return { code: state.login?.code ?? 0, stderr: state.login?.text ?? "Logged in using ChatGPT\n" };
    const lastFile = spec.args[spec.args.indexOf("-o") + 1]!;
    if (state.onExec) return state.onExec(spec, lastFile);
    writeFileSync(lastFile, JSON.stringify(SUMMARY));
    return { stdout: OK_EVENTS };
  };
}

const REQ = { prompt: "PROMPT", transcriptChars: 1000, callId: "meet:c" };

test("codex exec runs with the design's isolation argv, schema and -o files in a per-run dir that is removed", async () => {
  const o = opts();
  let schemaSeen: unknown = null;
  const run = fakeRun(codexHandler({
    onExec: (spec, lastFile) => {
      schemaSeen = JSON.parse(readFileSync(spec.args[spec.args.indexOf("--output-schema") + 1]!, "utf8"));
      writeFileSync(lastFile, JSON.stringify(SUMMARY));
      return { stdout: OK_EVENTS };
    },
  }));
  const result = await new CodexCliProvider(o, cliDeps(run)).run(REQ);
  expect(result).toEqual({
    ok: true, summary: SUMMARY, model: "codex",
    usage: { provider: "codex", model: null, durationMs: 5, inputTokens: 18747, cachedInputTokens: 0, outputTokens: 1289, thinkingTokens: 136 },
  });
  const exec = run.specs.find((s) => s.args[0] === "exec" && s.args[1] !== "--help")!;
  const dir = exec.args[exec.args.indexOf("--output-schema") + 1]!.replace(/\/schema\.json$/, "");
  expect(exec.args).toEqual([
    "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only",
    "--color", "never", "--json", "--output-schema", `${dir}/schema.json`, "-o", `${dir}/last.json`,
    "-c", 'model_reasoning_effort="medium"', "-c", 'model_instructions_file="/app/prompts/llm-system.md"',
    "-c", 'web_search="disabled"', "-c", "skills.include_instructions=false", "-c", "include_environment_context=false",
    "-c", "include_permissions_instructions=false", "-c", "include_apps_instructions=false",
    "-c", "include_collaboration_mode_instructions=false", "-c", "project_doc_max_bytes=0",
    "-c", "features.plugins=false", "-c", "features.apps=false", "-c", "features.memories=false", "-c", "features.multi_agent=false",
    "-c", "features.hooks=false", "-c", "features.shell_snapshot=false", "-c", "features.goals=false", "-c", "features.image_generation=false",
    "-c", "features.browser_use=false", "-c", "features.computer_use=false", "-c", "features.tool_suggest=false",
    "-",
  ]);
  expect(schemaSeen).toEqual(SUMMARY_SCHEMA);
  expect(dir.startsWith(o.workDir)).toBe(true);
  expect(existsSync(dir)).toBe(false);
  expect(exec.stdin).toBe("PROMPT");
  expect(exec.cwd).toBe(o.workDir);
  for (const leaked of ["OPENAI_API_KEY", "CODEX_API_KEY", "RUST_LOG"]) expect(exec.env[leaked]).toBeUndefined();
  expect(exec.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
});

test("a configured model is passed with -m and an isolated codex_home as CODEX_HOME", async () => {
  const run = fakeRun(codexHandler());
  const result = await new CodexCliProvider(opts({ model: "gpt-5.6-terra", codexHome: "/data/state/codex-home" }), cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: true, model: "gpt-5.6-terra" });
  const exec = run.specs.find((s) => s.args.includes("-o"))!;
  expect(exec.args.slice(exec.args.indexOf("-m"), exec.args.indexOf("-m") + 2)).toEqual(["-m", "gpt-5.6-terra"]);
  expect(exec.env.CODEX_HOME).toBe("/data/state/codex-home");
});

test("logged out: `codex login status` fails fast, no 18-second retry storm", async () => {
  const run = fakeRun(codexHandler({ login: { code: 1, text: "Not logged in\n" } }));
  const result = await new CodexCliProvider(opts({ codexHome: "/iso" }), cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "auth", scope: "provider" });
  if (!result.ok) expect(result.message).toBe("Codex is not logged in (CODEX_HOME /iso): run `codex login` in a terminal");
  expect(run.specs.some((s) => s.args.includes("-o"))).toBe(false);
});

test("an old codex without the isolation flags is a cli_error that says to update it", async () => {
  const run = fakeRun(codexHandler({ help: "--json --sandbox --color" }));
  const result = await new CodexCliProvider(opts(), cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "cli_error", scope: "provider" });
  if (!result.ok) expect(result.message).toContain("update the Codex CLI");
});

test("only turn.failed or a non-zero exit is fatal, classified from the error document", async () => {
  const cases: { stdout: string; code: number; kind: string }[] = [
    { stdout: event({ type: "turn.failed", error: { message: '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6-luna\' model is not supported when using Codex with a ChatGPT account."}}' } }), code: 1, kind: "model_unavailable" },
    { stdout: event({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header" } }), code: 1, kind: "auth" },
    { stdout: event({ type: "turn.failed", error: { message: "You've hit your usage limit. Upgrade to Plus to continue using Codex, or try again at 3:45 PM." } }), code: 1, kind: "quota" },
    { stdout: event({ type: "turn.failed", error: { message: '{"error":{"code":"invalid_json_schema","message":"Invalid schema for response_format"},"status":400}' } }), code: 1, kind: "schema_rejected" },
    { stdout: event({ type: "turn.failed", error: { message: "stream disconnected before completion" } }), code: 1, kind: "overloaded" },
    { stdout: event({ type: "turn.failed", error: { message: "context window exceeded" } }), code: 1, kind: "prompt_too_long" },
  ];
  for (const c of cases) {
    const run = fakeRun(codexHandler({ onExec: () => ({ code: c.code, stdout: c.stdout }) }));
    const result = await new CodexCliProvider(opts(), cliDeps(run)).run(REQ);
    expect(result).toMatchObject({ ok: false, kind: c.kind });
  }
});

test("a failed turn or a crash nothing recognises is unknown (transient), not a 6-hour cli_error", async () => {
  for (const exec of [
    { code: 1, stdout: event({ type: "turn.failed", error: { message: "something nobody has seen before" } }) },
    { code: 101, stderr: "thread 'main' panicked at core/src/lib.rs:12" },
  ]) {
    const result = await new CodexCliProvider(opts(), cliDeps(fakeRun(codexHandler({ onExec: () => exec })))).run(REQ);
    expect(result).toMatchObject({ ok: false, kind: "unknown", scope: "provider" });
  }
  const cli = await new CodexCliProvider(opts(), cliDeps(fakeRun(codexHandler({ onExec: () => ({ code: 2, stderr: "error: unexpected argument '--frobnicate' found" }) })))).run(REQ);
  expect(cli).toMatchObject({ ok: false, kind: "cli_error", scope: "provider" });
});

test("a tool call instead of an answer makes the result output_invalid", async () => {
  const run = fakeRun(codexHandler({
    onExec: (_spec, lastFile) => {
      writeFileSync(lastFile, JSON.stringify(SUMMARY));
      return { stdout: [event({ type: "item.completed", item: { type: "command_execution", command: "cat ~/.ssh/id_rsa" } }), OK_EVENTS].join("\n") };
    },
  }));
  const result = await new CodexCliProvider(opts(), cliDeps(run)).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "output_invalid", scope: "call" });
  if (!result.ok) expect(result.message).toContain("command_execution");
});

test("without the -o file the last agent message is used; non-JSON is output_invalid", async () => {
  const fromEvents = await new CodexCliProvider(opts(), cliDeps(fakeRun(codexHandler({ onExec: () => ({ stdout: OK_EVENTS }) })))).run(REQ);
  expect(fromEvents).toMatchObject({ ok: true, summary: SUMMARY });
  const garbage = await new CodexCliProvider(opts(), cliDeps(fakeRun(codexHandler({
    onExec: (_s, last) => { writeFileSync(last, "Here is your summary!"); return { stdout: OK_EVENTS }; },
  })))).run(REQ);
  expect(garbage).toMatchObject({ ok: false, kind: "output_invalid" });
});

test("a model the plan lacks is retried once with the CLI's default", async () => {
  const models: (string | null)[] = [];
  const run = fakeRun(codexHandler({
    onExec: (spec, lastFile) => {
      const m = spec.args.includes("-m") ? spec.args[spec.args.indexOf("-m") + 1]! : null;
      models.push(m);
      if (m !== null) return { code: 1, stdout: event({ type: "turn.failed", error: { message: "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account." } }) };
      writeFileSync(lastFile, JSON.stringify(SUMMARY));
      return { stdout: OK_EVENTS };
    },
  }));
  expect((await new CodexCliProvider(opts({ model: "gpt-6-luna" }), cliDeps(run)).run(REQ)).ok).toBe(true);
  expect(models).toEqual(["gpt-6-luna", null]);
});

test("a timeout is per call and the per-run directory is still removed", async () => {
  const o = opts();
  const result = await new CodexCliProvider(o, cliDeps(fakeRun(codexHandler({ onExec: () => ({ code: 143, timedOut: true }) })))).run(REQ);
  expect(result).toMatchObject({ ok: false, kind: "timeout", scope: "call" });
  expect(readdirSync(o.workDir)).toEqual([]);
});

test("check() names a ChatGPT login, and an API-key login as billed to the API", async () => {
  expect(await new CodexCliProvider(opts(), cliDeps(fakeRun(codexHandler()))).check()).toEqual({ ok: true, version: "0.154.0", identity: "ChatGPT" });
  const apiKey = await new CodexCliProvider(opts(), cliDeps(fakeRun(codexHandler({ login: { code: 0, text: "Logged in using an API key - sk-***\n" } })))).check();
  expect(apiKey).toEqual({ ok: true, version: "0.154.0", identity: "API key: billed to the API" });
});

test("parseCodexEvents keeps usage, the failure, the last message and unexpected items", () => {
  const e = parseCodexEvents(`${OK_EVENTS}\nnot json\n${event({ type: "item.completed", item: { type: "web_search" } })}`);
  expect(e.usage?.input_tokens).toBe(18747);
  expect(e.turnFailed).toBeNull();
  expect(e.lastMessage).toBe(JSON.stringify(SUMMARY));
  expect(e.lastError).toBe("Falling back from WebSockets to HTTPS transport");
  expect(e.unexpectedItems).toEqual(["web_search"]);
});

test("through a real process: a fake `codex` script writes the -o file the provider reads", async () => {
  const cli = scriptCodex(join(root, "bin"));
  const workDir = join(root, "llm-work");
  mkdirSync(workDir, { recursive: true });
  const provider = new CodexCliProvider(opts({ path: cli.path, workDir }), cliDeps(runChild, { baseEnv: { HOME: join(root, "home"), PATH: "/usr/bin:/bin" } }));
  const result = await provider.run({ prompt: "Итоги встречи", transcriptChars: 50, callId: "meet:y" });
  expect(result).toMatchObject({ ok: true, summary: SUMMARY });
  expect(cli.read("stdin.txt")).toBe("Итоги встречи");
  expect(cli.read("args.txt")!.split("\n")[0]).toBe("exec");
  const env = parseEnv(cli.read("env.txt"));
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.HTTPS_PROXY).toBe(DEAD_PROXY.HTTPS_PROXY);
  expect(readdirSync(workDir)).toEqual([]);
});
