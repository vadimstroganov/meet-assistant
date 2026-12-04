// The benchmark over every fixture that has a reference: each call is replayed fully offline with the current code
// (replay.ts: every STT request from the fixture's cache, the network off), scored against its reference (score.ts)
// and set against its row of test/recorder/bench/suite.baseline.json. One table per fixture, then the total over all of
// them (shares pooled over words and turns, not averaged over calls).
//
//   bun run bench/suite.ts [--only <id>[,<id>...]] [--write-baseline]
//
// Exit 1 when a replay misses the cache or a fixture regresses beyond score.ts's TOLERANCE. --write-baseline records
// the current numbers instead: aggregates only (no names, no text), keeping the rows of fixtures not on this machine.
// Fixtures resolve from MEET_ASSISTANT_FIXTURES_DIR like the tests (fixture.ts).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { replay, type ReplayInfo } from "../src/recorder/replay";
import { FIXTURES_DIR, readManifest } from "./fixture";
import { aggregates, compareMetrics, scoreFixture, writeAtomic, type Aggregates, type Metrics } from "./score";

export const SUITE_BASELINE = join(import.meta.dir, "..", "test", "recorder", "bench", "suite.baseline.json");
export const SUITE_VARIANT = "repaired"; // the call's own events.jsonl

export interface SuiteEntry { commit: string | null; dirty: boolean | null; recordedAt: string; metrics: Aggregates }
export interface SuiteBaseline { schema: "gmc2-bench-suite@1"; note: string; variant: string; fixtures: Record<string, SuiteEntry> }

export function readSuiteBaseline(file = SUITE_BASELINE): SuiteBaseline | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SuiteBaseline) : null;
}

/** New rows over the old ones; a fixture this run did not see keeps its row. Sorted by id, so diffs stay small. */
export function mergeBaseline(prev: SuiteBaseline | null, rows: Record<string, SuiteEntry>): SuiteBaseline {
  const fixtures = { ...(prev?.fixtures ?? {}), ...rows };
  return {
    schema: "gmc2-bench-suite@1",
    note: "Aggregates only: numbers per fixture, no names and no transcript text. Written by bench/suite.ts --write-baseline; the tolerances are score.ts's TOLERANCE.",
    variant: SUITE_VARIANT,
    fixtures: Object.fromEntries(Object.keys(fixtures).sort().map((id) => [id, fixtures[id]!])),
  };
}

/** Fixture directories the suite runs: a manifest with the suite's variant and the reference file present. */
export function suiteFixtures(dir = FIXTURES_DIR): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".")) // make-fixture.ts assembles under a hidden name
    .map((name) => join(dir, name))
    .filter((f) => {
      const m = readManifest(f);
      return m !== null && m.variants[SUITE_VARIANT] !== undefined && existsSync(join(f, m.reference.file));
    })
    .sort();
}

export interface FixtureRun { id: string; dir: string; title: string; minutes: number; info: ReplayInfo; metrics: Metrics | null; error: string | null }

/** Replays one fixture offline and scores it; `metrics` is null when a request missed the cache. */
export async function runFixture(dir: string, variant = SUITE_VARIANT): Promise<FixtureRun> {
  const manifest = readManifest(dir);
  if (manifest === null) throw new Error(`${dir}: not a fixture (no manifest.json)`);
  const head = { id: manifest.id, dir, title: manifest.title, minutes: Math.round((manifest.callEndMs - manifest.callStartMs) / 60_000) };
  const r = await replay(dir, { events: variant, out: null });
  if (!r.ok || r.transcript === null) {
    return { ...head, info: r.info, metrics: null, error: `${r.info.misses.length} STT request(s) not in the cache ${r.info.misses.map((m) => m.key).join(" ")} ${r.error ?? ""}`.trim() };
  }
  return { ...head, info: r.info, metrics: scoreFixture(dir, variant, { transcript: r.transcript, debug: r.debug, requests: r.info.requests }), error: null };
}

// ---- the table -----------------------------------------------------------------------------------------------------

type Count = { kind: "count"; n: number };
type Ratio = { kind: "share" | "wer"; num: number; den: number }; // agreement: agree/total; WER: errors/reference words
type Cell = Count | Ratio;
export type Row = Record<(typeof ROWS)[number][0], Cell>;

// The metrics the suite shows, in order. WER in turn order is the usual one; the gate (score.ts) uses the WER over
// words sorted by time, shown below it.
const ROWS = [
  ["turns", "turns"],
  ["speakerNTurns", "Speaker N turns"],
  ["speakerNWords", "Speaker N words"],
  ["wordNamed", "agreement word-named"],
  ["wordAll", "agreement word-all"],
  ["timeNamed", "agreement time-named"],
  ["turnNamed", "agreement turn-named"],
  ["turnAll", "agreement turn-all"],
  ["werInOrder", "WER (in order)"],
  ["wer", "WER (by time, gated)"],
  ["lostWords", "lost words"],
] as const;

export function rowOf(a: Aggregates): Row {
  const share = (s: { agree: number; total: number }): Ratio => ({ kind: "share", num: s.agree, den: s.total });
  const wer = (w: { sub: number; del: number; ins: number; ref: number }): Ratio => ({ kind: "wer", num: w.sub + w.del + w.ins, den: w.ref });
  const count = (n: number): Count => ({ kind: "count", n });
  return {
    turns: count(a.turns),
    speakerNTurns: count(a.speakerN.turns),
    speakerNWords: count(a.speakerN.words),
    wordNamed: share(a.agreement.wordNamed),
    wordAll: share(a.agreement.wordAll),
    timeNamed: share(a.agreement.timeNamed),
    turnNamed: share(a.agreement.turnNamed),
    turnAll: share(a.agreement.turnAll),
    werInOrder: wer(a.werInOrder),
    wer: wer(a.wer),
    lostWords: count(a.lost.runs.words),
  };
}

/** Counts summed, shares and WER pooled over the words and turns of every call. */
export function totalOf(rows: Row[]): Row {
  const out = {} as Row;
  for (const [key] of ROWS) {
    const cells = rows.map((r) => r[key]);
    const first = cells[0] ?? { kind: "count", n: 0 };
    out[key] = first.kind === "count"
      ? { kind: "count", n: cells.reduce((n, c) => n + (c as Count).n, 0) }
      : { kind: first.kind, num: cells.reduce((n, c) => n + (c as Ratio).num, 0), den: cells.reduce((n, c) => n + (c as Ratio).den, 0) };
  }
  return out;
}

const value = (c: Cell): number => (c.kind === "count" ? c.n : c.den === 0 ? 0 : c.num / c.den);

function show(c: Cell): string {
  if (c.kind === "count") return String(c.n);
  if (c.kind === "share") return `${(value(c) * 100).toFixed(2)}% (${c.num}/${c.den})`;
  return `${value(c).toFixed(4)} (${c.num}/${c.den})`;
}

function delta(now: Cell, base: Cell): string {
  const d = value(now) - value(base);
  if (now.kind === "count") return d === 0 ? "0" : `${d > 0 ? "+" : ""}${d}`;
  const pp = d * 100;
  return Math.abs(pp) < 0.005 ? "0" : `${pp > 0 ? "+" : ""}${pp.toFixed(2)} pp`;
}

/** A plain-text table: one line per metric, now against the baseline when there is one. */
export function table(title: string, now: Row, base: Row | null): string {
  const lines: string[][] = [["metric", "now", ...(base ? ["baseline", "change"] : [])]];
  for (const [key, label] of ROWS) lines.push([label, show(now[key]), ...(base ? [show(base[key]), delta(now[key], base[key])] : [])]);
  const widths = lines[0]!.map((_, i) => Math.max(...lines.map((l) => l[i]!.length)));
  const text = lines.map((l) => l.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("   ").trimEnd());
  return [title, ...text].join("\n");
}

// ---- the command ---------------------------------------------------------------------------------------------------

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const write = argv.includes("--write-baseline");
  const onlyAt = argv.indexOf("--only");
  const only = onlyAt >= 0 ? new Set((argv[onlyAt + 1] ?? "").split(",").filter(Boolean)) : null;
  for (const [i, a] of argv.entries()) {
    if (a !== "--write-baseline" && a !== "--only" && !(i === onlyAt + 1 && onlyAt >= 0)) {
      console.error(`unknown argument ${a}\nusage: bun run bench/suite.ts [--only <id>[,<id>...]] [--write-baseline]`);
      process.exit(2);
    }
  }
  const dirs = suiteFixtures().filter((d) => only === null || only.has(readManifest(d)!.id));
  if (dirs.length === 0) {
    console.error(`no fixture with a reference in ${FIXTURES_DIR}${only ? ` matching ${[...only].join(",")}` : ""}`);
    process.exit(2);
  }
  const baseline = readSuiteBaseline();
  const runs: FixtureRun[] = [];
  let failed = false;
  for (const dir of dirs) {
    const run = await runFixture(dir);
    runs.push(run);
    const i = run.info;
    const at = `${i.commit ?? "?"}${i.dirty ? "+dirty" : ""}`;
    const head = `${run.id} "${run.title}", ${run.minutes} min: replay at ${at}, ${i.requests ?? "?"} STT requests (${i.hits ?? "?"} cached, ${i.misses.length} missed), ${(i.ms / 1000).toFixed(1)} s`;
    if (run.metrics === null) {
      console.log(`${head}\n  REPLAY FAILED: ${run.error}\n`);
      failed = true;
      continue;
    }
    const base = baseline?.fixtures[run.id] ?? null;
    const now = aggregates(run.metrics);
    console.log(table(head, rowOf(now), base ? rowOf(base.metrics) : null));
    if (base === null) console.log("  no baseline yet: record one with --write-baseline");
    else {
      const c = compareMetrics(base.metrics, now);
      for (const l of c.regressions) console.log(`  REGRESSION ${l}`);
      for (const l of c.improvements) console.log(`  better     ${l} (tighten the baseline?)`);
      for (const l of c.notes) console.log(`  moved      ${l}`);
      if (c.regressions.length > 0 && !write) failed = true;
      console.log(`  against the baseline of ${base.commit ?? "?"}${base.dirty ? "+dirty" : ""} (${base.recordedAt}): ${c.regressions.length} regression(s)`);
    }
    console.log("");
  }
  const scored = runs.filter((r) => r.metrics !== null);
  if (scored.length > 1) {
    const all = scored.every((r) => baseline?.fixtures[r.id] !== undefined);
    const words = scored.reduce((n, r) => n + r.metrics!.words.reference, 0);
    console.log(table(`total over ${scored.length} calls (${scored.reduce((n, r) => n + r.minutes, 0)} min, ${words} reference words)`,
      totalOf(scored.map((r) => rowOf(aggregates(r.metrics!)))), all ? totalOf(scored.map((r) => rowOf(baseline!.fixtures[r.id]!.metrics))) : null));
    console.log("");
  }
  if (write) {
    if (failed) {
      console.error("baseline not written: a replay failed");
      process.exit(1);
    }
    const rows = Object.fromEntries(scored.map((r) => [r.id, { commit: r.info.commit, dirty: r.info.dirty, recordedAt: new Date().toISOString(), metrics: aggregates(r.metrics!) }]));
    writeAtomic(SUITE_BASELINE, `${JSON.stringify(mergeBaseline(baseline, rows), null, 2)}\n`);
    console.log(`baseline written for ${scored.map((r) => r.id).join(", ")}: ${SUITE_BASELINE}`);
  }
  process.exit(failed ? 1 : 0);
}
