// The STT key monitor: a refused key shows as rejected, and the calls it holds back are released by a probe that goes
// through, a new key, or `stt retry`.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SttMonitor, accountWaits, probeStt, releaseAccountWaits, unreachableWaits, type ProbeResult } from "../../src/recorder/stt/monitor";
import { DEFAULT_STT, type SttSettings } from "../../src/recorder/stt/provider";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-stt-monitor-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const LATER = Date.now() + 12 * 3600_000;

function calls(name: string): string {
  const callsDir = join(root, name);
  const call = (id: string, files: Record<string, unknown>) => {
    mkdirSync(join(callsDir, id), { recursive: true });
    for (const [file, value] of Object.entries(files)) writeFileSync(join(callsDir, id, file), JSON.stringify(value));
  };
  call("refused", { "attempts.json": { n: 7, nextAt: LATER, error: "Error: 1 STT request(s) failed: HTTP 402: balance", stt: true, account: true } });
  call("refused-before-the-marker", { "attempts.json": { n: 3, nextAt: LATER, error: "Error: 2 STT request(s) failed: HTTP 401: bad key", stt: true } });
  call("network", { "attempts.json": { n: 2, nextAt: LATER, error: "Error: 4 STT request(s) failed", stt: true } });
  call("crash", { "attempts.json": { n: 1, nextAt: LATER, error: "Error: pipeline process exited with code 1", stt: false } });
  call("finished", { "attempts.json": { n: 7, nextAt: LATER, account: true }, "done.json": { status: "published" } });
  call("Not-A-Call", { "attempts.json": { n: 7, nextAt: LATER, account: true } });
  return callsDir;
}
const attempts = (callsDir: string, id: string) => JSON.parse(readFileSync(join(callsDir, id, "attempts.json"), "utf8"));

function monitor(callsDir: string, over: { key?: () => string | null; stt?: () => SttSettings; probe?: (stt: SttSettings, key: string) => Promise<ProbeResult>; firstProbeMs?: number; probeEveryMs?: number } = {}) {
  const logs: string[] = [];
  let wakes = 0;
  const m = new SttMonitor({
    callsDir,
    settings: () => ({ stt: over.stt?.() ?? DEFAULT_STT, apiKey: over.key ? over.key() : "key-1" }),
    log: (l) => logs.push(l),
    wake: () => wakes++,
    probe: over.probe,
    firstProbeMs: over.firstProbeMs,
    probeEveryMs: over.probeEveryMs,
  });
  return { m, logs, wakes: () => wakes };
}

test("the calls a refused key holds back, and releasing them keeps their attempt count", () => {
  const callsDir = calls("release");
  expect(accountWaits(callsDir).sort()).toEqual(["refused", "refused-before-the-marker"]);
  expect(releaseAccountWaits(callsDir, () => {}).sort()).toEqual(["refused", "refused-before-the-marker"]);
  expect(attempts(callsDir, "refused")).toEqual({ n: 7, error: "Error: 1 STT request(s) failed: HTTP 402: balance", stt: true, account: true });
  expect(attempts(callsDir, "network").nextAt).toBe(LATER); // a provider outage keeps its schedule
  expect(attempts(callsDir, "finished").nextAt).toBe(LATER);
  expect(accountWaits(callsDir)).toEqual([]);
  expect(accountWaits(join(root, "no-such-dir"))).toEqual([]);
});

test("key states: missing, ok, rejected after a refusal; `stt retry` releases the waiting calls and wakes the finisher", () => {
  const callsDir = calls("states");
  let key: string | null = null;
  const { m, wakes } = monitor(callsDir, { key: () => key, probeEveryMs: 3600_000 });
  expect(m.keyState()).toBe("missing");
  key = "key-1";
  expect(m.keyState()).toBe("ok");
  m.refused("HTTP 402: balance");
  expect([m.keyState(), m.reason()]).toEqual(["rejected", "HTTP 402: balance"]);
  expect(m.retry()).toBe(2);
  expect([m.keyState(), wakes()]).toEqual(["ok", 1]);
  m.stop();
});

test("a new key (or provider, model, endpoint) releases the waiting calls; the first look only remembers", () => {
  const callsDir = calls("change");
  let key = "key-1";
  let stt: SttSettings = DEFAULT_STT;
  const { m, logs, wakes } = monitor(callsDir, { key: () => key, stt: () => stt });
  expect(m.check()).toBe(false);
  expect(m.check()).toBe(false);
  m.refused("HTTP 401: bad key");
  key = "key-2";
  expect(m.check()).toBe(true);
  expect([m.keyState(), wakes(), accountWaits(callsDir)]).toEqual(["ok", 1, []]);
  expect(logs).toContain("stt: 2 waiting call(s) released: refused, refused-before-the-marker");
  stt = { provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:9/v1" };
  expect(m.check()).toBe(true);
  expect(m.check()).toBe(false);
  m.stop();
});

test("a daemon starting with calls held back probes soon; a probe that goes through releases them", async () => {
  const callsDir = calls("probe");
  const probes: [SttSettings, string][] = [];
  let answer: ProbeResult = "rejected";
  const { m, wakes } = monitor(callsDir, { firstProbeMs: 5, probeEveryMs: 5, probe: async (stt, key) => (probes.push([stt, key]), answer) });
  m.start();
  expect(m.keyState()).toBe("rejected");
  for (let i = 0; i < 100 && probes.length < 2; i++) await Bun.sleep(5);
  expect(probes.length).toBeGreaterThanOrEqual(2); // rejected again: probed again
  expect(probes[0]).toEqual([DEFAULT_STT, "key-1"]);
  expect(accountWaits(callsDir)).toHaveLength(2);
  answer = "ok";
  for (let i = 0; i < 100 && m.keyState() !== "ok"; i++) await Bun.sleep(5);
  expect([m.keyState(), wakes(), accountWaits(callsDir)]).toEqual(["ok", 1, []]);
  const count = probes.length;
  await Bun.sleep(30);
  expect(probes.length).toBe(count); // no more probes once the key works
  m.stop();
  // Nothing waiting at start: no probe at all.
  const quiet = monitor(join(root, "nothing"), { firstProbeMs: 1, probe: async () => { throw new Error("must not probe"); } });
  quiet.m.start();
  await Bun.sleep(10);
  expect(quiet.m.keyState()).toBe("ok");
  quiet.m.stop();
});

test("calls waiting on an unreachable service are released by `stt retry` too, and never make the key count as rejected", async () => {
  const callsDir = calls("unreachable");
  mkdirSync(join(callsDir, "offline"), { recursive: true });
  writeFileSync(join(callsDir, "offline", "attempts.json"), JSON.stringify({ n: 8, nextAt: LATER, error: "transcription service unreachable (16 STT request(s) failed)", stt: true, unreachable: true }));
  expect(unreachableWaits(callsDir)).toEqual(["offline"]);
  expect(accountWaits(callsDir)).not.toContain("offline");
  const { m } = monitor(callsDir, { firstProbeMs: 3600_000, probeEveryMs: 3600_000 });
  m.start();
  expect(m.reason()).toBe("2 call(s) wait for the provider to accept the key"); // the refused ones only
  expect(m.retry()).toBe(3);
  expect(attempts(callsDir, "offline")).toEqual({ n: 8, error: "transcription service unreachable (16 STT request(s) failed)", stt: true, unreachable: true });
  expect(attempts(callsDir, "network").nextAt).toBe(LATER); // an ordinary outage keeps its schedule
  m.stop();
});

test("the probe is one tiny transcription: accepted, or refused by the account", async () => {
  const seen: { url: string; auth: string | null; bytes: number }[] = [];
  const answer = (status: number) => async (url: string, init: RequestInit) => {
    const file = (init.body as FormData).get("file") as Blob;
    seen.push({ url, auth: new Headers(init.headers).get("authorization"), bytes: file.size });
    return new Response(status === 200 ? JSON.stringify({ text: "", segments: [], words: [] }) : "no", { status });
  };
  const stt = { provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:9/v1" };
  expect(await probeStt(stt, "k", answer(200))).toBe("ok");
  expect(await probeStt(stt, "k", answer(401))).toBe("rejected");
  expect(await probeStt(stt, "k", answer(402))).toBe("rejected");
  expect(await probeStt(stt, "k", answer(400))).toBe("error");
  expect(seen[0]).toEqual({ url: "http://127.0.0.1:9/v1/audio/transcriptions", auth: "Bearer k", bytes: 44 + 16_000 }); // 0.5 s of WAV
});
