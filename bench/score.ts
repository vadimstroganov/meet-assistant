// repo-language: cyrillic-data (Russian speech normalisation and filler words used to score Russian calls).
// Scores a transcript of a benchmark fixture against its reference (a Fireflies export of the same call): WER, who
// said what, unnamed speakers, speech we lost and fillers we dropped. A TypeScript port of the 2026-09-24 analysis
// scripts kept in the fixture's analysis/ (load.py, prep.py, align.js, offset.py, stats.py, spk.py, runs.py).
//
//   bun run bench/score.ts <fixture> --variant repaired|original [--transcript <file>] [--write-baseline [--repo-only]]
//
// Without --transcript the variant is replayed offline with the current code first. --write-baseline stores the full
// metrics (names, lost text) in the fixture's baseline/ and only aggregates in test/recorder/bench/razmetka.baseline.json,
// which stays free of names and transcript text. With --repo-only it writes the repository file alone and never
// touches the fixture, whose files are pinned by its manifest (re-hash with fixture.ts manifest after writing there).

import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Transcript } from "../src/recorder/pipeline";
import { isPlaceholderSpeaker } from "../src/core/speakers";
import { readManifest, type FixtureManifest } from "./fixture";

// ---- text and time -------------------------------------------------------------------------------------------------

/** load.py norm(): lowercase, ё -> е, runs of [a-zа-я0-9]. */
export function normWords(text: string): string[] {
  return text.toLowerCase().replace(/ё/gu, "е").match(/[a-zа-я0-9]+/gu) ?? [];
}

/** "MM:SS" or "H:MM:SS" (Fireflies switches format past an hour). */
export function parseClock(value: string): number {
  const parts = value.trim().split(":");
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+$/u.test(p))) throw new Error(`bad time "${value}"`);
  return parts.reduce((n, p) => n * 60 + Number(p), 0);
}

export interface Sentence { text: string; a: number; b: number; spk: string; id: number }
export interface Word { w: string; t: number; spk: string; id: number }

/** Fireflies' export: a top-level array of {sentence, startTime, endTime, speaker_name}; times are cut to whole
 * seconds, so the end is pushed 0.9 s later (prep.py). */
export function parseFireflies(json: unknown): Sentence[] {
  if (!Array.isArray(json)) throw new Error("Fireflies export: expected a top-level array");
  return json.map((s: Record<string, unknown>, id) => ({
    text: String(s.sentence ?? ""),
    a: parseClock(String(s.startTime)),
    b: parseClock(String(s.endTime)) + 0.9,
    spk: String(s.speaker_name ?? s.speaker_id ?? "?"),
    id,
  }));
}

export function transcriptSentences(t: Transcript): Sentence[] {
  return t.turns.map((u) => ({ text: u.text, a: u.startTime, b: u.endTime, spk: u.speakerName, id: u.index }));
}

/** prep.py words(): every word gets a time spread evenly over its sentence, and the list is sorted by that time
 * (stable, as Python's sorted()), so overlapping speech interleaves. Unlike prep.py the times are not rounded to
 * 0.01 s: the 2026-09-24 baseline numbers were computed unrounded, and rounding reorders words that tie. */
export function turnWords(items: Sentence[], order: "time" | "turns" = "time"): Word[] {
  const out: Word[] = [];
  for (const it of items) {
    const ws = normWords(it.text);
    ws.forEach((w, i) => out.push({ w, t: it.a + ((it.b - it.a) * (i + 0.5)) / Math.max(ws.length, 1), spk: it.spk, id: it.id }));
  }
  return order === "time" ? out.sort((x, y) => x.t - y.t) : out;
}

export interface CaptionUtterance { d: string; u: number; s0: number; s1: number; text: string }

/** load.py: Meet's caption channel sends every revision of an utterance (device, utterance id); the final one wins,
 * otherwise the highest revision. Times are seconds from the call start. */
export function captionUtterances(events: { name: string; data: Record<string, unknown> }[], callStartMs: number): CaptionUtterance[] {
  const utt = new Map<string, { d: string; u: number; t0: number; t1: number; v: number; x: string; xf?: string }>();
  for (const e of events) {
    if (e.name !== "meet.captions") continue;
    for (const it of (e.data.items ?? []) as { d: string; u: number; t: number; v: number; x: string; f?: number }[]) {
      const k = `${it.d}\u0000${it.u}`;
      let r = utt.get(k);
      if (r === undefined) {
        r = { d: it.d, u: it.u, t0: it.t, t1: it.t, v: -1, x: "" };
        utt.set(k, r);
      }
      r.t0 = Math.min(r.t0, it.t);
      r.t1 = Math.max(r.t1, it.t);
      if (it.v >= r.v) {
        r.v = it.v;
        r.x = it.x;
      }
      if (it.f === 1) r.xf = it.x;
    }
  }
  return [...utt.values()]
    .map((r) => ({ d: r.d, u: r.u, t0: r.t0, s0: (r.t0 - callStartMs) / 1000, s1: (r.t1 - callStartMs) / 1000, text: r.xf ?? r.x }))
    .sort((a, b) => a.t0 - b.t0)
    .map(({ t0: _, ...rest }) => rest);
}

// ---- alignment -----------------------------------------------------------------------------------------------------

export type Op = [number, number]; // [index in a or -1, index in b or -1]

/** align.js: unit-cost Levenshtein with a full backtrace (n*m bytes); ties prefer the diagonal, then a-only. */
export function align(a: string[], b: string[]): { dist: number; ops: Op[] } {
  const n = a.length, m = b.length;
  const ids = new Map<string, number>();
  const id = (w: string) => {
    let v = ids.get(w);
    if (v === undefined) ids.set(w, (v = ids.size));
    return v;
  };
  const ai = Int32Array.from(a, id), bi = Int32Array.from(b, id);
  const bt = new Uint8Array((n + 1) * (m + 1));
  let prev = new Int32Array(m + 1), cur = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) {
    prev[j] = j;
    bt[j] = 2;
  }
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    bt[i * (m + 1)] = 1;
    const x = ai[i - 1]!;
    const row = i * (m + 1);
    for (let j = 1; j <= m; j++) {
      const s = prev[j - 1]! + (x === bi[j - 1] ? 0 : 1), d = prev[j]! + 1, ins = cur[j - 1]! + 1;
      let v = s, o = 0;
      if (d < v) { v = d; o = 1; }
      if (ins < v) { v = ins; o = 2; }
      cur[j] = v;
      bt[row + j] = o;
    }
    [prev, cur] = [cur, prev];
  }
  const ops: Op[] = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const o = bt[i * (m + 1) + j];
    if (i > 0 && j > 0 && o === 0) ops.push([--i, --j]);
    else if (i > 0 && (o === 1 || j === 0)) ops.push([--i, -1]);
    else ops.push([-1, --j]);
  }
  return { dist: prev[m]!, ops: ops.reverse() };
}

export interface Wer { ref: number; hyp: number; hits: number; sub: number; del: number; ins: number; wer: number }

export function werOf(a: Word[], b: Word[], ops: Op[]): Wer {
  let hits = 0, sub = 0, del = 0, ins = 0;
  for (const [x, y] of ops) {
    if (x >= 0 && y >= 0) a[x]!.w === b[y]!.w ? hits++ : sub++;
    else if (x >= 0) ins++;
    else del++;
  }
  return { ref: b.length, hyp: a.length, hits, sub, del, ins, wer: b.length === 0 ? 0 : (sub + del + ins) / b.length };
}

// ---- offset --------------------------------------------------------------------------------------------------------

const median = (xs: number[]): number => {
  const s = [...xs].sort((p, q) => p - q);
  const k = s.length >> 1;
  return s.length === 0 ? NaN : s.length % 2 ? s[k]! : (s[k - 1]! + s[k]!) / 2;
};

// statistics.quantiles(n=4), the default "exclusive" method.
function quartiles(xs: number[]): [number, number, number] {
  const s = [...xs].sort((p, q) => p - q);
  const n = s.length;
  const at = (j: number) => {
    const m = j * (n + 1);
    const k = Math.min(Math.max(Math.floor(m / 4), 1), n - 1);
    const frac = m / 4 - k;
    return s[k - 1]! + (s[k]! - s[k - 1]!) * frac;
  };
  return n < 2 ? [NaN, NaN, NaN] : [at(1), at(2), at(3)];
}

export interface OffsetEstimate { sec: number; anchors: number; iqr: [number, number]; per10min: { fromMin: number; n: number; median: number }[] }

/** offset.py: 4-word sequences that occur exactly once on both sides (longer than 18 characters) anchor the two
 * timelines; the median of (reference - ours) is the constant offset between them. */
export function estimateOffset(ours: Word[], ref: Word[]): OffsetEstimate {
  const grams = (ws: Word[]) => {
    const g = new Map<string, number[]>();
    for (let i = 0; i + 4 <= ws.length; i++) {
      const k = `${ws[i]!.w} ${ws[i + 1]!.w} ${ws[i + 2]!.w} ${ws[i + 3]!.w}`;
      const list = g.get(k);
      if (list) list.push(ws[i]!.t);
      else g.set(k, [ws[i]!.t]);
    }
    return g;
  };
  const go = grams(ours), gf = grams(ref);
  const pairs: [number, number][] = [];
  for (const [k, ts] of go) {
    const other = gf.get(k);
    if (ts.length === 1 && other?.length === 1 && k.length > 18) pairs.push([ts[0]!, other[0]! - ts[0]!]);
  }
  pairs.sort((p, q) => p[0] - q[0]);
  const d = pairs.map((p) => p[1]);
  const q = quartiles(d);
  const per10min: OffsetEstimate["per10min"] = [];
  const last = pairs.at(-1)?.[0] ?? 0;
  for (let s = 0; s <= last; s += 600) {
    const dd = pairs.filter((p) => p[0] >= s && p[0] < s + 600).map((p) => p[1]);
    if (dd.length > 0) per10min.push({ fromMin: s / 60, n: dd.length, median: round(median(dd), 3) });
  }
  return { sec: round(median(d), 3), anchors: pairs.length, iqr: [round(q[0], 3), round(q[2], 3)], per10min };
}

// ---- metrics -------------------------------------------------------------------------------------------------------

/** A "Speaker N" label: the pipeline could not name the voice (the same pattern the archive's readers use). */
export const isUnnamed = (speaker: string): boolean => isPlaceholderSpeaker(speaker);

// The filler list as of 2026-09-24 (stt/filters.ts FILLERS), frozen here so "kept fillers" keeps one meaning
// while the pipeline's own list evolves.
const FILLERS = new Set(["спасибо", "спасибо большое", "большое спасибо", "всем спасибо", "спасибо за внимание", "пока", "пока пока",
  "всем пока", "до свидания", "дякую", "дякую вам", "tchau", "obrigado", "obrigada", "thank you", "thanks", "bye", "you", "угу", "ага",
  "до новых встреч", "до новых встреч до новых встреч", "хе хе"]);
const isFillerText = (text: string) => FILLERS.has(normWords(text).join(" "));

export interface Share { agree: number; total: number; share: number }
const share = (agree: number, total: number): Share => ({ agree, total, share: total === 0 ? 0 : round(agree / total, 4) });

export interface Dropped { channel: string; start: number; end: number; text: string; reason: string }

export interface ScoreInput {
  transcript: Transcript;
  reference: Sentence[];
  events: { name: string; data: Record<string, unknown> }[];
  callStartMs: number;
  offsetSec?: number; // reference time = ours + offset; estimated from the words when absent
  dropped?: Dropped[] | null; // debug.dropped of the run that produced the transcript
  requests?: number | null;
}

export interface LostSpan { from: number; to: number; words: number; speaker: string; text: string; ours: string }

export interface Metrics {
  turns: number;
  words: { ours: number; reference: number; captions: number };
  captionUtterances: number;
  wer: Wer; // both sides' words sorted by time, as the analysis did; overlapping speech counts against us
  werInOrder: Wer; // turns and sentences kept whole, in order: the usual WER, less sensitive to cross-talk
  captionsWer: Wer; // Meet's own captions against the reference, utterances in order (context, not our output)
  offset: OffsetEstimate & { used: number };
  agreement: {
    wordNamed: Share; // aligned identical words in named turns: same speaker as the reference
    wordAll: Share; // the same over every aligned identical word; an unnamed turn never agrees
    timeNamed: Share; // words of named turns whose turn overlaps (+offset) its own speaker's sentences the longest
    timeTurnNamed: Share; // the same counted in turns
    turnNamed: Share; // named turns whose aligned words mostly belong to the same reference speaker
    turnAll: Share;
  };
  speakerN: { turns: number; words: number; labels: number };
  lost: {
    runs: { words: number; spans: LostSpan[] }; // runs.py: >=5 reference words against <=1/3 as many of ours
    sentences: { count: number; words: number; list: LostSpan[] }; // reference sentences we mostly lack around their time
  };
  fillers: { dropped: number; contradicted: number; kept: number; contradictedList: { start: number; text: string }[] };
  drops: Record<string, number>;
  requests: number | null;
  speakers: Record<string, { words: number; agree: number }>; // word-aligned, by our label
}

export function score(input: ScoreInput): Metrics {
  const sentences = transcriptSentences(input.transcript);
  const ours = turnWords(sentences);
  const ref = turnWords(input.reference);
  const caps = captionUtterances(input.events, input.callStartMs);
  const capWords = turnWords(caps.map((c, id) => ({ text: c.text, a: c.s0, b: c.s1, spk: c.d.split("/").at(-1)!, id })), "turns");

  const words = (ws: Word[]) => ws.map((w) => w.w);
  const al = align(words(ours), words(ref));
  const wer = werOf(ours, ref, al.ops);
  const oursInOrder = turnWords(sentences, "turns"), refInOrder = turnWords(input.reference, "turns");
  const werInOrder = werOf(oursInOrder, refInOrder, align(words(oursInOrder), words(refInOrder)).ops);
  const captionsWer = werOf(capWords, refInOrder, align(words(capWords), words(refInOrder)).ops);
  const est = estimateOffset(ours, ref);
  const off = input.offsetSec ?? est.sec;

  // who said it, by aligned identical words
  const pairs = al.ops.filter(([x, y]) => x >= 0 && y >= 0 && ours[x]!.w === ref[y]!.w).map(([x, y]) => [ours[x]!, ref[y]!] as const);
  let namedAgree = 0, namedTotal = 0, allAgree = 0;
  const speakers: Metrics["speakers"] = {};
  const perTurn = new Map<number, Map<string, number>>();
  for (const [o, f] of pairs) {
    const same = o.spk === f.spk;
    const s = (speakers[o.spk] ??= { words: 0, agree: 0 });
    s.words++;
    if (same) s.agree++;
    if (!isUnnamed(o.spk)) {
      namedTotal++;
      if (same) namedAgree++;
    }
    if (same) allAgree++;
    const c = perTurn.get(o.id) ?? new Map<string, number>();
    c.set(f.spk, (c.get(f.spk) ?? 0) + 1);
    perTurn.set(o.id, c);
  }
  const labelOf = new Map(input.transcript.turns.map((t) => [t.index, t.speakerName]));
  let turnNamed = 0, turnNamedAgree = 0, turnAll = 0;
  for (const [id, counts] of perTurn) {
    let best = "", n = -1;
    for (const [spk, c] of counts) if (c > n) [best, n] = [spk, c]; // Counter.most_common: first seen wins a tie
    const label = labelOf.get(id)!;
    turnAll++;
    if (!isUnnamed(label)) {
      turnNamed++;
      if (best === label) turnNamedAgree++;
    }
  }

  // who said it, by time: the reference speaker whose sentences overlap a named turn (moved by the offset) the
  // longest; independent of the words, so a badly recognised turn still counts
  let timeAgree = 0, timeTotal = 0, timeTurns = 0, timeTurnsAgree = 0;
  for (const u of sentences) {
    if (isUnnamed(u.spk)) continue;
    const a = u.a + off, b = u.b + off;
    const overlap = new Map<string, number>();
    for (const s of input.reference) {
      const o = Math.min(b, s.b) - Math.max(a, s.a);
      if (o > 0) overlap.set(s.spk, (overlap.get(s.spk) ?? 0) + o);
    }
    if (overlap.size === 0) continue;
    let best = "", most = -1;
    for (const [spk, o] of overlap) if (o > most) [best, most] = [spk, o];
    const n = normWords(u.text).length;
    timeTotal += n;
    timeTurns++;
    if (best === u.spk) {
      timeAgree += n;
      timeTurnsAgree++;
    }
  }

  const unnamedTurns = input.transcript.turns.filter((t) => isUnnamed(t.speakerName));

  // speech the reference has and we do not
  const runs: LostSpan[] = [];
  let run: Op[] = [];
  const closeRun = () => {
    const d = run.filter(([, y]) => y >= 0).map(([, y]) => y);
    const o = run.filter(([x]) => x >= 0).map(([x]) => x);
    if (d.length >= 5 && o.length <= d.length / 3) {
      runs.push({ from: ref[d[0]!]!.t, to: ref[d.at(-1)!]!.t, words: d.length, speaker: ref[d[0]!]!.spk, text: d.map((y) => ref[y]!.w).join(" "), ours: o.map((x) => ours[x]!.w).join(" ") });
    }
    run = [];
  };
  for (const op of al.ops) {
    const hit = op[0] >= 0 && op[1] >= 0 && ours[op[0]]!.w === ref[op[1]]!.w;
    if (hit) {
      if (run.length > 0) closeRun();
    } else run.push(op);
  }
  if (run.length > 0) closeRun();
  // Alignment-free: a reference sentence of 5+ words of which fewer than 30% appear among our words within 3 s.
  const lostSentences: LostSpan[] = [];
  let lo = 0;
  for (const s of input.reference) {
    const ws = normWords(s.text);
    if (ws.length < 5) continue;
    while (lo < ours.length && ours[lo]!.t + off < s.a - 3) lo++;
    const near = new Map<string, number>();
    for (let i = lo; i < ours.length && ours[i]!.t + off <= s.b + 3; i++) near.set(ours[i]!.w, (near.get(ours[i]!.w) ?? 0) + 1);
    let found = 0;
    for (const w of ws) {
      const n = near.get(w) ?? 0;
      if (n > 0) {
        found++;
        near.set(w, n - 1);
      }
    }
    if (found / ws.length < 0.3) lostSentences.push({ from: s.a, to: s.b, words: ws.length, speaker: s.spk, text: ws.join(" "), ours: "" });
  }

  // fillers: dropped, and dropped although the reference has the same word at that moment
  const dropped = input.dropped ?? [];
  const fillers = dropped.filter((d) => d.reason === "filler_without_caption");
  const contradicted = fillers.filter((d) => {
    const said = new Set(normWords(d.text));
    return ref.some((w) => said.has(w.w) && w.t >= d.start + off - 3 && w.t <= d.end + off + 3);
  });
  const drops: Record<string, number> = {};
  for (const d of dropped) drops[d.reason] = (drops[d.reason] ?? 0) + 1;

  return {
    turns: input.transcript.turns.length,
    words: { ours: ours.length, reference: ref.length, captions: capWords.length },
    captionUtterances: caps.length,
    wer: roundWer(wer),
    werInOrder: roundWer(werInOrder),
    captionsWer: roundWer(captionsWer),
    offset: { ...est, used: off },
    agreement: {
      wordNamed: share(namedAgree, namedTotal),
      wordAll: share(allAgree, pairs.length),
      timeNamed: share(timeAgree, timeTotal),
      timeTurnNamed: share(timeTurnsAgree, timeTurns),
      turnNamed: share(turnNamedAgree, turnNamed),
      turnAll: share(turnNamedAgree, turnAll),
    },
    speakerN: {
      turns: unnamedTurns.length,
      words: unnamedTurns.reduce((n, t) => n + normWords(t.text).length, 0),
      labels: new Set(unnamedTurns.map((t) => t.speakerName)).size,
    },
    lost: {
      runs: { words: runs.reduce((n, r) => n + r.words, 0), spans: runs },
      sentences: { count: lostSentences.length, words: lostSentences.reduce((n, s) => n + s.words, 0), list: lostSentences },
    },
    fillers: {
      dropped: fillers.length,
      contradicted: contradicted.length,
      kept: input.transcript.turns.filter((t) => isFillerText(t.text)).length,
      contradictedList: contradicted.map((d) => ({ start: d.start, text: d.text })),
    },
    drops,
    requests: input.requests ?? null,
    speakers,
  };
}

const round = (x: number, digits: number) => Math.round(x * 10 ** digits) / 10 ** digits;
const roundWer = (w: Wer): Wer => ({ ...w, wer: round(w.wer, 4) });

export interface Aggregates {
  turns: number;
  words: Metrics["words"];
  wer: Wer;
  werInOrder: Wer;
  captionsWer: number;
  offset: { sec: number; anchors: number };
  agreement: Metrics["agreement"];
  speakerN: Metrics["speakerN"];
  lost: { runs: { words: number; spans: number }; sentences: { count: number; words: number } };
  fillers: { dropped: number; contradicted: number; kept: number };
  drops: Record<string, number>;
  requests: number | null;
}

/** What the repo may hold: numbers only, no names and no transcript text. */
export function aggregates(m: Metrics): Aggregates {
  return {
    turns: m.turns,
    words: m.words,
    wer: m.wer,
    werInOrder: m.werInOrder,
    captionsWer: m.captionsWer.wer,
    offset: { sec: m.offset.sec, anchors: m.offset.anchors },
    agreement: m.agreement,
    speakerN: m.speakerN,
    lost: {
      runs: { words: m.lost.runs.words, spans: m.lost.runs.spans.length },
      sentences: { count: m.lost.sentences.count, words: m.lost.sentences.words },
    },
    fillers: { dropped: m.fillers.dropped, contradicted: m.fillers.contradicted, kept: m.fillers.kept },
    drops: m.drops,
    requests: m.requests,
  };
}

// One-sided: a change beyond these fails as a regression; the same change the other way is reported, so the
// baseline can be tightened. Turn-level shares move in steps of 0.4-0.5 pp on this call, so one turn going wrong
// is already a regression.
// timeNamed went down 0.46-0.69 pp per call (0.55 pp over the three) when the interjections that used to stay Speaker N
// got names from the call's structure and from the words (via "context" and "words", 2026-09-24), and the baselines
// were recorded again at that level. The metric gives a turn to whoever's reference sentence overlaps it the longest,
// and Fireflies does not split interjections out, so a "Да." said inside a neighbour's long reference sentence counts
// for the neighbour. The review of that change went through the 134 words where the metric disagreed with the new
// names and confirmed 128 independently: that person's own captions hold the words, or the person the metric picked
// was named on another audio slot at that moment. Over the three calls the shares that compare the words themselves
// went up (word-named +0.09 pp, word-all +0.73 pp).
export const TOLERANCE = { agreementPp: 0.3, werPp: 0.3, lostWords: 5, fillersContradicted: 1, fillersDroppedShare: 0.15 };
const GATED_AGREEMENT = ["wordNamed", "wordAll", "timeNamed", "turnNamed", "turnAll"] as const;

export function compareMetrics(base: Aggregates, cur: Aggregates): { regressions: string[]; improvements: string[]; notes: string[] } {
  const regressions: string[] = [], improvements: string[] = [], notes: string[] = [];
  const eps = 1e-9;
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  for (const k of GATED_AGREEMENT) {
    const b = base.agreement[k].share, c = cur.agreement[k].share, tol = TOLERANCE.agreementPp / 100;
    if (c < b - tol - eps) regressions.push(`speaker agreement ${k} ${pct(c)}, baseline ${pct(b)} (tolerance ${TOLERANCE.agreementPp} pp)`);
    else if (c > b + tol + eps) improvements.push(`speaker agreement ${k} ${pct(c)}, baseline ${pct(b)}`);
  }
  const bw = base.wer.wer, cw = cur.wer.wer, wt = TOLERANCE.werPp / 100;
  if (cw > bw + wt + eps) regressions.push(`WER ${cw.toFixed(4)}, baseline ${bw.toFixed(4)} (tolerance ${TOLERANCE.werPp} pp)`);
  else if (cw < bw - wt - eps) improvements.push(`WER ${cw.toFixed(4)}, baseline ${bw.toFixed(4)}`);
  if (cur.speakerN.turns > base.speakerN.turns) regressions.push(`Speaker N turns ${cur.speakerN.turns}, baseline ${base.speakerN.turns}`);
  else if (cur.speakerN.turns < base.speakerN.turns) improvements.push(`Speaker N turns ${cur.speakerN.turns}, baseline ${base.speakerN.turns}`);
  const bl = base.lost.runs.words, cl = cur.lost.runs.words;
  if (cl > bl + TOLERANCE.lostWords) regressions.push(`lost words ${cl}, baseline ${bl} (tolerance +${TOLERANCE.lostWords})`);
  else if (cl < bl - TOLERANCE.lostWords) improvements.push(`lost words ${cl}, baseline ${bl}`);
  if (cur.fillers.contradicted > TOLERANCE.fillersContradicted) regressions.push(`${cur.fillers.contradicted} dropped fillers are in the reference (at most ${TOLERANCE.fillersContradicted})`);
  // Two-sided: dropping many more fillers risks real words, dropping far fewer lets Whisper's pause fillers back in.
  const bf = base.fillers.dropped, cf = cur.fillers.dropped;
  if (Math.abs(cf - bf) > TOLERANCE.fillersDroppedShare * bf + eps) regressions.push(`dropped fillers ${cf}, baseline ${bf} (within ±${TOLERANCE.fillersDroppedShare * 100}%)`);
  if (base.requests !== null && cur.requests !== null && cur.requests !== base.requests) regressions.push(`STT requests ${cur.requests}, baseline ${base.requests}`);
  // not gated, reported when they move noticeably
  const moved = (label: string, b: number, c: number, by: number, show = (x: number) => String(x)) => {
    if (Math.abs(c - b) > by + eps) notes.push(`${label} ${show(c)}, baseline ${show(b)}`);
  };
  moved("WER in turn order", base.werInOrder.wer, cur.werInOrder.wer, wt, (x) => x.toFixed(4));
  moved("agreement by time, turns", base.agreement.timeTurnNamed.share, cur.agreement.timeTurnNamed.share, 0.01, pct);
  moved("lost sentences' words", base.lost.sentences.words, cur.lost.sentences.words, TOLERANCE.lostWords);
  moved("turns", base.turns, cur.turns, 5);
  return { regressions, improvements, notes };
}

// ---- fixture glue --------------------------------------------------------------------------------------------------

export const REPO_BASELINE = join(import.meta.dir, "..", "test", "recorder", "bench", "razmetka.baseline.json");

export function readEvents(path: string): { name: string; data: Record<string, unknown> }[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/** Scores one run of a fixture variant: the transcript plus, when known, the run's debug (drops) and request count. */
export function scoreFixture(fixture: string, variant: string, run: { transcript: Transcript; debug?: Record<string, unknown> | null; requests?: number | null }): Metrics {
  const manifest = readManifest(fixture);
  if (manifest === null) throw new Error(`${fixture}: not a fixture (no manifest.json)`);
  const eventsFile = manifest.variants[variant];
  if (eventsFile === undefined) throw new Error(`variant ${variant}: the fixture has ${Object.keys(manifest.variants).join(", ")}`);
  return score({
    transcript: run.transcript,
    reference: parseFireflies(JSON.parse(readFileSync(join(fixture, manifest.reference.file), "utf8"))),
    events: readEvents(join(fixture, eventsFile)),
    callStartMs: manifest.callStartMs,
    offsetSec: manifest.reference.offsetSec,
    dropped: (run.debug?.dropped as Dropped[] | undefined) ?? null,
    requests: run.requests ?? null,
  });
}

export interface RepoBaseline {
  schema: "gmc2-bench-baseline@1";
  fixture: string;
  note: string;
  variants: Record<string, { commit: string | null; dirty: boolean | null; recordedAt: string; metrics: Aggregates }>;
}

export function readRepoBaseline(file = REPO_BASELINE): RepoBaseline | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as RepoBaseline) : null;
}

export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** Records a variant's baseline: the aggregates in the repository file and, unless `repoOnly`, the full metrics in the fixture. */
export function writeBaseline(fixture: string, manifest: FixtureManifest, variant: string, m: Metrics, run: { debug?: Record<string, unknown> | null; commit: string | null; dirty: boolean | null }, repoFile = REPO_BASELINE, repoOnly = false): void {
  const recordedAt = new Date().toISOString();
  if (!repoOnly) {
    writeAtomic(join(fixture, "baseline", `metrics.${variant}.json`), `${JSON.stringify({ variant, commit: run.commit, dirty: run.dirty, recordedAt, ...m }, null, 2)}\n`);
    if (run.debug) writeAtomic(join(fixture, "baseline", `debug.${variant}.json`), `${JSON.stringify(run.debug, null, 2)}\n`);
  }
  const repo: RepoBaseline = readRepoBaseline(repoFile) ?? { schema: "gmc2-bench-baseline@1", fixture: manifest.id, note: "", variants: {} };
  repo.note = "Aggregates only; the full metrics with names live in the fixture's baseline/ (not rewritten by --repo-only). Written by bench/score.ts --write-baseline.";
  repo.variants[variant] = { commit: run.commit, dirty: run.dirty, recordedAt, metrics: aggregates(m) };
  writeAtomic(repoFile, `${JSON.stringify(repo, null, 2)}\n`);
}

export function summary(m: Metrics): string {
  const pct = (s: Share) => `${(s.share * 100).toFixed(1)}% (${s.agree}/${s.total})`;
  return [
    `turns ${m.turns}, words ours ${m.words.ours} / reference ${m.words.reference} / captions ${m.words.captions}`,
    `WER ${m.wer.wer.toFixed(3)} (hits ${m.wer.hits}, S ${m.wer.sub}, D ${m.wer.del}, I ${m.wer.ins}); in turn order ${m.werInOrder.wer.toFixed(3)}; Meet captions ${m.captionsWer.wer.toFixed(3)}`,
    `offset ${m.offset.sec} s from ${m.offset.anchors} anchors (scored with ${m.offset.used})`,
    `speaker agreement: words named ${pct(m.agreement.wordNamed)}, all ${pct(m.agreement.wordAll)}`,
    `  by time named ${pct(m.agreement.timeNamed)} of words, ${pct(m.agreement.timeTurnNamed)} of turns`,
    `  turn majority named ${pct(m.agreement.turnNamed)}, incl. Speaker N ${pct(m.agreement.turnAll)}`,
    `Speaker N: ${m.speakerN.turns} turns, ${m.speakerN.words} words, ${m.speakerN.labels} labels`,
    `lost: ${m.lost.runs.words} words in ${m.lost.runs.spans.length} runs [${m.lost.runs.spans.map((s) => `${Math.round(s.from)}-${Math.round(s.to)}s:${s.words}`).join(", ")}]; ${m.lost.sentences.count} sentences (${m.lost.sentences.words} words) mostly missing`,
    `fillers dropped ${m.fillers.dropped}, contradicted ${m.fillers.contradicted}, kept ${m.fillers.kept}; drops ${JSON.stringify(m.drops)}`,
    `requests ${m.requests ?? "?"}`,
  ].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const fixture = argv.find((a, i) => !a.startsWith("--") && !["--variant", "--transcript"].includes(argv[i - 1] ?? ""));
  const variant = flag("--variant") ?? "repaired";
  const manifest = fixture ? readManifest(resolve(fixture)) : null;
  if (!fixture || manifest === null) {
    console.error("usage: bun run bench/score.ts <fixture> --variant repaired|original [--transcript <file>] [--write-baseline [--repo-only]]");
    process.exit(2);
  }
  const dir = resolve(fixture);
  let run: { transcript: Transcript; debug: Record<string, unknown> | null; requests: number | null; commit: string | null; dirty: boolean | null };
  const file = flag("--transcript");
  if (file !== undefined) {
    // debug.json and replay.json next to the transcript (a replay's --out) add drops and the request count
    const at = dirname(resolve(file));
    const info = existsSync(join(at, "replay.json")) ? JSON.parse(readFileSync(join(at, "replay.json"), "utf8")) : null;
    run = {
      transcript: JSON.parse(readFileSync(file, "utf8")) as Transcript,
      debug: existsSync(join(at, "debug.json")) ? JSON.parse(readFileSync(join(at, "debug.json"), "utf8")) : null,
      requests: info?.requests ?? null, commit: info?.commit ?? null, dirty: info?.dirty ?? null,
    };
  } else {
    const { replay } = await import("../src/recorder/replay");
    const r = await replay(dir, { events: variant, out: null });
    if (!r.ok || r.transcript === null) {
      console.error(`replay failed: ${r.info.misses.length} cache miss(es) ${r.info.misses.map((m) => m.key).join(" ")} ${r.error ?? ""}`);
      process.exit(1);
    }
    run = { transcript: r.transcript, debug: r.debug, requests: r.info.requests, commit: r.info.commit, dirty: r.info.dirty };
  }
  const m = scoreFixture(dir, variant, run);
  console.log(`${manifest.id} ${variant}${run.commit ? ` at ${run.commit}${run.dirty ? "+dirty" : ""}` : ""}`);
  console.log(summary(m));
  // razmetka.baseline.json belongs to one fixture; the others are gated by the suite (bench/suite.ts).
  const repo = readRepoBaseline();
  const base = repo?.fixture === manifest.id ? repo.variants[variant] : undefined;
  if (base !== undefined) {
    const c = compareMetrics(base.metrics, aggregates(m));
    console.log(`against the baseline of ${base.commit ?? "?"}: ${c.regressions.length} regression(s), ${c.improvements.length} improvement(s)`);
    for (const line of c.regressions) console.log(`  REGRESSION ${line}`);
    for (const line of c.improvements) console.log(`  better     ${line}`);
    for (const line of c.notes) console.log(`  moved      ${line}`);
  }
  if (argv.includes("--write-baseline")) {
    if (repo !== null && repo.fixture !== manifest.id) {
      console.error(`${REPO_BASELINE} is the baseline of ${repo.fixture}; record ${manifest.id} with bun run bench/suite.ts --write-baseline`);
      process.exit(2);
    }
    const repoOnly = argv.includes("--repo-only");
    writeBaseline(dir, manifest, variant, m, run, REPO_BASELINE, repoOnly);
    console.log(`baseline written: ${repoOnly ? "" : `${join(dir, "baseline", `metrics.${variant}.json`)} and `}${REPO_BASELINE}`);
  }
}
