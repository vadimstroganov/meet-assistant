import { describe, expect, test } from "bun:test";
import { Resampler } from "../../extension/src/resample";

function sine(rate: number, freq: number, seconds: number, amp = 0.5): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

// Feeds the signal in 10 ms frames, the way AudioData arrives, and concatenates the output.
function run(rate: number, signal: Float32Array): Float32Array {
  const resampler = new Resampler(rate, 16000);
  const frame = Math.round(rate / 100);
  const parts: Float32Array[] = [];
  for (let i = 0; i < signal.length; i += frame) parts.push(resampler.push(signal.subarray(i, i + frame)));
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function rms(x: Float32Array): number {
  let s = 0;
  for (const v of x) s += v * v;
  return Math.sqrt(s / x.length);
}

// Correlation against a reference tone at 16 kHz measures both amplitude and that the frequency is unchanged.
function toneAmplitude(x: Float32Array, freq: number): number {
  let c = 0;
  let s = 0;
  for (let i = 0; i < x.length; i++) {
    c += x[i]! * Math.cos((2 * Math.PI * freq * i) / 16000);
    s += x[i]! * Math.sin((2 * Math.PI * freq * i) / 16000);
  }
  return (2 * Math.sqrt(c * c + s * s)) / x.length;
}

describe("Resampler", () => {
  for (const rate of [48000, 44100, 16000]) {
    test(`keeps a 1 kHz tone at ${rate} Hz input`, () => {
      const out = run(rate, sine(rate, 1000, 2));
      expect(Math.abs(out.length - 32000)).toBeLessThan(40);
      const steady = out.subarray(1000, out.length - 1000);
      expect(toneAmplitude(steady, 1000)).toBeCloseTo(0.5, 2);
    });
  }

  test("removes content above the output Nyquist instead of folding it back", () => {
    // 12 kHz would alias to 4 kHz at 16 kHz output.
    const out = run(44100, sine(44100, 12000, 1));
    expect(rms(out.subarray(500, out.length - 500))).toBeLessThan(0.005);
  });
});
