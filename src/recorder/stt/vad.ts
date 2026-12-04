// repo-language: cyrillic-data (a Russian speech example).
// Per-channel adaptive VAD. 16 kHz Int16 mono, 20 ms frames (matches Opus/Meet cadence).
// Streaming: push() any batch size; frames are kept (≈6 B/frame → ~1 MB per channel-hour) so
// islands() and support() can be asked at any time, including after the call closed.

export const SR = 16_000;
export const FRAME = 320; // 20 ms
export const FRAME_MS = 20;

export interface VadProfile {
  priorFloorDb: number; // floor used until 3 s of non-zero history exists
  marginDb: number;     // enter = floor + margin
  hystDb: number;       // exit  = enter - hyst
  minEnterDb: number;   // clamps: never trigger below / always trigger above
  maxEnterDb: number;
}

// Priors come from step0-results.md: remote silence p99 0.000446 (-67 dBFS), speech p5 0.00123 (-58 dBFS)
// (:625-627); self silent-room 500 ms RMS 0.000438..0.0235, p95 0.0116 (-38.7 dBFS), p99 0.0184 (-34.7 dBFS).
export const PROFILES: Record<"remote" | "self", VadProfile> = {
  remote: { priorFloorDb: -72, marginDb: 12, hystDb: 4, minEnterDb: -62, maxEnterDb: -30 },
  self: { priorFloorDb: -48, marginDb: 12, hystDb: 4, minEnterDb: -45, maxEnterDb: -22 },
};

export const ISLAND = {
  hangoverMs: 200,     // stay "in speech" this long below exit
  minRawMs: 300,       // raw island (incl. hangover) shorter than this is a click
  minVoicedMs: 80,     // island must contain this much voiced audio ("Да" has 100-250 ms)
  mergeGapMs: 700,     // merge islands closer than this
  preRollMs: 200,
  postRollMs: 300,
};

const BINS = 121; // 1 dB bins, -120..0 dBFS
const WINDOW_FRAMES = 1500; // 30 s rolling histogram
const FLOOR_PCTL = 0.10;
const FLOOR_RISE_DB_PER_S = 0.5; // floor falls instantly, rises slowly (survives monologues)
const VOICING_R = 0.5; // normalised autocorrelation peak, lag 40..200 (80-400 Hz)

export class ChannelVad {
  readonly profile: VadProfile;
  // per-frame records
  private db = new Float32Array(1 << 16);
  private flags = new Uint8Array(1 << 16); // bit0 active(>enter) bit1 aboveExit bit2 voiced bit3 digitalZero
  private enterDbAt = new Float32Array(1 << 16);
  frames = 0;
  // floor tracking
  private hist = new Int32Array(BINS);
  private ring = new Uint8Array(WINDOW_FRAMES);
  private ringFill = 0;
  private ringPos = 0;
  private floorDb: number;
  private carry = new Int16Array(0);
  private prev = new Int16Array(FRAME); // previous frame for 40 ms voicing window

  constructor(profile: VadProfile) {
    this.profile = profile;
    this.floorDb = profile.priorFloorDb;
  }

  push(pcm: Int16Array): void {
    let buf = pcm;
    if (this.carry.length > 0) {
      buf = new Int16Array(this.carry.length + pcm.length);
      buf.set(this.carry);
      buf.set(pcm, this.carry.length);
    }
    let off = 0;
    for (; off + FRAME <= buf.length; off += FRAME) this.frame(buf.subarray(off, off + FRAME));
    this.carry = buf.slice(off);
  }

  private grow(): void {
    const n = this.db.length * 2;
    const g = <T extends Float32Array | Uint8Array>(a: T, C: new (n: number) => T) => { const b = new C(n); b.set(a); return b; };
    this.db = g(this.db, Float32Array);
    this.flags = g(this.flags, Uint8Array);
    this.enterDbAt = g(this.enterDbAt, Float32Array);
  }

  private frame(x: Int16Array): void {
    if (this.frames === this.db.length) this.grow();
    let ss = 0;
    for (let i = 0; i < FRAME; i++) ss += x[i] * x[i];
    const i = this.frames++;
    if (ss === 0) {
      // Meet mute = track.enabled=false = exact zeros (step0-results.md:585-592); also capture holes.
      this.db[i] = -120;
      this.flags[i] = 8;
      this.enterDbAt[i] = NaN;
      this.prev.set(x);
      return;
    }
    const rms = Math.sqrt(ss / FRAME) / 32768;
    const d = Math.max(-120, 20 * Math.log10(rms));
    this.db[i] = d;
    this.updateFloor(d, i);
    const p = this.profile;
    const enter = Math.min(p.maxEnterDb, Math.max(p.minEnterDb, this.floorDb + p.marginDb));
    const exit = enter - p.hystDb;
    let f = 0;
    if (d > enter) f |= 1;
    if (d > exit) f |= 2;
    if (f & 2 && voiced(this.prev, x)) f |= 4;
    this.flags[i] = f;
    this.enterDbAt[i] = enter;
    this.prev.set(x);
  }

  private updateFloor(d: number, i: number): void {
    const bin = Math.max(0, Math.min(BINS - 1, Math.round(d + 120)));
    if (this.ringFill === WINDOW_FRAMES) this.hist[this.ring[this.ringPos]]--;
    else this.ringFill++;
    this.ring[this.ringPos] = bin;
    this.hist[bin]++;
    this.ringPos = (this.ringPos + 1) % WINDOW_FRAMES;
    if (this.ringFill < 150 || i % 50 !== 0) return; // warm-up 3 s, then re-estimate once per second
    const target = this.ringFill * FLOOR_PCTL;
    let acc = 0, b = 0;
    for (; b < BINS; b++) { acc += this.hist[b]; if (acc >= target) break; }
    const pctl = b - 120;
    this.floorDb = pctl < this.floorDb ? pctl : Math.min(pctl, this.floorDb + FLOOR_RISE_DB_PER_S);
  }

  /** Speech islands in samples, after hangover, min-duration, voicing, merge and padding. */
  islands(): { start: number; end: number }[] {
    const hang = ISLAND.hangoverMs / FRAME_MS;
    const raw: { a: number; b: number }[] = [];
    let a = -1, lastAbove = -1;
    for (let i = 0; i < this.frames; i++) {
      const f = this.flags[i];
      if (a < 0) { if (f & 1) { a = i; lastAbove = i; } continue; }
      if (f & 2) lastAbove = i;
      else if (i - lastAbove >= hang) { raw.push({ a, b: lastAbove + 1 }); a = -1; }
    }
    if (a >= 0) raw.push({ a, b: lastAbove + 1 });
    const kept = raw.filter(({ a, b }) => {
      if ((b - a + hang) * FRAME_MS < ISLAND.minRawMs) return false;
      let v = 0;
      for (let i = a; i < b; i++) if (this.flags[i] & 4) v++;
      return v * FRAME_MS >= ISLAND.minVoicedMs;
    });
    const out: { start: number; end: number }[] = [];
    const total = this.frames * FRAME;
    for (const { a, b } of kept) {
      const s = Math.max(0, a * FRAME - ISLAND.preRollMs * 16);
      const e = Math.min(total, b * FRAME + ISLAND.postRollMs * 16);
      const last = out.at(-1);
      if (last && s - last.end < ISLAND.mergeGapMs * 16) last.end = Math.max(last.end, e);
      else out.push({ start: s, end: e });
    }
    return out;
  }

  /** Acoustic evidence inside [startSec, endSec] of the channel timeline. */
  support(startSec: number, endSec: number): { activeMs: number; voicedMs: number } {
    const a = Math.max(0, Math.floor((startSec * SR) / FRAME));
    const b = Math.min(this.frames, Math.ceil((endSec * SR) / FRAME));
    let act = 0, voi = 0;
    for (let i = a; i < b; i++) {
      const f = this.flags[i];
      if (f & 1) act++;
      if (f & 1 && f & 4) voi++;
    }
    return { activeMs: act * FRAME_MS, voicedMs: voi * FRAME_MS };
  }

  stats(): { floorDb: number; activeRatio: number; voicedRatio: number } {
    let act = 0, voi = 0;
    for (let i = 0; i < this.frames; i++) { const f = this.flags[i]; if (f & 1) act++; if ((f & 5) === 5) voi++; }
    return { floorDb: this.floorDb, activeRatio: act / Math.max(1, this.frames), voicedRatio: voi / Math.max(1, this.frames) };
  }
}

/**
 * Voicing: normalised autocorrelation of a 40 ms window (prev+cur frame, pre-emphasised). The peak is searched
 * only after r(lag) first goes negative, so low-pass noise (fans, hum, rumble), whose r decays slowly from lag 0,
 * is not mistaken for a pitch period. Pitch range 80-400 Hz = lag 40..200 at 16 kHz.
 */
function voiced(prev: Int16Array, cur: Int16Array): boolean {
  const N = FRAME * 2;
  const x = new Float32Array(N);
  let last = prev[0];
  for (let n = 0; n < N; n++) { const v = n < FRAME ? prev[n] : cur[n - FRAME]; x[n] = v - 0.95 * last; last = v; }
  let crossed = false, best = 0;
  for (let lag = 4; lag <= 200; lag++) {
    let xy = 0, xx = 0, yy = 0;
    for (let n = 0; n + lag < N; n++) { const p = x[n], q = x[n + lag]; xy += p * q; xx += p * p; yy += q * q; }
    const r = xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0;
    if (!crossed) { if (r < 0) crossed = true; continue; }
    if (lag >= 40 && r > best) best = r;
  }
  return best >= VOICING_R;
}
