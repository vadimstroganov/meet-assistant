// The FLAC files in this directory that other encoders wrote, for flac.test.ts to decode, and how they were made:
// `bun test/recorder/fixtures/flac/make.ts` writes the afconvert and ffmpeg ones again (macOS, with ffmpeg on PATH).
// Their signals are integer arithmetic only, so the test makes exactly the same samples on any platform.
//
// The libflac-*.flac files are `flac -5` (libFLAC 1.5.0, Debian 13) of signals flac.test.ts makes again or knows the
// SHA-256 of: a SEEKTABLE, a VORBIS_COMMENT and PADDING in front of LPC, fixed, constant and verbatim frames.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A speech-like signal: a sawtooth whose pitch and loudness move in steps, a little noise, and a pause. */
export function synth(frames: number, seed: number, channels: number): Int16Array {
  const out = new Int16Array(frames * channels);
  let x = seed >>> 0;
  for (let i = 0; i < frames; i++) {
    const period = 60 + ((i >> 9) % 40);
    const loud = i > frames * 0.4 && i < frames * 0.5 ? 0 : 1 + ((i >> 10) % 6);
    for (let c = 0; c < channels; c++) {
      x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0;
      const saw = ((i + c * 7) % period) * 2 - period;
      out[i * channels + c] = saw * loud * 45 + ((x >>> 20) % 33) - 16;
    }
  }
  return out;
}

export interface Fixture {
  file: string;
  rate: number;
  channels: number;
  samples: () => Int16Array; // interleaved when stereo
  tool: "afconvert" | "ffmpeg";
  args?: string[];
}

const stereo = () => synth(2_500, 3, 2);

export const FIXTURES: Fixture[] = [
  // Apple's encoder: 4608-sample blocks, fixed and LPC subframes, a VORBIS_COMMENT
  { file: "afconvert-mono-16k.flac", rate: 16_000, channels: 1, samples: () => synth(12_000, 1, 1), tool: "afconvert" },
  { file: "afconvert-stereo-16k.flac", rate: 16_000, channels: 2, samples: () => synth(9_300, 2, 2), tool: "afconvert" },
  // ffmpeg's encoder, one file per stereo decorrelation: independent, left/side, side/right, mid/side
  { file: "ffmpeg-stereo-indep.flac", rate: 16_000, channels: 2, samples: stereo, tool: "ffmpeg", args: ["-ch_mode", "indep"] },
  { file: "ffmpeg-stereo-left-side.flac", rate: 16_000, channels: 2, samples: stereo, tool: "ffmpeg", args: ["-ch_mode", "left_side"] },
  { file: "ffmpeg-stereo-right-side.flac", rate: 16_000, channels: 2, samples: stereo, tool: "ffmpeg", args: ["-ch_mode", "right_side"] },
  { file: "ffmpeg-stereo-mid-side.flac", rate: 16_000, channels: 2, samples: stereo, tool: "ffmpeg", args: ["-ch_mode", "mid_side"] },
  // every sample a multiple of 8: subframes with three wasted bits
  { file: "ffmpeg-wasted-bits.flac", rate: 16_000, channels: 1, samples: () => synth(6_000, 4, 1).map((v) => v & ~7), tool: "ffmpeg" },
  // a rate the frame header spells out in Hz, 1152-sample blocks, LPC of order 32
  {
    file: "ffmpeg-lpc32-11025.flac", rate: 11_025, channels: 1, samples: () => synth(7_000, 5, 1), tool: "ffmpeg",
    args: ["-frame_size", "1152", "-lpc_type", "cholesky", "-min_prediction_order", "32", "-max_prediction_order", "32"],
  },
];

function wav(samples: Int16Array, rate: number, channels: number): Buffer {
  const n = samples.byteLength, h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2 * channels, 28);
  h.writeUInt16LE(2 * channels, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(n, 40);
  return Buffer.concat([h, Buffer.from(samples.buffer, samples.byteOffset, n)]);
}

if (import.meta.main) {
  const work = mkdtempSync(join(tmpdir(), "flac-fixtures-"));
  try {
    for (const f of FIXTURES) {
      const out = join(import.meta.dir, f.file), samples = f.samples();
      const cmd = f.tool === "afconvert"
        ? ["/usr/bin/afconvert", "-f", "flac", "-d", "flac", join(work, "in.wav"), out]
        : ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "s16le", "-ar", String(f.rate), "-ac", String(f.channels), "-i", join(work, "in.raw"), "-c:a", "flac", ...(f.args ?? []), out];
      writeFileSync(join(work, "in.wav"), wav(samples, f.rate, f.channels));
      writeFileSync(join(work, "in.raw"), Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
      const r = Bun.spawnSync(cmd);
      if (!r.success) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
      console.log(f.file);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
