// repo-language: cyrillic-data (Russian speech examples and normalisation).
// attribution.ts — service side (Bun). Pure functions; replayable offline from stored events + segments.
// All times are epoch ms on the page clock (performance.timeOrigin + performance.now()).
import { isSelfMarked, participantName, SELF_LABEL, SELF_MARK } from "../../extension/src/names/labels";

export interface CapEvent { t: number; k: string; s: string; p: number; a: string; b?: 1 }
export interface CapWord { t: number; spk: string; w: string; key: string; baseline: boolean }
export interface Word { w: string; t0: number; t1: number }
export interface Seg { stream: string; t0: number; t1: number; text: string; words?: Word[] }
// "context": what the caption overlap left unnamed, named from the call's structure (nameFromContext); "words": a
// phrase whose Whisper words matched one person's caption words (word-align.ts nameByPhrases); "share": the user's
// shared tab or screen audio, the presentation (src/core/speakers.ts PRESENTATION_SPEAKER).
export type Via = "self" | "roster" | "captions" | "words" | "context" | "unknown" | "share" | "chat" | "chat_private";
export interface Turn { stream: string; t0: number; t1: number; text: string; name: string | null; via: Via; conf: number }

export const DEFAULT_LAG_MS = 700;     // UNMEASURED placeholder; replaced per call by estimateLag
const IDLE_MS = 1500;                  // captionIdleMs, measured p95 growth gap 1381 ms (step0 :746-768)
const PRE_MS = 700, POST_MS = 300;     // span padding around lag-shifted caption words
const SIM_WINDOW_MS = 1500;
const UNNAMED_PAD_MS = 500;            // a device nobody could name talking this close to a segment talked in it (as
                                       // nameFromContext's CONTEXT_PAD_MS: revisions every 100-200 ms, Whisper's edges)

// ---------- text -----------------------------------------------------------------------------
export const normText = (s: string): string =>
  s.toLowerCase().replace(/ё/gu, "е").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim();

function trigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const x = ` ${normText(s)} `;
  for (let i = 0; i + 3 <= x.length; i += 1) { const g = x.slice(i, i + 3); m.set(g, (m.get(g) ?? 0) + 1); }
  return m;
}
/** Share of a's character trigrams found in b (0..1). Tolerant to Russian morphology and ASR spelling. */
export function containment(a: string, b: string): number {
  const A = trigrams(a), B = trigrams(b);
  let hit = 0, total = 0;
  for (const [g, n] of A) { total += n; hit += Math.min(n, B.get(g) ?? 0); }
  return total === 0 ? 0 : hit / total;
}

// ---------- names ----------------------------------------------------------------------------
export const stripMarks = (n: string): string => n.normalize("NFC").replace(SELF_MARK, "").replace(/\s+/gu, " ").trim();

/**
 * Remote names seen on tiles: self, Meet UI labels and tooltips (the shared name filter, labels.ts) and
 * presentation-style duplicates ("X (…)" ⊃ "X") removed.
 */
export function rosterRemotes(rosterNames: string[][], selfName: string | null, selfLabels: Set<string>): string[] {
  const all = new Set<string>();
  for (const snap of rosterNames) for (const raw of snap) {
    const n = participantName(raw);
    if (n === null || isSelfMarked(raw) || n === selfName || selfLabels.has(n)) continue;
    all.add(n);
  }
  const list = [...all];
  // Only presentation-style duplicates collapse ("Anna (презентация)" into "Anna"); "Max" and "Maxim" stay two people.
  return list.filter((n) => !list.some((o) => o !== n && n.startsWith(`${o} (`)));
}

// ---------- captions → timed words -----------------------------------------------------------
export function captionWords(events: CapEvent[]): CapWord[] {
  const lines = new Map<string, { text: string; times: number[]; base: boolean[]; spk: string }>();
  for (const e of [...events].sort((x, y) => x.t - y.t)) {
    const L = lines.get(e.k) ?? { text: "", times: [], base: [], spk: stripMarks(e.s) };
    const next = L.text.slice(0, e.p) + e.a;
    let times = L.times.slice(0, e.p), base = L.base.slice(0, e.p);
    let from = e.p;
    const probe = next.slice(0, 24);
    const j = e.p === 0 && probe.length >= 8 ? L.text.indexOf(probe) : -1;
    if (j > 0) {                                   // front-trimmed line: keep surviving timings (defensive)
      let keep = 0;
      while (keep < next.length && L.text[j + keep] === next[keep]) keep += 1;
      times = L.times.slice(j, j + keep); base = L.base.slice(j, j + keep); from = keep;
    }
    for (let i = from; i < next.length; i += 1) {
      // a revised char keeps the first-seen time of its position; genuinely new chars get e.t
      times.push(i < L.times.length && j <= 0 ? L.times[i]! : e.t);
      base.push(i < L.base.length && j <= 0 ? L.base[i]! : e.b === 1);
    }
    lines.set(e.k, { text: next, times, base, spk: L.spk });
  }
  const out: CapWord[] = [];
  for (const [key, L] of lines) {
    for (const m of L.text.matchAll(/\S+/gu)) {
      const w = normText(m[0]);
      if (w) out.push({ t: L.times[m.index!]!, spk: L.spk, w, key, baseline: L.base[m.index!]! });
    }
  }
  return out.sort((x, y) => x.t - y.t);
}

// ---------- self label + lag -----------------------------------------------------------------
function makeInside(speech: [number, number][]): (t: number) => boolean {
  const s = [...speech].sort((a, b) => a[0] - b[0]);
  return (t) => {
    let lo = 0, hi = s.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid]![1] < t) lo = mid + 1; else if (s[mid]![0] > t) hi = mid - 1; else return true;
    }
    return false;
  };
}

// Caption times (a word's, a revision's) that fall inside the user's microphone speech at some caption lag up to 2.5 s,
// at least 15 of them and 70% or more: the user's own captions.
function speaksAsUser(times: number[], inside: (t: number) => boolean): boolean {
  if (times.length < 15) return false;
  const hit = times.filter((t) => [0, 500, 1000, 1500, 2000, 2500].some((d) => inside(t - d))).length;
  return hit / times.length >= 0.7;
}

/** Caption labels that are the local user: config name, "You/Вы", or learned from the self-mic VAD. */
export function selfLabels(words: CapWord[], selfSpeech: [number, number][], selfName: string | null, tileRemotes: string[]): Set<string> {
  const out = new Set<string>();
  const inside = makeInside(selfSpeech);
  const by = new Map<string, CapWord[]>();
  for (const w of words) if (!w.baseline) by.set(w.spk, [...(by.get(w.spk) ?? []), w]);
  for (const [spk, ws] of by) {
    if (spk === selfName || SELF_LABEL.test(spk)) { out.add(spk); continue; }
    if (tileRemotes.includes(spk)) continue;
    if (speaksAsUser(ws.map((w) => w.t), inside)) out.add(spk);
  }
  return out;
}

/**
 * Devices without a name (`who`) whose caption revisions follow the user's microphone the way selfLabels learns a
 * caption speaker: the user's own device when the page did not mark it (the razmetka call's original events, from
 * before the roster's self field: 50 revisions, all inside the user's speech, against 0% for the three other devices).
 */
export function selfUnnamedDevices(revisions: { t: number; who: string }[], selfSpeech: [number, number][]): Set<string> {
  const inside = makeInside(selfSpeech);
  const by = new Map<string, number[]>();
  for (const r of revisions) {
    const ts = by.get(r.who);
    if (ts) ts.push(r.t);
    else by.set(r.who, [r.t]);
  }
  return new Set([...by].filter(([, ts]) => speaksAsUser(ts, inside)).map(([who]) => who));
}

/** Per-call caption lag: shift L maximising caption words that land inside channel speech. */
export function estimateLag(speech: [number, number][], words: CapWord[]): { lagMs: number; confident: boolean } {
  const ws = words.filter((w) => !w.baseline);
  if (ws.length < 30 || speech.length === 0) return { lagMs: DEFAULT_LAG_MS, confident: false };
  const inside = makeInside(speech);
  const scores: { L: number; n: number }[] = [];
  for (let L = -500; L <= 3000; L += 100) scores.push({ L, n: ws.filter((w) => inside(w.t - L)).length });
  const best = scores.reduce((a, b) => (b.n > a.n || (b.n === a.n && Math.abs(b.L - DEFAULT_LAG_MS) < Math.abs(a.L - DEFAULT_LAG_MS)) ? b : a));
  const sorted = scores.map((s) => s.n).sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1]!;
  const confident = best.n >= 0.6 * ws.length && best.n >= 1.15 * median;
  return { lagMs: confident ? best.L : DEFAULT_LAG_MS, confident };
}

// ---------- attribution ----------------------------------------------------------------------
interface Span { spk: string; t0: number; t1: number }

function spans(words: CapWord[], lagMs: number): Span[] {
  const byKey = new Map<string, CapWord[]>();
  for (const w of words) {
    if (w.baseline) continue;
    const list = byKey.get(w.key);
    if (list) list.push(w);
    else byKey.set(w.key, [w]);
  }
  const out: Span[] = [];
  for (const ws of byKey.values()) {
    let cur: Span | null = null;
    for (const w of ws) {
      const t = w.t - lagMs;
      if (cur !== null && t - (cur.t1 - POST_MS) <= IDLE_MS) { cur.t1 = t + POST_MS; continue; }
      if (cur !== null) out.push(cur);
      cur = { spk: w.spk, t0: t - PRE_MS, t1: t + POST_MS };
    }
    if (cur !== null) out.push(cur);
  }
  return out;
}

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

function captionTextNear(words: CapWord[], spk: string, t0: number, t1: number, lagMs: number): string {
  return words.filter((w) => w.spk === spk && w.t - lagMs >= t0 - SIM_WINDOW_MS && w.t - lagMs <= t1 + SIM_WINDOW_MS)
    .map((w) => w.w).join(" ");
}

function scoreSeg(seg: { t0: number; t1: number; text: string }, sp: Span[], words: CapWord[], lagMs: number, useText: boolean):
  { name: string | null; conf: number } {
  const dur = Math.max(1, seg.t1 - seg.t0);
  const cand = new Map<string, number>();
  for (const s of sp) {
    const ov = overlap(seg.t0, seg.t1, s.t0, s.t1);
    if (ov > 0 || overlap(seg.t0 - 2000, seg.t1 + 2000, s.t0, s.t1) > 0) cand.set(s.spk, (cand.get(s.spk) ?? 0) + ov);
  }
  const scored = [...cand].map(([spk, ov]) => {
    const o = Math.min(1, ov / dur);
    const sim = useText ? containment(seg.text, captionTextNear(words, spk, seg.t0, seg.t1, lagMs)) : 0;
    return { spk, score: useText ? 0.5 * o + 0.5 * sim : o };
  }).sort((a, b) => b.score - a.score);
  const [a, b] = scored;
  if (a && a.score >= 0.25 && (!b || a.score >= 1.5 * b.score)) return { name: a.spk, conf: +a.score.toFixed(2) };
  return { name: null, conf: a ? +a.score.toFixed(2) : 0 };
}

export interface RemoteContext {
  lagMs: number;
  selfLabels: Set<string>;
  tileRemotes: string[];                              // rosterRemotes(...)
  remotesAt?: (t: number) => string[] | null;         // roster presence at t, null = unknown
  anonymous?: { t: number; who: string }[];           // caption revisions of devices without a name that are not the
                                                      // user's: someone talked then, we cannot say who
  anonymousWords?: CapWord[];                         // what those devices' captions say, under unnamedKey(who)
}

// A device without a name (a caption revision's `who`) among the caption speakers: a key no name can take. It competes
// for a segment and a word like anyone, and where it wins nobody is named.
export const unnamedKey = (who: string): string => `\u0000${who}`;
export const isUnnamed = (spk: string): boolean => spk.startsWith("\u0000");

/**
 * Whether a device nobody could name talked over a stretch of speech: one of its caption revisions (`anonymous`,
 * `lagMs` after the speech) within UNNAMED_PAD_MS of it. Someone talked there whom no name covers.
 */
export function unnamedTalking(anonymous: { t: number; who: string }[], lagMs: number): (t0: number, t1: number) => boolean {
  const at = anonymous.map((a): Activity => ({ t: a.t - lagMs, s: unnamedKey(a.who), anonymous: true })).sort((a, b) => a.t - b.t);
  return (t0, t1) => between(at, t0 - UNNAMED_PAD_MS, t1 + UNNAMED_PAD_MS).length > 0;
}

/**
 * Remote segments named from the captions: by who the captions show talking over the segment, and word by word where
 * the segment has word timings. Where a device nobody could name talked (`anonymous`), nobody is named: it takes part
 * like a caption speaker (its words, `anonymousWords`, weighed like theirs, if known), and with one remote caption
 * speaker it is the one other person who could have said it.
 */
export function attributeRemote(segs: Seg[], allWords: CapWord[], ctx: RemoteContext): Turn[] {
  const words = allWords.filter((w) => !ctx.selfLabels.has(w.spk));
  // Silent participants never appear in captions. When captions ran, only the people who produced them are
  // candidates; the tile roster (which lists everyone present) is the fallback when captions were unavailable.
  const captionSpeakers = [...new Set(words.map((w) => w.spk))];
  const ever = words.length >= 10 ? captionSpeakers : [...new Set([...ctx.tileRemotes, ...captionSpeakers])];
  const unnamed = (ctx.anonymous ?? []).map((a): CapWord => ({ t: a.t, spk: unnamedKey(a.who), w: "", key: unnamedKey(a.who), baseline: false }))
    .sort((a, b) => a.t - b.t);
  const unnamedTalks = unnamedTalking(ctx.anonymous ?? [], ctx.lagMs);
  // One remote said it all, but not where a device nobody could name talked: someone else did, when the one remote's
  // own device has a name (their words are in the captions). Known from the tiles alone, the one remote may be that
  // device, and says it all (a 1:1 call whose other device the page could not name).
  const sole = (s: Seg): boolean => ever.length === 1 && (captionSpeakers.length === 0 || !unnamedTalks(s.t0, s.t1));
  const roster = (s: Seg): Turn => ({ stream: s.stream, t0: s.t0, t1: s.t1, text: s.text, name: ever[0]!, via: "roster", conf: 1 });
  if (ever.length === 1 && segs.every(sole)) return mergeTurns(segs.map(roster));
  const sp = [...spans(words, ctx.lagMs), ...spans(unnamed, ctx.lagMs)];
  // Their text: without it a device nobody could name would lose a segment by the text alone to a caption speaker who
  // says the same a moment later (their "Хорошо.", then "Хорошо, тогда решено.").
  const textWords = [...words, ...(ctx.anonymousWords ?? []).filter((w) => isUnnamed(w.spk))];
  // Captions in another language make text useless; keep timing only (decided once per call).
  const sims = segs.slice(0, 40).map((s) => Math.max(0, ...[...new Set(words.map((w) => w.spk))]
    .map((k) => containment(s.text, captionTextNear(words, k, s.t0, s.t1, ctx.lagMs)))));
  const useText = sims.length > 0 && sims.sort((a, b) => a - b)[sims.length >> 1]! >= 0.2;
  const out: Turn[] = [];
  for (const seg of segs) {
    if (sole(seg)) { out.push(roster(seg)); continue; }
    const segLevel = scoreSeg(seg, sp, textWords, ctx.lagMs, useText);
    const fallback = (): { name: string | null; via: Via; conf: number } => {
      if (segLevel.name !== null && !isUnnamed(segLevel.name)) return { name: segLevel.name, via: "captions", conf: segLevel.conf };
      // Where a device nobody could name won the segment, not even the roster names it.
      const present = segLevel.name === null ? ctx.remotesAt?.((seg.t0 + seg.t1) / 2) ?? null : null;
      if (present && present.length === 1) return { name: present[0]!, via: "roster", conf: 0.6 };
      return { name: null, via: "unknown", conf: segLevel.conf };
    };
    if (!seg.words || seg.words.length === 0) { out.push({ stream: seg.stream, t0: seg.t0, t1: seg.t1, text: seg.text, ...fallback() }); continue; }
    // word level: speaker whose lag-shifted caption span covers the word midpoint
    const labels = seg.words.map((w) => {
      const m = (w.t0 + w.t1) / 2;
      const c = [...new Set(sp.filter((s) => m >= s.t0 && m <= s.t1).map((s) => s.spk))];
      if (c.length <= 1) return c[0] ?? null;
      const nw = normText(w.w);
      const byText = c.filter((k) => textWords.some((x) => x.spk === k && Math.abs(x.t - ctx.lagMs - m) <= 2000 && x.w === nw));
      return byText.length === 1 ? byText[0]! : null;
    });
    for (let i = 1; i < labels.length; i += 1) if (labels[i] === null && seg.words[i]!.t0 - seg.words[i - 1]!.t1 < IDLE_MS) labels[i] = labels[i - 1]!;
    for (let i = labels.length - 2; i >= 0; i -= 1) if (labels[i] === null && seg.words[i + 1]!.t0 - seg.words[i]!.t1 < IDLE_MS) labels[i] = labels[i + 1]!;
    for (let i = 1; i + 1 < labels.length; i += 1) if (labels[i - 1] === labels[i + 1] && labels[i] !== labels[i - 1]) labels[i] = labels[i - 1]!;
    if (labels.every((l) => l === null)) { out.push({ stream: seg.stream, t0: seg.t0, t1: seg.t1, text: seg.text, ...fallback() }); continue; }
    let start = 0;
    for (let i = 1; i <= labels.length; i += 1) {
      if (i < labels.length && labels[i] === labels[start]) continue;
      const run = seg.words.slice(start, i);
      const label = labels[start] ?? null;
      const name = label === null || isUnnamed(label) ? null : label;
      out.push({ stream: seg.stream, t0: run[0]!.t0, t1: run.at(-1)!.t1, text: run.map((w) => w.w).join(" ").replace(/\s+([,.!?…:;])/gu, "$1"),
        name, via: name ? "captions" : "unknown", conf: name ? 0.8 : 0 });
      start = i;
    }
  }
  return mergeTurns(out);
}

// ---------- context: what the caption attribution left unnamed --------------------------------
// A segment stays unnamed when two caption speakers overlap it about equally: a short interjection during someone
// else's long caption line, a word two people said at once, a caption Meet later rewrote. The structure of the call
// still tells who it was. Every Meet audio slot carries one device at a time and a device is on one slot at a time,
// so the speaker already named on another slot during this segment did not say it; the caption revisions of the
// others (every revision, not just the final text) show who was talking then; and a slot keeps its speaker across a
// short pause. Each rule below names a segment only when exactly one person is left, and nobody where a device we
// cannot name was talking.
// The user: a remote slot can carry the user's own voice (a second device, echo). The rules that name a segment
// nobody's captions cover (the slot's own speaker, the one person left) name nobody where the user was talking
// around it: the user's captions (from the user's devices, marked by the page or recognised by selfUnnamedDevices,
// and from caption speakers known as the user) or the user's microphone. Where someone's captions do cover the
// segment they still name it while the user talks: treating the user's captions like an unnamed device's (blocking
// every rule) left 2 more turns, 12 words, unnamed on the benchmark, and Fireflies gives all 9 of those words it has to
// the name they had.
// Measured on the three benchmark calls (bench/suite.ts): 80 of 98 unnamed turns named, 82 of their 85 words that
// Fireflies also has agree with it, and the 3 that do not are words the captions put on the named person's own
// device. On the razmetka call's original events (every device without a name, the user's own among them) it names
// 11 turns, all 10 words Fireflies has agree. Fireflies' sentences do not split interjections out, so agreement by
// time drops (about half the newly named words sit inside someone else's Fireflies sentence).
const CONTEXT_PAD_MS = 500;       // revisions come every 100-200 ms while a person talks, Whisper's edges are off by
                                  // 100-300 ms; 300 and 500 ms named the same turns on all three calls, 1000 ms after
                                  // the segment starts to catch the next speaker's first words
const CONTEXT_WIDE_MS = 2_000;    // around a segment nobody's captions cover: nobody else may be talking there
const SLOT_GAP_MS = 2_000;        // a slot's neighbour this close is the same stretch of speech (mergeTurns' gap)
const SOLID_TEXT = 0.5;           // share of a named turn's trigrams in its speaker's captions that proves the name
const SHORTER_SHARE = 1 / 3;      // a named turn this much shorter than the segment does not rule its speaker out
const EXPLAINED_MS = 250;         // a revision inside its speaker's own turn on another slot is that turn's speech
const DOMINANT = 4;               // several speakers captioned: one with 4x the revisions of the next one (re-deciding
                                  // the named turns this way gave their caption name in 159 of 159; 3x in 175 of 179)

interface Activity { t: number; s: string; anonymous?: true }
export type ContextRule = "only-active" | "dominant" | "slot-active" | "slot" | "sole-remaining";
export interface ContextOptions {
  lagMs: number;
  selfLabels: Set<string>;
  eligible?: (t: Turn) => boolean;           // which unnamed turns may be named (the ones captions covered)
  anonymous?: { t: number; who: string }[];  // caption revisions of devices without a name: someone else talked,
                                             // or the user, where they follow the user's microphone
  roster?: string[];                         // remote participants seen on the tiles, captioned or not
  selfCaps?: { t: number }[];                // caption revisions of the devices the page marked as the user's
  selfSpeech?: [number, number][];           // the user's microphone speech (the self channel's segments)
}

const overlapsTurn = (a: { t0: number; t1: number }, b: { t0: number; t1: number }) => Math.min(a.t1, b.t1) > Math.max(a.t0, b.t0);

function between(ev: Activity[], t0: number, t1: number): Activity[] {
  let lo = 0, hi = ev.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ev[mid]!.t < t0) lo = mid + 1; else hi = mid; }
  const out: Activity[] = [];
  for (let i = lo; i < ev.length && ev[i]!.t <= t1; i += 1) out.push(ev[i]!);
  return out;
}

/**
 * Names turns the caption attribution left unnamed, from the call's structure (see the constants above). `turns` are
 * the remote turns; only unnamed eligible ones change, to via "context". Returns how many each rule named.
 */
export function nameFromContext(turns: Turn[], caps: CapEvent[], allWords: CapWord[], ctx: ContextOptions): Record<ContextRule, number> {
  const counts: Record<ContextRule, number> = { "only-active": 0, dominant: 0, "slot-active": 0, slot: 0, "sole-remaining": 0 };
  const words = allWords.filter((w) => !ctx.selfLabels.has(w.spk));
  // An unnamed device whose captions follow the user's microphone is the user's own device the page did not mark: the
  // user talking, like the devices it marked (selfCaps), not someone we cannot name.
  const unnamed = ctx.anonymous ?? [];
  const ownUnnamed = selfUnnamedDevices(unnamed, ctx.selfSpeech ?? []);
  const ev: Activity[] = [
    ...caps.filter((c) => c.b !== 1).map((c): Activity => ({ t: c.t - ctx.lagMs, s: stripMarks(c.s) }))
      .filter((e) => !ctx.selfLabels.has(e.s)),
    // A device without a name talks as itself: it is never picked, and wherever it talks nobody is named.
    ...unnamed.filter((a) => !ownUnnamed.has(a.who)).map((a): Activity => ({ t: a.t - ctx.lagMs, s: unnamedKey(a.who), anonymous: true })),
  ].sort((a, b) => a.t - b.t);
  if (ev.length === 0) return counts;
  // The user talking: the caption revisions of the user's own devices, marked or not, and of caption speakers known as
  // the user, and the user's microphone.
  const own = [...(ctx.selfCaps ?? []), ...unnamed.filter((a) => ownUnnamed.has(a.who)),
    ...caps.filter((c) => c.b !== 1 && ctx.selfLabels.has(stripMarks(c.s)))].map((c) => c.t - ctx.lagMs).sort((a, b) => a - b);
  const userTalks = (t0: number, t1: number): boolean => {
    let lo = 0, hi = own.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (own[mid]! < t0) lo = mid + 1; else hi = mid; }
    return (lo < own.length && own[lo]! <= t1) || (ctx.selfSpeech ?? []).some(([a, b]) => b >= t0 && a <= t1);
  };
  // Everyone who could have said it: every caption speaker and unnamed device, and whoever the tiles showed.
  const speakers = [...new Set([...ev.map((e) => e.s), ...(ctx.roster ?? []).filter((s) => !ctx.selfLabels.has(s))])];
  const solid = new Map<Turn, boolean>();
  const isSolid = (r: Turn): boolean => {
    let v = solid.get(r);
    if (v === undefined) solid.set(r, v = containment(r.text, captionTextNear(words, r.name!, r.t0, r.t1, ctx.lagMs)) >= SOLID_TEXT);
    return v;
  };
  const named = new Map<Turn, { name: string; rule: ContextRule; support: number }>();
  for (const u of turns) {
    if (u.name !== null || (ctx.eligible && !ctx.eligible(u))) continue;
    // Named on another slot during this segment, by a turn its captions confirm and not a mere fragment of this
    // segment (a short interjection named after the long speaker is the caption attribution's usual mistake).
    const excluded = new Set(turns.filter((r) => r.stream !== u.stream && r.name !== null && overlapsTurn(r, u) &&
      r.t1 - r.t0 >= SHORTER_SHARE * (u.t1 - u.t0) && isSolid(r)).map((r) => r.name!));
    const near = between(ev, u.t0 - CONTEXT_PAD_MS, u.t1 + CONTEXT_PAD_MS);
    if (near.some((e) => e.anonymous)) continue;
    const act = new Map<string, number>();
    for (const e of near) act.set(e.s, (act.get(e.s) ?? 0) + 1);
    const active = [...act].filter(([s]) => !excluded.has(s)).sort((a, b) => b[1] - a[1]);
    const exclusionUsed = [...act.keys()].some((s) => excluded.has(s));
    const slot = turns.filter((r) => r !== u && r.stream === u.stream);
    const prev = slot.filter((r) => r.t1 <= u.t0 + 50).at(-1);
    const next = slot.find((r) => r.t0 >= u.t1 - 50);
    const before = prev && prev.name !== null && u.t0 - prev.t1 <= SLOT_GAP_MS ? prev.name : null;
    const after = next && next.name !== null && next.t0 - u.t1 <= SLOT_GAP_MS ? next.name : null;
    // +1 for each neighbour on this slot that is s, -1 for each that is someone else
    const vote = (n: string | null, s: string) => (n === null ? 0 : n === s ? 1 : -1);
    const support = (s: string) => vote(before, s) + vote(after, s);
    let pick: { name: string; rule: ContextRule } | null = null;
    if (active.length === 1) {
      const [s, n] = active[0]!;
      // A lone revision, or one against the slot, with nobody ruled out and no slot support: someone else's stray revision.
      const slotFor = before === s || after === s;
      if (exclusionUsed || slotFor || (n >= 2 && support(s) >= 0)) pick = { name: s, rule: "only-active" };
    } else if (active.length > 1) {
      const [[top, n1], [, n2]] = active as [[string, number], [string, number]];
      if (n1 >= DOMINANT * n2) pick = { name: top, rule: "dominant" };
      // The slot's speaker on both sides is among them: the slot did not change hands for a moment.
      else if (before !== null && before === after && act.has(before) && !excluded.has(before)) pick = { name: before, rule: "slot-active" };
    } else if (!userTalks(u.t0 - CONTEXT_PAD_MS, u.t1 + CONTEXT_PAD_MS)) {
      // Nobody's captions here: the slot's own speaker, or the one person left, if no one else talked around it. Not
      // where the user talked: it may be the user's own voice, and nothing here tells it from the slot's speaker.
      const explained = (e: Activity) => turns.some((r) => r.name === e.s && r.stream !== u.stream &&
        e.t >= r.t0 - EXPLAINED_MS && e.t <= r.t1 + EXPLAINED_MS);
      const around = new Set(between(ev, u.t0 - CONTEXT_WIDE_MS, u.t1 + CONTEXT_WIDE_MS)
        .filter((e) => !excluded.has(e.s) && !explained(e)).map((e) => e.s));
      const quietBut = (s: string) => [...around].every((x) => x === s);
      const fromSlot = before !== null && after !== null ? (before === after ? before : null) : before ?? after;
      if (fromSlot !== null && !excluded.has(fromSlot) && quietBut(fromSlot)) pick = { name: fromSlot, rule: "slot" };
      else if (before === null && after === null) {
        // The one left may be a device without a name: then it said it, and nobody is named.
        const left = speakers.filter((s) => !excluded.has(s));
        if (left.length === 1 && !isUnnamed(left[0]!) && quietBut(left[0]!)) pick = { name: left[0]!, rule: "sole-remaining" };
      }
    }
    if (pick !== null) named.set(u, { ...pick, support: support(pick.name) });
  }
  // One person newly named on two slots at once: keep the one its slot supports better, or neither.
  const clash = [...named].filter(([u, p]) => [...named].some(([v, q]) => v !== u && q.name === p.name && v.stream !== u.stream &&
    overlapsTurn(u, v) && q.support >= p.support));
  for (const [u] of clash) named.delete(u);
  for (const [u, p] of named) {
    u.name = p.name;
    u.via = "context";
    u.conf = 0.5;
    counts[p.rule] += 1;
  }
  return counts;
}

export function mergeTurns(turns: Turn[]): Turn[] {
  const out: Turn[] = [];
  for (const t of [...turns].sort((a, b) => a.t0 - b.t0)) {
    const last = out.at(-1);
    if (last && last.stream === t.stream && last.name === t.name && last.via === t.via && t.t0 - last.t1 < 2000) {
      last.t1 = Math.max(last.t1, t.t1); last.text = `${last.text} ${t.text}`.trim(); last.conf = Math.min(last.conf, t.conf);
    } else out.push({ ...t });
  }
  return out;
}

type Said = Pick<Turn, "t0" | "t1" | "text">;
const echoes = (s: Said, r: Said): boolean => overlap(s.t0, s.t1, r.t0, r.t1) >= 0.5 * (s.t1 - s.t0) && containment(s.text, r.text) >= 0.8;

/** Drop a self turn that is acoustic echo of a remote turn (speakerphone): same words, same time. */
export function dropEcho(self: Turn[], remote: Turn[]): Turn[] {
  return self.filter((s) => !remote.some((r) => echoes(s, r)));
}

/**
 * Drop a turn that is echo of what another channel's segments said over its span, taken together: what it repeats may
 * be cut into several of them there (two people taking turns, a video's sentences), or be one of them in a turn much
 * longer than it. Segments, not merged turns: a turn merged over minutes of narration holds the few letters of any
 * short reply said meanwhile ("Да." is in "когда давайте").
 */
export function dropSpanEcho<T extends Said>(turns: T[], segments: Said[]): T[] {
  return turns.filter((t) => {
    const heard = segments.filter((s) => s.t0 < t.t1 && s.t1 > t.t0).sort((a, b) => a.t0 - b.t0);
    if (heard.length === 0) return true;
    return !echoes(t, { t0: heard[0]!.t0, t1: Math.max(...heard.map((s) => s.t1)), text: heard.map((s) => s.text).join(" ") });
  });
}
