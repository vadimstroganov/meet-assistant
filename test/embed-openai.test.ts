import { expect, test } from "bun:test";
import { OpenAiEmbedder } from "../src/embed/openai";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function embedderWithData(data: unknown[]): OpenAiEmbedder {
  // Bun's fetch type also has a static preconnect property; this stub uses only its callable seam.
  const fakeFetch = (async () => jsonResponse({ data })) as unknown as typeof fetch;
  return new OpenAiEmbedder(
    { apiKey: "test-key", baseUrl: "https://embeddings.example.test/v1/embeddings", model: "text-embedding-test", dim: 2 },
    fakeFetch,
  );
}

test("OpenAiEmbedder posts to the configured full endpoint and restores input order", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return jsonResponse({
      data: [
        { object: "embedding", index: 1, embedding: [0, 5] },
        { object: "embedding", index: 0, embedding: [3, 4] },
      ],
    });
  }) as unknown as typeof fetch;
  const embedder = new OpenAiEmbedder(
    { apiKey: "secret", baseUrl: "https://gateway.example.test/openai/v1/embeddings", model: "text-embedding-3-large", dim: 2 },
    fakeFetch,
  );

  const vectors = await embedder.embed(["first", "second"], "query");

  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://gateway.example.test/openai/v1/embeddings");
  expect(calls[0].init?.method).toBe("POST");
  expect(new Headers(calls[0].init?.headers).get("authorization")).toBe("Bearer secret");
  expect(new Headers(calls[0].init?.headers).get("content-type")).toBe("application/json");
  expect(JSON.parse(String(calls[0].init?.body))).toEqual({
    input: ["first", "second"],
    model: "text-embedding-3-large",
    dimensions: 2,
  });
  expect(vectors).toHaveLength(2);
  expect(vectors[0][0]).toBeCloseTo(0.6, 6);
  expect(vectors[0][1]).toBeCloseTo(0.8, 6);
  expect(vectors[1][0]).toBeCloseTo(0, 6);
  expect(vectors[1][1]).toBeCloseTo(1, 6);
  expect(Math.hypot(vectors[0][0], vectors[0][1])).toBeCloseTo(1, 6);
  expect(Math.hypot(vectors[1][0], vectors[1][1])).toBeCloseTo(1, 6);
});

test("OpenAiEmbedder rejects a missing position and a wrong vector length", async () => {
  await expect(
    embedderWithData([{ index: 0, embedding: [1, 0] }]).embed(["first", "second"], "document"),
  ).rejects.toThrow(/missing embedding for input 1/);

  await expect(
    embedderWithData([{ index: 0, embedding: [1, 0, 0] }]).embed(["first"], "document"),
  ).rejects.toThrow(/embedding length 3 != expected dim 2/);
});

test("OpenAiEmbedder rejects a malformed embedding shape with its input index", async () => {
  for (const embedding of ["base64", [1, null], ["1", "0"]]) {
    await expect(
      embedderWithData([{ index: 0, embedding }]).embed(["first"], "document"),
    ).rejects.toThrow(
      "OpenAI embeddings response: embedding for input 0 must be an array of numbers",
    );
  }

  await expect(
    embedderWithData([
      { index: 0, embedding: [1, 0] },
      { index: 1, embedding: "base64" },
    ]).embed(["first", "second"], "document"),
  ).rejects.toThrow(
    "OpenAI embeddings response: embedding for input 1 must be an array of numbers",
  );
});

test("OpenAiEmbedder returns an empty array without an HTTP request", async () => {
  let requests = 0;
  const fakeFetch = (async () => {
    requests++;
    throw new Error("fetch must not be called");
  }) as unknown as typeof fetch;
  const embedder = new OpenAiEmbedder(
    { apiKey: "secret", baseUrl: "https://embeddings.example.test/v1/embeddings", model: "model", dim: 2 },
    fakeFetch,
  );

  expect(await embedder.embed([], "query")).toEqual([]);
  expect(requests).toBe(0);
});

const transientResponses = [
  { name: "429 rate limit", status: 429, body: '{"error":"rate limit"}' },
  { name: "5xx server error", status: 503, body: '{"error":"unavailable"}' },
  { name: "HTML-bodied 403 edge block", status: 403, body: "<!doctype html><html><title>Forbidden</title></html>" },
] as const;

for (const sample of transientResponses) {
  test(`OpenAiEmbedder retries ${sample.name} and then succeeds`, async () => {
    let requests = 0;
    const fakeFetch = (async () => {
      requests++;
      if (requests === 1) {
        return new Response(sample.body, { status: sample.status });
      }
      return jsonResponse({ data: [{ index: 0, embedding: [3, 4] }] });
    }) as unknown as typeof fetch;
    const embedder = new OpenAiEmbedder(
      { apiKey: "secret", baseUrl: "https://embeddings.example.test/v1/embeddings", model: "model", dim: 2 },
      fakeFetch,
      { retries: 3, backoffMs: 0 },
    );

    const vectors = await embedder.embed(["text"], "document");
    expect(requests).toBe(2);
    expect(vectors[0][0]).toBeCloseTo(0.6, 6);
    expect(vectors[0][1]).toBeCloseTo(0.8, 6);
  });
}

test("OpenAiEmbedder retries a network throw and then succeeds", async () => {
  let requests = 0;
  const fakeFetch = (async () => {
    requests++;
    if (requests === 1) throw new Error("network down");
    return jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] });
  }) as unknown as typeof fetch;
  const embedder = new OpenAiEmbedder(
    { apiKey: "secret", baseUrl: "https://embeddings.example.test/v1/embeddings", model: "model", dim: 2 },
    fakeFetch,
    { retries: 3, backoffMs: 0 },
  );

  expect(await embedder.embed(["text"], "query")).toHaveLength(1);
  expect(requests).toBe(2);
});

const permanentResponses = [
  { name: "JSON 401", status: 401, body: '{"error":"invalid key"}' },
  { name: "JSON 403", status: 403, body: '{"error":"forbidden"}' },
  { name: "other 4xx", status: 400, body: '{"error":"bad request"}' },
] as const;

for (const sample of permanentResponses) {
  test(`OpenAiEmbedder does not retry ${sample.name}`, async () => {
    let requests = 0;
    const fakeFetch = (async () => {
      requests++;
      return new Response(sample.body, { status: sample.status });
    }) as unknown as typeof fetch;
    const embedder = new OpenAiEmbedder(
      { apiKey: "secret", baseUrl: "https://embeddings.example.test/v1/embeddings", model: "model", dim: 2 },
      fakeFetch,
      { retries: 3, backoffMs: 0 },
    );

    await expect(embedder.embed(["text"], "document")).rejects.toThrow(new RegExp(String(sample.status)));
    expect(requests).toBe(1);
  });
}

test("OpenAiEmbedder stops after three attempts for a persistent transient error", async () => {
  let requests = 0;
  const fakeFetch = (async () => {
    requests++;
    return new Response("rate limit", { status: 429 });
  }) as unknown as typeof fetch;
  const embedder = new OpenAiEmbedder(
    { apiKey: "secret", baseUrl: "https://embeddings.example.test/v1/embeddings", model: "model", dim: 2 },
    fakeFetch,
    { retries: 3, backoffMs: 0 },
  );

  await expect(embedder.embed(["text"], "document")).rejects.toThrow(/429/);
  expect(requests).toBe(3);
});
