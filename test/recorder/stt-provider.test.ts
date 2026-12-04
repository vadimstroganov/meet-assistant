// The STT provider seam: DeepInfra and any OpenAI-compatible endpoint through the same client, chosen by config.
import { expect, test } from "bun:test";
import { ENDPOINT, MODEL, isAccountError } from "../../src/recorder/stt/deepinfra";
import { probeStt } from "../../src/recorder/stt/monitor";
import { DEFAULT_STT, LEGACY_STT_IDENTITY, createSttProvider, deepInfraProvider, sttEndpoint, sttIdentity } from "../../src/recorder/stt/provider";
import { REQ } from "../../src/recorder/stt/requests";

const OK_BODY = JSON.stringify({ text: " hello", language: "en", segments: [{ start: 0, end: 1, text: " hello" }], words: [{ start: 0.1, end: 0.6, word: "hello" }] });

function recording() {
  const seen: { url: string; auth: string | null; body: FormData }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: init.body as FormData });
    return new Response(OK_BODY, { status: 200, headers: { "x-request-id": "r1" } });
  };
  return { seen, fetch };
}

test("DeepInfra declares what the request packer relies on", () => {
  const provider = deepInfraProvider({ apiKey: "k" });
  expect(provider).toMatchObject({ name: "deepinfra", model: MODEL, endpoint: ENDPOINT });
  expect(provider.capabilities).toEqual({ maxRequestSeconds: REQ.hardMaxS, maxUploadBytes: 25 * 1024 * 1024, wordTimestamps: true });
  // The longest request, as WAV (the fallback upload), fits the upload limit.
  expect(44 + provider.capabilities.maxRequestSeconds * 16_000 * 2).toBeLessThan(provider.capabilities.maxUploadBytes);
});

test("transcribe goes through the existing client with the provider's key", async () => {
  const { seen, fetch } = recording();
  const provider = createSttProvider(DEFAULT_STT, "secret-key");
  const response = await provider.transcribe(new Int16Array(16_000), { language: "en", encode: null, fetch });
  expect(response).toMatchObject({ text: " hello", language: "en", requestId: "r1", words: [{ start: 0.1, end: 0.6, word: "hello" }] });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.url).toBe(ENDPOINT);
  expect(seen[0]!.auth).toBe("Bearer secret-key");
  expect(seen[0]!.body.get("model")).toBe(MODEL);
  expect(seen[0]!.body.get("language")).toBe("en");
  expect(seen[0]!.body.get("response_format")).toBe("verbose_json");
});

test("openai: the same client against stt_base_url with stt_model; the key is read on every request", async () => {
  const { seen, fetch } = recording();
  let key = "first";
  const provider = createSttProvider({ provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:9999/v1/" }, () => key);
  expect(provider).toMatchObject({ name: "openai", model: "whisper-1", endpoint: "http://127.0.0.1:9999/v1/audio/transcriptions" });
  await provider.transcribe(new Int16Array(1600), { encode: null, fetch });
  key = "second";
  await provider.transcribe(new Int16Array(1600), { encode: null, fetch });
  expect(seen.map((s) => [s.url, s.auth, s.body.get("model")])).toEqual([
    ["http://127.0.0.1:9999/v1/audio/transcriptions", "Bearer first", "whisper-1"],
    ["http://127.0.0.1:9999/v1/audio/transcriptions", "Bearer second", "whisper-1"],
  ]);
});

test("endpoints: a base URL gets the transcription path, a full URL is kept, each provider has its default", () => {
  expect(sttEndpoint(DEFAULT_STT)).toBe(ENDPOINT);
  expect(sttEndpoint({ provider: "openai", model: "whisper-1", baseUrl: null })).toBe("https://api.openai.com/v1/audio/transcriptions");
  expect(sttEndpoint({ provider: "openai", model: "m", baseUrl: "https://stt.example/v1/audio/transcriptions" })).toBe("https://stt.example/v1/audio/transcriptions");
  expect(sttEndpoint({ provider: "deepinfra", model: MODEL, baseUrl: "https://api.deepinfra.com/v1/openai" })).toBe(ENDPOINT);
  // DeepInfra's endpoint named explicitly is still the legacy identity: its cached responses stay valid.
  expect(sttIdentity({ provider: "deepinfra", model: MODEL, baseUrl: "https://api.deepinfra.com/v1/openai/" })).toBe(LEGACY_STT_IDENTITY);
  expect(sttIdentity({ provider: "openai", model: MODEL, baseUrl: "https://api.deepinfra.com/v1/openai" })).not.toBe(LEGACY_STT_IDENTITY);
});

test("an unknown provider is refused plainly", () => {
  expect(() => createSttProvider({ provider: "whisper.cpp", model: "m", baseUrl: null }, "k")).toThrow("stt_provider whisper.cpp is not supported; use deepinfra or openai");
});

test("openai: an exhausted balance (429 insufficient_quota) makes the call wait as an account error, not retry for a day", async () => {
  const provider = createSttProvider({ provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:9999/v1" }, "oa-key");
  let calls = 0;
  const fetch = async () => {
    calls++;
    return Response.json({ error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" } }, { status: 429 });
  };
  const error = await provider.transcribe(new Int16Array(1600), { encode: null, fetch, sleep: async () => {} }).catch((e) => e);
  expect(isAccountError(error)).toBe(true);
  expect(error.retryable).toBe(false);
  expect(calls).toBe(1);
  // The key probe of the STT monitor sees it as a rejected key, so the calls it holds back resume after a top-up.
  expect(await probeStt({ provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:9999/v1" }, "oa-key", fetch)).toBe("rejected");
});
