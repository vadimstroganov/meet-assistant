// repo-language: cyrillic-data (a Russian word from a measured transcription example).
// The recorder's audio files: 16 kHz mono 16-bit WAV, and lossless FLAC through libFLAC (flac.ts), the same on macOS
// and Linux. Measured 2026-09-24 on 90 s of a real call's remote stream: 2.88 MB of 16 kHz PCM became 0.50 MB of FLAC,
// and decoding gave back every sample. That is what goes to DeepInfra (the uplink during a video call carried
// ~290 KB/s, and four 9.6 MB requests at once outlived their deadlines just uploading) and what a finished call's audio
// is kept as (compress.ts). Lossless matters twice: the stt-cache is keyed by the exact samples, so a re-run hits it,
// and AAC at the same size changed "Костя" into "кости" in the same test.
//
// A finished call is compressed inside the service, whose event loop ingest shares. The file functions below work
// through a stream one block at a time and give the loop back whenever SLICE_MS of work has gone by, through a timer
// turn (setImmediate let HTTP requests wait up to three slices in a measurement, a timer turn about 2 ms), so a batch
// of audio arriving meanwhile waits a few milliseconds at most. The alternatives were weighed: a Bun Worker would take
// the work off the loop, but the release is one file bundled by Bun.build, which leaves `new Worker(new URL(...))`
// pointing at a module that is not in the bundle; a child process would need a flag of its own in every entry point
// that may start the service. On an M4 Pro ten minutes of noise, the most work per sample, go from file to FLAC in
// about 0.35 s and back in about 0.25 s.
// No temporary files: the work files live next to the call (compress.ts), never in the OS's temporary directory, which
// is a RAM disk on many Linux systems.

import { closeSync, openSync, readSync } from "node:fs";
import { rm, open, readFile, type FileHandle } from "node:fs/promises";
import { FLAC_BLOCK_SIZE, FlacDecoder, FlacEncoder, FlacError, decodeFlac, type FlacInfo } from "./flac";

const RATE = 16_000;
const SLICE_MS = 10;
const READ_BLOCKS = 64; // blocks of samples read from the WAV at a time: 512 KB
const WRITE_BYTES = 1 << 20;
const FLAC_READ_BYTES = 1 << 16; // what the decoder reads of a FLAC file at a time

/** The 44-byte header of a 16 kHz mono 16-bit WAV whose samples take `bytes`. */
export function wavHeader(bytes: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(44), v = new DataView(buf);
  const tag = (o: number, s: string) => { for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  tag(0, "RIFF"); v.setUint32(4, 36 + bytes, true); tag(8, "WAVE");
  tag(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, "data"); v.setUint32(40, bytes, true);
  return new Uint8Array(buf);
}

/** A 16 kHz mono 16-bit WAV of `pcm`. */
export function wav16kMono(pcm: Int16Array): Uint8Array<ArrayBuffer> {
  const n = pcm.byteLength, out = new Uint8Array(44 + n);
  out.set(wavHeader(n));
  out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, n), 44); // host is little-endian (arm64/x64)
  return out;
}

/**
 * Where a WAV's samples are: the offset of the `data` chunk's bytes and the size it declares, found from the file's
 * first bytes whatever chunks precede it (afconvert pads with a FLLR chunk up to 4 KB).
 */
export function wavData(head: Uint8Array): { offset: number; size: number } {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const tag = (o: number) => String.fromCharCode(head[o]!, head[o + 1]!, head[o + 2]!, head[o + 3]!);
  if (head.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  for (let o = 12; o + 8 <= head.length;) {
    const size = v.getUint32(o + 4, true);
    if (tag(o) === "data") return { offset: o + 8, size };
    o += 8 + size + (size & 1);
  }
  throw new Error("WAV without a data chunk");
}

/** The samples of a 16-bit PCM WAV, whatever chunks precede `data`. */
export function wavSamples(bytes: Uint8Array): Int16Array {
  const { offset, size } = wavData(bytes);
  // A copy with a buffer of its own: readFileSync's Buffer.slice would be a view into the whole file.
  const data = new Uint8Array(bytes.subarray(offset, offset + Math.min(size, bytes.length - offset)));
  return new Int16Array(data.buffer, 0, data.byteLength >> 1);
}

// What every stored stream is: anything else is not this recorder's audio.
function expectRecorderAudio(info: Pick<FlacInfo, "sampleRate" | "channels">, path: string): void {
  if (info.sampleRate !== RATE || info.channels !== 1) throw new FlacError(`${path} holds ${info.sampleRate} Hz audio in ${info.channels} channel(s), not 16 kHz mono`);
}

/** The 16 kHz mono samples of a FLAC file: what compress.ts writes, or what afconvert wrote before it. */
export async function decodeToPcm(path: string): Promise<Int16Array> {
  const flac = await decodeFlac(await readFile(path));
  expectRecorderAudio(flac, path);
  return flac.samples;
}

// Gives the event loop back once SLICE_MS of work has gone by since it last had it.
class Slices {
  private since = performance.now();

  async pause(): Promise<void> {
    if (performance.now() - this.since < SLICE_MS) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    this.since = performance.now();
  }
}

async function readAll(file: FileHandle, into: Uint8Array, length: number, position: number): Promise<void> {
  for (let at = 0; at < length;) {
    const { bytesRead } = await file.read(into, at, length - at, position + at);
    if (bytesRead === 0) throw new Error("the WAV got shorter while it was read");
    at += bytesRead;
  }
}

async function writeAll(file: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  for (let at = 0; at < bytes.length;) at += (await file.write(bytes, at, bytes.length - at, position + at)).bytesWritten;
}

// `write` into a new file at `path`, which does not stay behind half-written when it fails.
async function writeFile(path: string, write: (out: FileHandle) => Promise<void>): Promise<void> {
  const out = await open(path, "w");
  try {
    await write(out);
  } catch (error) {
    await out.close().catch(() => {});
    await rm(path, { force: true });
    throw error;
  }
  await out.close();
}

/** A WAV file (16 kHz mono 16-bit) into a FLAC file, a block at a time: a whole stream never sits in memory. */
export async function encodeFlacFile(wavPath: string, flacPath: string): Promise<void> {
  const wav = await open(wavPath, "r");
  try {
    const head = new Uint8Array(65_536);
    const { offset, size } = wavData(head.subarray(0, (await wav.read(head, 0, head.length, 0)).bytesRead));
    const bytes = Math.max(0, Math.min(size, (await wav.stat()).size - offset)) & ~1;
    const encoder = await FlacEncoder.create(bytes / 2, RATE);
    const chunk = new Int16Array(READ_BLOCKS * FLAC_BLOCK_SIZE);
    const slices = new Slices();
    try {
      await writeFile(flacPath, async (out) => {
        let at = 0;
        for (let done = 0; done < bytes;) {
          const n = Math.min(chunk.byteLength, bytes - done);
          await readAll(wav, new Uint8Array(chunk.buffer), n, offset + done);
          const samples = chunk.subarray(0, n / 2);
          for (let b = 0; b < samples.length; b += FLAC_BLOCK_SIZE) {
            encoder.push(samples.subarray(b, b + FLAC_BLOCK_SIZE));
            await slices.pause();
          }
          done += n;
          if (encoder.pendingBytes >= WRITE_BYTES) {
            const encoded = encoder.take();
            await writeAll(out, encoded, at);
            at += encoded.length;
          }
        }
        const { rest, header } = encoder.finish();
        await writeAll(out, rest, at);
        await writeAll(out, header, 0); // its MD5 and frame sizes are known at the end
      });
    } finally {
      encoder.close();
    }
  } finally {
    await wav.close();
  }
}

/**
 * A FLAC file into the 16 kHz mono 16-bit WAV decodeToPcm reads it as, a frame at a time: libFLAC pulls the file
 * through a synchronous callback, which reads it FLAC_READ_BYTES at a time, so it never sits in memory whole either.
 */
export async function decodeToWavFile(flacPath: string, wavPath: string): Promise<void> {
  const fd = openSync(flacPath, "r");
  try {
    const piece = new Uint8Array(FLAC_READ_BYTES);
    let position = 0;
    const decoder = await FlacDecoder.open((max) => {
      const n = readSync(fd, piece, 0, Math.min(max, piece.length), position);
      position += n;
      return piece.subarray(0, n);
    });
    try {
      expectRecorderAudio(decoder, flacPath);
      const slices = new Slices();
      await writeFile(wavPath, async (out) => {
        const buf = new Uint8Array(WRITE_BYTES);
        let used = 0, at = 44;
        for (let frame = decoder.next(); frame !== null; frame = decoder.next()) {
          const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
          if (used + bytes.length > buf.length) {
            await writeAll(out, buf.subarray(0, used), at);
            at += used;
            used = 0;
          }
          buf.set(bytes, used);
          used += bytes.length;
          await slices.pause();
        }
        await writeAll(out, buf.subarray(0, used), at);
        await writeAll(out, wavHeader(at + used - 44), 0);
      });
    } finally {
      decoder.close();
    }
  } finally {
    closeSync(fd);
  }
}
