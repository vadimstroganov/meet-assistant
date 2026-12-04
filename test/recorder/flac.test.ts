// The FLAC codec (libFLAC through libflacjs): exact round trips for every kind of signal, length and 16-bit value, a
// STREAMINFO other decoders can trust, the files afconvert, ffmpeg and libFLAC write read back exactly, damage or
// truncation always an error, never different samples, and a Bun.build bundle that carries it all.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wavSamples } from "../../src/recorder/audio-codec";
import { FLAC_BLOCK_SIZE, FlacDecoder, FlacEncoder, FlacError, decodeFlac, encodeFlac, flacReady } from "../../src/recorder/flac";
import { FIXTURES } from "./fixtures/flac/make";

const FIXTURE_DIR = join(import.meta.dir, "fixtures", "flac");
const AFCONVERT = "/usr/bin/afconvert";

// ---- signals --------------------------------------------------------------------------------------------------------

function lcg(seed: number): () => number {
  let x = seed >>> 0;
  return () => (x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0);
}

const noise = (n: number, seed = 1): Int16Array => {
  const next = lcg(seed);
  return Int16Array.from({ length: n }, () => (next() >>> 16) - 32768);
};

function speech(n: number): Int16Array {
  const next = lcg(9);
  return Int16Array.from({ length: n }, (_, i) => {
    const t = i / 16_000, env = Math.max(0, Math.sin(2 * Math.PI * 0.7 * t)) ** 2;
    const f0 = 120 + 40 * Math.sin(2 * Math.PI * 0.3 * t);
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
    return Math.max(-32768, Math.min(32767, Math.round(env * 6000 * v + ((next() >>> 16) % 21) - 10)));
  });
}

// A click of full-scale noise at the start of each block, in near silence.
function clicks(n: number): Int16Array {
  const next = lcg(7);
  return Int16Array.from({ length: n }, (_, i) => (i % FLAC_BLOCK_SIZE < 64 ? (next() >>> 16) - 32768 : ((next() >>> 16) % 5) - 2));
}

const VECTORS: Record<string, () => Int16Array> = {
  "zeros": () => new Int16Array(3 * FLAC_BLOCK_SIZE + 5),
  "constant at -32768": () => new Int16Array(FLAC_BLOCK_SIZE + 17).fill(-32768),
  "white noise": () => noise(3 * 16_000),
  "sine": () => Int16Array.from({ length: 2 * 16_000 }, (_, i) => Math.round(12_000 * Math.sin(i / 11))),
  "full-scale alternation": () => Int16Array.from({ length: 8000 }, (_, i) => (i % 2 ? 32767 : -32768)),
  "full-scale steps": () => Int16Array.from({ length: 8000 }, (_, i) => (Math.floor(i / 1000) % 2 ? -32768 : 32767)),
  "synthetic speech": () => speech(30 * 16_000),
  "clicks in silence": () => clicks(3 * FLAC_BLOCK_SIZE + 100),
  ...Object.fromEntries([0, 1, 2, 155, 4095, 4096, 4097, 8191, 12_345].map((n) => [`${n} samples`, () => speech(n)])),
};

const bytes = (pcm: Int16Array): Buffer => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
const same = (a: Int16Array, b: Int16Array): boolean => a.length === b.length && bytes(a).equals(bytes(b));

// Where a stream's frames start: after its last metadata block.
function framesStart(flac: Uint8Array): number {
  let at = 4;
  for (let last = false; !last;) {
    last = (flac[at]! & 0x80) !== 0;
    at += 4 + ((flac[at + 1]! << 16) | (flac[at + 2]! << 8) | flac[at + 3]!);
  }
  return at;
}

// A decoder's source over bytes in memory.
const inMemory = (flac: Uint8Array) => {
  let at = 0;
  return (max: number) => flac.subarray(at, (at = Math.min(flac.length, at + max)));
};

// ---- encoder --------------------------------------------------------------------------------------------------------

test("every vector and length decodes back to exactly its samples", async () => {
  for (const [name, make] of Object.entries(VECTORS)) {
    const pcm = make();
    const back = await decodeFlac(await encodeFlac(pcm));
    expect([name, back.sampleRate, back.channels, back.bitsPerSample, same(back.samples, pcm)]).toEqual([name, 16_000, 1, 16, true]);
  }
});

// libflacjs narrows libFLAC's 32-bit samples to 16 bits by collapsing runs of 0x00 and 0xff bytes: every value, and
// those bytes next to each other in every arrangement, must come through it unchanged.
test("every 16-bit value decodes exactly, whatever its neighbours", async () => {
  const next = lcg(5);
  const ascending = Int16Array.from({ length: 65_536 }, (_, i) => i - 32768);
  const shuffled = ascending.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  const edges = [0, -1, 255, -256, 256, -255, 0x7f00, -0x7f01, 0x00ff, -0x0100, 0x0100, -0x0101, 32767, -32768, 0x7fff - 0xff, -32768 + 0xff];
  const edgy = Int16Array.from({ length: 50_000 }, () => edges[next() % edges.length]!);
  for (const [name, pcm] of [["ascending", ascending], ["shuffled", shuffled], ["bytes of 0x00 and 0xff", edgy]] as const) {
    expect([name, same((await decodeFlac(await encodeFlac(pcm))).samples, pcm)]).toEqual([name, true]);
  }
});

test("STREAMINFO first: the samples' MD5 and count, 16 kHz mono 16-bit, 4096-sample blocks, frame sizes that fit", async () => {
  for (const [name, make] of Object.entries(VECTORS)) {
    const pcm = make();
    const flac = Buffer.from(await encodeFlac(pcm));
    expect(flac.subarray(0, 4).toString("latin1")).toBe("fLaC");
    expect([flac[4]! & 0x7f, flac.readUIntBE(5, 3)]).toEqual([0, 34]); // the first metadata block is STREAMINFO
    expect([flac.readUInt16BE(8), flac.readUInt16BE(10)]).toEqual([FLAC_BLOCK_SIZE, FLAC_BLOCK_SIZE]);
    const md5 = createHash("md5").update(bytes(pcm)).digest();
    expect([name, flac.subarray(26, 42).equals(md5), (flac[21]! & 0xf) * 2 ** 32 + flac.readUInt32BE(22)]).toEqual([name, true, pcm.length]);
    const d = await FlacDecoder.open(inMemory(flac));
    d.close();
    expect([name, d.sampleRate, d.channels, d.bitsPerSample, d.totalSamples]).toEqual([name, 16_000, 1, 16, pcm.length]);
    // the frame sizes it declares are those of the smallest and the largest frame: 0 when there is none
    const minFrame = flac.readUIntBE(12, 3), maxFrame = flac.readUIntBE(15, 3), frames = flac.length - framesStart(flac);
    if (pcm.length === 0) expect([minFrame, maxFrame, frames]).toEqual([0, 0, 0]);
    else expect([name, minFrame > 0, minFrame <= maxFrame, maxFrame <= frames]).toEqual([name, true, true, true]);
  }
});

test("compresses what it should: speech to under half, silence to almost nothing, noise to barely more than the PCM", async () => {
  const ratio = async (pcm: Int16Array) => (await encodeFlac(pcm)).length / pcm.byteLength;
  expect(await ratio(speech(30 * 16_000))).toBeLessThan(0.5);
  expect(await ratio(new Int16Array(60 * 16_000))).toBeLessThan(0.002);
  expect(await ratio(noise(30 * 16_000))).toBeLessThan(1.002); // a verbatim frame costs its header only
  expect(await ratio(clicks(30 * 16_000))).toBeLessThan(0.3);
});

test("any sample rate: from the frame header's table, or from STREAMINFO when the table has no code for it", async () => {
  const pcm = speech(5000);
  for (const rate of [8000, 16_000, 44_100, 48_000, 11_025, 12_345]) {
    const back = await decodeFlac(await encodeFlac(pcm, rate));
    expect([rate, back.sampleRate, same(back.samples, pcm)]).toEqual([rate, rate, true]);
  }
});

test("the streaming encoder takes samples in pieces of any size, and its stream decodes like encodeFlac's", async () => {
  const pcm = speech(5 * FLAC_BLOCK_SIZE + 321);
  const oneShot = await encodeFlac(pcm);
  const encoder = await FlacEncoder.create(pcm.length);
  try {
    const parts: Uint8Array[] = [];
    for (let at = 0, n = 1; at < pcm.length; at += n, n = 3 * n + 7) {
      encoder.push(pcm.subarray(at, Math.min(pcm.length, at + n)));
      parts.push(encoder.take());
    }
    const { rest, header } = encoder.finish();
    const flac = Buffer.concat([...parts, rest]);
    expect(flac.subarray(26, 42).equals(Buffer.alloc(16))).toBe(true); // STREAMINFO as first written: no MD5 yet
    flac.set(header); // what finish() hands over goes over it
    expect(Buffer.from(header).equals(Buffer.from(oneShot.subarray(0, 42)))).toBe(true);
    expect(same((await decodeFlac(flac)).samples, pcm)).toBe(true);
    expect(() => encoder.push(new Int16Array(1))).toThrow("used after it was finished or closed");
  } finally {
    encoder.close();
  }
  const short = await FlacEncoder.create(10);
  try {
    expect(() => short.push(new Int16Array(11))).toThrow("more than the 10 samples");
    short.push(new Int16Array(4));
    expect(() => short.finish()).toThrow("given 4 of the 10 samples");
  } finally {
    short.close();
  }
  await expect(FlacEncoder.create(2 ** 36)).rejects.toThrow("cannot encode");
});

test.skipIf(!existsSync(AFCONVERT))("afconvert decodes what the encoder writes to exactly the same samples", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flac-afconvert-"));
  try {
    for (const name of ["synthetic speech", "clicks in silence", "white noise", "zeros", "full-scale alternation", "1 samples", "155 samples", "4095 samples", "4097 samples"]) {
      const pcm = VECTORS[name]!();
      writeFileSync(join(dir, "a.flac"), await encodeFlac(pcm));
      const r = Bun.spawnSync([AFCONVERT, "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", join(dir, "a.flac"), join(dir, "a.wav")]);
      expect([name, r.exitCode, r.stderr.toString()]).toEqual([name, 0, ""]);
      expect([name, same(wavSamples(readFileSync(join(dir, "a.wav"))), pcm)]).toEqual([name, true]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ten minutes of 16 kHz noise, the worst case for both directions, encode and decode in seconds", async () => {
  const pcm = noise(10 * 60 * 16_000, 3);
  await flacReady(); // loading libFLAC, once per process, is not part of the work
  let t = performance.now();
  const flac = await encodeFlac(pcm);
  const encodeMs = performance.now() - t;
  t = performance.now();
  const back = await decodeFlac(flac);
  const decodeMs = performance.now() - t;
  console.log(`flac: 10 min of noise encoded in ${encodeMs.toFixed(0)} ms, decoded in ${decodeMs.toFixed(0)} ms`);
  expect(same(back.samples, pcm)).toBe(true);
  expect(encodeMs).toBeLessThan(5000);
  expect(decodeMs).toBeLessThan(2000);
}, 60_000);

test("a Bun.build bundle carries libFLAC: built into a directory of its own, it encodes and decodes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flac-bundle-"));
  try {
    writeFileSync(join(dir, "entry.ts"), [
      `import { decodeFlac, encodeFlac } from ${JSON.stringify(join(import.meta.dir, "..", "..", "src", "recorder", "flac.ts"))};`,
      "const pcm = Int16Array.from({ length: 20_000 }, (_, i) => Math.round(8000 * Math.sin(i / 9)) + (i % 7));",
      "const flac = await encodeFlac(pcm);",
      "const back = await decodeFlac(flac);",
      "console.log(JSON.stringify({ bytes: flac.length, samples: back.samples.length, same: back.samples.every((v, i) => v === pcm[i]) }));",
    ].join("\n"));
    const built = await Bun.build({ entrypoints: [join(dir, "entry.ts")], target: "bun", outdir: join(dir, "out") });
    expect([built.success, built.logs.map(String), built.outputs.length]).toEqual([true, [], 1]);
    // From outside the repository, with no node_modules to find and no installing on the fly: only the bundle.
    const run = Bun.spawnSync([process.execPath, "--no-install", built.outputs[0]!.path], { cwd: dir });
    expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
    const out = JSON.parse(run.stdout.toString()) as { bytes: number; samples: number; same: boolean };
    expect([out.samples, out.same, out.bytes > 42 && out.bytes < 40_000]).toEqual([20_000, true, true]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// ---- decoder: other encoders --------------------------------------------------------------------------------------

test("files afconvert and ffmpeg wrote decode to exactly the samples they were made from, mono and stereo", async () => {
  for (const f of FIXTURES) {
    const d = await decodeFlac(readFileSync(join(FIXTURE_DIR, f.file)));
    expect([f.file, d.sampleRate, d.channels, d.bitsPerSample, same(d.samples, f.samples())]).toEqual([f.file, f.rate, f.channels, 16, true]);
  }
});

test("files libFLAC wrote, with SEEKTABLE, VORBIS_COMMENT and PADDING blocks in front, decode exactly", async () => {
  const sha = (pcm: Int16Array) => createHash("sha256").update(bytes(pcm)).digest("hex");
  const cases: [string, number, (pcm: Int16Array) => boolean][] = [
    ["libflac-short-155.flac", 155, (pcm) => sha(pcm) === "cdbdd32ee42b216b3a72e7cf80fc5dcc9b7b2b530780616878e1bf0666c9709a"],
    ["libflac-short-4609.flac", 4609, (pcm) => sha(pcm) === "af9b6724f2a59d4cf97d32000a151f9386b5a433b472fd871c9a382f049ff121"],
    ["libflac-extremes-5s.flac", 80_000, (pcm) => same(pcm, Int16Array.from({ length: 80_000 }, (_, i) => (i % 2 ? 32767 : -32768)))],
    ["libflac-zeros-60s.flac", 960_000, (pcm) => pcm.every((v) => v === 0)],
  ];
  for (const [file, n, expected] of cases) {
    const d = await decodeFlac(readFileSync(join(FIXTURE_DIR, file)));
    expect([file, d.sampleRate, d.channels, d.samples.length, expected(d.samples)]).toEqual([file, 16_000, 1, n, true]);
  }
});

// ---- decoder: a stream built field by field ---------------------------------------------------------------------------
// For what no encoder at hand writes: variable block sizes numbered by sample (in 1-3 byte codes), Rice2 parameters,
// escaped partitions (with raw bits, and with none: libFLAC 1.3.4 refuses those), wasted bits on a verbatim subframe, an
// LPC subframe, the block size codes 1, 2, 6, 7 and 8, sample rates in kHz, Hz and tens of Hz, and metadata blocks of
// unknown types to skip.

class Bits {
  readonly out: number[] = [];
  private acc = 0;
  private n = 0;

  put(value: number, bits: number): this {
    for (let i = bits - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | (Math.floor(value / 2 ** i) & 1);
      if (++this.n === 8) {
        this.out.push(this.acc);
        this.acc = 0;
        this.n = 0;
      }
    }
    return this;
  }

  signed(value: number, bits: number): this {
    return this.put(value < 0 ? value + 2 ** bits : value, bits);
  }

  rice(value: number, k: number): this {
    const u = value >= 0 ? 2 * value : -2 * value - 1;
    for (let q = Math.floor(u / 2 ** k); q > 0; q--) this.put(0, 1);
    return this.put(1, 1).put(u % 2 ** k, k);
  }

  align(): this {
    while (this.n !== 0) this.put(0, 1);
    return this;
  }
}

// Bit by bit, unlike the codec's tables.
function crc(data: number[], poly: number, width: number): number {
  let c = 0;
  const top = 2 ** (width - 1), mask = 2 ** width - 1;
  for (const byte of data) {
    c ^= byte << (width - 8);
    for (let i = 0; i < 8; i++) c = c & top ? ((c << 1) ^ poly) & mask : (c << 1) & mask;
  }
  return c;
}

function codedNumber(b: Bits, v: number): void {
  if (v < 0x80) return void b.put(v, 8);
  const extra = v < 0x800 ? 1 : v < 0x10000 ? 2 : 3;
  b.put((0xff00 >> (extra + 1)) & 0xff | Math.floor(v / 2 ** (6 * extra)), 8);
  for (let i = extra - 1; i >= 0; i--) b.put(0x80 | (Math.floor(v / 2 ** (6 * i)) & 0x3f), 8);
}

type Partition = { k: number } | { raw: number };
interface HandFrame {
  samples: number[];
  sizeCode: number;
  sizeBits?: number; // 8 or 16: n - 1 after the coded number
  rateCode: number;
  rate?: [number, number]; // value and bits after the block size
  subframe: (b: Bits, s: number[]) => void;
}

function residual(b: Bits, r: number[], order: number, method: 0 | 1, parts: Partition[]): void {
  const porder = Math.log2(parts.length), size = (r.length + order) / parts.length;
  b.put(method, 2).put(porder, 4);
  parts.forEach((p, j) => {
    const from = j === 0 ? 0 : j * size - order, to = (j + 1) * size - order;
    if ("raw" in p) {
      b.put(method === 0 ? 15 : 31, method === 0 ? 4 : 5).put(p.raw, 5);
      for (let i = from; i < to; i++) b.signed(r[i]!, p.raw);
    } else {
      b.put(p.k, method === 0 ? 4 : 5);
      for (let i = from; i < to; i++) b.rice(r[i]!, p.k);
    }
  });
}

function fixed(order: number, method: 0 | 1, parts: Partition[]) {
  return (b: Bits, s: number[]) => {
    b.put(0, 1).put(8 + order, 6).put(0, 1);
    for (let i = 0; i < order; i++) b.signed(s[i]!, 16);
    const coefs = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]][order]!;
    const r = s.slice(order).map((v, i) => v - coefs.reduce((sum, c, j) => sum + c * s[i + order - 1 - j]!, 0));
    residual(b, r, order, method, parts);
  };
}

function lpc(coefs: number[], precision: number, shift: number, parts: Partition[]) {
  return (b: Bits, s: number[]) => {
    const order = coefs.length;
    b.put(0, 1).put(31 + order, 6).put(0, 1);
    for (let i = 0; i < order; i++) b.signed(s[i]!, 16);
    b.put(precision - 1, 4).signed(shift, 5);
    for (const c of coefs) b.signed(c, precision);
    const r = s.slice(order).map((v, i) => v - Math.floor(coefs.reduce((sum, c, j) => sum + c * s[i + order - 1 - j]!, 0) / 2 ** shift));
    residual(b, r, order, 0, parts);
  };
}

function handMade(frames: HandFrame[], o: { total?: number; md5?: boolean } = {}): Uint8Array {
  const all = frames.flatMap((f) => f.samples);
  const md5 = o.md5 === false ? Buffer.alloc(16) : createHash("md5").update(bytes(Int16Array.from(all))).digest();
  const b = new Bits();
  b.put(0x664c6143, 32);
  b.put(0, 1).put(0, 7).put(34, 24); // STREAMINFO
  b.put(100, 16).put(1300, 16).put(0, 24).put(0, 24).put(12_000, 20).put(0, 3).put(15, 5).put(o.total ?? all.length, 36);
  for (const x of md5) b.put(x, 8);
  b.put(0, 1).put(2, 7).put(6, 24).put(0x54455354, 32).put(0xbeef, 16); // APPLICATION "TEST"
  b.put(1, 1).put(99, 7).put(3, 24).put(0xffffff, 24); // a reserved type, the last block
  let number = 0;
  for (const f of frames) {
    const start = b.out.length;
    b.put(0b11111111111110, 14).put(0, 1).put(1, 1).put(f.sizeCode, 4).put(f.rateCode, 4).put(0, 4).put(0b100, 3).put(0, 1);
    codedNumber(b, number);
    if (f.sizeBits) b.put(f.samples.length - 1, f.sizeBits);
    if (f.rate) b.put(...f.rate);
    b.put(crc(b.out.slice(start), 0x07, 8), 8);
    f.subframe(b, f.samples);
    b.align();
    b.put(crc(b.out.slice(start), 0x8005, 16), 16);
    number += f.samples.length;
  }
  return Uint8Array.from(b.out);
}

const wave = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => Math.round(f(i)));
const HAND_FRAMES: HandFrame[] = [
  // 192 samples (code 1), 12 kHz in kHz; order 2 with Rice2: a parameter of 17, then a partition of raw 12-bit values
  { samples: wave(192, (i) => 1000 * Math.sin(i / 9)), sizeCode: 1, rateCode: 12, rate: [12, 8], subframe: fixed(2, 1, [{ k: 17 }, { raw: 12 }]) },
  // 576 samples (code 2), numbered 192 in two bytes, 12 kHz in tens of Hz; verbatim with two wasted bits
  {
    samples: wave(576, (i) => (((i * 37) % 2001) - 1000) * 4), sizeCode: 2, rateCode: 14, rate: [1200, 16],
    subframe: (b, s) => { b.put(0, 1).put(1, 6).put(1, 1).put(0b01, 2); for (const v of s) b.signed(v / 4, 14); },
  },
  // 100 samples (8 bits of n - 1), 12 kHz in Hz; LPC of order 3, four partitions, one of them escaped
  {
    samples: wave(100, (i) => 2000 * Math.sin(i / 5) + 500 * Math.sin(i / 3)), sizeCode: 6, sizeBits: 8, rateCode: 13, rate: [12_000, 16],
    subframe: lpc([1843, -1024, 102], 12, 10, [{ k: 9 }, { raw: 16 }, { k: 10 }, { k: 11 }]),
  },
  // 1300 samples (16 bits of n - 1); a ramp: order 2 leaves nothing, in escaped partitions of one and two raw bits
  { samples: wave(1300, (i) => -1950 + 3 * i), sizeCode: 7, sizeBits: 16, rateCode: 0, subframe: fixed(2, 0, [{ raw: 1 }, { raw: 2 }, { k: 0 }, { raw: 1 }]) },
  // 256 samples (code 8), numbered 2168 in three bytes; constant
  { samples: wave(256, () => -32768), sizeCode: 8, rateCode: 0, subframe: (b, s) => b.put(0, 8).signed(s[0]!, 16) },
];

test("a stream built field by field, with everything the encoders at hand never write, decodes exactly", async () => {
  const expected = Int16Array.from(HAND_FRAMES.flatMap((f) => f.samples));
  const d = await decodeFlac(handMade(HAND_FRAMES));
  expect([d.sampleRate, d.channels, d.samples.length, same(d.samples, expected)]).toEqual([12_000, 1, 2424, true]);
  // a STREAMINFO that knows neither the count nor the MD5: read to the end of the file
  const unknown = await decodeFlac(handMade(HAND_FRAMES, { total: 0, md5: false }));
  expect(same(unknown.samples, expected)).toBe(true);
  // Partitions escaped with zero raw bits (all zeros) are valid FLAC that libFLAC 1.3.4 does not decode. No encoder
  // whose files the recorder reads writes them; they are an error, never wrong samples.
  const zeroBits = HAND_FRAMES.map((f, i) => (i === 3 ? { ...f, subframe: fixed(2, 0, [{ raw: 0 }, { raw: 0 }, { raw: 0 }, { raw: 0 }]) } : f));
  expect(await flacError(() => decodeFlac(handMade(zeroBits)))).toBe("corrupt or unsupported FLAC stream: libFLAC cannot decode the frame after 868 samples");
});

// ---- decoder: damage ------------------------------------------------------------------------------------------------

function streamInfo(o: { channels?: number; bps?: number; total?: number }): Uint8Array {
  const b = new Bits().put(0x664c6143, 32).put(1, 1).put(0, 7).put(34, 24);
  b.put(4096, 16).put(4096, 16).put(0, 24).put(0, 24).put(16_000, 20).put((o.channels ?? 1) - 1, 3).put((o.bps ?? 16) - 1, 5).put(o.total ?? 0, 36);
  for (let i = 0; i < 16; i++) b.put(0, 8);
  return Uint8Array.from(b.out);
}

const flacError = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof FlacError) return error.message;
    throw error;
  }
  throw new Error("no error");
};

// What afconvert wrote for a stream under 4608 samples: a STREAMINFO behind four zero bytes where "fLaC" belongs.
const AFCONVERT_STUB = Buffer.from("00000000800000221200120000000000000003e800f00000000000000000000000000000000000000000", "hex");

test("what is not FLAC, or not what the recorder reads, is refused with a clear error", async () => {
  const notFlac = "not a FLAC stream: no fLaC marker at its start";
  expect(await flacError(() => decodeFlac(new Uint8Array(0)))).toBe(notFlac);
  expect(await flacError(() => decodeFlac(new TextEncoder().encode("fLa")))).toBe(notFlac);
  expect(await flacError(() => decodeFlac(new Uint8Array(42)))).toBe(notFlac);
  expect(await flacError(() => decodeFlac(AFCONVERT_STUB))).toBe(notFlac);
  expect(await flacError(() => decodeFlac(new TextEncoder().encode("RIFF....WAVEfmt ")))).toBe(notFlac);
  expect(await flacError(() => decodeFlac(streamInfo({ bps: 24 })))).toBe("unsupported FLAC stream: 24-bit samples, only 16-bit is supported");
  expect(await flacError(() => decodeFlac(streamInfo({ channels: 3 })))).toBe("unsupported FLAC stream: 3 channels, only mono and stereo are supported");
  // a PADDING block before STREAMINFO
  const padded = Uint8Array.from([...new Bits().put(0x664c6143, 32).put(0, 1).put(1, 7).put(4, 24).put(0, 32).out, ...streamInfo({}).subarray(4)]);
  expect(await flacError(() => decodeFlac(padded))).toBe("corrupt FLAC stream: the first metadata block is not STREAMINFO");
  // A count no file of this size can hold, beyond the 32 bits libflacjs reports: nothing is allocated for it, and the
  // stream is short of it.
  expect(await flacError(() => decodeFlac(streamInfo({ total: 2 ** 35 })))).toBe(`truncated FLAC stream: it ends after 0 of ${2 ** 35} samples`);
});

test("a stream cut short is an error wherever it is cut: in the metadata, between frames, inside a frame", async () => {
  const pcm = speech(3 * FLAC_BLOCK_SIZE);
  const flac = Buffer.from(await encodeFlac(pcm));
  expect(same((await decodeFlac(flac)).samples, pcm)).toBe(true);
  // each frame's header: 4096 samples at 16 kHz, mono 16-bit, then its number
  const [first, , third] = [0, 1, 2].map((i) => flac.indexOf(Buffer.from([0xff, 0xf8, 0xc5, 0x08, i])));
  expect([first, third > first!]).toEqual([framesStart(flac), true]);
  expect(await flacError(() => decodeFlac(flac.subarray(0, 20)))).toBe("truncated FLAC stream: it ends inside its metadata");
  expect(await flacError(() => decodeFlac(flac.subarray(0, first! - 5)))).toBe("truncated FLAC stream: it ends inside its metadata");
  expect(await flacError(() => decodeFlac(flac.subarray(0, first)))).toBe("truncated FLAC stream: it ends after 0 of 12288 samples");
  expect(await flacError(() => decodeFlac(flac.subarray(0, third)))).toBe("truncated FLAC stream: it ends after 8192 of 12288 samples");
  expect(await flacError(() => decodeFlac(flac.subarray(0, third! + 100)))).toBe("truncated FLAC stream: it ends inside a frame, after 8192 samples");
  expect(await flacError(() => decodeFlac(flac.subarray(0, flac.length - 1)))).toBe("truncated FLAC stream: it ends inside a frame, after 8192 samples");
});

test("a damaged frame header, frame body or STREAMINFO is caught by its CRC-8, its CRC-16 or the MD5", async () => {
  const damaged = (flac: Uint8Array, at: number, mask: number) => {
    const copy = flac.slice();
    copy[at]! ^= mask;
    return flacError(() => decodeFlac(copy));
  };
  const speechFlac = await encodeFlac(speech(2 * FLAC_BLOCK_SIZE));
  const first = framesStart(speechFlac);
  expect(await damaged(speechFlac, first + 3, 0x01)).toBe("corrupt FLAC stream: a damaged frame header after 0 samples"); // its reserved bit
  expect(await damaged(speechFlac, first + 1000, 0x10)).toMatch(/^(corrupt|truncated) FLAC stream: /u);
  expect(await damaged(speechFlac, 30, 0x01)).toBe("corrupt FLAC stream: the decoded samples do not match the MD5 in STREAMINFO");
  expect(await damaged(speechFlac, 25, 0x01)).toBe("truncated FLAC stream: it ends after 8192 of 8193 samples"); // the sample count
  // the last byte before the last frame's CRC-16
  const noiseFlac = await encodeFlac(noise(2 * FLAC_BLOCK_SIZE));
  expect(await damaged(noiseFlac, noiseFlac.length - 3, 0x01)).toBe("corrupt FLAC stream: CRC-16 mismatch in the frame after 4096 samples");
});

test("no damage to one byte anywhere is silent: every stream decodes to its own samples or throws a FlacError", async () => {
  const streams: [string, Uint8Array, Int16Array][] = [
    ["encoder", await encodeFlac(speech(2 * FLAC_BLOCK_SIZE + 100)), speech(2 * FLAC_BLOCK_SIZE + 100)],
    ["field by field", handMade(HAND_FRAMES), Int16Array.from(HAND_FRAMES.flatMap((f) => f.samples))],
    ["afconvert", readFileSync(join(FIXTURE_DIR, "afconvert-mono-16k.flac")), FIXTURES[0]!.samples()],
    ["ffmpeg mid/side", readFileSync(join(FIXTURE_DIR, "ffmpeg-stereo-mid-side.flac")), FIXTURES[5]!.samples()],
  ];
  let errors = 0, intact = 0;
  for (const [name, flac, pcm] of streams) {
    for (let at = 0; at < flac.length; at += at < 128 ? 1 : 7) {
      for (const mask of [0x01, 0x80]) {
        const copy = Uint8Array.from(flac);
        copy[at]! ^= mask;
        try {
          const back = await decodeFlac(copy);
          expect([name, at, mask, same(back.samples, pcm)]).toEqual([name, at, mask, true]); // a field no sample depends on
          intact++;
        } catch (error) {
          expect([name, at, mask, error instanceof FlacError ? "FlacError" : String(error)]).toEqual([name, at, mask, "FlacError"]);
          errors++;
        }
      }
    }
  }
  expect(errors).toBeGreaterThan(intact);
}, 60_000);
