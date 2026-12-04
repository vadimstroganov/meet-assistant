// An OpenAI-compatible chat completions API with strict structured output (OpenAI itself, DeepInfra, Cloudflare Workers
// AI...). HTTP statuses and error codes map onto the same failure kinds as the CLIs, so the AI worker's breaker treats
// a 401, a 429 with Retry-After or a context-length error exactly like their CLI equivalents.

import {
  adaptiveTimeoutMs, decodeSummary, PROBE_PROMPT, PROBE_SCHEMA, summaryFailure, SUMMARY_SCHEMA,
  type AiProvider, type ProviderCheck, type SummaryFailure, type SummaryRequest, type SummaryResult,
} from "../summarize/schema";
import { classifyFailure, failureOf } from "./classify";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenAiTransportOpts {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** A fixed timeout (llm_timeout_ms); null or absent: adaptive per request. */
  timeoutMs?: number | null;
}

export type StructuredResult<T> =
  | { ok: true; value: T; model: string | null; usage?: { inputTokens?: number; outputTokens?: number } }
  | SummaryFailure;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

export class OpenAiJsonTransport {
  constructor(
    private opts: OpenAiTransportOpts,
    private fetchFn: FetchLike = fetch,
    private now: () => Date = () => new Date(),
  ) {}

  async request<T>(
    payload: string,
    name: string,
    schema: unknown,
    decode: (value: unknown) => T | null,
    timeoutMs: number,
  ): Promise<StructuredResult<T>> {
    let response: Response;
    // Bun's fetch has a timer of its own (300 s without a byte, not re-armed while the answer is awaited): it would cut
    // a long transcript's request short of the adaptive deadline. `timeout: false` (Bun's option, not in bun-types)
    // turns it off, so AbortSignal.timeout is the only deadline, as in the STT client.
    const init: RequestInit & { timeout: false } = {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.opts.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.opts.model,
        messages: [{ role: "user", content: payload }],
        response_format: {
          type: "json_schema",
          json_schema: { name, schema, strict: true },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
      timeout: false,
    };
    try {
      response = await this.fetchFn(this.opts.baseUrl, init);
    } catch (error) {
      if (isTimeout(error)) return summaryFailure(`LLM request did not finish within ${Math.round(timeoutMs / 1000)} s`, "timeout");
      return failureOf(`LLM request failed: ${messageOf(error)}`, classifyFailure({ text: `network error: ${messageOf(error)}` }, this.now()));
    }

    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 500);
      } catch {
        detail = "";
      }
      let code: string | null = null;
      let text = detail;
      try {
        const body = JSON.parse(detail) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
        code = typeof body.error?.code === "string" ? body.error.code : typeof body.error?.type === "string" ? body.error.type : null;
        if (typeof body.error?.message === "string") text = body.error.message;
      } catch {
        // not a JSON error envelope
      }
      const c = classifyFailure({ status: response.status, code, text, retryAfter: response.headers.get("retry-after") }, this.now());
      return failureOf(`LLM HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`, c);
    }

    let envelope: unknown;
    try {
      envelope = await response.json();
    } catch (error) {
      return summaryFailure(`LLM response was not JSON: ${messageOf(error)}`, "output_invalid");
    }
    if (!isRecord(envelope) || !Array.isArray(envelope.choices) || !isRecord(envelope.choices[0])) {
      return summaryFailure("LLM response is missing choices[0]", "output_invalid");
    }

    const choice = envelope.choices[0];
    if (!isRecord(choice.message)) {
      return summaryFailure("LLM response is missing choices[0].message", "output_invalid");
    }
    const refusal = choice.message.refusal;
    if (refusal !== undefined && refusal !== null && String(refusal).trim() !== "") {
      return summaryFailure(`LLM refusal: ${String(refusal)}`, "output_invalid");
    }
    if (choice.finish_reason === "length") {
      return summaryFailure("LLM response ended with finish_reason=length", "output_invalid");
    }
    if (typeof choice.message.content !== "string") {
      return summaryFailure("LLM response is missing choices[0].message.content", "output_invalid");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(choice.message.content);
    } catch (error) {
      return summaryFailure(`LLM content was not JSON: ${messageOf(error)}`, "output_invalid");
    }
    const value = decode(parsed);
    if (value === null) {
      return summaryFailure(`LLM content is missing expected structured fields for ${name}`, "output_invalid");
    }
    const usage = isRecord(envelope.usage)
      ? {
        ...(typeof envelope.usage.prompt_tokens === "number" ? { inputTokens: envelope.usage.prompt_tokens } : {}),
        ...(typeof envelope.usage.completion_tokens === "number" ? { outputTokens: envelope.usage.completion_tokens } : {}),
      }
      : undefined;
    return {
      ok: true,
      value,
      model: typeof envelope.model === "string" ? envelope.model : null,
      ...(usage ? { usage } : {}),
    };
  }
}

export class OpenAiSummarizer implements AiProvider {
  readonly managesAttempts = true as const;
  readonly name = "openai" as const;
  private transport: OpenAiJsonTransport;

  constructor(private opts: OpenAiTransportOpts, fetchFn: FetchLike = fetch, private now: () => Date = () => new Date()) {
    this.transport = new OpenAiJsonTransport(opts, fetchFn, now);
  }

  get configKey(): string {
    // The key itself never goes into state files: only whether it changed.
    return ["openai", this.opts.baseUrl, this.opts.model, String(Bun.hash(this.opts.apiKey))].join("|");
  }

  async check(): Promise<ProviderCheck> {
    return { ok: true, identity: new URL(this.opts.baseUrl).host, version: null };
  }

  async run(req: SummaryRequest | string): Promise<SummaryResult> {
    const request: SummaryRequest = typeof req === "string" ? { prompt: req, transcriptChars: req.length } : req;
    request.beforeAttempt?.();
    const timeoutMs = this.opts.timeoutMs ?? adaptiveTimeoutMs(request.transcriptChars);
    const started = this.now().getTime();
    const result = await this.transport.request(request.prompt, "summary", SUMMARY_SCHEMA, decodeSummary, timeoutMs);
    if (!result.ok) return result;
    return {
      ok: true,
      summary: result.value,
      model: result.model,
      usage: { provider: "openai", model: result.model, ...result.usage, durationMs: this.now().getTime() - started },
    };
  }

  async probe(beforeAttempt?: () => void): Promise<{ ok: true } | SummaryFailure> {
    beforeAttempt?.();
    const decode = (value: unknown) => (isRecord(value) && typeof value.ok === "boolean" ? value : null);
    const result = await this.transport.request(PROBE_PROMPT, "probe", PROBE_SCHEMA, decode, 60_000);
    return result.ok ? { ok: true } : result;
  }
}
