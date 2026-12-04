// A finished call keeps its audio as lossless FLAC, several times smaller than the raw PCM. A stream's `<key>.pcm`
// becomes `<key>.flac` only once the FLAC has been decoded back (by the decoder the pipeline reads it with) and
// compared byte for byte with the PCM; anything else keeps the PCM. The pipeline reads `<key>.flac` when there is no
// `<key>.pcm` (same samples at the same offsets, so a re-run hits the whole STT cache); replay clones it, retention
// deletes it with the rest.
//
// Only a directory with done.json (published, failed or empty) is touched: one without it may be recording or being
// finished. A `keep-audio` file keeps the raw PCM for the tools that read it directly. One directory at a time, one
// stream at a time: the codec (audio-codec.ts) gives the event loop back every few milliseconds of encoding or
// decoding, the PCM is copied and compared in 1 MB pieces with async reads, so ingest never waits for long. The work
// files live in the call's own `.flac-work/` (never the OS's temporary directory), which makes a rename safe: when ingest
// reopens the page (`page~n`, a fresh `page/` for the next part), every later path of the job points into the new
// directory and fails, and the commit (in one turn of the event loop, which ingest shares) checks it is still the
// same directory and the same PCM before the PCM is deleted. Triggered right after a publish and by the hourly
// retention run, which also takes the calls finished before this existed.
//
// The commit is durable before the PCM goes: the FLAC's data is synced to disk before it is linked, and the directory
// after it (the link itself) before the PCM is unlinked. The byte-for-byte check read the FLAC from the page cache, so
// without that a power loss or a dead battery shortly after a call could keep the unlink and lose the FLAC's data:
// an empty or torn FLAC and no PCM, for a failed call the only copy of its audio. audio-compressed.json goes through a
// synced temporary file too.
//
// An existing `<key>.flac` is never replaced. It is either what a crash left between a commit's link and its unlink
// (then it decodes to exactly this PCM, and only the PCM goes), or something else, and then both stay and the log says
// so. A stream that fails for a reason of its own (the codec cannot encode it) is left for the next run and the job
// goes on with the next stream; only a directory that moved or a disk without room ends the job.
//
// A stream of MIN_PCM_BYTES or more is compressed; a shorter one stays PCM, as an empty one does: its FLAC would be
// larger (the stream's header alone takes about 90 bytes). Before libFLAC, afconvert wrote FLACs it could not read back
// under 4608 samples, so such streams were kept as PCM, and audio-compressed.json may still list them as kept with that
// reason: such an entry no longer holds the stream back, and it goes once the stream is compressed. Every FLAC afconvert
// did write decodes as before.

import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, rmSync, statSync, unlinkSync, type Stats } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { decodeToWavFile, encodeFlacFile, wavData, wavHeader } from "./audio-codec";
import { callId } from "./calls";
import { isDiskFull, readJson, writeFileAtomic, type Log } from "./files";
import { recordingStart, type DoneFile } from "./retention";

export const COMPRESSED_FILE = "audio-compressed.json";
export const WORK_DIR = ".flac-work";
const FINISHED = new Set(["published", "failed", "empty"]);
const STREAM_PCM = /^((?:self|source|mix)-\d+)\.pcm$/u;
const CHUNK = 1 << 20;
const MIN_PCM_BYTES = 64;
// Why afconvert's streams under 4608 samples were kept as PCM: not a verdict on the audio, so no reason to keep them now.
const AFCONVERT_TOO_SHORT = "shorter than 4608 samples";
const MARGIN_BYTES = 200e6; // free space kept beyond a stream's work files, for the recordings going on meanwhile

/** File to file, so a whole stream never passes through the service's memory. */
export interface FileCodec {
  encode(wavPath: string, flacPath: string): Promise<void>;
  decode(flacPath: string, wavPath: string): Promise<void>; // to a 16 kHz mono 16-bit WAV, as the pipeline reads it
}
export const flacCodec: FileCodec = { encode: encodeFlacFile, decode: decodeToWavFile };

export interface CompressedStream { key: string; pcmBytes: number; flacBytes: number }
// A stream whose FLAC did not decode back to the PCM, could not be decoded or checked, or collides with a different
// `<key>.flac`: not tried again at that size (it would end the same way every hour).
export interface KeptStream { key: string; pcmBytes: number; why: string }
// A stream that could not be compressed this time (the codec failed to encode it): tried again on the next run.
export interface FailedStream { key: string; why: string }
interface CompressRecord { at: string; streams: CompressedStream[]; kept?: KeptStream[] }

/** How a commit is made durable: a file's data, and a directory's entries, synced to disk. */
export interface Durability {
  /** Before the link: the FLAC's data (async, before the commit's checks). */
  file(path: string): Promise<void>;
  /** After the link, before the PCM is unlinked: the call directory. Synchronous: nothing may await in the commit. */
  dir(path: string): void;
}

export const fsyncDurability: Durability = {
  async file(path) {
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  dir(path) {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
};

export interface CompressOptions {
  log: Log;
  codec?: FileCodec;
  free?: () => number | null; // free bytes on the volume, when known
  /** fsync by default (tests watch the order). */
  durability?: Durability;
}

export interface CompressOutcome { streams: CompressedStream[]; kept: KeptStream[]; failed: FailedStream[]; skipped: string | null; stopped: string | null }

const errno = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const mb = (bytes: number): string => (bytes / 1e6).toFixed(1);

/** Why a directory's audio is not compressed now, or null when it may be. */
export function notCompressible(dir: string): string | null {
  if (!existsSync(join(dir, "done.json"))) return "not finished";
  const status = readJson<{ status?: unknown }>(join(dir, "done.json"))?.status;
  if (typeof status !== "string" || !FINISHED.has(status)) return `status ${String(status)}`;
  if (existsSync(join(dir, "keep-audio"))) return "keep-audio";
  if (existsSync(join(dir, "audio-deleted.json"))) return "audio deleted";
  return null;
}

function readRecord(dir: string): CompressRecord | null {
  const r = readJson<CompressRecord>(join(dir, COMPRESSED_FILE));
  return r !== null && Array.isArray(r.streams) ? r : null;
}

/**
 * Streams still stored as raw PCM of MIN_PCM_BYTES or more, but not those already kept as PCM at this size (for any
 * reason but afconvert's).
 */
export function rawStreams(dir: string): string[] {
  const kept = (readRecord(dir)?.kept ?? []).filter((k) => !(typeof k.why === "string" && k.why.startsWith(AFCONVERT_TOO_SHORT)));
  const keys: string[] = [];
  for (const file of readdirSync(dir).sort()) {
    const key = STREAM_PCM.exec(file)?.[1];
    if (key === undefined) continue;
    let size: number;
    try {
      size = statSync(join(dir, file)).size;
    } catch {
      continue; // gone meanwhile
    }
    // An empty .pcm is a stream of zero batches only: nothing to compress, and it stays as it is. So does one too
    // short to gain from FLAC.
    if (size >= MIN_PCM_BYTES && !kept.some((k) => k.key === key && k.pcmBytes === size)) keys.push(key);
  }
  return keys;
}

// Merged by key and written whole (a rename), so a reader never sees half a file. A stream kept next to a FLAC that
// was already there stays listed with that FLAC too.
function record(dir: string, entry: { stream?: CompressedStream; kept?: KeptStream }): void {
  const prev = readRecord(dir) ?? { at: "", streams: [] };
  const key = entry.stream?.key ?? entry.kept!.key;
  const streams = entry.stream ? [...prev.streams.filter((s) => s.key !== key), entry.stream] : prev.streams;
  const kept = [...(prev.kept ?? []).filter((k) => k.key !== key), ...(entry.kept ? [entry.kept] : [])];
  const next: CompressRecord = { at: new Date().toISOString(), streams, ...(kept.length > 0 ? { kept } : {}) };
  writeFileAtomic(join(dir, COMPRESSED_FILE), `${JSON.stringify(next)}\n`); // a synced temporary file, then the rename
}

// Still the directory the job started in: a reopen renames it to `page~n` and creates a new one at the same path.
function moved(dir: string, identity: Stats): string | null {
  try {
    const now = statSync(dir);
    return now.ino === identity.ino && now.dev === identity.dev ? null : "the directory was reopened as a new part";
  } catch (error) {
    if (errno(error) === "ENOENT") return "the directory is gone";
    throw error;
  }
}

function samePcm(path: string, before: Stats): string | null {
  try {
    const now = statSync(path);
    return now.ino === before.ino && now.size === before.size && now.mtimeMs === before.mtimeMs ? null : "the PCM changed meanwhile";
  } catch (error) {
    if (errno(error) === "ENOENT") return "the PCM is gone";
    throw error;
  }
}

// The PCM with a WAV header in front, for the codec.
async function writeWav(pcm: FileHandle, size: number, path: string): Promise<void> {
  const out = await open(path, "wx");
  try {
    await out.write(wavHeader(size), 0, 44, 0);
    const buf = Buffer.alloc(Math.min(CHUNK, size));
    for (let at = 0; at < size;) {
      const { bytesRead } = await pcm.read(buf, 0, Math.min(buf.length, size - at), at);
      if (bytesRead === 0) throw new Error("the PCM got shorter while it was read");
      await out.write(buf, 0, bytesRead, 44 + at);
      at += bytesRead;
    }
  } finally {
    await out.close();
  }
}

/** Null when the decoded WAV's samples are exactly the PCM's bytes, otherwise what differs. */
async function differsFrom(wavPath: string, pcm: FileHandle, size: number): Promise<string | null> {
  const wav = await open(wavPath, "r");
  try {
    const head = Buffer.alloc(65_536);
    const { bytesRead } = await wav.read(head, 0, head.length, 0);
    const data = wavData(head.subarray(0, bytesRead));
    if (data.size !== size) return `the FLAC decodes to ${data.size} bytes, the PCM has ${size}`;
    if ((await wav.stat()).size < data.offset + size) return "the decoded WAV is cut short";
    const a = Buffer.alloc(Math.min(CHUNK, size)), b = Buffer.alloc(a.length);
    for (let at = 0; at < size;) {
      const n = Math.min(a.length, size - at);
      const [ra, rb] = await Promise.all([wav.read(a, 0, n, data.offset + at), pcm.read(b, 0, n, at)]);
      if (ra.bytesRead !== n || rb.bytesRead !== n) return `short read at byte ${at} while comparing`;
      if (!a.subarray(0, n).equals(b.subarray(0, n))) return `the FLAC decodes to different audio near byte ${at}`;
      at += n;
    }
    return null;
  } finally {
    await wav.close();
  }
}

type StreamResult = { done: CompressedStream } | { kept: KeptStream } | { failed: string } | { skipped: string; stop: boolean };

// The record goes into the directory only in the turn that checked it is still the one the job started in.
function recordNow(dir: string, name: string, entry: { stream?: CompressedStream; kept?: KeptStream }, log: Log): void {
  try {
    record(dir, entry);
  } catch (error) {
    log(`could not update ${COMPRESSED_FILE} of ${name}: ${String(error)}`);
  }
}

// Why the volume has too little room to work on a stream of `size` bytes (its WAV and its FLAC), or null.
function tooLittleRoom(size: number, o: CompressOptions): string | null {
  const free = o.free?.() ?? null;
  return free !== null && free < 2 * size + MARGIN_BYTES ? `only ${mb(free)} MB free, too little room to work in` : null;
}

// Why a PCM of this size is kept without a try, or null.
const unfit = (size: number): string | null => (size % 2 !== 0 ? "not whole 16-bit samples" : null);

/**
 * Null when the FLAC decodes to exactly the PCM's bytes, otherwise why not. A FLAC that cannot be decoded or checked is
 * not proven lossless, and would fail the same way next time: that is a difference too. Only a full disk is thrown.
 */
async function verify(flacPath: string, pcm: FileHandle, size: number, check: string, o: CompressOptions): Promise<string | null> {
  try {
    await (o.codec ?? flacCodec).decode(flacPath, check);
    return await differsFrom(check, pcm, size);
  } catch (error) {
    if (isDiskFull(error) || tooLittleRoom(size, o) !== null) throw error;
    return `the FLAC could not be decoded and compared: ${String(error)}`;
  } finally {
    await rm(check, { force: true });
  }
}

async function compressStream(dir: string, identity: Stats, key: string, work: string, o: CompressOptions): Promise<StreamResult> {
  const name = basename(dir);
  const pcmPath = join(dir, `${key}.pcm`);
  const target = join(dir, `${key}.flac`);
  let pcm: FileHandle;
  try {
    pcm = await open(pcmPath, "r");
  } catch (error) {
    if (errno(error) === "ENOENT") return { skipped: "the PCM is gone", stop: false };
    throw error;
  }
  const flac = join(work, `${key}.flac`);
  try {
    const before = await pcm.stat();
    if (before.size < MIN_PCM_BYTES) return { skipped: before.size === 0 ? "empty" : "too short to gain from FLAC", stop: false };
    // A FLAC already in place is checked instead of making a new one, and never replaced.
    const existing = existsSync(target);
    let differs = unfit(before.size);
    if (differs === null) {
      const room = tooLittleRoom(before.size, o);
      if (room !== null) return { skipped: room, stop: true };
      try {
        if (!existing) {
          const wav = join(work, "in.wav");
          await writeWav(pcm, before.size, wav);
          await (o.codec ?? flacCodec).encode(wav, flac);
          await rm(wav, { force: true });
        }
        differs = await verify(existing ? target : flac, pcm, before.size, join(work, "check.wav"), o);
      } catch (error) {
        // Not a verdict on the audio: the PCM stays and is tried again on the next run. Only a directory that moved
        // (every later path points into the next part) or a lack of room (every later stream needs room too) ends the
        // job.
        const gone = moved(dir, identity);
        if (gone !== null) return { skipped: gone, stop: true };
        const room = isDiskFull(error) ? `too little room: ${String(error)}` : tooLittleRoom(before.size, o);
        return room !== null ? { skipped: room, stop: true } : { failed: String(error) };
      }
    }
    if (differs !== null && existing) differs = `a ${key}.flac is already there and is not this PCM, both kept: ${differs}`;
    // The FLAC's data reaches the disk before anything depends on it (the check read it back from the page cache).
    if (differs === null) await (o.durability ?? fsyncDurability).file(existing ? target : flac);
    // From here to the unlink nothing awaits: ingest runs on this event loop too, so between these checks and the
    // unlink the directory cannot be renamed nor the PCM appended to.
    const why = moved(dir, identity) ?? notCompressible(dir);
    if (why !== null) return { skipped: why, stop: true };
    if (differs !== null) {
      rmSync(flac, { force: true });
      const kept = { key, pcmBytes: before.size, why: differs };
      recordNow(dir, name, { kept }, o.log);
      return { kept };
    }
    const changed = samePcm(pcmPath, before);
    if (changed !== null) return { skipped: changed, stop: false };
    if (!existing) {
      try {
        linkSync(flac, target); // unlike a rename, fails rather than replace a FLAC that appeared meanwhile
      } catch (error) {
        if (errno(error) === "EEXIST") return { skipped: `a ${key}.flac appeared meanwhile`, stop: false };
        throw error;
      }
    }
    // A crash from here to the unlink leaves both files: the next run finds this FLAC equal to the PCM. The link is on
    // disk before the PCM goes (synchronously: still no await).
    (o.durability ?? fsyncDurability).dir(dir);
    const done = { key, pcmBytes: before.size, flacBytes: statSync(target).size };
    unlinkSync(pcmPath);
    recordNow(dir, name, { stream: done }, o.log);
    return { done };
  } finally {
    await pcm.close();
  }
}

/**
 * Compresses every raw stream of one finished call directory, one after another. `skipped`: why nothing was tried;
 * `stopped`: why the job ended before its last stream (the rest is tried on the next run); `failed`: streams left
 * for the next run while the job went on.
 */
export async function compressCall(dir: string, o: CompressOptions): Promise<CompressOutcome> {
  const outcome: CompressOutcome = { streams: [], kept: [], failed: [], skipped: null, stopped: null };
  const name = basename(dir);
  let identity: Stats;
  try {
    outcome.skipped = notCompressible(dir);
    if (outcome.skipped !== null) return outcome;
    identity = statSync(dir);
  } catch (error) {
    return { ...outcome, skipped: String(error) };
  }
  const work = join(dir, WORK_DIR);
  try {
    rmSync(work, { recursive: true, force: true }); // left by a job the service did not live to finish
    mkdirSync(work);
    for (const key of rawStreams(dir)) {
      let result: StreamResult;
      try {
        const gone = moved(dir, identity); // reopened between two streams: their paths now name the next part's files
        result = gone !== null ? { skipped: gone, stop: true } : await compressStream(dir, identity, key, work, o);
      } catch (error) {
        // A failed read or commit: the PCM stays and is tried again on the next run; the job goes on with the next
        // stream unless the directory moved or the disk is full.
        const gone = moved(dir, identity);
        result = gone !== null ? { skipped: gone, stop: true } : isDiskFull(error) ? { skipped: `too little room: ${String(error)}`, stop: true } : { failed: String(error) };
      } finally {
        rmSync(join(work, "in.wav"), { force: true });
        rmSync(join(work, "check.wav"), { force: true });
        rmSync(join(work, `${key}.flac`), { force: true });
      }
      if ("done" in result) outcome.streams.push(result.done);
      else if ("kept" in result) {
        outcome.kept.push(result.kept);
        o.log(`kept the PCM of ${name}/${key}: ${result.kept.why}`);
      } else if ("failed" in result) {
        outcome.failed.push({ key, why: result.failed });
        o.log(`could not compress ${name}/${key}, tried again on the next run: ${result.failed}`);
      } else if (result.stop) {
        outcome.stopped = result.skipped;
        break;
      }
    }
  } catch (error) {
    outcome.stopped = String(error);
  } finally {
    // A reopened directory has no `.flac-work` at this path; the renamed one's is cleaned when it is compressed.
    rmSync(work, { recursive: true, force: true });
  }
  return outcome;
}

/** One compression job at a time, for the whole service. */
export class Compressor {
  private readonly queue: string[] = [];
  private running: Promise<void> | null = null;
  current: string | null = null;

  constructor(private readonly o: CompressOptions) {}

  /** A call just finished: it goes ahead of the backlog. */
  request(dir: string): void {
    if (dir === this.current || this.queue.includes(dir)) return;
    this.queue.unshift(dir);
    this.start();
  }

  /** Queues every finished call directory that still holds raw PCM, oldest recording first. */
  sweep(callsDir: string): void {
    if (!existsSync(callsDir)) return;
    const found: { dir: string; start: number }[] = [];
    for (const name of readdirSync(callsDir)) {
      if (callId(name) === null) continue;
      const dir = join(callsDir, name);
      if (dir === this.current || this.queue.includes(dir)) continue;
      try {
        if (!statSync(dir).isDirectory() || notCompressible(dir) !== null || rawStreams(dir).length === 0) continue;
        found.push({ dir, start: recordingStart(dir, readJson<DoneFile>(join(dir, "done.json")) ?? {}) ?? Number.MAX_SAFE_INTEGER });
      } catch (error) {
        this.o.log(`compression skipped ${name}: ${String(error)}`); // changing under us: the next run sees it
      }
    }
    found.sort((a, b) => a.start - b.start || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
    this.queue.push(...found.map((f) => f.dir));
    this.start();
  }

  /** Resolves once the queue is empty. */
  async idle(): Promise<void> {
    while (this.running !== null) await this.running;
  }

  status(): { current: string | null; queued: number } {
    return { current: this.current, queued: this.queue.length };
  }

  private start(): void {
    if (this.running !== null) return;
    // An unhandled rejection ends a Bun process: nothing here may reach the top.
    this.running = this.drain()
      .catch((error) => this.o.log(`compression stopped: ${String(error)}`))
      .finally(() => {
        this.running = null;
        if (this.queue.length > 0) this.start(); // queued between the last turn of the loop and here
      });
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const dir = this.queue.shift()!;
      this.current = dir;
      try {
        const r = await compressCall(dir, this.o);
        const pcm = r.streams.reduce((n, s) => n + s.pcmBytes, 0), flac = r.streams.reduce((n, s) => n + s.flacBytes, 0);
        if (r.streams.length > 0) this.o.log(`compressed the audio of ${basename(dir)}: ${r.streams.length} stream(s), ${mb(pcm)} MB of PCM -> ${mb(flac)} MB of FLAC, checked byte for byte`);
        if (r.stopped !== null) this.o.log(`compression of ${basename(dir)} stopped, the rest waits for the next run: ${r.stopped}`);
      } finally {
        this.current = null;
      }
    }
  }
}
