import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transcript } from "../../src/recorder/pipeline";
import {
  aggregates, align, captionUtterances, compareMetrics, estimateOffset, normWords, parseClock, parseFireflies, score, turnWords,
  werOf, writeBaseline, type Sentence,
} from "../../bench/score";
import type { FixtureManifest } from "../../bench/fixture";

const root = mkdtempSync(join(tmpdir(), "gmc2-score-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("words and times: the analysis' normalisation and both Fireflies time formats", () => {
  expect(normWords("Ёлка, привет! Мы в 2026-м: OK?")).toEqual(["елка", "привет", "мы", "в", "2026", "м", "ok"]);
  expect(normWords("…")).toEqual([]);
  expect(parseClock("00:03")).toBe(3);
  expect(parseClock("50:08")).toBe(3008);
  expect(parseClock("1:02:03")).toBe(3723);
  for (const bad of ["", "5", "1:2:3:4", "a:10"]) expect(() => parseClock(bad)).toThrow();
  const ff = parseFireflies([
    { sentence: "Добрый день.", startTime: "00:03", endTime: "00:05", speaker_name: "Anna Test", speaker_id: 0 },
    { sentence: "Начнём.", startTime: "1:00:10", endTime: "1:00:12", speaker_name: "Boris Test", speaker_id: 1 },
  ]);
  expect(ff).toEqual([
    { text: "Добрый день.", a: 3, b: 5.9, spk: "Anna Test", id: 0 },
    { text: "Начнём.", a: 3610, b: 3612.9, spk: "Boris Test", id: 1 },
  ]);
  expect(() => parseFireflies({ sentences: [] })).toThrow(/array/u);
});

test("word times are spread over each sentence, and overlapping speech interleaves by time", () => {
  const items: Sentence[] = [
    { text: "один два три четыре", a: 0, b: 4, spk: "A", id: 0 },
    { text: "пять шесть", a: 1, b: 3, spk: "B", id: 1 },
  ];
  // equal times keep the sentence order (a stable sort, as Python's sorted())
  expect(turnWords(items).map((w) => [w.w, w.t])).toEqual([["один", 0.5], ["два", 1.5], ["пять", 1.5], ["три", 2.5], ["шесть", 2.5], ["четыре", 3.5]]);
  expect(turnWords(items, "turns").map((w) => w.w)).toEqual(["один", "два", "три", "четыре", "пять", "шесть"]);
});

test("alignment: Levenshtein distance, and ties go to the diagonal", () => {
  const a = "the cat sat on the mat".split(" "), b = "the cat sat on mat today".split(" ");
  const r = align(a, b);
  expect(r.dist).toBe(2);
  const toWords = (ws: string[]) => ws.map((w, i) => ({ w, t: i, spk: "x", id: 0 }));
  expect(werOf(toWords(a), toWords(b), r.ops)).toEqual({ ref: 6, hyp: 6, hits: 4, sub: 2, del: 0, ins: 0, wer: 2 / 6 });
  expect(align(["x"], ["y"]).ops).toEqual([[0, 0]]);
  expect(align([], ["y", "z"])).toEqual({ dist: 2, ops: [[-1, 0], [-1, 1]] });
  expect(align(["y"], [])).toEqual({ dist: 1, ops: [[0, -1]] });
});

// A deterministic stream of distinct-looking Russian words: 4-word sequences are long and unique.
const VOCAB = ["коллеги", "давайте", "обсудим", "релиз", "следующей", "неделе", "потом", "вернемся", "задачам", "проверим", "метрики", "договорились"];
const wordsOf = (n: number, seed: number) => Array.from({ length: n }, (_, i) => VOCAB[(i * 7 + seed * 3 + ((i * i) % 5)) % VOCAB.length]!).join(" ");

test("offset: unique 4-word anchors recover a constant shift between the timelines", () => {
  const ref: Sentence[] = [], ours: Sentence[] = [];
  for (let k = 0; k < 40; k++) {
    const text = `${wordsOf(8, k)} ${k}`;
    ref.push({ text, a: k * 20 + 2.5, b: k * 20 + 8.5, spk: "A", id: k });
    ours.push({ text, a: k * 20, b: k * 20 + 6, spk: "A", id: k });
  }
  const est = estimateOffset(turnWords(ours), turnWords(ref));
  expect(est.sec).toBe(2.5);
  expect(est.anchors).toBeGreaterThan(40);
  expect(est.iqr).toEqual([2.5, 2.5]);
  expect(est.per10min.map((p) => p.fromMin)).toEqual([0, 10]);
});

test("captions: one utterance per device and id; the final text wins, else the latest revision", () => {
  const ev = (items: unknown[]) => ({ name: "meet.captions", data: { items } });
  const caps = captionUtterances([
    ev([{ d: "spaces/x/devices/7", u: 1, v: 1, t: 1_000, x: "добрый" }]),
    ev([{ d: "spaces/x/devices/7", u: 1, v: 3, t: 2_000, x: "добрый день коллеги" }, { d: "spaces/x/devices/8", u: 1, v: 1, t: 2_500, x: "да" }]),
    ev([{ d: "spaces/x/devices/7", u: 1, v: 2, t: 3_000, x: "добрый день", f: 1 }]),
    { name: "roster", data: {} },
  ], 0);
  expect(caps).toEqual([
    { d: "spaces/x/devices/7", u: 1, s0: 1, s1: 3, text: "добрый день" },
    { d: "spaces/x/devices/8", u: 1, s0: 2.5, s1: 2.5, text: "да" },
  ]);
});

function transcript(turns: [string, number, number, string][]): Transcript {
  const names = [...new Set(turns.map((t) => t[0]))];
  return {
    schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:synthetic", title: "Synthetic", meetingDate: new Date(0).toISOString(), duration: 1,
    meetingLink: null, participants: names.map((name) => ({ name, email: null })), speakers: names.map((name, id) => ({ id, name })),
    turns: turns.map(([speakerName, startTime, endTime, text], index) => ({ index, text, speakerId: names.indexOf(speakerName), speakerName, startTime, endTime, sentiment: null, stream: "source-1", via: "captions" })),
    gaps: [],
  };
}

test("score: WER, who said what by words, by time and by turn, unnamed speakers, lost speech and fillers", () => {
  // Reference: Anna, Boris, Anna, then a long Boris sentence we did not transcribe at all.
  const reference: Sentence[] = [
    { text: "добрый день коллеги давайте начнем", a: 1.2, b: 5.2, spk: "Anna Test", id: 0 },
    { text: "да давайте обсудим релиз на следующей неделе", a: 6.2, b: 11.2, spk: "Boris Test", id: 1 },
    { text: "хорошо тогда проверим метрики", a: 12.2, b: 15.2, spk: "Anna Test", id: 2 },
    { text: "еще одна длинная фраза которую мы целиком потеряли", a: 30.2, b: 36.2, spk: "Boris Test", id: 3 },
  ];
  const ours = transcript([
    ["Anna Test", 0, 4, "Добрый день, коллеги, давайте начнём."],
    ["Anna Test", 5, 10, "Да, давайте обсудим релиз на следующей неделе."], // Boris's words under Anna's name
    ["Speaker 1", 11, 14, "Хорошо, тогда проверим метрики."],
  ]);
  const dropped = [
    { channel: "source-1", start: 20, end: 20.5, text: "Угу.", reason: "filler_without_caption" },
    { channel: "source-1", start: 11, end: 11.3, text: "Хорошо.", reason: "filler_without_caption" }, // the reference has "хорошо" there
    { channel: "source-1", start: 25, end: 26, text: "Продолжение следует.", reason: "hard_phrase_or_sound_tag" },
  ];
  const m = score({ transcript: ours, reference, events: [], callStartMs: 0, offsetSec: 1.2, dropped, requests: 3 });
  expect(m.turns).toBe(3);
  expect(m.words).toEqual({ ours: 16, reference: 24, captions: 0 });
  expect(m.wer).toMatchObject({ ref: 24, hyp: 16, hits: 16, sub: 0, del: 8, ins: 0 });
  expect(m.agreement.wordNamed).toEqual({ agree: 5, total: 12, share: 0.4167 });
  expect(m.agreement.wordAll).toEqual({ agree: 5, total: 16, share: 0.3125 });
  expect(m.agreement.turnNamed).toEqual({ agree: 1, total: 2, share: 0.5 });
  expect(m.agreement.turnAll).toEqual({ agree: 1, total: 3, share: 0.3333 });
  // by time: turn 1 overlaps Boris's sentence the longest, so its 7 words disagree
  expect(m.agreement.timeNamed).toEqual({ agree: 5, total: 12, share: 0.4167 });
  expect(m.agreement.timeTurnNamed).toEqual({ agree: 1, total: 2, share: 0.5 });
  expect(m.speakerN).toEqual({ turns: 1, words: 4, labels: 1 });
  expect(m.lost.runs.words).toBe(8);
  expect(m.lost.runs.spans).toMatchObject([{ from: 30.575, to: 35.825, words: 8, speaker: "Boris Test" }]);
  expect(m.lost.sentences).toMatchObject({ count: 1, words: 8 });
  expect(m.fillers).toMatchObject({ dropped: 2, contradicted: 1, kept: 0 });
  expect(m.drops).toEqual({ filler_without_caption: 2, hard_phrase_or_sound_tag: 1 });
  expect(m.requests).toBe(3);
  expect(m.offset.used).toBe(1.2);

  // the repo baseline keeps numbers only
  const agg = JSON.stringify(aggregates(m));
  for (const secret of ["Anna", "Boris", "добрый", "потеряли"]) expect(agg).not.toContain(secret);
});

test("baseline comparison is one-sided: regressions fail, improvements are only reported", () => {
  const m = score({
    transcript: transcript([["Anna Test", 0, 4, "добрый день коллеги"], ["Speaker 1", 5, 9, "да давайте обсудим релиз"]]),
    reference: [
      { text: "добрый день коллеги", a: 0, b: 4, spk: "Anna Test", id: 0 },
      { text: "да давайте обсудим релиз", a: 5, b: 9, spk: "Boris Test", id: 1 },
    ],
    events: [], callStartMs: 0, offsetSec: 0, dropped: Array.from({ length: 20 }, () => ({ channel: "s", start: 50, end: 51, text: "Угу.", reason: "filler_without_caption" })), requests: 2,
  });
  const base = aggregates(m);
  expect(compareMetrics(base, base)).toEqual({ regressions: [], improvements: [], notes: [] });
  const clone = () => JSON.parse(JSON.stringify(base)) as typeof base;

  const worse = clone();
  worse.agreement.wordNamed.share -= 0.004;
  worse.wer.wer += 0.004;
  worse.speakerN.turns += 1;
  worse.lost.runs.words += 6;
  worse.fillers.contradicted = 2;
  worse.fillers.dropped = 24; // +20%
  worse.requests = 3;
  const r = compareMetrics(base, worse);
  expect(r.regressions).toHaveLength(7);
  expect(r.improvements).toEqual([]);

  const within = clone();
  within.agreement.wordNamed.share -= 0.002;
  within.wer.wer += 0.002;
  within.lost.runs.words += 5;
  within.fillers.contradicted = 1;
  within.fillers.dropped = 17; // -15%
  expect(compareMetrics(base, within).regressions).toEqual([]);

  const better = clone();
  better.agreement.timeNamed.share += 0.01;
  better.wer.wer -= 0.01;
  better.speakerN.turns = 0;
  better.lost.runs.words -= 6;
  const b = compareMetrics(base, better);
  expect(b.regressions).toEqual([]);
  expect(b.improvements).toHaveLength(4);
});

test("--write-baseline: full metrics into the fixture, aggregates only into the repo file", () => {
  const fixture = join(root, "fixture");
  mkdirSync(join(fixture, "baseline"), { recursive: true });
  const manifest = { id: "synthetic" } as FixtureManifest;
  const m = score({
    transcript: transcript([["Anna Test", 0, 4, "добрый день коллеги"]]),
    reference: [{ text: "добрый день коллеги", a: 0, b: 4, spk: "Anna Test", id: 0 }],
    events: [], callStartMs: 0, offsetSec: 0,
  });
  const repo = join(root, "repo", "baseline.json");
  writeBaseline(fixture, manifest, "repaired", m, { debug: { dropped: [] }, commit: "abc1234", dirty: false }, repo);
  writeBaseline(fixture, manifest, "original", m, { debug: null, commit: "abc1234", dirty: true }, repo);
  const full = JSON.parse(readFileSync(join(fixture, "baseline", "metrics.repaired.json"), "utf8"));
  expect(full.speakers["Anna Test"]).toEqual({ words: 3, agree: 3 });
  expect(JSON.parse(readFileSync(join(fixture, "baseline", "debug.repaired.json"), "utf8"))).toEqual({ dropped: [] });
  const text = readFileSync(repo, "utf8");
  expect(text).not.toContain("Anna");
  const saved = JSON.parse(text);
  expect(Object.keys(saved.variants)).toEqual(["repaired", "original"]);
  expect(saved.variants.original).toMatchObject({ commit: "abc1234", dirty: true, metrics: { turns: 1 } });

  // --repo-only: the repo file alone; the fixture (pinned by its manifest's hashes) is not written.
  const pinned = join(root, "pinned");
  writeBaseline(pinned, manifest, "repaired", m, { debug: { dropped: [] }, commit: "def5678", dirty: false }, repo, true);
  expect(existsSync(pinned)).toBe(false);
  expect(JSON.parse(readFileSync(repo, "utf8")).variants.repaired).toMatchObject({ commit: "def5678", metrics: { turns: 1 } });
});
