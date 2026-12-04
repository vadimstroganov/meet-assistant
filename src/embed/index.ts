import { CONFIG_KEYS, type Config, type ConfigValues } from "../config";
import { normalize } from "../core/vectors";
import { postEmbeddings, type EmbedCallOpts } from "./http";
import { OpenAiEmbedder } from "./openai";

export { EmbedError, type EmbedCallOpts, type EmbedFailureKind } from "./http";

export type InputType = "query" | "document";

export interface Embedder {
  readonly model: string;
  readonly dim: number;
  /** Provider name, if known. Written to `embed_meta.provider` and used in the index
   *  compatibility check: identical model/dim from different providers produce
   *  DIFFERENT vector spaces. Voyage is `voyage`; an OpenAI-compatible API is `openai`
   *  on api.openai.com and `openai@<host>` elsewhere. */
  readonly provider?: string;
  /** Returns one unit-normalized vector per input text, in input order. */
  embed(texts: string[], inputType: InputType, opts?: EmbedCallOpts): Promise<Float32Array[]>;
}

/** Reorders Voyage's data[] by its `index` field into input order, returns
 *  unit-normalized Float32Array vectors. Throws loudly on a partial/misindexed
 *  response or (when `dim` is given) a vector whose length != dim — a silent
 *  hole or wrong-length vector would later misalign BLOB/Float32Array slicing. */
export function parseVoyageResponse(json: any, n: number, dim?: number): Float32Array[] {
  const out: Float32Array[] = new Array(n);
  for (const d of json?.data ?? []) {
    if (typeof d?.index !== "number" || d.index < 0 || d.index >= n) {
      throw new Error(`Voyage response: out-of-range index ${d?.index} (n=${n})`);
    }
    const vec = Float32Array.from(d.embedding ?? []);
    if (dim != null && vec.length !== dim) {
      throw new Error(`Voyage response: embedding length ${vec.length} != expected dim ${dim}`);
    }
    out[d.index] = normalize(vec);
  }
  for (let i = 0; i < n; i++) {
    if (out[i] === undefined) throw new Error(`Voyage response: missing embedding for input ${i}`);
  }
  return out;
}

type FetchFn = typeof fetch;

export interface EmbedderOpts {
  retries?: number;
  backoffMs?: number;
}

export class VoyageEmbedder implements Embedder {
  private retries: number;
  private backoffMs: number;
  constructor(
    private cfg: { apiKey: string; baseUrl: string; model: string; dim: number },
    private fetchFn: FetchFn = fetch,
    opts: EmbedderOpts = {}
  ) {
    this.retries = opts.retries ?? 3;
    this.backoffMs = opts.backoffMs ?? 500;
  }
  /** The identity stays `voyage` whatever the host: an index built by Voyage keeps matching (no paid re-embed). */
  readonly provider = "voyage";
  get model() { return this.cfg.model; }
  get dim() { return this.cfg.dim; }
  async embed(texts: string[], inputType: InputType, opts: EmbedCallOpts = {}): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const body = JSON.stringify({ input: texts, model: this.cfg.model, input_type: inputType, output_dimension: this.cfg.dim });
    const json = await postEmbeddings(this.fetchFn, this.cfg.baseUrl, body, {
      attempts: opts.attempts ?? this.retries, timeoutMs: opts.timeoutMs, signal: opts.signal, backoffMs: this.backoffMs,
      sleep: (ms) => this.sleep(ms), label: "Voyage API",
      headers: { Authorization: `Bearer ${this.cfg.apiKey}`, "Content-Type": "application/json" },
    });
    return parseVoyageResponse(json, texts.length, this.cfg.dim);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}

/** What building an embedder reads; the provider is a plain string so an unknown one is reported, not type-checked away. */
export type EmbedderConfig = Pick<Config, "embedBaseUrl" | "embedModel" | "embedDim" | "voyageApiKey" | "embedApiKey"> & { embedProvider: string };

/** Builds the configured embedder. `none`, or a known provider without its key, returns null so callers degrade to
 *  lexical search; an unknown provider is always a config error. */
export function makeEmbedder(cfg: EmbedderConfig): Embedder | null {
  switch (cfg.embedProvider) {
    case "none":
      return null;
    case "voyage":
      if (!cfg.voyageApiKey) return null;
      return new VoyageEmbedder({
        apiKey: cfg.voyageApiKey,
        baseUrl: cfg.embedBaseUrl,
        model: cfg.embedModel,
        dim: cfg.embedDim,
      });
    case "openai":
      if (!cfg.embedApiKey) return null;
      return new OpenAiEmbedder({
        apiKey: cfg.embedApiKey,
        baseUrl: cfg.embedBaseUrl,
        model: cfg.embedModel,
        dim: cfg.embedDim,
      });
    default:
      throw new Error(
        `Unknown embed provider "${cfg.embedProvider}". Allowed values: voyage, openai, none.`,
      );
  }
}

/** Why there is no embedder for this configuration (a clear message, never an error), or null when there is one. */
export function searchIndexOff(cfg: EmbedderConfig): string | null {
  if (cfg.embedProvider === "none") return "search index is off (embed_provider is none): search is keyword-only";
  if (cfg.embedProvider === "voyage" && !cfg.voyageApiKey) return "search index is off: set voyage_api_key to build it (search is keyword-only until then)";
  if (cfg.embedProvider === "openai" && !cfg.embedApiKey) return "search index is off: set embed_api_key to build it (search is keyword-only until then)";
  return null;
}

/** The settings that make up the embedding identity an index is built with (provider, endpoint, model, dimension). */
const IDENTITY_FIELDS: ReadonlySet<keyof ConfigValues> = new Set<keyof ConfigValues>(["embedProvider", "embedBaseUrl", "embedModel", "embedDim"]);

/**
 * The environment variables that set part of the embedding identity in this environment (they win over config.json).
 * Such an identity is the shell's, not the configuration's: the daemon never rebuilds the index for it, and the CLI
 * names the variables when it refuses to.
 */
export function identityEnvOverrides(env: Record<string, string | undefined>): string[] {
  return CONFIG_KEYS
    .filter((spec) => IDENTITY_FIELDS.has(spec.field) && (env[spec.env] ?? "").trim() !== "")
    .map((spec) => spec.env);
}

/** A fingerprint of the embedding key and endpoint, for the breaker's "until the key changes" (never the key itself). */
export function embedKeyFingerprint(cfg: EmbedderConfig): string {
  const key = cfg.embedProvider === "voyage" ? cfg.voyageApiKey : cfg.embedProvider === "openai" ? cfg.embedApiKey : null;
  return String(Bun.hash([cfg.embedProvider, cfg.embedBaseUrl, cfg.embedModel, String(cfg.embedDim), key ?? ""].join("\0")));
}
