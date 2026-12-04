// The HTTP call shared by the embedding providers: one POST with a timeout, retried on network errors, 429, 5xx and an
// HTML (edge/WAF) 403, honouring Retry-After. Failures are EmbedErrors that say what kind they are, so the indexer's
// breaker can tell a rejected key (stop until the key changes) from a busy service (back off) from one bad input.

export type EmbedFailureKind = "key_rejected" | "rate_limited" | "unavailable" | "bad_request";

export class EmbedError extends Error {
  constructor(
    message: string,
    readonly kind: EmbedFailureKind,
    readonly status: number | null = null,
    /** How long the service asked to wait (Retry-After), in ms. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "EmbedError";
  }
}

export interface EmbedCallOpts {
  /** Requests to try (default 3; a query in a tool call gets 1). */
  attempts?: number;
  /** Per request (default 120 s; a query in a tool call gets 5 s). */
  timeoutMs?: number;
  /** Ends the request (and its retries) early: the daemon is stopping. */
  signal?: AbortSignal;
}

export interface PostOpts extends EmbedCallOpts {
  backoffMs: number;
  sleep(ms: number): Promise<void>;
  /** Names the service in error messages ("Voyage API", "OpenAI-compatible embeddings API"). */
  label: string;
  /** Request headers (authorization included), as each provider spells them. */
  headers: Record<string, string>;
}

/** Waits longer than this are not slept inside a request: the error carries them to the breaker. */
const MAX_INLINE_WAIT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 120_000;

export function retryAfterMs(header: string | null): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

/** What a failed response means. */
export function classifyEmbedStatus(status: number, body: string): EmbedFailureKind {
  if (status === 429 || status === 402) return "rate_limited";
  if (status >= 500) return "unavailable";
  // A 403 whose body is an HTML page is a CDN/WAF edge block, not an authorization denial.
  if (status === 403 && /<!doctype html|<html[\s>]/i.test(body)) return "unavailable";
  if (status === 401 || status === 403) return "key_rejected";
  return "bad_request";
}

export async function postEmbeddings(fetchFn: typeof fetch, url: string, body: string, opts: PostOpts): Promise<unknown> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  let last: EmbedError | null = null;
  const aborted = () => new EmbedError(`${opts.label} request cancelled`, "unavailable");
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      const wait = last?.retryAfterMs !== undefined ? last.retryAfterMs : opts.backoffMs * 2 ** (attempt - 1);
      if (wait > MAX_INLINE_WAIT_MS) break;
      await opts.sleep(wait);
    }
    if (opts.signal?.aborted) throw aborted();
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: opts.headers,
        body,
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      });
    } catch (error) {
      if (opts.signal?.aborted) throw aborted();
      last = new EmbedError(`${opts.label} request failed: ${error instanceof Error ? error.message : String(error)}`, "unavailable");
      continue;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const kind = classifyEmbedStatus(res.status, detail);
      const error = new EmbedError(`${opts.label} ${res.status}: ${detail.slice(0, 300)}`, kind, res.status, retryAfterMs(res.headers?.get?.("retry-after") ?? null));
      if (kind === "key_rejected" || kind === "bad_request") throw error;
      last = error;
      continue;
    }
    return res.json();
  }
  throw last ?? new EmbedError(`${opts.label} request failed`, "unavailable");
}
