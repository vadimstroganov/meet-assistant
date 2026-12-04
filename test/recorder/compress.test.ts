// A finished call's streams to lossless FLAC: checked before the PCM goes, safe against a reopen or files vanishing,
// one job at a time, and read back by the pipeline to the same transcript with every request from the STT cache.
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { decodeToPcm, wavSamples } from "../../src/recorder/audio-codec";
import { COMPRESSED_FILE, Compressor, WORK_DIR, compressCall, rawStreams, type FileCodec } from "../../src/recorder/compress";
import { Finisher } from "../../src/recorder/finish";
import { Ingest } from "../../src/recorder/ingest";
import { pipelineRunner } from "../../src/recorder/job";
import { processCall, sttCacheKey, type PipelineOptions, type PipelineResult } from "../../src/recorder/pipeline";
import { T0, fakeTranscribe, speechLike, writeStream, writeSyntheticCall } from "../../bench/synthetic";

const root = mkdtempSync(join(tmpdir(), "gmc2-compress-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// ---- a stand-in codec: not FLAC, and not the identity either --------------------------------------------------------

// The "FLAC" is the WAV's bytes XORed behind a magic: a reader that took it for PCM would get noise.
const MAGIC = Buffer.from("FAKEFLAC");
const scramble = (bytes: Uint8Array): Buffer => Buffer.from(Uint8Array.from(bytes, (b) => b ^ 0x5a));
const unfake = (bytes: Buffer): Buffer => {
  if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a fake FLAC");
  return scramble(bytes.subarray(MAGIC.length));
};
const fakeDecode = async (path: string): Promise<Int16Array> => wavSamples(unfake(readFileSync(path)));

interface FakeCodec extends FileCodec { encoded: string[]; active: number; maxActive: number }
function fakeCodec(hooks: { beforeEncode?: (wav: string, flac: string) => void | Promise<void>; afterDecode?: (flac: string, wav: string) => void | Promise<void>; corrupt?: boolean; fail?: boolean } = {}): FakeCodec {
  const codec: FakeCodec = {
    encoded: [], active: 0, maxActive: 0,
    async encode(wav, flac) {
      codec.active++;
      codec.maxActive = Math.max(codec.maxActive, codec.active);
      try {
        codec.encoded.push(flac);
        await Bun.sleep(2); // a subprocess takes a while: other work gets its turn
        await hooks.beforeEncode?.(wav, flac);
        if (hooks.fail) throw new Error("encoding failed: broken");
        writeFileSync(flac, Buffer.concat([MAGIC, scramble(readFileSync(wav))]));
      } finally {
        codec.active--;
      }
    },
    async decode(flac, wav) {
      const out = unfake(readFileSync(flac));
      if (hooks.corrupt) out[out.length - 1]! ^= 1;
      writeFileSync(wav, out);
      await hooks.afterDecode?.(flac, wav);
    },
  };
  return codec;
}

// ---- call directories ------------------------------------------------------------------------------------------------

/** The synthetic call (zero batches stored without bytes, so the silent source-4 has an empty .pcm), finished. */
function finishedCall(name: string, done: Record<string, unknown> = { status: "published" }): string {
  const dir = join(root, name);
  writeSyntheticCall(dir, { format: "zero" });
  if (Object.keys(done).length > 0) writeFileSync(join(dir, "done.json"), `${JSON.stringify(done)}\n`);
  return dir;
}

const listing = (dir: string): string[] => readdirSync(dir).sort();
const audioFiles = (dir: string): string[] => listing(dir).filter((f) => /\.(?:pcm|flac)$/u.test(f));
const bytesOf = (dir: string, keys: string[]): Map<string, Buffer> => new Map(keys.map((k) => [k, readFileSync(join(dir, `${k}.pcm`))]));
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("a finished call's streams become FLAC only after decoding back to the same bytes; an empty .pcm stays", async () => {
  const dir = finishedCall("basic");
  const before = bytesOf(dir, ["self-1", "source-2", "source-3"]);
  expect(statSync(join(dir, "source-4.pcm")).size).toBe(0);
  expect(rawStreams(dir)).toEqual(["self-1", "source-2", "source-3"]);
  const logs: string[] = [];
  const r = await compressCall(dir, { log: (l) => logs.push(l), codec: fakeCodec() });
  expect(r).toMatchObject({ skipped: null, stopped: null, kept: [] });
  expect(r.streams.map((s) => s.key)).toEqual(["self-1", "source-2", "source-3"]);
  expect(audioFiles(dir)).toEqual(["self-1.flac", "source-2.flac", "source-3.flac", "source-4.pcm"]);
  expect(existsSync(join(dir, WORK_DIR))).toBe(false);
  for (const [key, pcm] of before) {
    const back = await fakeDecode(join(dir, `${key}.flac`));
    expect([key, Buffer.from(back.buffer, back.byteOffset, back.byteLength).equals(pcm)]).toEqual([key, true]);
  }
  const record = json(join(dir, COMPRESSED_FILE));
  expect(Object.keys(record)).toEqual(["at", "streams"]);
  expect(record.streams).toEqual(r.streams);
  expect(record.streams[1]).toEqual({ key: "source-2", pcmBytes: before.get("source-2")!.length, flacBytes: statSync(join(dir, "source-2.flac")).size });
  expect(rawStreams(dir)).toEqual([]);
  expect(logs).toEqual([]);
  // nothing left to do: a second run touches nothing
  expect((await compressCall(dir, { log: () => {}, codec: fakeCodec() })).streams).toEqual([]);
});

test("the commit is durable: the FLAC is synced before its link, the directory after it, and only then the PCM goes", async () => {
  // Found in review 2026-09-27: the PCM was unlinked right after linking a FLAC never fsynced (the check read it from
  // the page cache): a power loss could keep the unlink and lose the FLAC's data.
  const dir = finishedCall("durable");
  const steps: string[] = [];
  const durability = {
    async file(path: string) {
      const key = basename(path, ".flac");
      steps.push(`file ${key}: linked=${existsSync(join(dir, `${key}.flac`))} pcm=${existsSync(join(dir, `${key}.pcm`))}`);
      expect(readFileSync(path).subarray(0, MAGIC.length).equals(MAGIC)).toBe(true); // the finished FLAC, in the work dir
    },
    dir(path: string) {
      expect(path).toBe(dir);
      const linked = audioFiles(dir).filter((f) => f.endsWith(".flac")).map((f) => basename(f, ".flac"));
      const key = linked.find((k) => existsSync(join(dir, `${k}.pcm`)))!;
      steps.push(`dir ${key}: linked=true pcm=true`);
    },
  };
  const r = await compressCall(dir, { log: () => {}, codec: fakeCodec(), durability });
  expect(r.streams.map((s) => s.key)).toEqual(["self-1", "source-2", "source-3"]);
  expect(steps).toEqual(["self-1", "source-2", "source-3"].flatMap((k) => [`file ${k}: linked=false pcm=true`, `dir ${k}: linked=true pcm=true`]));
  expect(audioFiles(dir)).toEqual(["self-1.flac", "source-2.flac", "source-3.flac", "source-4.pcm"]);
  // audio-compressed.json went through a synced temporary file: nothing of it is left beside it.
  expect(listing(dir).filter((f) => f.includes(COMPRESSED_FILE))).toEqual([COMPRESSED_FILE]);
  expect(json(join(dir, COMPRESSED_FILE)).streams.map((s: { key: string }) => s.key)).toEqual(["self-1", "source-2", "source-3"]);

  // A sync that fails keeps the PCM: nothing is linked or deleted, and the stream is tried again on the next run.
  const failing = finishedCall("durable-failing");
  const kept = await compressCall(failing, { log: () => {}, codec: fakeCodec(), durability: { file: async () => { throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); }, dir: () => {} } });
  expect(kept.streams).toEqual([]);
  expect(kept.failed.map((f) => f.key)).toEqual(["self-1", "source-2", "source-3"]);
  expect(audioFiles(failing)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.pcm", "source-4.pcm"]);
});

test("with the FLAC codec: real FLAC, smaller, decoding to every byte of the PCM", async () => {
  const dir = finishedCall("flac");
  const before = bytesOf(dir, ["self-1", "source-2", "source-3"]);
  const r = await compressCall(dir, { log: () => {} });
  expect(r.streams.map((s) => s.key)).toEqual(["self-1", "source-2", "source-3"]);
  for (const s of r.streams) {
    expect(readFileSync(join(dir, `${s.key}.flac`)).subarray(0, 4).toString()).toBe("fLaC");
    expect(s.flacBytes).toBeLessThan(s.pcmBytes / 2);
    const back = await decodeToPcm(join(dir, `${s.key}.flac`));
    expect(Buffer.from(back.buffer, back.byteOffset, back.byteLength).equals(before.get(s.key)!)).toBe(true);
  }
});

test("a FLAC that decodes to anything else keeps the PCM, is recorded, and is not tried again at that size", async () => {
  const dir = finishedCall("mismatch");
  const logs: string[] = [];
  const codec = fakeCodec({ corrupt: true });
  const r = await compressCall(dir, { log: (l) => logs.push(l), codec });
  expect(r.streams).toEqual([]);
  expect(r.kept.map((k) => k.key)).toEqual(["self-1", "source-2", "source-3"]);
  expect(r.kept[0]!.why).toMatch(/^the FLAC decodes to different audio near byte \d+$/u);
  expect(audioFiles(dir)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.pcm", "source-4.pcm"]);
  expect(existsSync(join(dir, WORK_DIR))).toBe(false);
  expect(logs.filter((l) => l.startsWith("kept the PCM of mismatch/"))).toHaveLength(3);
  expect(json(join(dir, COMPRESSED_FILE))).toMatchObject({ streams: [], kept: r.kept });
  expect(rawStreams(dir)).toEqual([]);
  await compressCall(dir, { log: () => {}, codec });
  expect(codec.encoded).toHaveLength(3); // not again
  // A stream that grew since (it cannot once finished, but a size is what the verdict was about) is tried again.
  appendFileSync(join(dir, "source-2.pcm"), Buffer.alloc(2));
  expect(rawStreams(dir)).toEqual(["source-2"]);
});

test("a failing encoder keeps the PCM, records nothing, tries every stream and leaves them for the next run", async () => {
  const dir = finishedCall("encoder-fails");
  const logs: string[] = [];
  const codec = fakeCodec({ fail: true });
  const r = await compressCall(dir, { log: (l) => logs.push(l), codec });
  expect(r).toMatchObject({ streams: [], kept: [], stopped: null });
  expect(r.failed).toEqual(["self-1", "source-2", "source-3"].map((key) => ({ key, why: "Error: encoding failed: broken" })));
  expect(codec.encoded.map((p) => basename(p))).toEqual(["self-1.flac", "source-2.flac", "source-3.flac"]);
  expect(logs).toEqual(["self-1", "source-2", "source-3"].map((key) => `could not compress encoder-fails/${key}, tried again on the next run: Error: encoding failed: broken`));
  expect(audioFiles(dir)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.pcm", "source-4.pcm"]);
  expect(existsSync(join(dir, COMPRESSED_FILE)) || existsSync(join(dir, WORK_DIR))).toBe(false);
  expect(rawStreams(dir)).toEqual(["self-1", "source-2", "source-3"]);
});

test("one stream the encoder cannot encode holds up nothing; one whose FLAC cannot be decoded back is kept for good", async () => {
  const calls = join(root, "one-bad", "calls");
  const dir = join(calls, "stuck-call");
  writeSyntheticCall(dir, { format: "zero", page: "stuck-call" });
  writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
  const before = bytesOf(dir, ["source-3"]);
  const inner = fakeCodec();
  const encoded: string[] = [];
  const codec: FileCodec = {
    async encode(wav, flac) {
      encoded.push(basename(flac));
      if (basename(flac) === "self-1.flac") throw new Error("encoding failed: cannot read"); // every time
      await inner.encode(wav, flac);
    },
    async decode(flac, wav) {
      if (basename(flac) === "source-2.flac") throw new Error("not a FLAC stream");
      await inner.decode(flac, wav);
    },
  };
  const logs: string[] = [];
  const hourly = new Compressor({ log: (l) => logs.push(l), codec });
  for (let hour = 0; hour < 3; hour++) {
    hourly.sweep(calls);
    await hourly.idle();
  }
  // self-1 is tried each hour, source-2 once (kept), source-3 once (compressed)
  expect(encoded).toEqual(["self-1.flac", "source-2.flac", "source-3.flac", "self-1.flac", "self-1.flac"]);
  expect(audioFiles(dir)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.flac", "source-4.pcm"]);
  const back = await fakeDecode(join(dir, "source-3.flac"));
  expect(Buffer.from(back.buffer, back.byteOffset, back.byteLength).equals(before.get("source-3")!)).toBe(true);
  const record = json(join(dir, COMPRESSED_FILE));
  expect(record.streams.map((s: { key: string }) => s.key)).toEqual(["source-3"]);
  expect(record.kept).toEqual([{ key: "source-2", pcmBytes: statSync(join(dir, "source-2.pcm")).size, why: "the FLAC could not be decoded and compared: Error: not a FLAC stream" }]);
  expect(logs.filter((l) => l.startsWith("could not compress stuck-call/self-1, tried again on the next run: "))).toHaveLength(3);
  expect(logs.filter((l) => l.startsWith("kept the PCM of stuck-call/source-2: "))).toHaveLength(1);
  expect(logs.some((l) => l.includes("stopped"))).toBe(false);
  expect(existsSync(join(dir, WORK_DIR))).toBe(false);
});

// A stream as ingest stores it: batches of the given lengths with sound, contiguous in the .pcm.
function rawStream(dir: string, key: string, lengths: number[]): Buffer {
  let offset = 0;
  const chunks: Buffer[] = [];
  lengths.forEach((n, seq) => {
    const pcm = Int16Array.from({ length: n }, (_, i) => ((i * 37) % 2001) - 1000);
    chunks.push(Buffer.from(pcm.buffer));
    appendFileSync(join(dir, `${key}.jsonl`), `${JSON.stringify({ page: "p", key, kind: "source", seq, sampleRate: 16000, t0: 1e12 + seq * 2000, samples: n, rms: [0.01], offset, received: 1e12 })}\n`);
    offset += n * 2;
  });
  writeFileSync(join(dir, `${key}.pcm`), Buffer.concat(chunks));
  return Buffer.concat(chunks);
}

function tinyCall(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  rawStream(dir, "source-1", [1]);
  rawStream(dir, "source-2", [155]);
  rawStream(dir, "source-3", [4607]);
  rawStream(dir, "source-4", [4096, 1]);
  rawStream(dir, "source-5", [4608]);
  rawStream(dir, "source-6", [155, 32_000, 7]);
  rawStream(dir, "source-7", [31]); // 62 bytes: its FLAC would be larger
  rawStream(dir, "source-8", [32]);
  writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
  return dir;
}

// Every stream of tinyCall but the two under 64 bytes.
const TINY_KEYS = ["source-2", "source-3", "source-4", "source-5", "source-6", "source-8"];

test("streams of 64 bytes and more are compressed, whatever their length; shorter ones stay PCM, untouched", async () => {
  const dir = tinyCall("tiny-fake");
  const short = bytesOf(dir, ["source-1", "source-7"]);
  const codec = fakeCodec();
  const logs: string[] = [];
  const r = await compressCall(dir, { log: (l) => logs.push(l), codec });
  expect(codec.encoded.map((p) => basename(p))).toEqual(TINY_KEYS.map((k) => `${k}.flac`));
  expect([r.stopped, r.failed, r.kept, r.streams.map((s) => s.key)]).toEqual([null, [], [], TINY_KEYS]);
  expect(logs).toEqual([]);
  expect(rawStreams(dir)).toEqual([]);
  expect(audioFiles(dir)).toEqual(["source-1.pcm", ...TINY_KEYS.slice(0, 5).map((k) => `${k}.flac`), "source-7.pcm", "source-8.flac"]);
  for (const [key, pcm] of short) expect([key, readFileSync(join(dir, `${key}.pcm`)).equals(pcm)]).toEqual([key, true]);
  expect(json(join(dir, COMPRESSED_FILE)).kept).toBeUndefined(); // nothing to try again, nothing to record
});

test("with the FLAC codec: streams of 64 bytes and more become FLAC that decodes to every byte of their PCM", async () => {
  const dir = tinyCall("tiny-flac");
  const keys = TINY_KEYS;
  const before = bytesOf(dir, keys);
  const r = await compressCall(dir, { log: () => {} });
  expect([r.stopped, r.failed, r.kept, r.streams.map((s) => s.key)]).toEqual([null, [], [], keys]);
  for (const [key, pcm] of before) {
    const back = await decodeToPcm(join(dir, `${key}.flac`));
    expect([key, Buffer.from(back.buffer, back.byteOffset, back.byteLength).equals(pcm)]).toEqual([key, true]);
  }
});

test("a stream kept as PCM in the afconvert days for being short is compressed now; any other verdict still holds", async () => {
  const dir = tinyCall("afconvert-kept");
  const size = (key: string) => statSync(join(dir, `${key}.pcm`)).size;
  const stale = { key: "source-3", pcmBytes: size("source-3"), why: "shorter than 4608 samples, which afconvert cannot read back from a FLAC" };
  const verdict = { key: "source-5", pcmBytes: size("source-5"), why: "the FLAC decodes to different audio near byte 0" };
  writeFileSync(join(dir, COMPRESSED_FILE), `${JSON.stringify({ at: "2026-09-24T10:00:00.000Z", streams: [], kept: [stale, verdict] })}\n`);
  const keys = TINY_KEYS.filter((k) => k !== "source-5");
  expect(rawStreams(dir)).toEqual(keys);
  const r = await compressCall(dir, { log: () => {}, codec: fakeCodec() });
  expect([r.stopped, r.failed, r.kept, r.streams.map((s) => s.key)]).toEqual([null, [], [], keys]);
  expect(audioFiles(dir).filter((f) => f.startsWith("source-3.") || f.startsWith("source-5."))).toEqual(["source-3.flac", "source-5.pcm"]);
  expect(json(join(dir, COMPRESSED_FILE)).kept).toEqual([verdict]); // the afconvert entry went with its PCM
  expect(rawStreams(dir)).toEqual([]);
});

test("an existing FLAC is never replaced: a crash leftover equal to the PCM only loses the PCM, anything else keeps both", async () => {
  const dir = finishedCall("existing-flac");
  const pcm = bytesOf(dir, ["self-1", "source-2", "source-3"]);
  await compressCall(dir, { log: () => {}, codec: fakeCodec() });
  const flac = new Map(["self-1", "source-2", "source-3"].map((k) => [k, readFileSync(join(dir, `${k}.flac`))]));
  // A crash between the commit's link and its unlink: the PCM is back next to its own FLAC.
  writeFileSync(join(dir, "self-1.pcm"), pcm.get("self-1")!);
  // A stream recorded again from offset 0 after it was compressed (what ingest now refuses): a different PCM,
  // one long enough to encode and one too short.
  writeFileSync(join(dir, "source-2.pcm"), Buffer.alloc(64_000, 9));
  writeFileSync(join(dir, "source-3.pcm"), Buffer.alloc(200, 9));
  const codec = fakeCodec();
  const logs: string[] = [];
  const r = await compressCall(dir, { log: (l) => logs.push(l), codec });
  expect(codec.encoded).toEqual([]); // the FLAC in place is what gets checked
  expect(r.streams).toEqual([{ key: "self-1", pcmBytes: pcm.get("self-1")!.length, flacBytes: flac.get("self-1")!.length }]);
  expect(r.kept.map((k) => k.key)).toEqual(["source-2", "source-3"]);
  expect(r.kept[0]!.why).toMatch(/^a source-2\.flac is already there and is not this PCM, both kept: the FLAC decodes to \d+ bytes, the PCM has 64000$/u);
  expect(r.kept[1]!.why).toMatch(/^a source-3\.flac is already there and is not this PCM, both kept: the FLAC decodes to \d+ bytes, the PCM has 200$/u);
  expect(logs).toEqual(r.kept.map((k) => `kept the PCM of existing-flac/${k.key}: ${k.why}`));
  expect(audioFiles(dir)).toEqual(["self-1.flac", "source-2.flac", "source-2.pcm", "source-3.flac", "source-3.pcm", "source-4.pcm"]);
  for (const [key, bytes] of flac) expect([key, readFileSync(join(dir, `${key}.flac`)).equals(bytes)]).toEqual([key, true]);
  expect(readFileSync(join(dir, "source-2.pcm")).equals(Buffer.alloc(64_000, 9))).toBe(true);
  const record = json(join(dir, COMPRESSED_FILE));
  expect(record.streams.map((s: { key: string }) => s.key).sort()).toEqual(["self-1", "source-2", "source-3"]); // their FLACs are still there
  expect(record.kept).toEqual(r.kept);
  // not tried again at those sizes
  expect(rawStreams(dir)).toEqual([]);
});

test("unfinished, keep-audio, lobby, deleted and unreadable directories are never touched", async () => {
  const cases: [string, Record<string, unknown>, Record<string, string>, string][] = [
    ["recording", {}, {}, "not finished"],
    ["retrying", {}, { "attempts.json": '{"n":2,"nextAt":0}' }, "not finished"],
    ["keep", { status: "published" }, { "keep-audio": "" }, "keep-audio"],
    ["lobby", { status: "not_joined" }, {}, "status not_joined"],
    ["deleted", { status: "published" }, { "audio-deleted.json": "{}" }, "audio deleted"],
    ["torn", {}, { "done.json": '{"status":"publ' }, "status undefined"],
  ];
  for (const [name, done, extra, why] of cases) {
    const dir = finishedCall(`skip-${name}`, done);
    for (const [file, text] of Object.entries(extra)) writeFileSync(join(dir, file), text);
    const before = listing(dir).map((f) => `${f}:${statSync(join(dir, f)).size}`);
    const codec = fakeCodec();
    const r = await compressCall(dir, { log: () => {}, codec });
    expect([name, r.skipped, codec.encoded.length]).toEqual([name, why, 0]);
    expect(listing(dir).map((f) => `${f}:${statSync(join(dir, f)).size}`)).toEqual(before);
  }
  // keep-audio put in place while the job runs: the stream being worked on is not committed, the rest waits
  const late = finishedCall("keep-late");
  const r = await compressCall(late, { log: () => {}, codec: fakeCodec({ beforeEncode: () => writeFileSync(join(late, "keep-audio"), "") }) });
  expect([r.streams, r.stopped]).toEqual([[], "keep-audio"]);
  expect(audioFiles(late)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.pcm", "source-4.pcm"]);
});

// What ingest's reopen does: the finished directory becomes `page~n`, and a fresh one starts the next part.
function reopen(dir: string): string {
  const previous = `${dir}~1`;
  renameSync(dir, previous);
  mkdirSync(dir);
  writeFileSync(join(dir, "part.json"), '{"part":2}\n');
  writeFileSync(join(dir, "self-1.pcm"), Buffer.alloc(64_000, 7)); // the next part is recording
  return previous;
}

test("a reopen mid-way: nothing of either directory is deleted, and the earlier part is compressed on the next run", async () => {
  const dir = finishedCall("reopen");
  const before = bytesOf(dir, ["self-1", "source-2", "source-3"]);
  let previous = "";
  let n = 0;
  // the second stream is being encoded when the page comes back to life
  const r = await compressCall(dir, { log: () => {}, codec: fakeCodec({ beforeEncode: () => { if (++n === 2) previous = reopen(dir); } }) });
  expect(r.streams.map((s) => s.key)).toEqual(["self-1"]);
  expect(r.stopped).toBe("the directory was reopened as a new part");
  expect(listing(dir)).toEqual(["part.json", "self-1.pcm"]); // the new part as ingest left it
  expect(readFileSync(join(dir, "self-1.pcm")).equals(Buffer.alloc(64_000, 7))).toBe(true);
  expect(audioFiles(previous)).toEqual(["self-1.flac", "source-2.pcm", "source-3.pcm", "source-4.pcm"]);
  expect(json(join(previous, COMPRESSED_FILE)).streams.map((s: { key: string }) => s.key)).toEqual(["self-1"]);
  // the earlier part, on its own
  const again = await compressCall(previous, { log: () => {}, codec: fakeCodec() });
  expect(again.streams.map((s) => s.key)).toEqual(["source-2", "source-3"]);
  expect(listing(previous).filter((f) => f === WORK_DIR || f.endsWith(".pcm") && f !== "source-4.pcm")).toEqual([]);
  for (const [key, pcm] of before) {
    const back = await fakeDecode(join(previous, `${key}.flac`));
    expect(Buffer.from(back.buffer, back.byteOffset, back.byteLength).equals(pcm)).toBe(true);
  }
  expect(json(join(previous, COMPRESSED_FILE)).streams.map((s: { key: string }) => s.key)).toEqual(["self-1", "source-2", "source-3"]);
});

test("even when every path resolves in the new directory, the commit refuses a directory that is not the one it started in", async () => {
  const dir = finishedCall("same-paths");
  const pcm = readFileSync(join(dir, "self-1.pcm"));
  let previous = "";
  const r = await compressCall(dir, {
    log: () => {},
    codec: fakeCodec({
      // After the check passed: reopen, then rebuild the job's files and an identical PCM and done.json at the old path.
      afterDecode: () => {
        if (previous !== "") return;
        previous = reopen(dir);
        cpSync(join(previous, WORK_DIR), join(dir, WORK_DIR), { recursive: true });
        writeFileSync(join(dir, "self-1.pcm"), pcm);
        writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
      },
    }),
  });
  expect([r.streams, r.stopped]).toEqual([[], "the directory was reopened as a new part"]);
  expect(readFileSync(join(dir, "self-1.pcm")).equals(pcm)).toBe(true);
  expect(existsSync(join(dir, "self-1.flac")) || existsSync(join(previous, "self-1.flac"))).toBe(false);
  expect(existsSync(join(previous, "self-1.pcm"))).toBe(true);
});

test("files vanishing mid-way: no crash, no partial deletion", async () => {
  // retention deleted the audio while the stream was encoded
  const expired = finishedCall("vanish-retention");
  const r1 = await compressCall(expired, {
    log: () => {},
    codec: fakeCodec({ beforeEncode: () => { unlinkSync(join(expired, "self-1.pcm")); writeFileSync(join(expired, "audio-deleted.json"), "{}"); } }),
  });
  expect([r1.streams, r1.stopped]).toEqual([[], "audio deleted"]);
  expect(audioFiles(expired)).toEqual(["source-2.pcm", "source-3.pcm", "source-4.pcm"]);
  expect(existsSync(join(expired, WORK_DIR))).toBe(false);

  // the user deleted the whole call
  const removed = finishedCall("vanish-dir");
  const r2 = await compressCall(removed, { log: () => {}, codec: fakeCodec({ beforeEncode: () => rmSync(removed, { recursive: true, force: true }) }) });
  expect([r2.streams, r2.stopped]).toEqual([[], "the directory is gone"]);
  expect(existsSync(removed)).toBe(false);

  // one stream's PCM gone before its turn, another appended to while it was encoded: both skipped, the rest done
  const odd = finishedCall("vanish-stream");
  const grown = bytesOf(odd, ["source-3"]).get("source-3")!;
  unlinkSync(join(odd, "self-1.pcm"));
  let n = 0;
  const r3 = await compressCall(odd, { log: () => {}, codec: fakeCodec({ beforeEncode: () => { if (++n === 2) appendFileSync(join(odd, "source-3.pcm"), Buffer.alloc(4, 1)); } }) });
  expect(r3.streams.map((s) => s.key)).toEqual(["source-2"]);
  expect(audioFiles(odd)).toEqual(["source-2.flac", "source-3.pcm", "source-4.pcm"]);
  expect(readFileSync(join(odd, "source-3.pcm")).equals(Buffer.concat([grown, Buffer.alloc(4, 1)]))).toBe(true);
});

test("the runner: every finished call left in PCM, oldest recording first, one stream at a time; a new publish goes ahead", async () => {
  const calls = join(root, "runner", "calls");
  mkdirSync(calls, { recursive: true });
  const call = (name: string, done: Record<string, unknown>, extra: Record<string, string> = {}): string => {
    const dir = join(calls, name);
    writeSyntheticCall(dir, { format: "zero", page: name });
    if (Object.keys(done).length > 0) writeFileSync(join(dir, "done.json"), JSON.stringify(done));
    for (const [file, text] of Object.entries(extra)) writeFileSync(join(dir, file), text);
    return dir;
  };
  const day = 24 * 3600_000;
  call("page-c", { status: "failed", callStartMs: 3 * day });
  call("page-a", { status: "published", callStartMs: 1 * day });
  call("page-b~1", { status: "empty", callStartMs: 2 * day });
  call("page-d", {}); // recording
  call("page-e", { status: "published", callStartMs: 0 }, { "keep-audio": "" });
  call("page-f", { status: "not_joined" });
  const silent = call("page-g", { status: "published", callStartMs: 0 });
  for (const f of readdirSync(silent).filter((x) => x.endsWith(".pcm"))) writeFileSync(join(silent, f), ""); // nothing left to compress
  writeFileSync(join(calls, "keep-audio"), ""); // a stray file among the calls
  const codec = fakeCodec();
  const logs: string[] = [];
  const compressor = new Compressor({ log: (l) => logs.push(l), codec });
  compressor.sweep(calls);
  const late = call("page-h", { status: "published", callStartMs: 9 * day });
  compressor.request(late); // just published: ahead of the backlog, behind the one already running
  compressor.sweep(calls); // an hourly run meanwhile queues nothing twice
  expect(compressor.status()).toEqual({ current: join(calls, "page-a"), queued: 3 });
  await compressor.idle();
  expect(codec.maxActive).toBe(1);
  const order = [...new Set(codec.encoded.map((p) => basename(join(p, "..", ".."))))];
  expect(order).toEqual(["page-a", "page-h", "page-b~1", "page-c"]);
  for (const name of order) expect([name, audioFiles(join(calls, name))]).toEqual([name, ["self-1.flac", "source-2.flac", "source-3.flac", "source-4.pcm"]]);
  for (const name of ["page-d", "page-e"]) expect([name, audioFiles(join(calls, name)).filter((f) => f.endsWith(".flac"))]).toEqual([name, []]);
  expect(logs).toHaveLength(4);
  expect(logs[0]).toMatch(/^compressed the audio of page-a: 3 stream\(s\), [\d.]+ MB of PCM -> [\d.]+ MB of FLAC, checked byte for byte$/u);
  expect(compressor.status()).toEqual({ current: null, queued: 0 });
});

test("the runner waits for room: too little free space leaves the PCM", async () => {
  const dir = finishedCall("no-room");
  const logs: string[] = [];
  const compressor = new Compressor({ log: (l) => logs.push(l), codec: fakeCodec(), free: () => 150e6 });
  compressor.request(dir);
  await compressor.idle();
  expect(audioFiles(dir)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.pcm", "source-4.pcm"]);
  expect(logs).toEqual(["compression of no-room stopped, the rest waits for the next run: only 150.0 MB free, too little room to work in"]);
});

// ---- the pipeline on a compressed call ------------------------------------------------------------------------------

async function cachedRun(dir: string): Promise<{ result: PipelineResult; keys: string[] }> {
  const sent: Int16Array[] = [];
  const result = await processCall(dir, { apiKey: "", selfName: "Probe Self", language: "ru", transcribe: fakeTranscribe(sent) });
  return { result, keys: sent.map((pcm) => sttCacheKey("ru", pcm)).sort() };
}

async function offlineRun(dir: string, over: Partial<PipelineOptions> = {}): Promise<{ result: PipelineResult; logs: string[]; keys: string[] }> {
  const logs: string[] = [];
  const keys: string[] = [];
  const result = await processCall(dir, {
    apiKey: "", selfName: "Probe Self", language: "ru", log: (l) => logs.push(l),
    transcribe: async (pcm) => { keys.push(sttCacheKey("ru", pcm)); throw new Error("a cache miss"); },
    ...over,
  });
  return { result, logs, keys };
}

test("the pipeline reads FLAC streams: the same transcript and debug, every request from the cache", async () => {
  for (const format of ["full", "zero"] as const) {
    const dir = join(root, `pipeline-${format}`);
    writeSyntheticCall(dir, { format });
    const first = await cachedRun(dir);
    expect(first.result.status).toBe("published");
    expect(first.keys).toHaveLength(2);
    writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
    const r = await compressCall(dir, { log: () => {}, codec: fakeCodec() });
    expect(r.streams.length).toBeGreaterThanOrEqual(3);
    expect(listing(dir).filter((f) => f.endsWith(".pcm") && statSync(join(dir, f)).size > 0)).toEqual([]);
    const decoded: string[] = [];
    const again = await offlineRun(dir, { decode: async (path) => (decoded.push(basename(path)), fakeDecode(path)) });
    expect([format, again.keys]).toEqual([format, []]);
    expect(again.logs).toContain("stt: 2 request(s), 2 cached, 0 sent, 0 failed");
    expect(again.result).toEqual(first.result);
    expect(decoded.sort()).toEqual(["self-1.flac", "source-2.flac"]); // the used streams, each once
  }
});

test("with the FLAC codec: a compressed call re-runs to the identical transcript, all from the cache", async () => {
  const dir = join(root, "pipeline-flac");
  writeSyntheticCall(dir, { format: "zero" });
  const first = await cachedRun(dir);
  writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
  expect((await compressCall(dir, { log: () => {} })).streams.map((s) => s.key)).toEqual(["self-1", "source-2", "source-3"]);
  const again = await offlineRun(dir); // the pipeline's own decoder
  expect(again.keys).toEqual([]);
  expect(again.result).toEqual(first.result);
});

test("with the FLAC codec: the service's pipeline process finishes a compressed call to the same result", async () => {
  const dir = join(root, "pipeline-child");
  writeSyntheticCall(dir, { format: "zero" });
  const first = await cachedRun(dir);
  writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
  expect((await compressCall(dir, { log: () => {} })).streams).toHaveLength(3);
  // private paths and a dead proxy: nothing the child does can reach the service's data or DeepInfra
  const env = {
    ...process.env, MEET_ASSISTANT_HOME: join(root, "child-data"), MEET_ASSISTANT_CONFIG_DIR: join(root, "child-config"), MEET_ASSISTANT_EXTENSION_DIR: join(root, "child-ext"),
    MEET_ASSISTANT_PORT: "47294", HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "",
  };
  const run = pipelineRunner({ log: () => {}, entry: join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), env });
  expect(await run(dir, { apiKey: "key", selfName: "Probe Self", language: "ru", part: 1, allowGaps: false })).toEqual(first.result);
}, 60_000);

test("the pipeline: a stream with neither .pcm nor .flac is missing audio; with both, the .pcm is read", async () => {
  const dir = join(root, "pipeline-missing");
  writeSyntheticCall(dir, { format: "zero" });
  const first = await cachedRun(dir);
  const pcm = readFileSync(join(dir, "source-2.pcm"));
  // a crash between the FLAC's rename and the PCM's unlink: both are there, and a stale FLAC is never read
  writeFileSync(join(dir, "source-2.flac"), "not audio");
  const decoded: string[] = [];
  const both = await offlineRun(dir, { decode: async (p) => (decoded.push(p), new Int16Array(0)) });
  expect([both.result, decoded]).toEqual([first.result, []]);
  unlinkSync(join(dir, "source-2.flac"));
  unlinkSync(join(dir, "source-2.pcm"));
  await expect(offlineRun(dir, { decode: fakeDecode })).rejects.toThrow("audio of source-2 is missing: pruned or deleted");
  writeFileSync(join(dir, "source-2.pcm"), pcm);
});

test("the pipeline: with both files, a .pcm that does not hold what its index refers to fails loudly before anything is sent", async () => {
  const dir = join(root, "pipeline-ambiguous");
  writeSyntheticCall(dir, { format: "zero" });
  const first = await cachedRun(dir);
  const own = readFileSync(join(dir, "self-1.pcm"));
  writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
  await compressCall(dir, { log: () => {}, codec: fakeCodec() });
  // self-1 started again from offset 0 next to its FLAC, under the index that meant the compressed bytes
  writeFileSync(join(dir, "self-1.pcm"), Buffer.alloc(64_000, 3));
  renameSync(join(dir, "stt-cache"), join(dir, "stt-cache.aside")); // every request would be sent now
  let sent = 0;
  await expect(offlineRun(dir, { decode: fakeDecode, transcribe: async (p) => (sent++, fakeTranscribe()(p)) })).rejects.toThrow(
    `audio of self-1 is ambiguous: there are both self-1.pcm and self-1.flac, and the .pcm has 64000 bytes where its index refers to ${own.length}; move aside the one that is not this stream's audio`,
  );
  expect(sent).toBe(0);
  renameSync(join(dir, "stt-cache.aside"), join(dir, "stt-cache"));
  // the stream's own PCM next to its FLAC (a crash leftover) is read as before
  writeFileSync(join(dir, "self-1.pcm"), own);
  const again = await offlineRun(dir, { decode: fakeDecode });
  expect(again.keys).toEqual([]);
  expect(again.result).toEqual(first.result);
});

test("the pipeline decodes a channel's FLAC streams one at a time, each laid out before the next is decoded", async () => {
  const dir = join(root, "pipeline-one-at-a-time");
  writeSyntheticCall(dir, { format: "zero" });
  // a second outgoing track of the user, speaking later: the self channel is two streams
  const second = new Int16Array(40 * 16_000);
  second.set(speechLike(3, 120, 8000), 25 * 16_000);
  writeStream(dir, "synthetic-call", "self-2", "self", second, T0, "zero");
  const first = await cachedRun(dir);
  expect(first.result.usedStreams.toSorted()).toEqual(["self-1", "self-2", "source-2"]);
  writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
  await compressCall(dir, { log: () => {}, codec: fakeCodec() });
  // Each decode wipes what the previous one returned: only a stream already laid out survives that.
  const decoded: string[] = [];
  let previous: Int16Array | null = null;
  const again = await offlineRun(dir, {
    decode: async (path) => {
      previous?.fill(0);
      decoded.push(basename(path));
      previous = await fakeDecode(path);
      return previous;
    },
  });
  expect(decoded.toSorted()).toEqual(["self-1.flac", "self-2.flac", "source-2.flac"]);
  expect(again.keys).toEqual([]);
  expect(again.result).toEqual(first.result);
});

test("a compressed call finished again by hand while its tab still sends: its streams get nothing, voice starts the next part", async () => {
  const calls = join(root, "redo", "calls");
  const dir = join(calls, "synthetic-call");
  writeSyntheticCall(dir, { format: "zero" });
  const first = await cachedRun(dir);
  writeFileSync(join(dir, "done.json"), '{"status":"published"}\n');
  await compressCall(dir, { log: () => {}, codec: fakeCodec() });
  const files = (d: string) => listing(d).filter((f) => f !== "stt-cache").map((f) => `${f}:${statSync(join(d, f)).size}`);
  unlinkSync(join(dir, "done.json")); // "finish it again"
  const before = files(dir);
  const logs: string[] = [];
  const ingest = new Ingest({ callsDir: calls, disk: { critical: () => false }, log: (l) => logs.push(l) });
  const batch = (key: string, seq: number, rms: number, body: Uint8Array, zero = false) =>
    ingest.handlePcm({ page: "synthetic-call", key, kind: key.startsWith("self") ? "self" : "source", seq, sampleRate: 16000, t0: T0 + 60_000, samples: 32_000, rms: [rms], ...(zero ? { zero: true } : {}) }, body);
  const reply = async (r: Response) => [r.status, await r.text()];
  const quiet = new Uint8Array(new Int16Array(32_000).map((_, i) => (i % 7) - 3).buffer); // not zero, not voice
  expect(await reply(batch("self-1", 1000, 0, new Uint8Array(0), true))).toEqual([200, "ignored: call finished"]);
  expect(await reply(batch("self-1", 1001, 0.0001, quiet))).toEqual([200, "ignored: call finished"]);
  expect(await reply(batch("source-4", 1000, 0, new Uint8Array(0), true))).toEqual([200, "ignored: call finished"]); // kept as an empty .pcm
  expect(files(dir)).toEqual(before);
  // the redo reads what the call had: the same transcript, every request from the cache
  const redo = await offlineRun(dir, { decode: fakeDecode });
  expect(redo.keys).toEqual([]);
  expect(redo.result).toEqual(first.result);
  // voice: the next part, and the call being redone is kept whole next to it
  const voice = new Uint8Array(speechLike(2).buffer);
  expect(await reply(batch("self-1", 1002, 0.2, voice))).toEqual([200, "ok"]);
  expect(files(`${dir}~1`)).toEqual(before);
  expect(listing(dir)).toEqual(["events.jsonl", "part.json", "recording-id.json", "self-1.jsonl", "self-1.pcm"]);
  expect(readFileSync(join(dir, "self-1.pcm")).equals(Buffer.from(voice))).toBe(true);
  expect(logs).toContain("synthetic-call~1 has no done.json (being finished again by hand, or a stream's audio is gone): it is kept as it is and not finished by itself");
  const kept = await offlineRun(`${dir}~1`, { decode: fakeDecode });
  expect([kept.keys, kept.result]).toEqual([[], first.result]);
});

// ---- after a publish ------------------------------------------------------------------------------------------------

test("after a publish the finisher prunes, then hands the call to the compressor: only the used streams are compressed", async () => {
  const callsDir = join(root, "finish", "calls");
  const dir = join(callsDir, "synthetic-call");
  writeSyntheticCall(dir, { format: "zero" });
  const disk = { critical: () => false, markFull: () => {} };
  const logs: string[] = [];
  const codec = fakeCodec();
  const compressor = new Compressor({ log: (l) => logs.push(l), codec });
  const handed: string[][] = [];
  const run = async (d: string): Promise<PipelineResult> => ({ ...(await cachedRun(d)).result });
  const finisher = new Finisher({
    callsDir, config: () => ({ apiKey: "key", selfName: "Probe Self", language: "ru" }), run,
    ingest: new Ingest({ callsDir, disk, log: () => {} }), disk, log: (l) => logs.push(l),
    compress: (d) => { handed.push(audioFiles(d)); compressor.request(d); },
  });
  await finisher.finish("synthetic-call");
  await compressor.idle();
  expect(json(join(dir, "done.json")).status).toBe("published");
  expect(handed).toEqual([["self-1.pcm", "source-2.pcm"]]); // pruned first
  expect(json(join(dir, "audio-pruned.json")).streams).toEqual(["source-3", "source-4"]);
  expect(audioFiles(dir)).toEqual(["self-1.flac", "source-2.flac"]);
  expect(json(join(dir, COMPRESSED_FILE)).streams.map((s: { key: string }) => s.key)).toEqual(["self-1", "source-2"]);
  expect(logs.some((l) => l.startsWith("compressed the audio of synthetic-call: 2 stream(s)"))).toBe(true);
  // the transcript can be made again from what is kept
  const again = await offlineRun(dir, { decode: fakeDecode });
  expect(again.keys).toEqual([]);
  expect(again.result.transcript).toEqual(json(join(dir, "transcript.json")));
});
