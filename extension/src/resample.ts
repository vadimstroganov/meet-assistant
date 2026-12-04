// Streaming windowed-sinc resampler to a fixed output rate, for any input rate.
//
// Each output sample is computed at its fractional input position, so 48 kHz, 44.1 kHz and anything else take the
// same path. The cutoff sits below the output Nyquist, which keeps a 44.1 kHz microphone from aliasing (a fixed
// 3:1 decimator only works for 48 kHz). This runs on Meet's main thread, so the kernel is precomputed per phase:
// one multiply-add per tap and no trigonometry per sample.

const HALF_WIDTH = 16;
const TAPS = HALF_WIDTH * 2;
const PHASES = 256;

export class Resampler {
  private readonly step: number; // input samples per output sample
  private readonly table: Float32Array; // PHASES x TAPS, each row normalised to unit gain
  private buffer = new Float32Array(0);
  private bufferStart = 0; // absolute input index of buffer[0]
  private nextOut = 0; // absolute output index

  constructor(readonly inputRate: number, readonly outputRate: number) {
    this.step = inputRate / outputRate;
    const cutoff = (0.45 * Math.min(inputRate, outputRate)) / inputRate; // cycles per input sample
    this.table = new Float32Array(PHASES * TAPS);
    for (let p = 0; p < PHASES; p++) {
      const frac = p / PHASES;
      let norm = 0;
      for (let t = 0; t < TAPS; t++) {
        const d = frac + HALF_WIDTH - 1 - t; // distance from the output position to tap t
        const w = kernel(d, cutoff);
        this.table[p * TAPS + t] = w;
        norm += w;
      }
      for (let t = 0; t < TAPS; t++) this.table[p * TAPS + t]! /= norm;
    }
  }

  push(input: Float32Array): Float32Array {
    const merged = new Float32Array(this.buffer.length + input.length);
    merged.set(this.buffer, 0);
    merged.set(input, this.buffer.length);
    const end = this.bufferStart + merged.length;

    const capacity = Math.max(0, Math.ceil((end - HALF_WIDTH) / this.step) - this.nextOut + 1);
    const out = new Float32Array(capacity);
    let produced = 0;
    for (;;) {
      const pos = this.nextOut * this.step;
      const centre = Math.floor(pos);
      if (centre + HALF_WIDTH >= end || produced >= capacity) break;
      const row = Math.min(PHASES - 1, Math.round((pos - centre) * PHASES)) * TAPS;
      const first = centre - HALF_WIDTH + 1 - this.bufferStart;
      let acc = 0;
      for (let t = 0; t < TAPS; t++) {
        const i = first + t;
        if (i >= 0) acc += merged[i]! * this.table[row + t]!;
      }
      out[produced++] = acc;
      this.nextOut++;
    }

    const keepFrom = Math.max(this.bufferStart, Math.floor(this.nextOut * this.step) - HALF_WIDTH);
    this.buffer = merged.slice(keepFrom - this.bufferStart);
    this.bufferStart = keepFrom;
    return out.subarray(0, produced);
  }
}

function kernel(d: number, cutoff: number): number {
  if (Math.abs(d) >= HALF_WIDTH) return 0;
  const x = 2 * cutoff * d;
  const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
  const blackman = 0.42 + 0.5 * Math.cos((Math.PI * d) / HALF_WIDTH) + 0.08 * Math.cos((2 * Math.PI * d) / HALF_WIDTH);
  return sinc * blackman;
}

export function toInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}
