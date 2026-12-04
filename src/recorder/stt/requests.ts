// Groups one channel's VAD islands into STT requests on a compressed timeline, with an exact time map back.
// Gaps <= KEEP_GAP_S stay as real audio; longer gaps become SEAM_S of digital zeros (never 300 ms: Whisper
// merges words across short pads, which is how the old design lost whole segments, bundle.ts:225-239 @ed6b466).

export const SR = 16_000;
export const REQ = {
  keepGapS: 1.5,   // real audio kept between islands up to this gap
  seamS: 1.0,      // longer gaps are replaced by this much digital silence
  targetS: 240,    // close a request at the next seam after this much compressed audio
  hardMaxS: 600,   // never exceed (DeepInfra chunks internally at <=30 s anyway)
};

export interface Piece { reqStart: number; callStart: number; len: number } // samples
export interface SttRequest { channelId: string; pieces: Piece[]; samples: number }

/** islands: sorted, non-overlapping, in channel samples == call samples (channel PCM is call-aligned, holes = zeros). */
export function buildRequests(channelId: string, islands: { start: number; end: number }[]): SttRequest[] {
  const out: SttRequest[] = [];
  const keepGap = REQ.keepGapS * SR, seam = REQ.seamS * SR;
  let cur: SttRequest | null = null;
  let prevEnd = -1;
  for (const isl of splitLong(islands)) {
    const gap = prevEnd < 0 ? Infinity : isl.start - prevEnd;
    if (cur && gap > keepGap && cur.samples >= REQ.targetS * SR) { out.push(cur); cur = null; }
    if (cur && cur.samples + seam + (isl.end - isl.start) > REQ.hardMaxS * SR) { out.push(cur); cur = null; }
    if (!cur) cur = { channelId, pieces: [], samples: 0 };
    const last = cur.pieces.at(-1);
    if (last && gap <= keepGap) {
      // contiguous real audio: extend the piece over the gap
      const add = isl.end - (last.callStart + last.len);
      last.len += add;
      cur.samples += add;
    } else {
      const at = cur.pieces.length === 0 ? 0 : cur.samples + seam;
      cur.pieces.push({ reqStart: at, callStart: isl.start, len: isl.end - isl.start });
      cur.samples = at + (isl.end - isl.start);
    }
    prevEnd = isl.end;
  }
  if (cur) out.push(cur);
  return out;
}

/** A monologue longer than hardMax is cut into hardMax-sized parts (cut point: caller may refine to lowest energy). */
function splitLong(islands: { start: number; end: number }[]) {
  const max = (REQ.hardMaxS - 5) * SR;
  return islands.flatMap((i) => {
    const parts: { start: number; end: number }[] = [];
    for (let s = i.start; s < i.end; s += max) parts.push({ start: s, end: Math.min(i.end, s + max) });
    return parts;
  });
}

/** Assemble the request PCM from the channel file reader. */
export function requestPcm(req: SttRequest, read: (start: number, end: number) => Int16Array): Int16Array {
  const pcm = new Int16Array(req.samples); // zero-filled seams
  for (const p of req.pieces) pcm.set(read(p.callStart, p.callStart + p.len), p.reqStart);
  return pcm;
}

/** Request seconds -> call seconds; null when t falls in a seam (or past the end). */
export function toCall(req: SttRequest, tSec: number): number | null {
  const t = tSec * SR;
  for (const p of req.pieces) if (t >= p.reqStart && t <= p.reqStart + p.len) return (p.callStart + (t - p.reqStart)) / SR;
  return null;
}

/** Piece index containing request time t, or -1 in a seam. Used to split provider segments at seams. */
export function pieceAt(req: SttRequest, tSec: number): number {
  const t = tSec * SR;
  return req.pieces.findIndex((p) => t >= p.reqStart && t <= p.reqStart + p.len);
}
