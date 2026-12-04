import { test, expect } from "bun:test";
import { parseVoyageResponse, VoyageEmbedder, makeEmbedder } from "../src/embed";
import { OpenAiEmbedder } from "../src/embed/openai";

test("parseVoyageResponse returns vectors in input order using the index field", () => {
  const json = { object: "list", data: [
    { object: "embedding", embedding: [0, 1], index: 1 },
    { object: "embedding", embedding: [1, 0], index: 0 },
  ], model: "voyage-4", usage: { total_tokens: 4 } };
  const vecs = parseVoyageResponse(json, 2);
  expect(Array.from(vecs[0])).toEqual([1, 0]); // index 0 first
  expect(Array.from(vecs[1])).toEqual([0, 1]);
});

test("parseVoyageResponse throws loudly on a missing or wrong-length embedding", () => {
  // hole: only index 0 returned for n=2
  expect(() => parseVoyageResponse({ data: [{ embedding: [1, 0], index: 0 }] }, 2)).toThrow(/missing embedding/);
  // wrong length vs expected dim
  expect(() => parseVoyageResponse({ data: [{ embedding: [1, 0, 0], index: 0 }] }, 1, 2)).toThrow(/length 3 != expected dim 2/);
});

test("makeEmbedder maps each provider's endpoint and API key into outbound requests", async () => {
  const base = {
    embedBaseUrl: "https://embeddings.example.test/v1/embeddings",
    embedModel: "model",
    embedDim: 2,
    voyageApiKey: "voyage-key" as string | null,
    embedApiKey: "openai-key" as string | null,
  };

  expect(makeEmbedder({ ...base, embedProvider: "voyage", voyageApiKey: null })).toBeNull();
  expect(makeEmbedder({ ...base, embedProvider: "openai", embedApiKey: null })).toBeNull();

  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  try {
    globalThis.fetch = (async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({
        data: [{ object: "embedding", embedding: [1, 0], index: 0 }],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const voyage = makeEmbedder({
      ...base,
      embedProvider: "voyage",
      embedBaseUrl: "https://voyage.example.test/v1/embeddings",
    });
    expect(voyage).toBeInstanceOf(VoyageEmbedder);
    expect(voyage?.model).toBe(base.embedModel);
    expect(voyage?.dim).toBe(base.embedDim);
    await voyage!.embed(["voyage input"], "document");

    const openai = makeEmbedder({
      ...base,
      embedProvider: "openai",
      embedBaseUrl: "https://openai.example.test/v1/embeddings",
    });
    expect(openai).toBeInstanceOf(OpenAiEmbedder);
    expect(openai?.model).toBe(base.embedModel);
    expect(openai?.dim).toBe(base.embedDim);
    await openai!.embed(["openai input"], "document");

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe("https://voyage.example.test/v1/embeddings");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer voyage-key");
    expect(calls[1]?.url).toBe("https://openai.example.test/v1/embeddings");
    expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBe("Bearer openai-key");
    expect(() => makeEmbedder({ ...base, embedProvider: "ollama" })).toThrow(
      'Unknown embed provider "ollama". Allowed values: voyage, openai, none.',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("VoyageEmbedder posts the documented request and parses the response", async () => {
  const calls: any[] = [];
  const fakeFetch = async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    return { ok: true, json: async () => ({ data: [{ embedding: [3, 4], index: 0 }] }) } as any;
  };
  const e = new VoyageEmbedder({ apiKey: "k", baseUrl: "https://api.voyageai.com/v1/embeddings", model: "voyage-4", dim: 2 }, fakeFetch as any);
  const vecs = await e.embed(["hi"], "document");
  expect(calls[0].url).toBe("https://api.voyageai.com/v1/embeddings");
  expect(calls[0].auth).toBe("Bearer k");
  expect(calls[0].body).toEqual({
    input: ["hi"],
    model: "voyage-4",
    input_type: "document",
    output_dimension: 2,
  });
  // returned vector is unit-normalized (3,4)->(0.6,0.8) (Float32, so compare close)
  expect(vecs[0][0]).toBeCloseTo(0.6, 6);
  expect(vecs[0][1]).toBeCloseTo(0.8, 6);
});

test("VoyageEmbedder retries a transient 5xx then succeeds", async () => {
  let n = 0;
  const fakeFetch = async () => {
    n++;
    if (n === 1) return { ok: false, status: 503, text: async () => "service unavailable" } as any;
    return { ok: true, json: async () => ({ data: [{ embedding: [3, 4], index: 0 }] }) } as any;
  };
  const e = new VoyageEmbedder({ apiKey: "k", baseUrl: "u", model: "voyage-4", dim: 2 }, fakeFetch as any, { retries: 3, backoffMs: 0 });
  const vecs = await e.embed(["hi"], "document");
  expect(n).toBe(2);
  expect(vecs[0][0]).toBeCloseTo(0.6, 6);
});

test("VoyageEmbedder retries a 403 html edge block then succeeds", async () => {
  let n = 0;
  const html = '<!doctype html><meta charset="utf-8"><title>403</title>403 Forbidden';
  const fakeFetch = async () => {
    n++;
    if (n === 1) return { ok: false, status: 403, text: async () => html } as any;
    return { ok: true, json: async () => ({ data: [{ embedding: [1, 0], index: 0 }] }) } as any;
  };
  const e = new VoyageEmbedder({ apiKey: "k", baseUrl: "u", model: "voyage-4", dim: 2 }, fakeFetch as any, { retries: 3, backoffMs: 0 });
  const vecs = await e.embed(["hi"], "document");
  expect(n).toBe(2);
  expect(vecs.length).toBe(1);
});

test("VoyageEmbedder retries a network throw then succeeds", async () => {
  let n = 0;
  const fakeFetch = async () => {
    n++;
    if (n === 1) throw new Error("Unable to connect. Is the computer able to access the url?");
    return { ok: true, json: async () => ({ data: [{ embedding: [1, 0], index: 0 }] }) } as any;
  };
  const e = new VoyageEmbedder({ apiKey: "k", baseUrl: "u", model: "voyage-4", dim: 2 }, fakeFetch as any, { retries: 3, backoffMs: 0 });
  const vecs = await e.embed(["hi"], "document");
  expect(n).toBe(2);
  expect(vecs.length).toBe(1);
});

test("VoyageEmbedder does not retry a 401 auth error", async () => {
  let n = 0;
  const fakeFetch = async () => {
    n++;
    return { ok: false, status: 401, text: async () => '{"detail":"invalid api key"}' } as any;
  };
  const e = new VoyageEmbedder({ apiKey: "k", baseUrl: "u", model: "voyage-4", dim: 2 }, fakeFetch as any, { retries: 3, backoffMs: 0 });
  await expect(e.embed(["hi"], "document")).rejects.toThrow(/401/);
  expect(n).toBe(1);
});

test("VoyageEmbedder does not retry a 403 with a json (real authz) body", async () => {
  let n = 0;
  const fakeFetch = async () => {
    n++;
    return { ok: false, status: 403, text: async () => '{"detail":"forbidden"}' } as any;
  };
  const e = new VoyageEmbedder({ apiKey: "k", baseUrl: "u", model: "voyage-4", dim: 2 }, fakeFetch as any, { retries: 3, backoffMs: 0 });
  await expect(e.embed(["hi"], "document")).rejects.toThrow(/403/);
  expect(n).toBe(1);
});

test("VoyageEmbedder exhausts retries on a persistent 5xx then throws", async () => {
  let n = 0;
  const fakeFetch = async () => {
    n++;
    return { ok: false, status: 500, text: async () => "boom" } as any;
  };
  const e = new VoyageEmbedder({ apiKey: "k", baseUrl: "u", model: "voyage-4", dim: 2 }, fakeFetch as any, { retries: 3, backoffMs: 0 });
  await expect(e.embed(["hi"], "document")).rejects.toThrow(/500/);
  expect(n).toBe(3);
});
