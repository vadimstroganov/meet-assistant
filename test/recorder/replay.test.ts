import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compressCall } from "../../src/recorder/compress";
import { processCall, type Transcript } from "../../src/recorder/pipeline";
import { replay, resolveSource } from "../../src/recorder/replay";
import { fakeTranscribe, writeSyntheticCall } from "../../bench/synthetic";

const root = mkdtempSync(join(tmpdir(), "gmc2-replay-"));
// A plain call directory replays with the service's defaults; here there are none, never the real config.
const noConfig = () => ({});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const call = join(root, "call");
let cached: Transcript;
let providerCalls = 0;

// What a replay must never change: every file's size and mtime under the source.
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const p = join(at, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${p} ${statSync(p).size} ${statSync(p).mtimeMs}`);
    }
  };
  walk(dir);
  return out.sort();
}

beforeAll(async () => {
  writeSyntheticCall(call);
  const calls: Int16Array[] = [];
  const r = await processCall(call, { apiKey: "", selfName: "Probe Self", language: "ru", transcribe: fakeTranscribe(calls) });
  cached = r.transcript!;
  providerCalls = calls.length;
});

test("a cached call replays offline to the same transcript, counting every request as a hit", async () => {
  expect(providerCalls).toBe(2);
  expect(cached.turns.length).toBeGreaterThan(0);
  const before = snapshot(call);
  const fetchBefore = globalThis.fetch;
  const out = join(root, "out-1");
  const r = await replay(call, { defaults: noConfig, out });
  expect(r.ok).toBe(true);
  expect(r.info.misses).toEqual([]);
  expect(r.info.requests).toBe(2);
  expect(r.info.hits).toBe(2);
  expect(r.transcript).toEqual(cached);
  expect(globalThis.fetch).toBe(fetchBefore);
  expect(snapshot(call)).toEqual(before);
  expect(readdirSync(out).sort()).toEqual(["debug.json", "replay.json", "transcript.json", "transcript.md"]);
  expect(JSON.parse(readFileSync(join(out, "transcript.json"), "utf8"))).toEqual(cached);
  const info = JSON.parse(readFileSync(join(out, "replay.json"), "utf8"));
  expect(info).toMatchObject({ variant: "repaired", requests: 2, hits: 2, status: "published", misses: [] });
  expect(typeof info.ms).toBe("number");
  expect("commit" in info && "dirty" in info && "fixture" in info).toBe(true);
});

test("one changed sample is a cache miss: its key is reported, nothing is written, the network stays off", async () => {
  const changed = join(root, "changed");
  cpSync(call, changed, { recursive: true });
  // one sample inside the remote participant's first phrase (3 s .. 9 s)
  const fd = openSync(join(changed, "source-2.pcm"), "r+");
  writeSync(fd, Buffer.from([0x11, 0x22]), 0, 2, 5 * 16_000 * 2);
  closeSync(fd);
  const before = snapshot(changed);
  let fetched = false;
  const realFetch = globalThis.fetch;
  const out = join(root, "out-miss");
  try {
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error("no");
    }) as unknown as typeof fetch;
    const r = await replay(changed, { defaults: noConfig, out });
    expect(r.ok).toBe(false);
    expect(r.info.misses.length).toBe(1);
    expect(r.info.misses[0]!.key).toMatch(/^[0-9a-f]{32}$/u);
    expect(r.info.misses[0]!.seconds).toBeGreaterThan(5);
    expect(r.info.requests).toBe(2); // the self request still hit
    expect(r.info.hits).toBe(1);
    expect(r.transcript).toBeNull();
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(fetched).toBe(false);
  expect(existsSync(out)).toBe(false);
  expect(snapshot(changed)).toEqual(before);
  expect(readdirSync(join(changed, "stt-cache")).length).toBe(2);
});

test("a call chosen to be English replays from its English answers, and a miss names the key the pipeline stores", async () => {
  const english = join(root, "english");
  writeSyntheticCall(english, { page: "english-call" });
  const events = join(english, "events.jsonl");
  writeFileSync(events, `${readFileSync(events, "utf8")}${JSON.stringify({ page: "english-call", t: Date.now(), name: "call.language", data: { language: "en" } })}\n`);
  await processCall(english, { apiKey: "", selfName: "Probe Self", language: "ru", transcribe: fakeTranscribe() });
  const r = await replay(english, { defaults: noConfig, out: null });
  expect(r.info.misses).toEqual([]);
  expect(r.transcript!.language).toBe("en");

  const fd = openSync(join(english, "source-2.pcm"), "r+");
  writeSync(fd, Buffer.from([0x11, 0x22]), 0, 2, 5 * 16_000 * 2);
  closeSync(fd);
  const before = new Set(readdirSync(join(english, "stt-cache")));
  const missed = await replay(english, { defaults: noConfig, out: null });
  expect(missed.info.misses.length).toBe(1);
  await processCall(english, { apiKey: "", selfName: "Probe Self", language: "ru", transcribe: fakeTranscribe() });
  const stored = readdirSync(join(english, "stt-cache")).filter((f) => !before.has(f));
  expect(stored).toEqual([`${missed.info.misses[0]!.key}.json`]);
});

test("events variants: a call's pre-repair backup, a fixture's manifest, or any file", async () => {
  // A backup that renamed the call: the replay reads it instead of events.jsonl, with the same audio and cache.
  const events = readFileSync(join(call, "events.jsonl"), "utf8");
  const renamed = `${events}${JSON.stringify({ type: "event", page: "synthetic-call", t: Date.parse("2026-09-23T14:00:30Z"), name: "call.title", data: { title: "Renamed sync" } })}\n`;
  writeFileSync(join(call, "events.before-repair.bak"), renamed);
  const r = await replay(call, { defaults: noConfig, events: "original", out: null });
  expect(r.ok).toBe(true);
  expect(r.transcript!.title).toBe("Renamed sync");
  expect(r.transcript!.turns).toEqual(cached.turns);
  expect(r.info.variant).toBe("original");

  // A fixture: manifest.json + call/ + variants/, with the language and self name from the manifest.
  const fixture = join(root, "fixture");
  mkdirSync(join(fixture, "variants"), { recursive: true });
  cpSync(call, join(fixture, "call"), { recursive: true });
  writeFileSync(join(fixture, "variants", "events.original.jsonl"), renamed);
  writeFileSync(join(fixture, "manifest.json"), JSON.stringify({
    schema: "gmc2-fixture@1", id: "synthetic", language: "ru", selfName: "Probe Self",
    variants: { repaired: "call/events.jsonl", original: "variants/events.original.jsonl" },
  }));
  const source = resolveSource(fixture, "original");
  expect(source.callDir).toBe(join(fixture, "call"));
  expect(source.eventsFile).toBe(join(fixture, "variants", "events.original.jsonl"));
  expect(source.fixture).toBe("synthetic");
  const f = await replay(fixture, { events: "original", out: null });
  expect(f.ok).toBe(true);
  expect(f.info.fixture).toBe("synthetic");
  expect(f.transcript!.title).toBe("Renamed sync");
  const file = await replay(fixture, { events: join(fixture, "call", "events.jsonl"), out: null });
  expect(file.transcript).toEqual(cached);

  expect(() => resolveSource(fixture, "nope")).toThrow(/does not exist/u);
  await expect(replay(call, { defaults: noConfig, out: join(call, "inside") })).rejects.toThrow(/inside the source/u);
});

test("a call compressed to FLAC after it was finished replays to the same transcript, all from the cache", async () => {
  const compressed = join(root, "compressed");
  cpSync(call, compressed, { recursive: true });
  writeFileSync(join(compressed, "done.json"), '{"status":"published"}\n');
  const r = await compressCall(compressed, { log: () => {} });
  // the full layout: even the silent source-4 has bytes (zeros), and FLAC takes them down to almost nothing
  expect(r.streams.map((s) => s.key)).toEqual(["self-1", "source-2", "source-3", "source-4"]);
  expect(readdirSync(compressed).filter((f) => f.endsWith(".pcm"))).toEqual([]);
  expect(r.streams[3]!.flacBytes).toBeLessThan(r.streams[3]!.pcmBytes / 100);
  const before = snapshot(compressed);
  const out = await replay(compressed, { defaults: noConfig, out: null });
  expect(out.ok).toBe(true);
  expect(out.info).toMatchObject({ requests: 2, hits: 2, misses: [] });
  expect(out.transcript).toEqual(cached);
  expect(snapshot(compressed)).toEqual(before);
});

test("a call the service compresses while it is replayed: the view keeps the files it started with", async () => {
  const live = join(root, "live");
  cpSync(call, live, { recursive: true });
  const pending = replay(live, { defaults: noConfig, out: null });
  // The view exists once replay() has returned; the commit of a compression then deletes each .pcm.
  for (const f of readdirSync(live).filter((x) => x.endsWith(".pcm"))) unlinkSync(join(live, f));
  const r = await pending;
  expect(r.ok).toBe(true);
  expect(r.info).toMatchObject({ requests: 2, hits: 2, misses: [] });
  expect(r.transcript).toEqual(cached);
});
