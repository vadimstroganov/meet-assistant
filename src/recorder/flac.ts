// Lossless FLAC through libFLAC, the reference codec (1.3.4), as the libflacjs package compiles it to plain JavaScript
// (asm.js): what STT uploads are packed in (stt/deepinfra.ts) and what a finished call's audio is kept as
// (compress.ts), the same on macOS and Linux with no afconvert, flac or ffmpeg to install. The asm.js build, not the
// WebAssembly one: that one fetches its .wasm file by URL when it starts, which fails under Bun; this one is a single
// script that Bun.build bundles with the rest (flac.test.ts builds a bundle and runs it from another directory).
//
// This file only fits libFLAC to the recorder: 16-bit samples in and out, every failure a FlacError. libFLAC checks each
// frame's CRC-8 and CRC-16 and, at the end, the MD5 of the samples that STREAMINFO declares; on top of it this file
// checks the fLaC marker (so that nothing else is scanned for a frame), that STREAMINFO comes first and is 16-bit mono
// or stereo, that every frame is what STREAMINFO says, and the sample count STREAMINFO declares (read here: libflacjs
// hands over only its low 32 bits). A stream that is cut short, damaged or not FLAC at all is a FlacError, never wrong
// samples, and nothing is allocated for what a stream merely declares. The encoder works at level 5 (what `flac` does
// by default) with libFLAC's verification of every frame on. On an M4 Pro ten minutes of 16 kHz noise encode in about
// 0.3 s and decode in about 0.2 s.
//
// libFLAC runs inside the library's own heap, so an encoder or decoder must be closed (finish() and the end of the
// stream do it; a caller that stops early calls close()), and nothing may throw through libFLAC's callbacks: they note
// the first failure and stop libFLAC, which then returns, and the failure is thrown from here.

import type { BlockMetadata, CompletedReadResult, ReadResult, StreamMetadata } from "libflacjs/dist/libflac.js";

type Libflac = typeof import("libflacjs/dist/libflac.js");

export const FLAC_BLOCK_SIZE = 4096;
const COMPRESSION_LEVEL = 5;
const HEADER_BYTES = 42; // "fLaC", a metadata block header and the 34 bytes of STREAMINFO: how every stream starts
const PUSH_SAMPLES = 1 << 16; // samples handed to libFLAC at a time (it copies them into its heap)
const MAX_TOTAL = 2 ** 36; // STREAMINFO counts samples in 36 bits
const READ_FRAME = 3; // FLAC__STREAM_DECODER_READ_FRAME
const END_OF_STREAM = 4; // FLAC__STREAM_DECODER_END_OF_STREAM; the states after it are failures
const DECODER_STATES = ["SEARCH_FOR_METADATA", "READ_METADATA", "SEARCH_FOR_FRAME_SYNC", "READ_FRAME", "END_OF_STREAM", "OGG_ERROR", "SEEK_ERROR", "ABORTED", "MEMORY_ALLOCATION_ERROR", "UNINITIALIZED"];
const ENCODER_STATES = ["OK", "UNINITIALIZED", "OGG_ERROR", "VERIFY_DECODER_ERROR", "VERIFY_MISMATCH_IN_AUDIO_DATA", "CLIENT_ERROR", "IO_ERROR", "FRAMING_ERROR", "MEMORY_ALLOCATION_ERROR"];
// What libFLAC's error callback reports, by its code (FLAC__StreamDecoderErrorStatus).
const DECODER_ERRORS = ["lost sync: bytes that are not a frame", "a damaged frame header", "CRC-16 mismatch in the frame", "reserved fields in use in the frame"];

export class FlacError extends Error {
  override name = "FlacError";
}

const truncated = (what: string) => new FlacError(`truncated FLAC stream: ${what}`);
const corrupt = (what: string) => new FlacError(`corrupt FLAC stream: ${what}`);

let loading: Promise<Libflac> | null = null;

/** Resolves once libFLAC is loaded (a megabyte of script, only on first use) and initialized. */
export async function flacReady(): Promise<void> {
  await libflac();
}

function libflac(): Promise<Libflac> {
  loading ??= import("libflacjs/dist/libflac.js").then((mod) => new Promise<Libflac>((resolve) => {
    // The module object itself, not a namespace copy of it: its functions reach each other through `this`.
    const flac = (mod as Libflac & { default?: Libflac }).default ?? mod;
    if (flac.isReady()) resolve(flac);
    else flac.on("ready", () => resolve(flac));
  }));
  return loading;
}

function concat(parts: Uint8Array[], length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const put24 = (b: Uint8Array, at: number, v: number) => b.set([(v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff], at);

// ---- encoder --------------------------------------------------------------------------------------------------------

/**
 * A 16-bit mono FLAC stream, written as the samples come: `take()` hands out the bytes so far (the stream's start
 * first), `finish()` the rest and the header that goes over the stream's first 42 bytes once every sample is in.
 * `encodeFlac` is the one-call form; a file is written as it goes (audio-codec.ts).
 */
export class FlacEncoder {
  private enc: number;
  private parts: Uint8Array[] = [];
  private pending = 0;
  private readonly head = new Uint8Array(HEADER_BYTES); // the stream's first bytes, as libFLAC wrote them
  private headLength = 0;
  private info: StreamMetadata | null = null; // the final STREAMINFO, reported by finish()
  private pushed = 0;
  private readonly scratch: Int32Array<ArrayBuffer>;

  private constructor(private readonly flac: Libflac, readonly totalSamples: number, readonly sampleRate: number) {
    const enc = flac.create_libflac_encoder(sampleRate, 1, 16, COMPRESSION_LEVEL, totalSamples, true, FLAC_BLOCK_SIZE);
    if (!enc) throw new FlacError("libFLAC could not create an encoder");
    const status = flac.init_encoder_stream(enc, (bytes) => this.written(bytes), (info) => {
      if (info !== undefined) this.info = info;
    });
    if (status !== 0) {
      flac.FLAC__stream_encoder_delete(enc);
      throw new FlacError(`libFLAC could not start an encoder: init status ${status}`);
    }
    this.enc = enc;
    this.scratch = new Int32Array(Math.max(1, Math.min(PUSH_SAMPLES, totalSamples)));
  }

  /** An encoder of exactly `totalSamples` samples: STREAMINFO declares them before the first one is in. */
  static async create(totalSamples: number, sampleRate = 16_000): Promise<FlacEncoder> {
    if (!Number.isSafeInteger(totalSamples) || totalSamples < 0 || totalSamples >= MAX_TOTAL) throw new RangeError(`cannot encode ${totalSamples} samples as FLAC`);
    if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 655_350) throw new RangeError(`cannot encode a sample rate of ${sampleRate} as FLAC`);
    return new FlacEncoder(await libflac(), totalSamples, sampleRate);
  }

  /** Encoded bytes not yet taken. */
  get pendingBytes(): number {
    return this.pending;
  }

  /** The next samples, any number of them. */
  push(pcm: Int16Array): void {
    this.live();
    if (this.pushed + pcm.length > this.totalSamples) throw new Error(`FLAC encoder given more than the ${this.totalSamples} samples it was created for`);
    for (let at = 0; at < pcm.length; at += this.scratch.length) {
      const part = this.scratch.subarray(0, Math.min(this.scratch.length, pcm.length - at));
      part.set(pcm.subarray(at, at + part.length)); // libFLAC takes 32-bit samples
      if (!this.flac.FLAC__stream_encoder_process_interleaved(this.enc, part, part.length)) this.fail("encode");
    }
    this.pushed += pcm.length;
  }

  /** The bytes encoded since the last call. */
  take(): Uint8Array<ArrayBuffer> {
    const out = concat(this.parts, this.pending);
    this.parts = [];
    this.pending = 0;
    return out;
  }

  /**
   * Ends the stream: `rest` is what take() has not handed out yet, `header` the final 42 bytes to write over the
   * stream's first ones (STREAMINFO with the frame sizes and the MD5, known only now). The encoder is closed after it.
   */
  finish(): { rest: Uint8Array<ArrayBuffer>; header: Uint8Array<ArrayBuffer> } {
    this.live();
    if (this.pushed !== this.totalSamples) throw new Error(`FLAC encoder given ${this.pushed} of the ${this.totalSamples} samples it was created for`);
    if (!this.flac.FLAC__stream_encoder_finish(this.enc)) this.fail("finish the stream");
    this.close();
    if (this.info === null || this.headLength < HEADER_BYTES) throw new FlacError("libFLAC finished a stream without its STREAMINFO");
    return { rest: this.take(), header: finalHeader(this.head, this.info, this.pushed) };
  }

  /** Frees libFLAC's encoder; nothing more can be encoded. Safe to call more than once. */
  close(): void {
    if (this.enc === 0) return;
    this.flac.FLAC__stream_encoder_delete(this.enc);
    this.enc = 0;
  }

  private live(): void {
    if (this.enc === 0) throw new Error("FLAC encoder used after it was finished or closed");
  }

  private fail(what: string): never {
    const state = this.flac.FLAC__stream_encoder_get_state(this.enc);
    this.close();
    throw new FlacError(`libFLAC could not ${what}: ${ENCODER_STATES[state] ?? `state ${state}`}`);
  }

  // libFLAC's write callback: the bytes are a copy of its own.
  private written(bytes: Uint8Array): void {
    if (this.headLength < HEADER_BYTES) {
      const n = Math.min(HEADER_BYTES - this.headLength, bytes.length);
      this.head.set(bytes.subarray(0, n), this.headLength);
      this.headLength += n;
    }
    this.parts.push(bytes);
    this.pending += bytes.length;
  }
}

// The stream's first 42 bytes as they belong in the file. libFLAC writes STREAMINFO before any sample, and with no way
// back to it (libflacjs gives it no seek callback) reports the final one at the end: its frame sizes, sample count and
// MD5 go in here.
function finalHeader(head: Uint8Array, info: StreamMetadata, total: number): Uint8Array<ArrayBuffer> {
  const b = head.slice(0, HEADER_BYTES);
  if (streamInfoProblem(b) !== null || !/^[0-9a-f]{32}$/u.test(info.md5sum)) throw new FlacError("libFLAC did not write the STREAMINFO expected of it");
  const frames = info.max_framesize > 0; // with no frame, libFLAC reports a minimum above the maximum
  put24(b, 12, frames ? info.min_framesize : 0);
  put24(b, 15, frames ? info.max_framesize : 0);
  b[21] = (b[21]! & 0xf0) | Math.floor(total / 2 ** 32);
  new DataView(b.buffer).setUint32(22, total % 2 ** 32);
  b.set(Buffer.from(info.md5sum, "hex"), 26);
  return b;
}

/** A FLAC file of 16-bit mono samples. */
export async function encodeFlac(pcm: Int16Array, sampleRate = 16_000): Promise<Uint8Array<ArrayBuffer>> {
  const encoder = await FlacEncoder.create(pcm.length, sampleRate);
  try {
    encoder.push(pcm);
    const { rest, header } = encoder.finish();
    rest.set(header);
    return rest;
  } finally {
    encoder.close();
  }
}

// ---- decoder --------------------------------------------------------------------------------------------------------

export interface FlacInfo { sampleRate: number; channels: number; bitsPerSample: number; totalSamples: number }
export interface DecodedFlac { sampleRate: number; channels: number; bitsPerSample: number; samples: Int16Array }

/**
 * Where a decoder reads its stream from: up to `max` next bytes, or null (or nothing) at its end. It is called from
 * inside libFLAC, so it must be synchronous; the bytes are copied before it is called again.
 */
export type FlacSource = (max: number) => Uint8Array | null;

const END_OF_INPUT: CompletedReadResult = { buffer: undefined, readDataLength: 0 };
const ABORT: CompletedReadResult = { buffer: undefined, readDataLength: 0, error: true };
const MARKER = [0x66, 0x4c, 0x61, 0x43]; // "fLaC"

// Why the first 42 bytes of a stream do not start with STREAMINFO, or null.
function streamInfoProblem(b: Uint8Array): string | null {
  if (MARKER.some((m, i) => b[i] !== m)) return "no fLaC marker";
  return (b[4]! & 0x7f) === 0 && ((b[5]! << 16) | (b[6]! << 8) | b[7]!) >= 34 ? null : "the first metadata block is not STREAMINFO";
}

// Stereo frames come as one array per channel; the recorder's samples are interleaved.
function interleave(left: Int16Array, right: Int16Array): Int16Array {
  const out = new Int16Array(2 * left.length);
  for (let i = 0; i < left.length; i++) {
    out[2 * i] = left[i]!;
    out[2 * i + 1] = right[i]!;
  }
  return out;
}

// A channel's little-endian 16-bit samples (the host is little-endian: arm64, x64), in place when aligned.
const samplesOf = (c: Uint8Array): Int16Array =>
  c.byteOffset % 2 === 0 ? new Int16Array(c.buffer, c.byteOffset, c.byteLength >> 1) : new Int16Array(c.slice().buffer);

/**
 * A FLAC stream decoded frame by frame: `next()` gives each frame's samples (interleaved when stereo) until it
 * returns null, after the sample count and MD5 were checked against STREAMINFO.
 */
export class FlacDecoder implements FlacInfo {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly totalSamples: number; // per channel; 0 when STREAMINFO does not say
  private dec: number;
  private failure: Error | null = null; // the first one: libFLAC is stopped after it, and it is what next() throws
  private readonly head = new Uint8Array(HEADER_BYTES);
  private headLength = 0;
  private frames: Int16Array[] = []; // decoded by libFLAC, not yet handed out
  private decoded = 0; // samples per channel
  private ended = false; // libFLAC is at the end of the stream

  private constructor(private readonly flac: Libflac, private readonly source: FlacSource) {
    const dec = flac.create_libflac_decoder(true); // with the MD5 check at the end
    if (!dec) throw new FlacError("libFLAC could not create a decoder");
    this.dec = dec;
    let info: FlacInfo;
    try {
      const status = flac.init_decoder_stream(dec, (max) => this.read(max), (data, frame) => this.write(data, frame), (code) => this.error(code));
      if (status !== 0) throw new FlacError(`libFLAC could not start a decoder: init status ${status}`);
      flac.FLAC__stream_decoder_process_until_end_of_metadata(dec);
      info = this.streamInfo(flac.FLAC__stream_decoder_get_state(dec));
    } catch (error) {
      this.close();
      throw error;
    }
    this.sampleRate = info.sampleRate;
    this.channels = info.channels;
    this.bitsPerSample = info.bitsPerSample;
    this.totalSamples = info.totalSamples;
  }

  /** A decoder of the stream `source` reads, its metadata read and checked. */
  static async open(source: FlacSource): Promise<FlacDecoder> {
    return new FlacDecoder(await libflac(), source);
  }

  /** The next frame's samples (an array of its own), or null at the end of the stream, which closes the decoder. */
  next(): Int16Array | null {
    for (;;) {
      const frame = this.frames.shift();
      if (frame !== undefined) return frame;
      if (this.dec === 0) {
        if (this.failure !== null) throw this.failure;
        return null;
      }
      if (this.ended) return this.end();
      const ok = this.flac.FLAC__stream_decoder_process_single(this.dec);
      const state = this.flac.FLAC__stream_decoder_get_state(this.dec);
      // Stopped in the middle of a frame: by the end of the input, or by what it cannot read (libFLAC 1.3.4 refuses a
      // residual partition escaped with zero bits, which later versions read).
      if (this.failure === null && !ok && state === END_OF_STREAM) this.failure = truncated(`it ends inside a frame, after ${this.decoded} samples`);
      if (this.failure === null && !ok && state === READ_FRAME) this.failure = new FlacError(`corrupt or unsupported FLAC stream: libFLAC cannot decode the frame after ${this.decoded} samples`);
      if (this.failure === null && (!ok || state > END_OF_STREAM)) this.failure = new FlacError(`libFLAC stopped decoding after ${this.decoded} samples: ${DECODER_STATES[state] ?? `state ${state}`}`);
      if (this.failure !== null) {
        this.close();
        throw this.failure;
      }
      if (state === END_OF_STREAM) this.ended = true;
    }
  }

  /** Frees libFLAC's decoder; next() decodes nothing more. Safe to call more than once. */
  close(): void {
    if (this.dec === 0) return;
    this.flac.FLAC__stream_decoder_delete(this.dec);
    this.dec = 0;
  }

  // The count and the MD5 STREAMINFO declares against what was decoded.
  private end(): null {
    const intact = this.flac.FLAC__stream_decoder_finish(this.dec);
    this.close();
    if (this.totalSamples > 0 && this.decoded < this.totalSamples) this.failure = truncated(`it ends after ${this.decoded} of ${this.totalSamples} samples`);
    else if (!intact) this.failure = corrupt("the decoded samples do not match the MD5 in STREAMINFO");
    if (this.failure !== null) throw this.failure;
    return null;
  }

  // STREAMINFO, from the stream's first 42 bytes, once libFLAC has read the metadata.
  private streamInfo(state: number): FlacInfo {
    if (this.failure !== null) throw this.failure;
    if (this.headLength < MARKER.length) throw new FlacError("not a FLAC stream: no fLaC marker at its start");
    if (state === END_OF_STREAM || this.headLength < HEADER_BYTES) throw truncated("it ends inside its metadata");
    if (state > END_OF_STREAM) throw new FlacError(`libFLAC stopped reading the metadata: ${DECODER_STATES[state] ?? `state ${state}`}`);
    const b = this.head, problem = streamInfoProblem(b);
    if (problem !== null) throw corrupt(problem);
    const sampleRate = (b[18]! << 12) | (b[19]! << 4) | (b[20]! >>> 4);
    const channels = ((b[20]! >>> 1) & 7) + 1;
    const bitsPerSample = (((b[20]! & 1) << 4) | (b[21]! >>> 4)) + 1;
    const totalSamples = (b[21]! & 0xf) * 2 ** 32 + new DataView(b.buffer).getUint32(22);
    if (bitsPerSample !== 16) throw new FlacError(`unsupported FLAC stream: ${bitsPerSample}-bit samples, only 16-bit is supported`);
    if (channels > 2) throw new FlacError(`unsupported FLAC stream: ${channels} channels, only mono and stereo are supported`);
    return { sampleRate, channels, bitsPerSample, totalSamples };
  }

  private fail(error: unknown): void {
    this.failure ??= error instanceof Error ? error : new Error(String(error));
  }

  // libFLAC's read callback. The first bytes must be the marker: anything else is not scanned for frames.
  private read(max: number): ReadResult | CompletedReadResult {
    if (this.failure !== null) return ABORT;
    let bytes: Uint8Array | null;
    try {
      bytes = this.source(max);
    } catch (error) {
      this.fail(error);
      return ABORT;
    }
    if (bytes === null || bytes.length === 0) return END_OF_INPUT;
    if (bytes.length > max) {
      this.fail(new Error(`a FLAC source gave ${bytes.length} bytes where at most ${max} were asked for`));
      return ABORT;
    }
    if (this.headLength < HEADER_BYTES) {
      const n = Math.min(HEADER_BYTES - this.headLength, bytes.length);
      this.head.set(bytes.subarray(0, n), this.headLength);
      this.headLength += n;
      if (MARKER.some((m, i) => i < this.headLength && this.head[i] !== m)) {
        this.fail(new FlacError("not a FLAC stream: no fLaC marker at its start"));
        return ABORT;
      }
    }
    return { buffer: bytes as Uint8Array<ArrayBuffer>, readDataLength: bytes.length };
  }

  // libFLAC's write callback: one frame, a byte array of 16-bit samples per channel. False stops libFLAC.
  private write(data: Uint8Array[], frame: BlockMetadata): boolean {
    if (this.failure !== null) return false;
    try {
      const n = frame.blocksize;
      if (frame.bitsPerSample !== 16 || frame.channels !== this.channels || data.length !== this.channels || data.some((c) => c.byteLength !== 2 * n)) {
        this.fail(corrupt(`a frame of ${frame.channels} channel(s) of ${frame.bitsPerSample}-bit samples after ${this.decoded} samples, in a stream of ${this.channels} of 16-bit`));
        return false;
      }
      if (this.totalSamples > 0 && this.decoded + n > this.totalSamples) {
        this.fail(corrupt(`more samples than the ${this.totalSamples} STREAMINFO declares`));
        return false;
      }
      this.frames.push(this.channels === 1 ? samplesOf(data[0]!) : interleave(samplesOf(data[0]!), samplesOf(data[1]!)));
      this.decoded += n;
      return true;
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  // libFLAC's error callback: a frame that is not intact. libFLAC would go on without it; the next write stops it.
  private error(code: number): void {
    this.fail(corrupt(`${DECODER_ERRORS[code] ?? `decoder error ${code}`} after ${this.decoded} samples`));
  }
}

/** The bytes of `bytes`, for a decoder. */
function bytesSource(bytes: Uint8Array): FlacSource {
  let at = 0;
  return (max) => {
    const out = bytes.subarray(at, Math.min(bytes.length, at + max));
    at += out.length;
    return out;
  };
}

/** All the samples of a FLAC stream (interleaved when stereo). Throws a FlacError for anything but a whole, intact one. */
export async function decodeFlac(bytes: Uint8Array): Promise<DecodedFlac> {
  const d = await FlacDecoder.open(bytesSource(bytes));
  try {
    const frames: Int16Array[] = [];
    let length = 0;
    for (let frame = d.next(); frame !== null; frame = d.next()) {
      frames.push(frame);
      length += frame.length;
    }
    const samples = new Int16Array(length);
    let at = 0;
    for (const f of frames) {
      samples.set(f, at);
      at += f.length;
    }
    return { sampleRate: d.sampleRate, channels: d.channels, bitsPerSample: d.bitsPerSample, samples };
  } finally {
    d.close();
  }
}
