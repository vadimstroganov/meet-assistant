// repo-language: cyrillic-data (Russian speech examples).
// Names remote speech word by word, after attribution.ts has named the segments. Every Whisper word of a remote
// channel is aligned, in time order, against the caption words of all remote speakers (the words Meet later rewrote
// included, the user's own as competitors), and the channel's words are cut into phrases at pauses long enough for
// the audio slot to change speaker: a phrase whose words clearly match one person's captions names its words, in
// unnamed and named turns alike; otherwise the segment's name stands. Pure functions over epoch-ms times (the page
// clock), like attribution.ts.
//
// Why words and not segments: a Meet audio slot carries different people over time, and the turns left unnamed are
// mostly short interjections during or right after someone else's speech. Their words are in the captions, under the
// right name, but overlapping time spans of two speakers make a segment-level vote ambiguous, and Meet may rewrite a
// caption so that only an earlier revision still holds the words.

import { isUnnamed, normText, stripMarks, type CapEvent, type Turn } from "./attribution";
import { splitText } from "./stt/map";

/** A Whisper word on the call timeline, epoch ms, text as the provider wrote it. */
export interface SttWord { w: string; t0: number; t1: number }
/** A remote segment with its words (the words' text is the segment's text). */
export interface WordSeg { stream: string; t0: number; t1: number; text: string; words: SttWord[] }
/**
 * One caption word: `t` is when it first appeared (epoch ms), `final` false for a word a later revision rewrote,
 * `line` the number of words in its caption line's final text.
 */
export interface CapToken { t: number; spk: string; w: string; key: string; final: boolean; line: number; self: boolean }

// ---------- caption tokens --------------------------------------------------------------------------------------------

const GHOST_SAME_MS = 5_000;

/**
 * Every word each caption line ever showed; words of speakers in `self` (the user) are marked `self`: they compete
 * for a remote word (the user speaking over someone, or echo) but never name it. The final text gives the
 * `final` words; a word that a revision replaced and that the final text does not carry around the same time (itself,
 * or grown into a longer word) is kept as well, since Meet sometimes rewrites what was said into something else.
 * A character keeps the time its position was first seen, as captionWords does.
 */
export function captionTokens(events: CapEvent[], self: Set<string> = new Set()): CapToken[] {
  const lines = new Map<string, { text: string; times: number[]; spk: string; ghosts: { w: string; t: number }[] }>();
  for (const e of [...events].sort((x, y) => x.t - y.t)) {
    const L = lines.get(e.k) ?? { text: "", times: [], spk: stripMarks(e.s), ghosts: [] };
    for (const m of L.text.matchAll(/\S+/gu)) {
      if (m.index! + m[0].length <= e.p) continue; // untouched by this revision
      for (const w of normText(m[0]).split(" ")) if (w) L.ghosts.push({ w, t: L.times[m.index!]! });
    }
    const text = L.text.slice(0, e.p) + e.a;
    const times = L.times.slice(0, e.p);
    for (let i = e.p; i < text.length; i += 1) times.push(i < L.times.length ? L.times[i]! : e.t);
    lines.set(e.k, { ...L, text, times });
  }
  const out: CapToken[] = [];
  for (const [key, L] of lines) {
    const own = self.has(L.spk);
    const finals: CapToken[] = [];
    for (const m of L.text.matchAll(/\S+/gu)) {
      for (const w of normText(m[0]).split(" ")) if (w) finals.push({ t: L.times[m.index!]!, spk: L.spk, w, key, final: true, line: 0, self: own });
    }
    const ghosts: CapToken[] = [];
    for (const g of L.ghosts) {
      const near = (x: { w: string; t: number }) => Math.abs(x.t - g.t) <= GHOST_SAME_MS;
      if (finals.some((f) => near(f) && f.w.startsWith(g.w))) continue; // still there, or a partial word that grew
      if (ghosts.some((x) => near(x) && x.w === g.w)) continue;
      ghosts.push({ t: g.t, spk: L.spk, w: g.w, key, final: false, line: 0, self: own });
    }
    for (const c of [...finals, ...ghosts]) out.push({ ...c, line: finals.length });
  }
  // Ties keep line order: a line's words share a time when they arrived in one revision.
  return out.map((c, n) => ({ c, n })).sort((a, b) => a.c.t - b.c.t || a.n - b.n).map((x) => x.c);
}

// ---------- word similarity -------------------------------------------------------------------------------------------

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur.push(Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

export const MIN_SIM = 0.6;

/**
 * How alike two normalized words are, 0..1. Exact for short words and numbers (one letter decides "да"/"до",
 * "вам"/"там"); longer words may differ by a share of their letters, as Whisper and Meet spell the same speech
 * differently ("андрей" and "андре", "волим" and "уволим"). Below MIN_SIM it is 0.
 */
export function wordSim(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length <= 3 || b.length <= 3 || /\d/u.test(a) || /\d/u.test(b)) return 0;
  const r = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  return r >= MIN_SIM ? r : 0;
}

/** How much a matched word says about who spoke: short words are common to everyone, long ones are not. */
export const wordWeight = (w: string): number => Math.min(1, w.length / 5);

// ---------- alignment -------------------------------------------------------------------------------------------------

export interface AlignOptions {
  lagMs: number; // captions appear this long after the speech
  beforeMs: number; // a caption word may be placed this much before the Whisper word (lag removed)
  afterMs: number; // ... and this much after it
}

export const ALIGN: Omit<AlignOptions, "lagMs"> = { beforeMs: 2_000, afterMs: 4_000 };

interface Tok { word: number; w: string; mid: number }
/** A Whisper word's caption word: its speaker, and the other speakers with an equally good word in the window. */
export interface WordMatch { j: number; spk: string; self: boolean; w: string; t: number; final: boolean; line: number; sim: number; score: number; alternatives: string[] }

// Whisper words as normalized tokens ("Пока-пока" is two), each with a share of its word's time.
function sttTokens(words: SttWord[]): Tok[] {
  const out: Tok[] = [];
  words.forEach((word, n) => {
    const parts = normText(word.w).split(" ").filter(Boolean);
    const step = (word.t1 - word.t0) / Math.max(1, parts.length);
    parts.forEach((w, k) => out.push({ word: n, w, mid: word.t0 + step * (k + 0.5) }));
  });
  return out;
}

/** Fenwick tree over caption positions: the best chain ending before a position. */
class PrefixMax {
  private readonly v: Float64Array;
  private readonly at: Int32Array;
  constructor(n: number) {
    this.v = new Float64Array(n + 1);
    this.at = new Int32Array(n + 1).fill(-1);
  }
  get(j: number): { v: number; at: number } { // best over positions 0..j-1
    let v = 0, at = -1;
    for (let i = j; i > 0; i -= i & -i) if (this.v[i]! > v) { v = this.v[i]!; at = this.at[i]!; }
    return { v, at };
  }
  set(j: number, v: number, at: number): void { // position j (0-based)
    for (let i = j + 1; i < this.v.length; i += i & -i) if (v > this.v[i]!) { this.v[i] = v; this.at[i] = at; }
  }
}

/**
 * One channel's words against every caption word, both in time order: the set of word pairs with the largest total
 * score (similarity x weight) in which both sides keep their order, each pair within the time window. Skipping words
 * on either side costs nothing: captions miss words, Whisper misses others, and the captions hold everyone else's
 * speech too. Returns, per Whisper word, its matched caption word (null when none).
 */
export function alignChannel(words: SttWord[], caps: CapToken[], opts: AlignOptions): (WordMatch | null)[] {
  const toks = sttTokens(words);
  const times = caps.map((c) => c.t - opts.lagMs);
  const pairs: { i: number; j: number; sim: number; score: number }[] = [];
  let lo = 0;
  toks.forEach((tok, i) => {
    while (lo < caps.length && times[lo]! < tok.mid - opts.beforeMs) lo += 1;
    for (let j = lo; j < caps.length && times[j]! <= tok.mid + opts.afterMs; j += 1) {
      const sim = wordSim(tok.w, caps[j]!.w);
      if (sim > 0) pairs.push({ i, j, sim, score: sim * wordWeight(tok.w) });
    }
  });
  // Maximum-weight chain increasing in both i and j (pairs come grouped by i, ascending).
  const best = new Float64Array(pairs.length), prev = new Int32Array(pairs.length).fill(-1);
  const rows = new Map<number, [number, number]>(); // token -> its pairs [from, to)
  const tree = new PrefixMax(caps.length);
  for (let a = 0; a < pairs.length;) {
    let b = a;
    while (b < pairs.length && pairs[b]!.i === pairs[a]!.i) b += 1;
    rows.set(pairs[a]!.i, [a, b]);
    for (let k = a; k < b; k += 1) {
      const q = tree.get(pairs[k]!.j);
      best[k] = q.v + pairs[k]!.score;
      prev[k] = q.at;
    }
    for (let k = a; k < b; k += 1) tree.set(pairs[k]!.j, best[k]!, k);
    a = b;
  }
  const end = tree.get(caps.length);
  const tokMatch = new Map<number, { j: number; sim: number; score: number }>();
  for (let k = end.at; k >= 0; k = prev[k]!) tokMatch.set(pairs[k]!.i, pairs[k]!);
  // Per word: its best token, and who else has an equally good word in the same window.
  const out: (WordMatch | null)[] = words.map(() => null);
  for (const [i, m] of tokMatch) {
    const tok = toks[i]!, cap = caps[m.j]!;
    const [from, to] = rows.get(i)!;
    const alternatives = new Set<string>();
    for (let k = from; k < to; k += 1) if (caps[pairs[k]!.j]!.spk !== cap.spk && pairs[k]!.sim >= m.sim) alternatives.add(caps[pairs[k]!.j]!.spk);
    const cur = out[tok.word];
    if (cur === null || m.score > cur.score) out[tok.word] = { j: m.j, spk: cap.spk, self: cap.self, w: cap.w, t: cap.t, final: cap.final, line: cap.line, sim: m.sim, score: m.score, alternatives: [...alternatives] };
  }
  return out;
}

export interface AlignedWord { word: SttWord; match: WordMatch | null }

/** Where caption words fall relative to the Whisper words in this call, measured from matches nobody else could claim. */
export interface Offset { centerMs: number; matches: number; measured: boolean }

export interface NarrowOptions {
  minMatches: number; // confident matches needed to measure the offset
  narrowBeforeMs: number; // the second pass: a caption word this much before the measured point
  narrowAfterMs: number; // ... to this much after it
}

// Measured on three calls, as caption word time minus Whisper word middle over confident matches: medians +118,
// +362 and +497 ms, and [median - 1000, median + 1500] holds 99.2-99.4% of them on each call.
export const NARROW: NarrowOptions = { minMatches: 30, narrowBeforeMs: 1_000, narrowAfterMs: 1_500 };

// A confident match for measuring the offset: the same long word of a remote speaker, nobody else's in the window.
const confident = (m: WordMatch | null): m is WordMatch => m !== null && !m.self && m.sim === 1 && m.w.length >= 5 && m.alternatives.length === 0;

/**
 * Every remote channel's words (all its segments as one sequence, in time order) aligned against the captions. A
 * first pass in the wide window around `lagMs` measures where caption words really fall relative to the Whisper words
 * (the median over confident matches); the second pass aligns again in the narrow window around that point, which
 * keeps other speakers' words out of reach. Too few confident matches: the first pass stands.
 */
export function alignChannels(segs: WordSeg[], caps: CapToken[], opts: AlignOptions & NarrowOptions): { aligned: Map<string, AlignedWord[]>; offset: Offset } {
  const byStream = new Map<string, SttWord[]>();
  for (const s of segs) {
    const list = byStream.get(s.stream);
    if (list) list.push(...s.words);
    else byStream.set(s.stream, [...s.words]);
  }
  const streams = [...byStream].map(([stream, ws]) => [stream, ws.sort((a, b) => a.t0 - b.t0)] as const);
  const pass = (o: AlignOptions) => new Map(streams.map(([stream, words]) => {
    const matches = alignChannel(words, caps, o);
    return [stream, words.map((word, k) => ({ word, match: matches[k]! }))] as const;
  }));
  const wide = pass(opts);
  const offsets: number[] = [];
  for (const ws of wide.values()) for (const x of ws) if (confident(x.match)) offsets.push(x.match.t - (x.word.t0 + x.word.t1) / 2);
  offsets.sort((a, b) => a - b);
  if (offsets.length < opts.minMatches) return { aligned: wide, offset: { centerMs: opts.lagMs, matches: offsets.length, measured: false } };
  const centerMs = Math.round(offsets[offsets.length >> 1]!);
  const narrow = pass({ lagMs: centerMs, beforeMs: opts.narrowBeforeMs, afterMs: opts.narrowAfterMs });
  return { aligned: narrow, offset: { centerMs, matches: offsets.length, measured: true } };
}

/**
 * The caption lag for the rules that read caption revisions by time (attribution.ts nameFromContext): estimateLag's
 * when it is confident, else the offset the alignment measured, else estimateLag's placeholder. On three of four calls
 * with channel captions estimateLag was not confident and fell back to 700 ms, while the alignment measured 333, 362
 * and 497 ms (on the fourth both said about 100 ms). At 700 ms the first revisions of a reply that began 0.5 s after
 * a "Хорошо." fell inside that segment's window and named it after the one who replied.
 */
export function contextLag(lag: { lagMs: number; confident: boolean }, offset: Offset): number {
  return !lag.confident && offset.measured ? offset.centerMs : lag.lagMs;
}

// ---------- naming turns by phrases ----------------------------------------------------------------------------------

export interface NamingOptions {
  minSwitchMs: number; // a channel changes speaker only across a pause at least this long
  minEvidence: number; // a speaker is named in a phrase only with at least this much unambiguous matched score
  shortLine: number; // a match into a caption line of at most this many words scores its full similarity
}

// minSwitchMs, measured on three calls as the longest pause between the last confidently matched word of one speaker
// and the first of the next on the same channel: 3 of 96 changes had a pause under 700 ms (480-580 ms), while 88-90%
// of the pauses inside one speaker's speech are shorter than that.
export const NAMING: NamingOptions = { minSwitchMs: 700, minEvidence: 1, shortLine: 2 };

/** A channel's words cut into phrases at pauses of at least `minSwitchMs`: the index of each phrase's first word. */
export function phraseStarts(words: SttWord[], minSwitchMs: number): number[] {
  const starts: number[] = [];
  words.forEach((w, k) => { if (k === 0 || w.t0 - words[k - 1]!.t1 >= minSwitchMs) starts.push(k); });
  return starts;
}

// How much one match says, when no one else has an equally good word: a word of a short caption line of its own
// counts in full however short the word (Meet heard that person say just that, then); otherwise short words count
// less (wordWeight).
const evidence = (m: WordMatch, opts: NamingOptions): number => (m.line <= opts.shortLine ? m.sim : m.score);

/**
 * The speaker of one phrase, or null. The phrase's unambiguous matches to remote speakers form blocks of one speaker,
 * in order. Blocks too weak to name anyone (under `minEvidence`) and a block between two blocks of one other speaker
 * (someone repeating a word the speaker just said) are chance matches and are dropped. One block left: its speaker
 * names the whole phrase. None, or blocks of different speakers still standing (a change inside the phrase, which
 * the pauses say is rare, or a phrase two people said): nobody. A device nobody could name (attribution.ts unnamedKey)
 * takes part like anyone; a phrase left to it is its own, and gets no name (nameByPhrases).
 */
export function phraseSpeaker(ws: AlignedWord[], opts: NamingOptions = NAMING): string | null {
  type Block = { spk: string; first: number; last: number; score: number };
  const blocksOf = (idx: number[]): Block[] => {
    const out: Block[] = [];
    for (const k of idx) {
      const m = ws[k]!.match!, last = out.at(-1);
      if (last && last.spk === m.spk) { last.last = k; last.score += evidence(m, opts); }
      else out.push({ spk: m.spk, first: k, last: k, score: evidence(m, opts) });
    }
    return out;
  };
  let idx = ws.flatMap((x, k) => (x.match !== null && !x.match.self && x.match.alternatives.length === 0 ? [k] : []));
  let blocks = blocksOf(idx);
  for (;;) {
    const weak = blocks.length > 1 ? blocks.filter((b) => b.score < opts.minEvidence) : [];
    const between = blocks.filter((b, n) => n > 0 && n + 1 < blocks.length && blocks[n - 1]!.spk === blocks[n + 1]!.spk);
    const drop = weak.length > 0 ? weak : between.slice(0, 1);
    if (drop.length === 0) break;
    idx = idx.filter((k) => !drop.some((b) => k >= b.first && k <= b.last));
    blocks = blocksOf(idx);
  }
  return blocks.length === 1 && blocks[0]!.score >= opts.minEvidence ? blocks[0]!.spk : null;
}

const wordCount = (text: string): number => normText(text).split(" ").filter(Boolean).length;

/** Every channel's words cut into phrases (phraseStarts), each with the speaker its words name (phraseSpeaker), or null. */
function phrasesOf(aligned: Map<string, AlignedWord[]>, opts: NamingOptions): { words: AlignedWord[]; spk: string | null }[] {
  const out: { words: AlignedWord[]; spk: string | null }[] = [];
  for (const ws of aligned.values()) {
    const starts = phraseStarts(ws.map((x) => x.word), opts.minSwitchMs);
    starts.forEach((from, n) => {
      const words = ws.slice(from, starts[n + 1] ?? ws.length);
      out.push({ words, spk: phraseSpeaker(words, opts) });
    });
  }
  return out;
}

/**
 * Turns named by their phrases. Each channel's words are cut into phrases (phraseStarts), and a phrase whose words
 * name a speaker (phraseSpeaker) gives that name to its words, in unnamed and named turns alike (nameTurns). A phrase
 * whose words name a device nobody could name gives its words nobody's name, whatever their turn's.
 */
export function nameByPhrases(turns: Turn[], aligned: Map<string, AlignedWord[]>, opts: NamingOptions = NAMING): Turn[] {
  const phraseOf = new Map<SttWord, string | null>();
  for (const p of phrasesOf(aligned, opts)) for (const x of p.words) phraseOf.set(x.word, p.spk);
  return nameTurns(turns, aligned, phraseOf);
}

/**
 * Turns named by their words: a turn is split where its words name different people. A word named nobody (null, or
 * not in `phraseOf`) keeps its turn's name, or stays unnamed; a word named after a device nobody could name is
 * unnamed. A turn whose text its words do not cover (no word timing, or a filter changed the text beyond its words) is
 * kept as it is.
 */
function nameTurns(turns: Turn[], aligned: Map<string, AlignedWord[]>, phraseOf: Map<SttWord, string | null>): Turn[] {
  const byStream = new Map<string, Turn[]>();
  for (const t of turns) {
    const list = byStream.get(t.stream);
    if (list) list.push(t);
    else byStream.set(t.stream, [t]);
  }
  const out: Turn[] = [];
  for (const [stream, ts] of byStream) {
    const ws = (aligned.get(stream) ?? []).map((x) => x.word);
    let at = 0; // a stream's words and its turns are both in time order and do not overlap
    for (const turn of [...ts].sort((a, b) => a.t0 - b.t0)) {
      while (at < ws.length && ws[at]!.t0 < turn.t0 - 1) at += 1;
      const own: SttWord[] = [];
      while (at < ws.length && ws[at]!.t1 <= turn.t1 + 1) own.push(ws[at++]!);
      const lab = own.map((w) => { const spk = phraseOf.get(w) ?? turn.name; return spk !== null && isUnnamed(spk) ? null : spk; });
      if (lab.every((l) => l === turn.name) || own.reduce((n, w) => n + wordCount(w.w), 0) !== wordCount(turn.text)) {
        out.push(turn);
        continue;
      }
      const runs: { spk: string | null; words: SttWord[] }[] = [];
      own.forEach((w, k) => {
        const last = runs.at(-1);
        if (last && last.spk === lab[k]) last.words.push(w);
        else runs.push({ spk: lab[k]!, words: [w] });
      });
      const texts = splitText(turn.text, runs.map((r) => r.words.map((w) => w.w)));
      runs.forEach((r, k) => {
        const text = texts[k]!.trim();
        if (text === "") return;
        const kept = r.spk === turn.name;
        out.push({ stream, t0: r.words[0]!.t0, t1: r.words.at(-1)!.t1, text, name: r.spk,
          via: kept ? turn.via : r.spk === null ? "unknown" : "words", conf: kept ? turn.conf : r.spk === null ? 0 : 0.7 });
      });
    }
  }
  return out.sort((a, b) => a.t0 - b.t0);
}

// ---------- the user's microphone ------------------------------------------------------------------------------------
// Meet's "adaptive audio" joins laptops in one room into one: it does not send the user the audio of a device in the
// same room, so such a person is heard only through the user's microphone (far off), and captioned from their own
// device. The self stream is named like a remote channel then, with four differences: the user's own caption words
// are an ordinary candidate under the user's name (they are who the microphone mostly hears), the caption words a
// remote channel's words already matched are out of its reach (that speech was on a remote channel: the microphone
// heard it as echo, if at all), a person needs several phrases of their own before any is taken from the user, and
// the user's own caption words are never taken with them (cutAtSelf).

/** Caption words (their index in the caption tokens) that a remote channel's words matched, unambiguous or not. */
export function claimedCaptions(aligned: Map<string, AlignedWord[]>): Set<number> {
  const out = new Set<number>();
  for (const ws of aligned.values()) for (const x of ws) if (x.match !== null && !x.match.self) out.add(x.match.j);
  return out;
}

/**
 * How many of the remote channels' phrases each person's words name (as nameByPhrases names them): how much says they
 * are on a remote channel (nameSelfStream weighs it against the microphone's phrases). Phrases, not single words: a
 * word a remote speaker said and their own captions missed can match the caption of someone who said it a moment later
 * (the user's room-mate answering "Да." or "Отлично."), and one such match inside the remote speaker's phrase names
 * nobody. A lone word that is a phrase of its own still names it, hence a count and not a yes or no. A device nobody
 * could name is no one here.
 */
export function remotePhrases(aligned: Map<string, AlignedWord[]>, opts: NamingOptions = NAMING): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of phrasesOf(aligned, opts)) if (p.spk !== null && !isUnnamed(p.spk)) out.set(p.spk, (out.get(p.spk) ?? 0) + 1);
  return out;
}

/**
 * The caption words the microphone is aligned against: the unclaimed ones, the user's own under the user's name. Not
 * those of a device nobody could name: a phrase of the microphone they named would go to nobody, and it stays the
 * user's.
 */
export function micTokens(caps: CapToken[], claimed: Set<number>, selfName: string): CapToken[] {
  return caps.flatMap((c, j) => (isUnnamed(c.spk) ? [] : c.self ? [{ ...c, spk: selfName, self: false }] : claimed.has(j) ? [] : [c]));
}

export interface RoomOptions {
  minPhrases: number; // a person takes the microphone's phrases only when their words name at least this many
}

// On the call that showed the case (2026-09-28, a colleague on a laptop next to the user) the room-mate's words named 17
// of the microphone's phrases and nobody else's words any; on four other calls nobody's words named one.
export const ROOM: RoomOptions = { minPhrases: 3 };

const ownWord = (x: AlignedWord, selfName: string): boolean => x.match !== null && x.match.alternatives.length === 0 && x.match.spk === selfName;

/**
 * A phrase of the microphone that `spk`'s words name, cut wherever its unambiguous matches change between `spk`'s and
 * the user's own. phraseSpeaker drops a block of the user's as chance when it is weak (one short word, or a fuzzy match
 * into a caption line of its own) or between two of `spk`'s, but the user's own device captioned those words, and an
 * answer from the next seat can follow with less than minSwitchMs of pause. Each cut goes at the longest pause between
 * the two matched words; on a tie the words in between stay with the user's part.
 */
function cutAtSelf(phrase: AlignedWord[], spk: string, selfName: string): AlignedWord[][] {
  const cuts: number[] = [];
  let last: { k: number; own: boolean } | null = null;
  for (let k = 0; k < phrase.length; k += 1) {
    const m = phrase[k]!.match;
    if (m === null || m.alternatives.length > 0 || (m.spk !== spk && m.spk !== selfName)) continue;
    const own = m.spk === selfName;
    if (last !== null && last.own !== own) {
      let at = k, pause = -Infinity;
      for (let c = last.k + 1; c <= k; c += 1) {
        const p = phrase[c]!.word.t0 - phrase[c - 1]!.word.t1;
        if (p > pause || (p === pause && !own)) { at = c; pause = p; } // a tie: the earliest cut before the user's words, the latest after
      }
      cuts.push(at);
    }
    last = { k, own };
  }
  return [0, ...cuts].map((from, n) => phrase.slice(from, cuts[n] ?? phrase.length));
}

/**
 * The self stream's turns (one per segment, all the user's) named by their phrases, like nameByPhrases names a remote
 * channel's, but only after the user: a phrase goes to someone else only when that person's words name at least
 * `room.minPhrases` phrases of the stream, and more of them than of the remote channels' (`remote`, remotePhrases):
 * whoever the remote channels name as often is on one, and their speech in the microphone is echo. A real remote
 * speaker's own channel names most of their phrases, and the microphone only the few whose caption words that channel
 * missed (the rest are out of its reach, micTokens); a room-mate is on no remote channel, and a word of theirs that
 * matched one by chance must not outweigh their phrases here. A phrase they name that holds the user's own caption
 * words too is cut between them (cutAtSelf): the parts with the user's words stay the user's, and each other part goes
 * to the one its own words name (phraseSpeaker), if anyone. Every other phrase, and one the words leave open (the
 * user's and someone else's words both strong enough, or nobody's), stays the user's. `phrases` counts the phrases each
 * person's words named, a phrase cut this way when a part of it still names them.
 */
export function nameSelfStream(turns: Turn[], aligned: Map<string, AlignedWord[]>, selfName: string, remote: Map<string, number>,
  opts: NamingOptions = NAMING, room: RoomOptions = ROOM): { turns: Turn[]; phrases: Record<string, number>; named: string[] } {
  const phrases = new Map<string, number>();
  const parts: { words: AlignedWord[]; spk: string }[] = [];
  for (const { words: phrase, spk } of phrasesOf(aligned, opts)) {
    if (spk === null || spk === selfName) continue;
    const whole = !phrase.some((x) => ownWord(x, selfName));
    const theirs = whole ? [{ words: phrase, spk }] : cutAtSelf(phrase, spk, selfName).flatMap((words) => {
      const who = words.some((x) => ownWord(x, selfName)) ? null : phraseSpeaker(words, opts);
      return who === null ? [] : [{ words, spk: who }];
    });
    for (const who of new Set(theirs.map((p) => p.spk))) phrases.set(who, (phrases.get(who) ?? 0) + 1);
    parts.push(...theirs);
  }
  const named = new Set([...phrases].filter(([spk, n]) => n >= room.minPhrases && n > (remote.get(spk) ?? 0)).map(([spk]) => spk));
  // Only the named people's words change hands; the rest keep their turn's name (the user's) and the segment's text.
  const nameOf = new Map<SttWord, string | null>();
  for (const p of parts) if (named.has(p.spk)) for (const x of p.words) nameOf.set(x.word, p.spk);
  return { turns: nameTurns(turns, aligned, nameOf), phrases: Object.fromEntries(phrases), named: [...named] };
}

/**
 * The words of a segment whose text a filter changed (a hallucinated sentence cut, a loop collapsed): the words that
 * make up the kept text, in order. Null when they cannot be matched up, and the segment is then named without them.
 */
export function wordsOfText<T>(text: string, words: T[], wordOf: (x: T) => string): T[] | null {
  const want = normText(text).split(" ").filter(Boolean);
  const out: T[] = [];
  let at = 0;
  for (const word of words) {
    const parts = normText(wordOf(word)).split(" ").filter(Boolean);
    if (parts.length === 0) continue;
    if (at + parts.length <= want.length && parts.every((p, k) => want[at + k] === p)) {
      out.push(word);
      at += parts.length;
    }
  }
  return at === want.length ? out : null;
}
