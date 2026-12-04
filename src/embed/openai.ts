import { normalize } from "../core/vectors";
import type { Embedder, EmbedderOpts, InputType } from ".";
import { postEmbeddings, type EmbedCallOpts } from "./http";

function parseOpenAiResponse(json: unknown, n: number, dim: number): Float32Array[] {
  const out: Float32Array[] = new Array(n);
  const data =
    json !== null &&
    typeof json === "object" &&
    "data" in json &&
    Array.isArray(json.data)
      ? json.data
      : [];
  for (const item of data) {
    const index =
      item !== null && typeof item === "object" && "index" in item
        ? item.index
        : undefined;
    if (typeof index !== "number" || index < 0 || index >= n) {
      throw new Error(`OpenAI embeddings response: out-of-range index ${index} (n=${n})`);
    }
    const embedding =
      item !== null && typeof item === "object" && "embedding" in item
        ? item.embedding
        : undefined;
    if (
      !Array.isArray(embedding) ||
      !embedding.every((value): value is number => typeof value === "number")
    ) {
      throw new Error(
        `OpenAI embeddings response: embedding for input ${index} must be an array of numbers`,
      );
    }
    const vector = Float32Array.from(embedding);
    if (vector.length !== dim) {
      throw new Error(`OpenAI embeddings response: embedding length ${vector.length} != expected dim ${dim}`);
    }
    out[index] = normalize(vector);
  }
  for (let i = 0; i < n; i++) {
    if (out[i] === undefined) {
      throw new Error(`OpenAI embeddings response: missing embedding for input ${i}`);
    }
  }
  return out;
}

/**
 * The provider identity of an OpenAI-compatible endpoint: `openai` on api.openai.com (what indexes built before hosts
 * were told apart say), `openai@<host>` anywhere else, because the same model name on another host is not guaranteed
 * to be the same vector space.
 */
export function openAiEmbedProvider(baseUrl: string): string {
  let host = "";
  try {
    host = new URL(baseUrl).host.toLowerCase();
  } catch {
    host = baseUrl;
  }
  return host === "" || host === "api.openai.com" ? "openai" : `openai@${host}`;
}

export class OpenAiEmbedder implements Embedder {
  private retries: number;
  private backoffMs: number;
  readonly provider: string;

  constructor(
    private cfg: { apiKey: string; baseUrl: string; model: string; dim: number },
    private fetchFn: typeof fetch = fetch,
    opts: EmbedderOpts = {},
  ) {
    this.retries = opts.retries ?? 3;
    this.backoffMs = opts.backoffMs ?? 500;
    this.provider = openAiEmbedProvider(cfg.baseUrl);
  }

  get model() { return this.cfg.model; }
  get dim() { return this.cfg.dim; }

  async embed(texts: string[], inputType: InputType, opts: EmbedCallOpts = {}): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    // OpenAI has no input_type. Keep the argument in this interface: Voyage
    // distinguishes query from document, and that distinction must not be lost.
    void inputType;
    const body = JSON.stringify({ input: texts, model: this.cfg.model, dimensions: this.cfg.dim });
    // Same policy as VoyageEmbedder: network errors, 429, 5xx and an HTML 403 are transient; JSON 4xx are permanent.
    const json = await postEmbeddings(this.fetchFn, this.cfg.baseUrl, body, {
      attempts: opts.attempts ?? this.retries, timeoutMs: opts.timeoutMs, signal: opts.signal, backoffMs: this.backoffMs,
      sleep: (ms) => this.sleep(ms), label: "OpenAI-compatible embeddings API",
      headers: { authorization: `Bearer ${this.cfg.apiKey}`, "content-type": "application/json" },
    });
    return parseOpenAiResponse(json, texts.length, this.cfg.dim);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
