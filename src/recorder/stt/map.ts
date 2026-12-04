// Provider response (request time) -> segments on the call timeline. Words give the times; a segment that spans
// a seam is split at the seam (its text cut at the first word of the next piece) instead of being dropped.
import type { SttResponse } from "./deepinfra";
import type { Seg } from "./filters";
import { pieceAt, toCall, type SttRequest } from "./requests";

/** One Whisper word on the call timeline (seconds), as the provider wrote it (leading space and punctuation kept). */
export interface TimedWord { word: string; start: number; end: number }
export type MappedSeg = Seg & { approx?: boolean; words?: TimedWord[] };

export function mapResponse(req: SttRequest, r: SttResponse): MappedSeg[] {
  const out: MappedSeg[] = [];
  const segs = r.segments.length > 0 ? r.segments : r.text.trim() ? [{ start: 0, end: req.samples / 16_000, text: r.text }] : [];
  for (const s of segs) {
    const conf = { avgLogprob: (s as any).avg_logprob, noSpeechProb: (s as any).no_speech_prob };
    const inSegment = r.words.filter((w) => { const m = (w.start + w.end) / 2; return m >= s.start - 0.05 && m <= s.end + 0.05; });
    // Words whose middle falls in a seam carry no audio of their own; if that leaves nothing, the segment is placed
    // by its own bounds below rather than vanishing without a trace.
    const words = inSegment.filter((w) => pieceAt(req, (w.start + w.end) / 2) >= 0);
    if (words.length === 0) {
      // No word timing: place the whole segment on the piece holding its midpoint (fail-open, flagged).
      const mid = (s.start + s.end) / 2;
      const p = pieceAt(req, mid) >= 0 ? pieceAt(req, mid) : pieceAt(req, s.start) >= 0 ? pieceAt(req, s.start) : pieceAt(req, s.end);
      if (p < 0) continue; // entirely inside a seam: nothing was sent there, so it cannot be speech
      const piece = req.pieces[p];
      const clamp = (t: number) => Math.min(piece.reqStart + piece.len, Math.max(piece.reqStart, t * 16_000));
      out.push({ channelId: req.channelId, start: (piece.callStart + clamp(s.start) - piece.reqStart) / 16_000,
        end: (piece.callStart + clamp(s.end) - piece.reqStart) / 16_000, text: s.text, ...conf, approx: true });
      continue;
    }
    // Group words by piece; words whose centre is in a seam are dropped (tail/seam hallucination).
    const groups: { piece: number; words: typeof words }[] = [];
    for (const w of words) {
      const p = pieceAt(req, (w.start + w.end) / 2);
      if (p < 0) continue;
      if (groups.at(-1)?.piece === p) groups.at(-1)!.words.push(w);
      else groups.push({ piece: p, words: [w] });
    }
    const texts = splitText(s.text, groups.map((g) => g.words.map((w) => w.word)));
    groups.forEach((g, i) => {
      // A word is grouped by its midpoint, but its edges may reach into the neighbouring seam (measured: the first
      // word after a seam started 0.1 s before the piece). Clamp to the piece, or the whole group would be lost.
      const piece = req.pieces[g.piece]!;
      const lo = piece.reqStart / 16_000, hi = (piece.reqStart + piece.len) / 16_000;
      const clamp = (t: number) => Math.min(hi, Math.max(lo, t));
      const a = toCall(req, clamp(g.words[0].start)), b = toCall(req, clamp(g.words.at(-1)!.end));
      if (a === null || b === null || !texts[i].trim()) return;
      // The words keep their own times (clamped to the piece like the segment), for naming word by word.
      const timed = g.words.flatMap((w): TimedWord[] => {
        const ws = toCall(req, clamp(w.start)), we = toCall(req, clamp(w.end));
        return ws === null || we === null ? [] : [{ word: w.word, start: ws, end: Math.max(ws, we) }];
      });
      out.push({ channelId: req.channelId, start: a, end: Math.max(a, b), text: texts[i].trim(), ...conf, words: timed });
    });
  }
  return out;
}

/** Cut `text` so part i starts at the first word of group i; falls back to joined words when alignment fails. */
export function splitText(text: string, groups: string[][]): string[] {
  if (groups.length <= 1) return [text];
  const low = text.toLowerCase();
  const clean = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  let cursor = 0;
  const cuts: number[] = [];
  const fallback = () => groups.map((gw) => gw.join(" ").replace(/\s+/g, " "));
  for (const [gi, g] of groups.entries()) {
    let first = gi > 0;
    for (const w of g) {
      const c = clean(w);
      if (!c) continue;
      const at = low.indexOf(c, cursor);
      if (at < 0) return fallback();
      if (first) { cuts.push(at); first = false; }
      cursor = at + c.length;
    }
    if (first) return fallback();
  }
  const bounds = [0, ...cuts, text.length];
  return groups.map((_, i) => text.slice(bounds[i], bounds[i + 1]));
}
