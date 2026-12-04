import { expect, test } from "bun:test";
import { OpenAiSummarizer } from "../src/llm/openai";
import { ClaudeCliProvider } from "../src/llm/claude-cli";
import { CodexCliProvider } from "../src/llm/codex-cli";
import { CALL_FAILURE_KINDS, PROVIDER_FAILURE_KINDS, decodeSummary, summaryFailure, SUMMARY_SCHEMA, type AiProvider } from "../src/summarize/schema";
import { claudeHandler, cliDeps, fakeRun } from "./ai-fakes";

test("the failure kinds of docs/design-v2.md §7, split by scope", () => {
  expect([...CALL_FAILURE_KINDS]).toEqual(["output_invalid", "structured_output_exhausted", "prompt_too_long", "timeout"]);
  expect([...PROVIDER_FAILURE_KINDS]).toEqual([
    "auth", "quota", "plan_unsupported", "rate_limited", "overloaded", "cli_error", "schema_rejected", "model_unavailable",
    "not_installed", "unknown",
  ]);
});

test("summaryFailure: an unclassified failure is provider-level; the scope follows the kind; retryAt only when given", () => {
  expect(summaryFailure("boom")).toEqual({ ok: false, message: "boom", kind: "unknown", scope: "provider" });
  expect(summaryFailure("bad", "output_invalid")).toEqual({ ok: false, message: "bad", kind: "output_invalid", scope: "call" });
  expect(summaryFailure("limit", "quota", "provider", 1_700_000_000_000))
    .toEqual({ ok: false, message: "limit", kind: "quota", scope: "provider", retryAt: 1_700_000_000_000 });
});

test("every provider is an AiProvider: run, check, probe, a name and a config key", async () => {
  const providers: AiProvider[] = [
    new ClaudeCliProvider({ path: "claude", model: "sonnet", effort: "medium", configDir: null, aiEnv: {}, allowPaidModels: false, workDir: "/w", systemPromptFile: "/s", timeoutMs: null }, cliDeps(fakeRun(claudeHandler()))),
    new CodexCliProvider({ path: "codex", model: null, effort: "medium", codexHome: null, aiEnv: {}, workDir: "/w", systemPromptFile: "/s", timeoutMs: null }, cliDeps(fakeRun(() => ({})))),
    new OpenAiSummarizer({ baseUrl: "https://llm.example.test/v1/chat/completions", apiKey: "k", model: "m" }, async () => new Response("down", { status: 503 })),
  ];
  expect(providers.map((p) => p.name)).toEqual(["claude", "codex", "openai"]);
  for (const p of providers) expect(typeof p.configKey).toBe("string");
  expect(await providers[2]!.run({ prompt: "x", transcriptChars: 1 })).toMatchObject({ ok: false, kind: "overloaded", scope: "provider" });
});

test("the schema is OpenAI-strict (codex refuses anything else) and decodeSummary is its exact decoder", () => {
  const strict = (node: any): void => {
    if (node?.type === "object") {
      expect(node.additionalProperties).toBe(false);
      expect([...node.required].sort()).toEqual(Object.keys(node.properties).sort());
      for (const child of Object.values(node.properties)) strict(child);
    }
    if (node?.type === "array") strict(node.items);
  };
  strict(SUMMARY_SCHEMA);
  const full = { overview: "o", short_summary: "s", action_items: [{ owner: "a", task: "t", due: null, extra: 1 }], decisions: [], open_questions: [], keywords: [], extra: true };
  expect(decodeSummary(full)).toEqual({ overview: "o", short_summary: "s", action_items: [{ owner: "a", task: "t", due: null }], decisions: [], open_questions: [], keywords: [] });
  expect(decodeSummary({ ...full, keywords: [1] })).toBeNull();
  expect(decodeSummary({ ...full, action_items: [{ owner: "a", task: "t" }] })).toBeNull();
  expect(decodeSummary(null)).toBeNull();
});
