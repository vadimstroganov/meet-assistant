// The three-call benchmark (bench/suite.ts): every fixture in suite.baseline.json is replayed offline with the
// current code and held to its row within score.ts's TOLERANCE. The fixtures live outside the repo (fixture.ts); a
// fixture that is not on this machine is skipped, the others still run. After a deliberate change:
//   bun run bench/suite.ts --write-baseline
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transcript } from "../../src/recorder/pipeline";
import { FIXTURES_DIR, verifyFixture } from "../../bench/fixture";
import { aggregates, compareMetrics, score, type Aggregates } from "../../bench/score";
import { mergeBaseline, readSuiteBaseline, rowOf, runFixture, suiteFixtures, table, totalOf, type SuiteEntry } from "../../bench/suite";

const baseline = readSuiteBaseline();
const root = mkdtempSync(join(tmpdir(), "gmc2-suite-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function transcript(turns: [string, number, number, string][]): Transcript {
  const names = [...new Set(turns.map((t) => t[0]))];
  return {
    schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:synthetic", title: "Synthetic", meetingDate: new Date(0).toISOString(), duration: 1,
    meetingLink: null, participants: names.map((name) => ({ name, email: null })), speakers: names.map((name, id) => ({ id, name })),
    turns: turns.map(([speakerName, startTime, endTime, text], index) => ({ index, text, speakerId: names.indexOf(speakerName), speakerName, startTime, endTime, sentiment: null, stream: "source-1", via: "captions" })),
    gaps: [],
  };
}

function synthetic(turns: [string, number, number, string][], reference: [string, number, number, string][]): Aggregates {
  return aggregates(score({
    transcript: transcript(turns),
    reference: reference.map(([spk, a, b, text], id) => ({ text, a, b, spk, id })),
    events: [], callStartMs: 0, offsetSec: 0,
  }));
}

test("totals pool words and turns over the calls instead of averaging their shares", () => {
  const a = synthetic(
    [["Anna Test", 0, 4, "добрый день коллеги"], ["Speaker 1", 5, 9, "да давайте обсудим релиз"]],
    [["Anna Test", 0, 4, "добрый день коллеги"], ["Boris Test", 5, 9, "да давайте обсудим релиз"]],
  );
  const b = synthetic([["Boris Test", 0, 2, "хорошо"]], [["Anna Test", 0, 2, "хорошо спасибо"]]);
  const t = totalOf([rowOf(a), rowOf(b)]);
  expect(t.turns).toEqual({ kind: "count", n: 3 });
  expect(t.speakerNTurns).toEqual({ kind: "count", n: 1 });
  expect(t.speakerNWords).toEqual({ kind: "count", n: 4 });
  // named words: 3 of 3 agree in the first call, 0 of 1 in the second: 3/4 pooled, not (100% + 0%) / 2
  expect(t.wordNamed).toEqual({ kind: "share", num: 3, den: 4 });
  expect(t.wordAll).toEqual({ kind: "share", num: 3, den: 8 });
  expect(t.werInOrder).toEqual({ kind: "wer", num: 1, den: 9 });

  const text = table("two calls", t, rowOf(a));
  expect(text.split("\n")[0]).toBe("two calls");
  expect(text).toMatch(/agreement word-named\s+75\.00% \(3\/4\)\s+100\.00% \(3\/3\)\s+-25\.00 pp/u);
  expect(text).toMatch(/WER \(in order\)\s+0\.1111 \(1\/9\)/u);
  expect(text).toMatch(/turns\s+3\s+2\s+\+1/u);
  expect(table("alone", t, null).split("\n")[1]).toMatch(/^metric\s+now$/u);
});

test("the suite baseline keeps the rows of fixtures a run did not see, sorted, with numbers only", () => {
  const m = synthetic([["Anna Test", 0, 4, "добрый день коллеги"]], [["Anna Test", 0, 4, "добрый день коллеги"]]);
  const entry = (commit: string): SuiteEntry => ({ commit, dirty: false, recordedAt: "2026-09-24T00:00:00.000Z", metrics: m });
  const prev = mergeBaseline(null, { "zzz-call": entry("aaa1111"), "aaa-call": entry("aaa1111") });
  const next = mergeBaseline(prev, { "mmm-call": entry("bbb2222"), "zzz-call": entry("bbb2222") });
  expect(Object.keys(next.fixtures)).toEqual(["aaa-call", "mmm-call", "zzz-call"]);
  expect(next.fixtures["aaa-call"]!.commit).toBe("aaa1111");
  expect(next.fixtures["zzz-call"]!.commit).toBe("bbb2222");
  expect(JSON.stringify(next)).not.toContain("Anna");
});

test("fixtures: a manifest with the call's own events and its reference file; hidden (half-made) ones are not", () => {
  const dir = join(root, "fixtures");
  const make = (name: string, manifest: object | null, withReference: boolean) => {
    mkdirSync(join(dir, name, "reference"), { recursive: true });
    if (manifest) writeFileSync(join(dir, name, "manifest.json"), JSON.stringify(manifest));
    if (withReference) writeFileSync(join(dir, name, "reference", "fireflies.json"), "[]");
  };
  const manifest = (id: string) => ({ id, reference: { file: "reference/fireflies.json", offsetSec: 1 }, variants: { repaired: "call/events.jsonl" } });
  make("b-call", manifest("b-call"), true);
  make("a-call", manifest("a-call"), true);
  make("no-reference", manifest("no-reference"), false);
  make("no-manifest", null, true);
  make(".c-call.partial-1", manifest("c-call"), true);
  make("other-variant", { ...manifest("other-variant"), variants: { original: "x" } }, true);
  writeFileSync(join(dir, "stray.txt"), "");
  expect(suiteFixtures(dir)).toEqual([join(dir, "a-call"), join(dir, "b-call")]);
  expect(suiteFixtures(join(root, "none"))).toEqual([]);
});

test("the recorded baseline covers the three calls and holds aggregates only", () => {
  expect(baseline).not.toBeNull();
  expect(Object.keys(baseline!.fixtures)).toEqual(["muf8t6af-o7re18", "mufhg3ie-jioinn", "mufjkxyi-xqs3t8"]);
  // every value under metrics is a number (a request count may be null): no names, no transcript text
  const leaves = (v: unknown): unknown[] => (v !== null && typeof v === "object" ? Object.values(v).flatMap(leaves) : [v]);
  for (const row of Object.values(baseline!.fixtures)) {
    for (const leaf of leaves(row.metrics)) expect(leaf === null || typeof leaf === "number").toBe(true);
  }
});

describe("benchmark suite", () => {
  for (const [id, base] of Object.entries(baseline?.fixtures ?? {})) {
    const dir = join(FIXTURES_DIR, id);
    test.skipIf(!existsSync(join(dir, "manifest.json")))(`${id}: every STT request from the cache, within the tolerances of its baseline`, async () => {
      const check = verifyFixture(dir, { skipPcm: true });
      expect({ missing: check.missing, extra: check.extra, mismatched: check.mismatched }).toEqual({ missing: [], extra: [], mismatched: [] });
      const run = await runFixture(dir);
      expect(run.info.misses).toEqual([]);
      expect(run.error).toBeNull();
      const now = aggregates(run.metrics!);
      const c = compareMetrics(base.metrics, now);
      const lines = [...c.regressions.map((l) => `REGRESSION ${l}`), ...c.improvements.map((l) => `better (tighten the baseline?) ${l}`), ...c.notes.map((l) => `moved ${l}`)];
      if (lines.length > 0) console.log(`${table(`[bench-suite ${id}] ${run.info.ms} ms`, rowOf(now), rowOf(base.metrics))}\n${lines.join("\n")}`);
      expect(c.regressions).toEqual([]);
    }, 180_000);
  }
});
