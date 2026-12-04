import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processCall, toMarkdown } from "../../src/recorder/pipeline";
import { copyPlan, indexExtent, makeFixture } from "../../bench/make-fixture";
import { readManifest, verifyFixture } from "../../bench/fixture";
import { fakeTranscribe, writeSyntheticCall } from "../../bench/synthetic";

const root = mkdtempSync(join(tmpdir(), "gmc2-make-fixture-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const call = join(root, "calls", "synthetic-call");
const reference = join(root, "fireflies.json");
const clock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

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

// A published call as the service leaves it (finish.ts): the cache from the run, transcript, debug and done.json;
// the reference repeats our words 2 s later on its clock.
beforeAll(async () => {
  writeSyntheticCall(call);
  const r = await processCall(call, { apiKey: "", selfName: "Probe Self", language: "ru", transcribe: fakeTranscribe() });
  const t = r.transcript!;
  writeFileSync(join(call, "transcript.json"), `${JSON.stringify(t, null, 2)}\n`);
  writeFileSync(join(call, "transcript.md"), toMarkdown(t));
  writeFileSync(join(call, "debug.json"), `${JSON.stringify(r.debug, null, 2)}\n`);
  writeFileSync(join(call, "done.json"), JSON.stringify({ status: "published", part: 1, turns: t.turns.length, sttGaps: 0, published: null }));
  writeFileSync(reference, JSON.stringify(t.turns.map((u) => ({ sentence: u.text, startTime: clock(u.startTime + 2), endTime: clock(u.endTime + 2), speaker_name: u.speakerName, speaker_id: u.speakerId }))));
});

test("copy plan: every index, the audio each stream has, the cache; nothing while compression is at work", () => {
  const p = copyPlan(call);
  if ("wait" in p) throw new Error(p.wait);
  expect(p.audio).toEqual({ "self-1": "pcm", "source-2": "pcm", "source-3": "pcm", "source-4": "pcm" });
  expect(p.files.filter((f) => !f.startsWith("stt-cache/"))).toEqual([
    "events.jsonl", "self-1.jsonl", "self-1.pcm", "source-2.jsonl", "source-2.pcm", "source-3.jsonl", "source-3.pcm", "source-4.jsonl", "source-4.pcm",
  ]);
  expect(p.files.filter((f) => f.startsWith("stt-cache/"))).toHaveLength(2);
  expect(p.dropped).toEqual([]);

  const busy = join(root, "busy");
  cpSync(call, busy, { recursive: true });
  mkdirSync(join(busy, ".flac-work"));
  expect(copyPlan(busy)).toEqual({ wait: ".flac-work/ exists: the service is compressing this call" });
  rmSync(join(busy, ".flac-work"), { recursive: true });

  // mid-swap: a .pcm and a .flac of one stream. The .pcm is the stream only when it holds what the index refers to.
  writeFileSync(join(busy, "source-2.flac"), "fLaC");
  expect(indexExtent(join(busy, "source-2.jsonl"))).toBe(statSync(join(busy, "source-2.pcm")).size);
  const both = copyPlan(busy);
  if ("wait" in both) throw new Error(both.wait);
  expect(both.audio["source-2"]).toBe("pcm");
  expect(both.files).not.toContain("source-2.flac");
  expect(both.dropped).toEqual(["source-2.flac"]);
  writeFileSync(join(busy, "source-2.pcm"), "");
  expect(copyPlan(busy)).toMatchObject({ wait: expect.stringContaining("source-2 has both .pcm (0 bytes) and .flac") });

  // compressed, and pruned: a .flac alone, an index alone
  rmSync(join(busy, "source-2.pcm"));
  rmSync(join(busy, "source-3.pcm"));
  const done = copyPlan(busy);
  if ("wait" in done) throw new Error(done.wait);
  expect(done.audio).toMatchObject({ "source-2": "flac", "source-3": "none" });
  expect(done.files).toContain("source-2.flac");
  expect(done.files).toContain("source-3.jsonl");

  rmSync(join(busy, "done.json"));
  expect(copyPlan(busy)).toEqual({ wait: "no done.json: the call is not finished" });
});

test("a fixture from a published call: cloned, replayed with every request cached, hashed; the call untouched", async () => {
  const before = snapshot(call);
  const into = join(root, "fixtures");
  const f = await makeFixture(call, { reference, into, minAnchors: 1 });
  expect(snapshot(call)).toEqual(before);
  expect(f.dir).toBe(join(into, "synthetic-call"));
  expect(readdirSync(into)).toEqual(["synthetic-call"]); // the staging directory is gone
  expect(f.replay.misses).toEqual([]);
  expect(f.replay.requests).toBe(2);
  expect(f.replay.hits).toBe(2);
  const m = readManifest(f.dir)!;
  expect(m).toMatchObject({
    schema: "gmc2-fixture@1", id: "synthetic-call", title: "Synthetic sync", language: "ru", selfName: "Probe Self", pcmFormat: "full",
    audio: { "self-1": "pcm", "source-2": "pcm", "source-3": "pcm", "source-4": "pcm" },
    reference: { file: "reference/fireflies.json" }, variants: { repaired: "call/events.jsonl" }, source: "calls/synthetic-call",
  });
  // 2 s, give or take the whole seconds Fireflies cuts its times to
  expect(Math.abs(m.reference.offsetSec - 2)).toBeLessThanOrEqual(0.5);
  expect(verifyFixture(f.dir).ok).toBe(true);
  expect(readdirSync(join(f.dir, "baseline")).sort()).toEqual(["debug.published-run.json", "debug.repaired.json", "done.json", "metrics.repaired.json", "transcript.json", "transcript.md"]);
  expect(readFileSync(join(f.dir, "call", "source-2.pcm")).equals(readFileSync(join(call, "source-2.pcm")))).toBe(true);
  // never over an existing fixture
  await expect(makeFixture(call, { reference, into, minAnchors: 1 })).rejects.toThrow(/already exists/u);
});

test("a fixture of a call chosen to be English says so in its manifest and replays from its English answers", async () => {
  const english = join(root, "calls", "english-call");
  writeSyntheticCall(english, { page: "english-call" });
  appendFileSync(join(english, "events.jsonl"), `${JSON.stringify({ page: "english-call", t: Date.now(), name: "call.language", data: { language: "en" } })}\n`);
  const r = await processCall(english, { apiKey: "", selfName: "Probe Self", language: "ru", transcribe: fakeTranscribe() });
  const t = r.transcript!;
  writeFileSync(join(english, "transcript.json"), `${JSON.stringify(t, null, 2)}\n`);
  writeFileSync(join(english, "transcript.md"), toMarkdown(t));
  writeFileSync(join(english, "debug.json"), `${JSON.stringify(r.debug, null, 2)}\n`);
  writeFileSync(join(english, "done.json"), JSON.stringify({ status: "published", part: 1, turns: t.turns.length, sttGaps: 0, published: null }));
  const f = await makeFixture(english, { reference, into: join(root, "fixtures-english"), minAnchors: 1 });
  expect(readManifest(f.dir)!.language).toBe("en");
  expect(f.replay.misses).toEqual([]);
});

test("a call still being compressed is waited for, and given up on after the wait", async () => {
  const busy = join(root, "calls", "busy-call");
  cpSync(call, busy, { recursive: true });
  mkdirSync(join(busy, ".flac-work"));
  const lines: string[] = [];
  const into = join(root, "fixtures-busy");
  await expect(makeFixture(busy, { reference, into, waitMs: 30, pollMs: 10, minAnchors: 1, log: (l) => lines.push(l) })).rejects.toThrow(/no consistent state/u);
  expect(lines.some((l) => l.includes("waiting, .flac-work/ exists"))).toBe(true);
  expect(existsSync(join(into, "busy-call"))).toBe(false);
  expect(readdirSync(into)).toEqual([]);
});
