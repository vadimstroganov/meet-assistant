import { expect, test } from "bun:test";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { QUERY_EMBED_TIMEOUT_MS, searchCalls, searchWithinCall } from "../src/core/queries";
import { embedIdentity, getQueryEmbedding } from "../src/core/vectors";
import { EmbedError, VoyageEmbedder, type EmbedCallOpts, type Embedder, type InputType } from "../src/embed";
import { indexCalls } from "../src/indexer";
import { FakeEmbedder, transcript, turn } from "./helpers";

function seeded() {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "C1", title: "Planning", meetingDate: "2026-05-28T09:00:00.000Z", duration: 10, speakers: [{ id: 1, name: "Test User" }],
    turns: [turn(0, "discuss the billing migration plan", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2 })],
  }), "2026-05-29T00:00:00.000Z");
  return db;
}

class Recording implements Embedder {
  calls: { inputType: InputType; opts?: EmbedCallOpts }[] = [];
  constructor(readonly model: string, readonly dim: number, readonly provider: string | undefined, private fail = false) {}
  async embed(texts: string[], inputType: InputType, opts?: EmbedCallOpts): Promise<Float32Array[]> {
    this.calls.push({ inputType, opts });
    if (this.fail && inputType === "query") throw new EmbedError("Voyage API request failed: timed out", "unavailable");
    return new FakeEmbedder(this.model, this.dim).embed(texts, inputType);
  }
}

test("the query cache is keyed by the full identity (provider, model, dimension)", async () => {
  const db = seeded();
  const voyage = new Recording("shared", 64, "voyage");
  const other = new Recording("shared", 64, "openai@api.deepinfra.com");
  await getQueryEmbedding(db, voyage, "billing");
  await getQueryEmbedding(db, voyage, "billing");
  await getQueryEmbedding(db, other, "billing");
  expect(voyage.calls).toHaveLength(1);
  expect(other.calls).toHaveLength(1);
  expect((db.query("SELECT model FROM query_cache ORDER BY rowid").all() as { model: string }[]).map((r) => r.model))
    .toEqual([embedIdentity(voyage), embedIdentity(other)]);
  expect(embedIdentity(voyage)).toBe("voyage|shared|64");
});

test("a query embedding in a tool call gets one attempt and 5 s; a failure falls back to lexical, degraded", async () => {
  const db = seeded();
  const indexer = new Recording("fake-1", 64, "voyage");
  await indexCalls(db, indexer, {});
  const failing = new Recording("fake-1", 64, "voyage", true);
  const r = await searchCalls(db, { query: "billing", mode: "auto" }, { embedder: failing });
  expect(r.degraded).toBe(true);
  expect(r.hits.map((h) => h.call_id)).toEqual(["C1"]);
  expect(failing.calls).toEqual([{ inputType: "query", opts: { attempts: 1, timeoutMs: QUERY_EMBED_TIMEOUT_MS } }]);
  const within = await searchWithinCall(db, "C1", "billing", { embedder: failing });
  expect(within.degraded).toBe(true);
  expect(within.passages.length).toBeGreaterThan(0);
});

test("with one attempt the embedder does not retry a 503", async () => {
  let requests = 0;
  const voyage = new VoyageEmbedder({ apiKey: "k", baseUrl: "https://voyage.example.test/v1/embeddings", model: "voyage-4", dim: 2 },
    (async () => { requests++; return new Response("busy", { status: 503 }); }) as unknown as typeof fetch, { backoffMs: 0 });
  await expect(voyage.embed(["q"], "query", { attempts: 1, timeoutMs: 5000 })).rejects.toThrow(/503/);
  expect(requests).toBe(1);
});

test("a long Retry-After is not slept inside a request: the error carries it to the breaker", async () => {
  let requests = 0;
  const voyage = new VoyageEmbedder({ apiKey: "k", baseUrl: "https://voyage.example.test/v1/embeddings", model: "voyage-4", dim: 2 },
    (async () => { requests++; return new Response("slow down", { status: 429, headers: { "retry-after": "600" } }); }) as unknown as typeof fetch, { backoffMs: 0 });
  const error = await voyage.embed(["q"], "document").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(EmbedError);
  expect(error).toMatchObject({ kind: "rate_limited", status: 429, retryAfterMs: 600_000 });
  expect(requests).toBe(1);
});
