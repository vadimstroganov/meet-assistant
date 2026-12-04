import { expect, test } from "bun:test";
import {
  OpenAiSummarizer,
  type FetchLike,
  type OpenAiTransportOpts,
} from "../src/llm/openai";
import { SUMMARY_SCHEMA, type SummaryResult } from "../src/summarize/schema";

const OPTS: OpenAiTransportOpts = {
  baseUrl: "https://llm.example.test/v1/chat/completions",
  apiKey: "secret-key",
  model: "gpt-test",
  timeoutMs: 3210,
};

const NOW = new Date("2026-09-26T10:00:00.000Z");

const SUMMARY = {
  overview: "Overview",
  short_summary: "In brief",
  action_items: [{ owner: "Test User", task: "Do it", due: null }],
  decisions: ["Decided"],
  open_questions: [],
  keywords: ["test"],
};

function responseEnvelope(content: string, extra: Record<string, unknown> = {}) {
  return {
    model: "served-model",
    choices: [{
      finish_reason: "stop",
      message: { content, refusal: null },
    }],
    ...extra,
  };
}

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const run = (fetchFn: FetchLike, opts: OpenAiTransportOpts = OPTS) =>
  new OpenAiSummarizer(opts, fetchFn, () => NOW).run({ prompt: "PAYLOAD", transcriptChars: 7 });

test("OpenAI summarizer sends the exact strict-schema request and parses success with usage", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const fakeFetch: FetchLike = async (input, init) => {
    seenUrl = String(input);
    seenInit = init;
    return jsonResponse(responseEnvelope(JSON.stringify(SUMMARY), { usage: { prompt_tokens: 12, completion_tokens: 34 } }));
  };

  const realTimeout = AbortSignal.timeout;
  const timeoutSignal = new AbortController().signal;
  let seenTimeout: number | undefined;
  const result: SummaryResult = await (async () => {
    try {
      AbortSignal.timeout = (milliseconds) => {
        seenTimeout = milliseconds;
        return timeoutSignal;
      };
      return await run(fakeFetch);
    } finally {
      AbortSignal.timeout = realTimeout;
    }
  })();
  expect(result).toEqual({
    ok: true, summary: SUMMARY, model: "served-model",
    usage: { provider: "openai", model: "served-model", inputTokens: 12, outputTokens: 34, durationMs: 0 },
  });
  expect(seenUrl).toBe(OPTS.baseUrl);
  expect(seenInit?.method).toBe("POST");
  expect(new Headers(seenInit?.headers).get("authorization")).toBe("Bearer secret-key");
  expect(new Headers(seenInit?.headers).get("content-type")).toBe("application/json");
  expect(seenTimeout).toBe(3210);
  expect(seenInit?.signal).toBe(timeoutSignal);
  // Bun's own 300 s fetch timer is off: the adaptive deadline (up to 30 min) is the only one
  expect((seenInit as { timeout?: unknown } | undefined)?.timeout).toBe(false);
  expect(JSON.parse(String(seenInit?.body))).toEqual({
    model: "gpt-test",
    messages: [{ role: "user", content: "PAYLOAD" }],
    response_format: {
      type: "json_schema",
      json_schema: { name: "summary", schema: SUMMARY_SCHEMA, strict: true },
    },
  });
});

test("without llm_timeout_ms the request gets the adaptive timeout of its transcript", async () => {
  const realTimeout = AbortSignal.timeout;
  let seenTimeout: number | undefined;
  try {
    AbortSignal.timeout = (ms) => { seenTimeout = ms; return new AbortController().signal; };
    await new OpenAiSummarizer({ ...OPTS, timeoutMs: null }, async () => jsonResponse(responseEnvelope(JSON.stringify(SUMMARY))), () => NOW)
      .run({ prompt: "p", transcriptChars: 10_000 });
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  expect(seenTimeout).toBe(180_000 + 10 * 4_000);
});

const outputCases: { name: string; response: () => Response; text: string }[] = [
  { name: "a refusal", response: () => jsonResponse({ choices: [{ finish_reason: "stop", message: { content: null, refusal: "safety policy" } }] }), text: "safety policy" },
  { name: "finish_reason length", response: () => jsonResponse({ choices: [{ finish_reason: "length", message: { content: JSON.stringify(SUMMARY), refusal: null } }] }), text: "finish_reason=length" },
  { name: "an invalid response body", response: () => new Response("{broken", { status: 200, headers: { "content-type": "application/json" } }), text: "response was not JSON" },
  { name: "invalid content JSON", response: () => jsonResponse(responseEnvelope("{broken")), text: "content was not JSON" },
  { name: "a missing schema field", response: () => jsonResponse(responseEnvelope("{}")), text: "expected structured fields" },
  { name: "no choices", response: () => jsonResponse({ choices: [] }), text: "choices[0]" },
];

for (const c of outputCases) {
  test(`${c.name} is output_invalid, a per-call failure`, async () => {
    const result = await run(async () => c.response());
    expect(result).toMatchObject({ ok: false, kind: "output_invalid", scope: "call" });
    if (!result.ok) expect(result.message).toContain(c.text);
  });
}

test("HTTP statuses and error codes map onto provider-level kinds; nothing is retried", async () => {
  const cases: { status: number; body: unknown; headers?: Record<string, string>; kind: string; scope: string; retryAt?: number }[] = [
    { status: 401, body: { error: { message: "Incorrect API key provided" } }, kind: "auth", scope: "provider" },
    { status: 402, body: { error: { message: "payment required" } }, kind: "quota", scope: "provider" },
    { status: 404, body: { error: { message: "The model does not exist or you do not have access to it", code: "model_not_found" } }, kind: "model_unavailable", scope: "provider" },
    { status: 429, body: { error: { message: "Rate limit reached" } }, headers: { "retry-after": "20" }, kind: "rate_limited", scope: "provider", retryAt: NOW.getTime() + 20_000 },
    { status: 429, body: { error: { message: "You exceeded your current quota", code: "insufficient_quota" } }, kind: "plan_unsupported", scope: "provider" },
    { status: 400, body: { error: { message: "This model's maximum context length is 8192 tokens", code: "context_length_exceeded" } }, kind: "prompt_too_long", scope: "call" },
    { status: 400, body: { error: { message: "Invalid schema for response_format 'summary'", code: "invalid_json_schema" } }, kind: "schema_rejected", scope: "provider" },
    { status: 503, body: "upstream unavailable", kind: "overloaded", scope: "provider" },
  ];
  for (const c of cases) {
    let calls = 0;
    const result = await run(async () => {
      calls++;
      return jsonResponse(c.body, c.status, c.headers);
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ ok: false, kind: c.kind, scope: c.scope, ...(c.retryAt ? { retryAt: c.retryAt } : {}) });
    if (!result.ok) expect(result.message).toContain(`HTTP ${c.status}`);
  }
});

test("a network failure is transient and provider-level; a timeout is per call", async () => {
  let calls = 0;
  const network = await run(async () => {
    calls++;
    throw new Error("socket closed");
  });
  expect(network).toMatchObject({ ok: false, kind: "overloaded", scope: "provider" });
  if (!network.ok) expect(network.message).toContain("socket closed");
  expect(calls).toBe(1);
  const timeout = await run(async () => {
    throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
  });
  expect(timeout).toMatchObject({ ok: false, kind: "timeout", scope: "call" });
});

test("the probe asks for one boolean and the config key never carries the API key", async () => {
  let body: { response_format: { json_schema: { name: string } } } | null = null;
  const s = new OpenAiSummarizer(OPTS, async (_input, init) => {
    body = JSON.parse(String(init?.body));
    return jsonResponse(responseEnvelope(JSON.stringify({ ok: true })));
  }, () => NOW);
  expect(await s.probe()).toEqual({ ok: true });
  expect(body!.response_format.json_schema.name).toBe("probe");
  expect(s.configKey).not.toContain("secret-key");
  expect(await s.check()).toEqual({ ok: true, identity: "llm.example.test", version: null });
});
