// Speech that only Meet's captions carry. Meet's "adaptive audio" joins laptops in one room into one: it does not send
// the user the audio of a device in the same room, and while that device's owner talks it often stops sending the
// user's microphone as well (the self stream is exact zeros then). Those words are in none of the recorded streams, only
// in the captions of the owner's device. Where a named device's caption words fall in a stretch in which no transcribed stream has any voice,
// their text becomes turns of their own, on the stream "captions". Pure functions over epoch-ms times (the page
// clock), like attribution.ts.
//
// Measured on the call that showed the case (2026-09-28, 31 minutes): 354 of the room-mate's 655 caption words came
// from here, in 17 turns, and nothing on four other calls with channel captions and live audio (1007 utterances of
// other people's devices).

import { containment, mergeTurns, normText, type Turn } from "./attribution";
import type { CaptionItem } from "./channel-captions";

/** A word of an utterance's text: its characters [from, to), normalized, and when Meet first showed it (epoch ms). */
export interface UtteranceWord { from: number; to: number; w: string; t: number }
/** One caption utterance of one device: the text Meet settled on, whether a final revision said so, and its words. */
export interface CaptionUtterance { key: string; device: string; name: string; text: string; final: boolean; words: UtteranceWord[] }

/**
 * Every utterance of the devices `nameOf` names (null: left out), its text in version order: the final revision's,
 * else the newest one's. Meet dates a revision when it was updated, and a final often carries an earlier time than the
 * last partial (when the words were said), so in time order a line would end on a partial, one word Meet then moved to
 * the next line said twice. A character keeps the time its position was first seen, as captionWords does; the final's
 * own time dates nothing, its new characters take the last partial's.
 */
export function captionUtterances(items: CaptionItem[], nameOf: (device: string) => string | null): CaptionUtterance[] {
  const groups = new Map<string, CaptionItem[]>();
  for (const it of items) {
    const key = `dc-${it.s}-${it.d}-${it.u}`;
    const list = groups.get(key);
    if (list) list.push(it);
    else groups.set(key, [it]);
  }
  const out: CaptionUtterance[] = [];
  for (const [key, revs] of groups) {
    const name = nameOf(revs[0]!.d);
    if (name === null) continue;
    const byV = [...revs].sort((a, b) => a.v - b.v || a.t - b.t);
    const fin = byV.filter((r) => r.f === 1).at(-1);
    const upTo = fin === undefined ? byV : byV.slice(0, byV.indexOf(fin) + 1);
    const times: number[] = [];
    upTo.forEach((r, n) => {
      const t = r === fin && n > 0 ? upTo[n - 1]!.t : r.t;
      times.length = Math.min(times.length, r.x.length);
      while (times.length < r.x.length) times.push(t);
    });
    const text = upTo.at(-1)!.x;
    const words: UtteranceWord[] = [];
    for (const m of text.matchAll(/\S+/gu)) {
      const w = normText(m[0]);
      if (w) words.push({ from: m.index!, to: m.index! + m[0].length, w, t: times[m.index!]! });
    }
    out.push({ key, device: revs[0]!.d, name, text, final: fin !== undefined, words });
  }
  return out;
}

export interface CaptionOnlyOptions {
  lagMs: number; // captions appear this long after the speech (the call's measured caption lag)
  callStartMs: number;
  callEndMs: number;
  voiced: (t0: number, t1: number) => boolean; // whether any transcribed stream has voice in [t0, t1]
  audio: Turn[]; // the call's turns from its audio: a caption run that repeats one of them is already there
  script: RegExp; // a letter of the call's language: a run in another is not this call's speech
}

export interface CaptionOnlyRules {
  beforeMs: number; // a word's stretch starts this long before its time (lag removed) ...
  afterMs: number; // ... and ends this long after it: the alignment's narrow window (word-align.ts NARROW)
  minWords: number; // a run of fewer caption-only words in a row is not taken (a word next to real audio)
  padMs: number; // a run's turn reaches this far around its first and last word
  nearMs: number; // an audio turn this close to a run may be the same speech
  sameText: number; // share of the run's character trigrams in the other text ...
  sameWords: number; // ... and share of its words there that make it the same speech
}

// The window is word-align.ts NARROW: [median - 1000, median + 1500] ms held 99.2-99.4% of the caption words around
// their Whisper word, here turned around (the voice is before the caption). The same-speech rule needs both shares:
// unrelated short Russian phrases were measured at 0.33-0.58 of each other's trigrams with 0.13-0.5 of their words.
export const CAPTION_ONLY: CaptionOnlyRules = { beforeMs: 1_500, afterMs: 1_000, minWords: 2, padMs: 300, nearMs: 3_000, sameText: 0.6, sameWords: 0.5 };

/** What each device's captions gave (debug): its utterances and words, and where its runs went. */
export interface CaptionOnlyDevice {
  name: string;
  utterances: number;
  noFinal: number; // utterances without a final revision (the newest one's text was used)
  words: number;
  silent: number; // words in a stretch no transcribed stream has voice in
  outOfCall: number; // words whose stretch reaches outside the call
  runs: number; // runs of at least minWords silent words
  language: number; // runs dropped: not mostly in the call's script
  dup: number; // runs dropped: an audio turn nearby says the same
  companion: number; // runs dropped: the same person's other device (a companion, its owner) has the longer one
  kept: number;
  keptWords: number;
}

interface Run { u: CaptionUtterance; words: UtteranceWord[]; t0: number; t1: number; text: string }

const wordsOf = (s: string): string[] => normText(s).split(" ").filter(Boolean);

// The same speech: most of the run's trigrams and words are in the other text.
function sameSpeech(run: string, other: string, rules: CaptionOnlyRules): boolean {
  if (containment(run, other) < rules.sameText) return false;
  const said = wordsOf(run), there = new Set(wordsOf(other));
  return said.filter((w) => there.has(w)).length >= rules.sameWords * said.length;
}

/**
 * Turns (stream "captions", via "captions") from the caption words no transcribed stream heard: runs of at least
 * `minWords` consecutive words of one utterance, each word's stretch [t - lag - beforeMs, t - lag + afterMs] inside the
 * call and without a voiced frame on any stream. A run's text is the utterance's own (case and punctuation kept). A
 * run is dropped when it is not mostly in the call's script, when an audio turn within `nearMs` says the same, and
 * when the same person's other device has a longer run of the same speech. Runs of one person close together merge
 * (mergeTurns) unless an audio turn comes between them; they never merge with audio turns, whose stream differs.
 */
export function captionOnlyTurns(utts: CaptionUtterance[], opts: CaptionOnlyOptions, rules: CaptionOnlyRules = CAPTION_ONLY):
  { turns: Turn[]; devices: Record<string, CaptionOnlyDevice> } {
  const devices: Record<string, CaptionOnlyDevice> = {};
  const stats = (u: CaptionUtterance) => (devices[u.device] ??= {
    name: u.name, utterances: 0, noFinal: 0, words: 0, silent: 0, outOfCall: 0, runs: 0, language: 0, dup: 0, companion: 0, kept: 0, keptWords: 0,
  });
  const runs: Run[] = [];
  for (const u of utts) {
    const d = stats(u);
    d.utterances += 1;
    if (!u.final) d.noFinal += 1;
    d.words += u.words.length;
    let cur: UtteranceWord[] = [];
    const flush = () => {
      if (cur.length >= rules.minWords) {
        d.runs += 1;
        const at = cur.map((w) => w.t - opts.lagMs);
        const run = { u, words: cur, t0: Math.min(...at) - rules.padMs, t1: Math.max(...at) + rules.padMs, text: u.text.slice(cur[0]!.from, cur.at(-1)!.to) };
        if (cur.filter((w) => opts.script.test(w.w)).length * 2 < cur.length) d.language += 1;
        else if (opts.audio.some((a) => a.t1 >= run.t0 - rules.nearMs && a.t0 <= run.t1 + rules.nearMs && sameSpeech(run.text, a.text, rules))) d.dup += 1;
        else runs.push(run);
      }
      cur = [];
    };
    for (const w of u.words) {
      const t0 = w.t - opts.lagMs - rules.beforeMs, t1 = w.t - opts.lagMs + rules.afterMs;
      if (t0 < opts.callStartMs || t1 > opts.callEndMs) {
        d.outOfCall += 1;
        flush();
      } else if (opts.voiced(t0, t1)) flush();
      else {
        d.silent += 1;
        cur.push(w);
      }
    }
    flush();
  }
  // A companion device (a second tab, a presentation) speaks for its owner and may caption the same speech.
  const longer = (a: Run, b: Run) => b.words.length > a.words.length || (b.words.length === a.words.length && b.u.key < a.u.key);
  const kept = runs.filter((r) => !runs.some((o) => o !== r && o.u.name === r.u.name && o.u.device !== r.u.device && longer(r, o) &&
    o.t1 >= r.t0 - rules.nearMs && o.t0 <= r.t1 + rules.nearMs && sameSpeech(r.text, o.text, rules)));
  for (const r of runs) {
    const d = devices[r.u.device]!;
    if (!kept.includes(r)) d.companion += 1;
    else {
      d.kept += 1;
      d.keptWords += r.words.length;
    }
  }
  const turns = kept.map((r): Turn => ({ stream: "captions", t0: r.t0, t1: r.t1, text: r.text, name: r.u.name, via: "captions", conf: 0.4 }));
  // Merged among the audio turns, so that two runs never become one across someone's turn between them (the audio
  // turns' own merged copies are dropped: they are not this step's to change).
  return { turns: mergeTurns([...opts.audio, ...turns]).filter((t) => t.stream === "captions"), devices };
}
