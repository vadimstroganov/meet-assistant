// The 50-minute call of 2026-09-24 ("razmetka"), replayed offline with the current code and scored against the
// Fireflies transcript of the same call. Needs the fixture (1 GB, outside the repo); skipped without it.
// Tolerances and what each metric means: bench/score.ts. Refresh the baseline after a deliberate change with
//   bun run bench/score.ts <fixture> --variant repaired --write-baseline --repo-only   (and --variant original)
// (--repo-only writes razmetka.baseline.json alone; without it the fixture's baseline/ is rewritten too, and its
// manifest then needs bun run bench/fixture.ts manifest <fixture>)
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { replay } from "../../src/recorder/replay";
import { FIXTURES_DIR, verifyFixture } from "../../bench/fixture";
import { aggregates, compareMetrics, readRepoBaseline, scoreFixture, summary } from "../../bench/score";

const FIXTURE = join(FIXTURES_DIR, "muf8t6af-o7re18");
const present = existsSync(join(FIXTURE, "manifest.json"));
const baseline = readRepoBaseline();

describe.skipIf(!present)("benchmark: the razmetka call", () => {
  test("the fixture is intact (every file but the PCM against its sha256; changed PCM shows up as cache misses)", () => {
    const check = verifyFixture(FIXTURE, { skipPcm: true });
    expect({ missing: check.missing, extra: check.extra, mismatched: check.mismatched }).toEqual({ missing: [], extra: [], mismatched: [] });
  });

  for (const variant of ["repaired", "original"]) {
    test(`${variant} events: every STT request from the cache, no regression against the baseline`, async () => {
      const base = baseline?.variants[variant];
      expect(base).toBeDefined();
      const cache = join(FIXTURE, "call", "stt-cache");
      const before = readdirSync(cache).length;
      const r = await replay(FIXTURE, { events: variant, out: null });
      expect(r.info.misses).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.info.requests).toBe(base!.metrics.requests);
      expect(readdirSync(cache).length).toBe(before);

      const m = scoreFixture(FIXTURE, variant, { transcript: r.transcript!, debug: r.debug, requests: r.info.requests });
      const c = compareMetrics(base!.metrics, aggregates(m));
      const lines = [...c.regressions.map((l) => `REGRESSION ${l}`), ...c.improvements.map((l) => `better (tighten the baseline?) ${l}`), ...c.notes.map((l) => `moved ${l}`)];
      if (lines.length > 0) console.log(`[bench ${variant}] ${r.info.ms} ms\n${summary(m)}\n${lines.join("\n")}`);
      expect(c.regressions).toEqual([]);
    }, 120_000);
  }
});
