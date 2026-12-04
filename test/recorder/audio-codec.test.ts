// The recorder's audio files: FLAC through libFLAC (lossless both ways, file to file without holding the event loop or
// the whole file), WAV helpers, and what the STT client uploads (WAV only as a fallback).
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeToPcm, decodeToWavFile, encodeFlacFile, wav16kMono, wavSamples } from "../../src/recorder/audio-codec";
import { FLAC_BLOCK_SIZE, decodeFlac, encodeFlac } from "../../src/recorder/flac";
import { transcribe } from "../../src/recorder/stt/deepinfra";

function speechLike(seconds: number): Int16Array {
  const out = new Int16Array(seconds * 16_000);
  for (let i = 0; i < out.length; i++) {
    const t = i / 16_000, env = Math.max(0, Math.sin(t * 3.1)); // syllable-like bursts with pauses
    out[i] = Math.round(env * (6000 * Math.sin(2 * Math.PI * 180 * t) + 2500 * Math.sin(2 * Math.PI * 720 * t)) + ((i * 7919) % 41) - 20);
  }
  return out;
}

const same = (a: Int16Array, b: Int16Array): boolean =>
  a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));

function inTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "gmc2-codec-test-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("FLAC round trip gives back every sample, and is much smaller than the WAV", () => inTemp(async (dir) => {
  const pcm = speechLike(20);
  const flac = await encodeFlac(pcm);
  expect(flac.byteLength).toBeLessThan(wav16kMono(pcm).byteLength / 2);
  writeFileSync(join(dir, "a.flac"), flac);
  expect(same(await decodeToPcm(join(dir, "a.flac")), pcm)).toBe(true);
}));

test("file to file: a WAV to FLAC and back to the same samples, at every length, whatever chunks precede the WAV's data", () => inTemp(async (dir) => {
  for (const n of [0, 1, 4095, 4096, 4097, 64 * FLAC_BLOCK_SIZE, 64 * FLAC_BLOCK_SIZE + 1, 150 * FLAC_BLOCK_SIZE + 77]) {
    const pcm = speechLike(Math.ceil(n / 16_000) || 1).subarray(0, n);
    const wav = wav16kMono(pcm);
    const padded = new Uint8Array(wav.length + 12); // a FLLR chunk of 4 bytes before the data, as afconvert writes
    padded.set(wav.subarray(0, 12));
    padded.set([0x46, 0x4c, 0x4c, 0x52, 4, 0, 0, 0, 0, 0, 0, 0], 12);
    padded.set(wav.subarray(12), 24);
    writeFileSync(join(dir, "in.wav"), padded);
    await encodeFlacFile(join(dir, "in.wav"), join(dir, "a.flac"));
    const flac = readFileSync(join(dir, "a.flac"));
    // the STREAMINFO of the stream in one piece: the sample count, the frame sizes and the MD5 known only at the end
    expect([n, flac.subarray(0, 42).equals((await encodeFlac(pcm)).subarray(0, 42))]).toEqual([n, true]);
    expect([n, same((await decodeFlac(flac)).samples, pcm)]).toEqual([n, true]);
    await decodeToWavFile(join(dir, "a.flac"), join(dir, "out.wav"));
    const out = readFileSync(join(dir, "out.wav"));
    expect([n, out.length, same(wavSamples(out), pcm)]).toEqual([n, 44 + 2 * n, true]);
    expect(out.subarray(0, 44).equals(Buffer.from(wav16kMono(pcm).subarray(0, 44)))).toBe(true); // the header wavHeader writes
  }
}));

test("a FLAC that is not 16 kHz mono, or is damaged, fails without leaving a WAV behind", () => inTemp(async (dir) => {
  const fixtures = join(import.meta.dir, "fixtures", "flac");
  await expect(decodeToPcm(join(fixtures, "afconvert-stereo-16k.flac"))).rejects.toThrow("holds 16000 Hz audio in 2 channel(s), not 16 kHz mono");
  await expect(decodeToWavFile(join(fixtures, "ffmpeg-lpc32-11025.flac"), join(dir, "a.wav"))).rejects.toThrow("holds 11025 Hz audio in 1 channel(s), not 16 kHz mono");
  expect(existsSync(join(dir, "a.wav"))).toBe(false);
  const flac = await encodeFlac(speechLike(3));
  flac[flac.length - 2]! ^= 0xff; // the last frame's CRC-16
  writeFileSync(join(dir, "bad.flac"), flac);
  await expect(decodeToWavFile(join(dir, "bad.flac"), join(dir, "b.wav"))).rejects.toThrow("CRC-16 mismatch");
  expect(existsSync(join(dir, "b.wav"))).toBe(false);
  await expect(decodeToPcm(join(dir, "bad.flac"))).rejects.toThrow("CRC-16 mismatch");
  // cut short, and longer than one read of the file
  const long = await encodeFlac(speechLike(30));
  writeFileSync(join(dir, "cut.flac"), long.subarray(0, long.length - 1000));
  await expect(decodeToWavFile(join(dir, "cut.flac"), join(dir, "c.wav"))).rejects.toThrow(/^truncated FLAC stream: it ends inside a frame/u);
  expect(existsSync(join(dir, "c.wav"))).toBe(false);
}));

test("encoding and decoding a whole stream give the event loop back every few milliseconds", () => inTemp(async (dir) => {
  const pcm = new Int16Array(10 * 60 * 16_000); // ten minutes of noise: the most work per sample in both directions
  let x = 5;
  for (let i = 0; i < pcm.length; i++) pcm[i] = ((x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0) >>> 16) - 32768;
  writeFileSync(join(dir, "in.wav"), wav16kMono(pcm));
  let last = performance.now(), longest = 0;
  const ticks = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    const t0 = performance.now();
    await encodeFlacFile(join(dir, "in.wav"), join(dir, "a.flac"));
    const t1 = performance.now();
    await decodeToWavFile(join(dir, "a.flac"), join(dir, "out.wav"));
    console.log(`audio-codec: 10 min of noise, file to FLAC in ${(t1 - t0).toFixed(0)} ms and back in ${(performance.now() - t1).toFixed(0)} ms; the event loop waited ${longest.toFixed(1)} ms at most`);
  } finally {
    clearInterval(ticks);
  }
  expect(same(wavSamples(readFileSync(join(dir, "out.wav"))), pcm)).toBe(true);
  expect(longest).toBeLessThan(150); // in one piece the encoding alone holds it for about 250 ms on an M4 Pro
}), 60_000);

test("wavSamples finds the data chunk after other chunks, also inside a Node Buffer", () => {
  const wav = wav16kMono(new Int16Array([1, -2, 3]));
  const padded = new Uint8Array(wav.length + 12);
  padded.set(wav.subarray(0, 12));
  padded.set([0x46, 0x4c, 0x4c, 0x52, 4, 0, 0, 0, 0, 0, 0, 0], 12); // a FLLR chunk of 4 bytes, as afconvert writes
  padded.set(wav.subarray(12), 24);
  expect([...wavSamples(padded)]).toEqual([1, -2, 3]);
  expect([...wavSamples(Buffer.from(padded))]).toEqual([1, -2, 3]); // what readFileSync hands over
});

async function uploaded(encode: ((pcm: Int16Array) => Promise<Uint8Array<ArrayBuffer>>) | null | undefined, pcm: Int16Array = new Int16Array(16_000)): Promise<File> {
  let file: File | null = null;
  await transcribe("key", pcm, {
    encode,
    fetch: async (_url, init) => { file = (init.body as FormData).get("file") as File; return new Response(JSON.stringify({ text: "", segments: [], words: [] })); },
  });
  return file!;
}

test("the client uploads FLAC, and WAV when encoding is off or fails", async () => {
  const flac = await uploaded(async () => new Uint8Array([1, 2, 3]));
  expect([flac.name, flac.type, flac.size]).toEqual(["audio.flac", "audio/flac", 3]);
  const off = await uploaded(null);
  expect([off.name, off.type, off.size]).toEqual(["audio.wav", "audio/wav", 44 + 32_000]);
  const failed = await uploaded(async () => { throw new Error("no encoder"); });
  expect([failed.name, failed.type]).toEqual(["audio.wav", "audio/wav"]);
});

test("by default the client uploads FLAC from libFLAC, which decodes to exactly the samples", async () => {
  const pcm = speechLike(2);
  const file = await uploaded(undefined, pcm);
  expect(file.name).toBe("audio.flac");
  expect(file.size).toBeLessThan((44 + pcm.byteLength) / 2);
  expect(same((await decodeFlac(new Uint8Array(await file.arrayBuffer()))).samples, pcm)).toBe(true);
});
