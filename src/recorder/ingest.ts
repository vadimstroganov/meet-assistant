// Loopback ingest: each stream's PCM batches are appended to `<key>.pcm` with one line of metadata per batch in
// `<key>.jsonl`, and the page's events to `events.jsonl`.
//
// Nothing is ever refused for being incomplete: a missing batch is a hole the transcript marks, never a reason to drop
// a call. What is refused is malformed (400: the tab keeps retrying it until its buffer evicts it; nothing the
// extension sends today is malformed) or cannot be stored right now (507 when the disk is full, the page keeps it and
// resends). A page that comes back to life after its call was finished (Rejoin in the same tab, speech after a
// missed leave) continues as the next part in a fresh directory (see parts.ts). What only looks like that does not:
// a batch the finished part already holds (a duplicate), audio from before its end (a late backlog) and its own join
// sent again are acknowledged without opening a part.
//
// Exact digital silence (a muted microphone, an unused playback slot: about half of a group call's streams) is kept as
// its index line alone, marked `"zero": true`, with `offset` at the current end of the PCM file and no bytes. A
// reader that wants samples skips those lines; `samples`, `t0` and `rms` stay as for any batch.
//
// Nothing is ever appended to a stream whose `.pcm` is no longer the file its index points into: one compressed to
// `<key>.flac`, or one whose audio was deleted (pruned, expired, by hand). A new `.pcm` would start at offset 0 under
// lines that meant the old bytes, and the transcript would silently read the wrong audio. That also holds after
// done.json was removed by hand to finish a call again: the markers of what was done to its audio stay.

import {
  appendFileSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, truncateSync,
  writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { callTitle } from "../../extension/src/shared";
import { storedCaptionItems } from "./channel-captions";
import { readJson, readLines, writeJsonAtomic, type Log } from "./files";
import { carriedJoin, continuation, joinCode, meetingChange } from "./parts";
import { STREAM_INDEX, VOICE_RMS, type CallNext } from "./pipeline";
import { createRecordingDirectory } from "./recording-id";
import { setTitle, type RetitleListener } from "./transcript-file";

export { VOICE_RMS };

/** A page id (a call directory still being recorded) or a stream key. */
export const ID = /^[a-z0-9-]{1,80}$/;
const KINDS = new Set(["self", "source", "mix"]);
export const MAX_SAMPLES = 160_000; // 10 s at 16 kHz; the page sends 2 s batches
const ZEROS = Buffer.alloc(MAX_SAMPLES * 2);
const NO_BYTES = new Uint8Array(0);
// A directory with any of these is closed to new audio: finished, or its audio was pruned, compressed or deleted after
// a finish (compress.ts, finish.ts and retention.ts write the last three; kept here as names to avoid an import cycle).
const CLOSED_BY = ["done.json", "audio-pruned.json", "audio-compressed.json", "audio-deleted.json"];

export interface PcmMeta { page: string; key: string; kind: string; seq: number; sampleRate: number; t0: number; samples: number; rms: unknown[]; zero?: unknown }
export interface StoredEvent { page: string; t: number; name: string; data: Record<string, unknown>; received?: number }
// lastVoice, not last batch: after Meet's leave the tab stays open and its audio graph keeps sending silence. Someone
// speaking is voice in a batch or a caption from Meet's channel: a same-room speaker (adaptive audio) or a remote
// capture Meet broke leaves the streams silent while the captions carry the words.
// endedAt is when the service received the leave; endedT the page's own time of it, which the audio's t0 is on.
// lastBacklog is when the last batch of the call itself arrived late: a tab replaying what it kept through an outage
// (its audio ended long before it arrived), or audio from before the leave that arrived after it; lastDeepBacklog the
// same for a batch over a minute late (the tab's own buffer, replayed in bursts with pauses between them). Once the
// leave is known, only audio from before it counts: what the tab sends after it is never the call's tail. The
// finisher waits for both to stop (finish.ts BACKLOG_QUIET_MS, at most MAX_BACKLOG_HOLD_MS, MAX_LEFT_BACKLOG_HOLD_MS
// once the leave is known), so a call is not finished while its audio still comes. `joined`: the page joined its call
// (a call.joined event), which, with no leave after it, makes the call one being recorded even while its tab delivers
// nothing (recording()). `inCallAt`: when the tab last said it was in the call (inCallReport), which lets the
// finisher wait out a longer silence (a break in a workshop, finish.ts IN_CALL_SILENT_MS); a leave or a pause drops it.
// `lastBatch`: when the last batch of the page was stored, silence included: the finisher holds a call only while its
// page's audio still comes (every live stream sends a batch every 2 s). `otherMeeting`: when the directory received a
// join to another meeting (Meet moved the tab on without a page load, parts.ts meetingChange): the call before it is
// over then, however the other meeting goes on in the same directory (its tab in that call included), and the finisher
// makes that meeting a part of its own.
export interface Activity {
  lastVoice: number; endedAt: number | null; endedT?: number | null; lastBacklog?: number; lastDeepBacklog?: number; joined?: boolean; inCallAt?: number;
  lastBatch?: number; otherMeeting?: number | null;
}
export interface DiskGate { critical(): boolean }

/**
 * A finished part's record of the voiced batches that arrived after it was finished, from before its end, and were
 * acknowledged without being stored (Ingest.lateForClosed): one JSON line per batch, its key, seq and time.
 */
export const LATE_AUDIO = "late-audio.jsonl";

/**
 * The streams a finished part did not transcribe because a stream it did carries their voice (a duplicate, the speaker
 * mixes the per-person streams covered, or the other way round; debug.json `coveredStreams`): nothing of them that
 * arrives late is missing from the transcript. None for a part finished before debug.json said.
 */
function coveredStreams(dir: string): Set<string> {
  const covered = readJson<{ coveredStreams?: unknown }>(join(dir, "debug.json"))?.coveredStreams;
  return new Set(Array.isArray(covered) ? covered.filter((key): key is string => typeof key === "string") : []);
}

/** A batch whose audio ended this long before it arrived was held back by the tab (an outage, a worker restart). */
export const LATE_MS = 10_000;
/** ...and this long before: replayed from the page realm's own buffer, which sends in bursts. */
export const DEEP_LATE_MS = 60_000;

const batchEnd = (b: { t0: number; samples: number; sampleRate: number }): number => b.t0 + (b.samples / b.sampleRate) * 1000;

/**
 * How late a batch received at `received` is: 0 on time; 1 part of a backlog (late, or from before a leave that already
 * arrived); 2 over a minute late. After a leave (`endedT`, the page's time of it) a batch that starts at or after it is
 * never a backlog, however late it arrives: a stream whose clock lags, or a tab left open after Leave that keeps sending
 * silence late, must not hold the finish forever.
 */
export function backlogLevel(b: { t0: number; samples: number; sampleRate: number }, received: number, endedT: number | null | undefined): 0 | 1 | 2 {
  const late = received - batchEnd(b);
  if (typeof endedT === "number") {
    if (b.t0 >= endedT) return 0;
    return late > DEEP_LATE_MS ? 2 : 1;
  }
  if (late > DEEP_LATE_MS) return 2;
  return late > LATE_MS ? 1 : 0;
}

function noteBacklog(state: Activity, level: 0 | 1 | 2, received: number): void {
  if (level >= 1) state.lastBacklog = Math.max(state.lastBacklog ?? 0, received);
  if (level === 2) state.lastDeepBacklog = Math.max(state.lastDeepBacklog ?? 0, received);
}

// The times of the caption revisions a meet.captions event carries (someone spoke); none for any other event. As the
// page stored them: one flush is too few to measure Meet's clock against the page's (captionClock).
const captionTimes = (e: { name: string; data?: unknown }): number[] =>
  e.name === "meet.captions" && typeof e.data === "object" && e.data !== null
    ? storedCaptionItems([{ t: 0, name: e.name, data: e.data as Record<string, unknown> }]).map((i) => i.t)
    : [];

/**
 * When a `dom.health` event says the tab is in its call: the relay sends one a minute while it is (names-watch.ts),
 * `leave: true` when Meet's leave control is on screen. A `call.joined` says as much (a Rejoin after a Leave clicked by
 * accident, a resume): the tab has just joined, and its next report comes up to a minute later. The event's own time,
 * never later than its arrival: one the relay held back through an outage says nothing about now. Null for any other
 * event, for a report without the control (a re-render; a call really left sends its call.ended within seconds), and
 * for the join a next part carries forward (parts.ts carriedJoin): dated at the voice that reopened the page, with the
 * old join's arrival, it says nothing about the tab being in a call then.
 */
export function inCallReport(e: { name: string; t?: unknown; data?: unknown }, received: number): number | null {
  if (typeof e.t !== "number" || !Number.isFinite(e.t)) return null;
  if (e.name === "call.joined") return carriedJoin(e as { name: string; data?: Record<string, unknown> | null }) ? null : Math.min(e.t, received);
  if (e.name !== "dom.health") return null;
  const data = e.data as { leave?: unknown } | null | undefined;
  return typeof data === "object" && data !== null && data.leave === true ? Math.min(e.t, received) : null;
}

/** Captions follow their words by up to 3 s (attribution.ts estimateLag), and a word's stretch starts 1.5 s before. */
const CAPTION_LEAD_MS = 5_000;

// A client may send digital silence without its bytes (`zero: true` and an empty body).
const zeroFlag = (meta: { zero?: unknown }): boolean => meta.zero === true || meta.zero === 1;

/** Why a batch is malformed, or null. Such a batch can never be stored, so it gets a 400. */
export function pcmProblem(meta: unknown, bodyLength: number): string | null {
  if (typeof meta !== "object" || meta === null) return "bad meta";
  const m = meta as Partial<Record<keyof PcmMeta, unknown>>;
  if (typeof m.page !== "string" || !ID.test(m.page) || typeof m.key !== "string" || !ID.test(m.key) || !KINDS.has(m.kind as string)) return "bad meta";
  if (!Number.isInteger(m.seq) || !Number.isFinite(m.t0) || !Array.isArray(m.rms)) return "bad meta";
  const samples = m.samples;
  if (typeof samples !== "number" || !Number.isInteger(samples) || samples < 1 || samples > MAX_SAMPLES) return "bad meta";
  if (bodyLength !== (zeroFlag(m) ? 0 : samples * 2)) return "length mismatch";
  return null;
}

// Compared natively against a buffer of zeros: a 2 s batch is 64 KB and arrives about 5 times a second per call.
export const isSilent = (body: Uint8Array): boolean =>
  body.length <= ZEROS.length && Buffer.from(body.buffer, body.byteOffset, body.byteLength).equals(ZEROS.subarray(0, body.byteLength));

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

const hasLines = (path: string): boolean => {
  try {
    const s = statSync(path);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
};

// Best effort: the write that failed may have been cut short, or the file may never have been created.
function truncateBack(path: string, size: number): void {
  try {
    if (existsSync(path)) truncateSync(path, size);
  } catch {
    // nothing more to do; offsets come from the file size, so the index stays readable
  }
}

// Per-utterance and per-message traffic stays in events.jsonl only.
const QUIET_EVENTS = new Set(["cap", "graph.connect", "dc.sample", "meet.captions", "meet.chat", "chat"]);

const diskFull = (): Response => new Response("disk_full", { status: 507 });

/** Where the next part of a call cut into parts is built, inside the call's directory, until it takes the page's place. */
export const NEXT_PART_DIR = ".next-part";
/**
 * What the part being finished keeps of its own audio of a stream its next part takes whole (Ingest.prepareNext), inside
 * the call's directory until that part replaces its own files with it (keepOwn).
 */
export const OWN_PART_DIR = ".own-part";

/**
 * The next part of a call, built and waiting to take the page's directory (Ingest.prepareNext, continueWith); the part
 * before it is to be kept as `previous` (`<page>~n`, the name its part.json gives). `meetingPart`: its number within
 * its meeting, when that differs from `part` (another meeting joined in the same tab starts again at 1).
 */
export interface PreparedPart { page: string; dir: string; part: number; meetingPart?: number; previous: string; next: CallNext }

// part.json: the part's number (its id), the directory of the part before it and, when it differs, its number within
// its meeting (its title).
const partFile = (part: number, meetingPart: number | undefined, previous: string) =>
  meetingPart === undefined || meetingPart === part ? { part, previous } : { part, meetingPart, previous };

interface IndexLine { seq: number; t0: number; samples: number; sampleRate: number; offset: number; zero?: boolean }

const bytesOf = (lines: readonly IndexLine[]): number => lines.reduce((n, b) => n + (b.zero ? 0 : b.samples * 2), 0);

// One stream's lines from `from` on, into the next part's directory: the bytes of each copied into a .pcm of its own
// (offsets renumbered, zero batches keep their line alone, as ingest stores them). A stream a finished call keeps as
// FLAC (finished again by hand) is linked whole, its lines keeping their offsets into it, as the pipeline reads them.
function copyStream(from: string, to: string, key: string, lines: IndexLine[]): void {
  const pcm = join(from, `${key}.pcm`);
  const flac = join(from, `${key}.flac`);
  let out = lines;
  if (existsSync(pcm)) {
    out = [];
    const src = openSync(pcm, "r");
    const dst = openSync(join(to, `${key}.pcm`), "w");
    try {
      let size = 0;
      for (const b of lines) {
        const bytes = b.zero ? 0 : b.samples * 2;
        if (bytes > 0) {
          // A short read (a .pcm cut short) leaves zeros, as the pipeline reading it would.
          const buf = Buffer.alloc(bytes);
          readSync(src, buf, 0, bytes, b.offset);
          writeSync(dst, buf, 0, bytes);
        }
        out.push({ ...b, offset: size });
        size += bytes;
      }
    } finally {
      closeSync(src);
      closeSync(dst);
    }
  } else if (existsSync(flac)) {
    try {
      linkSync(flac, join(to, `${key}.flac`));
    } catch {
      copyFileSync(flac, join(to, `${key}.flac`));
    }
  }
  writeFileSync(join(to, `${key}.jsonl`), `${out.map((b) => JSON.stringify(b)).join("\n")}\n`);
}

// One stream's file given to the next part whole instead: a link, no byte copied, its lines from `from` on keeping their
// offsets into it (it goes on growing there), and a copy of the bytes of the part's own lines (`mine`) into `own`, which
// replaces the part's file once the next part took the page's place (keepOwn): a stream that has none of them is the
// next part's alone. False when the file cannot be linked (it is copied then).
function handOver(from: string, to: string, own: string, key: string, lines: IndexLine[], mine: IndexLine[]): boolean {
  const pcm = join(from, `${key}.pcm`);
  if (!existsSync(pcm)) return false;
  try {
    linkSync(pcm, join(to, `${key}.pcm`));
  } catch {
    return false;
  }
  writeFileSync(join(to, `${key}.jsonl`), `${lines.map((b) => JSON.stringify(b)).join("\n")}\n`);
  mkdirSync(own, { recursive: true });
  if (mine.length > 0) copyStream(from, own, key, mine);
  else writeFileSync(join(own, `${key}.jsonl`), "");
  return true;
}

export class Ingest {
  readonly activity = new Map<string, Activity>();
  private readonly seen = new Map<string, Set<number>>();
  // When this process last received anything for a page (a batch or an event): what the not_joined cleanup asks.
  private readonly heard = new Map<string, number>();
  // When this process last stored a batch of a page (not an ignored or a repeated one): what "recording now" means.
  private readonly stored = new Map<string, number>();
  private readonly deleted = new Map<string, number>();
  private removalNames: ReadonlySet<string> = new Set();

  constructor(private readonly o: {
    callsDir: string;
    disk: DiskGate;
    log: Log;
    /** Told after a published call was renamed (the daemon updates its database row). */
    onRetitled?: RetitleListener;
  }) {}

  /** When this process last received a batch or an event for the page, or null. */
  lastHeard(page: string): number | null {
    return this.heard.get(page) ?? null;
  }

  /**
   * The calls being recorded right now: the pages that stored a batch in the last `windowMs` and are not finished (no
   * done.json), silence included (a muted call still sends its zero batches; a batch acknowledged as ignored, a tab
   * left open on a finished call, does not count), and the pages whose call was joined and not left, however quiet
   * their tab is (a stalled worker, a tab held back by the browser), unless the finisher has taken them up already
   * (attempts.json) or they were last heard from `openCapMs` ago or earlier (a stale directory holds nothing back).
   */
  recording(now: number, windowMs: number, openCapMs = 0): string[] {
    const pages = new Set<string>();
    for (const [page, at] of this.stored) {
      if (now - at >= windowMs) this.stored.delete(page);
      else if (!this.isDone(page)) pages.add(page);
    }
    for (const [page, state] of this.activity) {
      if (pages.has(page) || state.joined !== true || state.endedAt !== null) continue;
      const last = Math.max(state.lastVoice, this.heard.get(page) ?? 0);
      if (now - last >= openCapMs) continue;
      const dir = join(this.o.callsDir, page);
      if (!existsSync(dir) || this.isDone(page) || existsSync(join(dir, "attempts.json"))) continue;
      pages.add(page);
    }
    return [...pages].sort();
  }

  /** Drops everything kept in memory about a page whose directory was removed (retention.ts not_joined cleanup). */
  forget(page: string): void {
    this.activity.delete(page);
    this.heard.delete(page);
    this.stored.delete(page);
    const dir = join(this.o.callsDir, page);
    for (const key of [...this.seen.keys()]) if (key.startsWith(`${dir}/`)) this.seen.delete(key);
  }

  /**
   * Ignores the deleted call's unacknowledged tab buffer, which is normally resent within seconds. Memory only: a
   * restart between deletion and that delivery is an accepted gap. A later join in the same tab records as usual.
   */
  drop(page: string, at: number): void {
    for (const [name, time] of this.deleted) if (time < at - 24 * 3600_000) this.deleted.delete(name);
    this.deleted.set(page, Math.max(at, this.deleted.get(page) ?? -Infinity));
  }

  reserveRemovalNames(names: ReadonlySet<string>): void {
    this.removalNames = names;
  }

  private occupied(name: string): boolean {
    return this.removalNames.has(name) || lstatSync(join(this.o.callsDir, name), { throwIfNoEntry: false }) !== undefined;
  }

  private canWrite(page: string): boolean {
    if (this.removalNames.has(page)) return false;
    return lstatSync(join(this.o.callsDir, page), { throwIfNoEntry: false })?.isDirectory() !== false;
  }

  // The page's activity, rebuilt from its files after a restart when the directory is already there.
  private liveState(page: string): Activity {
    const known = this.activity.get(page);
    if (known !== undefined) return known;
    return existsSync(join(this.o.callsDir, page)) ? this.activityOf(page) : this.stateOf(page);
  }

  private stateOf(page: string): Activity {
    let state = this.activity.get(page);
    if (state === undefined) {
      state = { lastVoice: Date.now(), endedAt: null };
      this.activity.set(page, state);
    }
    return state;
  }

  isDone(page: string): boolean {
    return existsSync(join(this.o.callsDir, page, "done.json"));
  }

  // Finished, or finished once and being finished again by hand (done.json removed after its audio was worked on).
  private isClosed(page: string): boolean {
    const dir = join(this.o.callsDir, page);
    return CLOSED_BY.some((file) => existsSync(join(dir, file)));
  }

  // The stream's audio is no longer a `.pcm` its index points into: compressed, or gone while the index has lines.
  private sealed(page: string, key: string): boolean {
    const dir = join(this.o.callsDir, page);
    return existsSync(join(dir, `${key}.flac`)) || (!existsSync(join(dir, `${key}.pcm`)) && hasLines(join(dir, `${key}.jsonl`)));
  }

  // A closed page that comes back to life keeps its published part and continues in a fresh directory as the next
  // part (see parts.ts for what that part starts with and how it is numbered and timed; `joined`, the meeting of the
  // join that reopens it, null when voice or captions do, says whether that is another meeting). The caller has checked
  // that the directory is closed to new audio. One being finished again by hand (no done.json) is kept as it is and is
  // not finished again by itself: the log says so.
  private reopen(page: string, startedAt: number, joined: { code: string | null } | null): void {
    const dir = join(this.o.callsDir, page);
    const redo = !existsSync(join(dir, "done.json"));
    let n = 1;
    while (this.occupied(`${page}~${n}`)) n++;
    const previous = `${dir}~${n}`;
    const numbers = readJson<{ part?: number; meetingPart?: number }>(join(dir, "part.json"));
    const { part, meetingPart, newMeeting, seed } = continuation({
      previousPart: numbers?.part ?? 1,
      previousMeetingPart: numbers?.meetingPart,
      previousStatus: readJson<{ status?: string }>(join(dir, "done.json"))?.status ?? null,
      previousEvents: readLines<StoredEvent>(join(dir, "events.jsonl")),
      lateEvents: readLines<StoredEvent>(join(dir, "late-events.jsonl")),
      startedAt,
      byJoin: joined !== null,
      ...(joined === null ? {} : { joinCode: joined.code }),
    });
    renameSync(dir, previous);
    for (const key of [...this.seen.keys()]) if (key.startsWith(`${dir}/`)) this.seen.delete(key);
    createRecordingDirectory(dir);
    writeJsonAtomic(join(dir, "part.json"), partFile(part, meetingPart, `${page}~${n}`));
    if (seed.length > 0) writeFileSync(join(dir, "events.jsonl"), `${seed.map((e) => JSON.stringify(e)).join("\n")}\n`);
    this.activity.set(page, { lastVoice: Date.now(), endedAt: null });
    this.o.log(`reopened ${page} as part ${part}${newMeeting ? ", another meeting joined in the same tab" : ""} (earlier part kept as ${page}~${n})`);
    if (redo) this.o.log(`${page}~${n} has no done.json (being finished again by hand, or a stream's audio is gone): it is kept as it is and not finished by itself`);
  }

  /**
   * The next part of a call its finish found going on past the part it ends (pipeline.ts callEnd `next`: after a night
   * or a weekend asleep the user rejoined or Meet came back, or the call outlasted the longest part), built in
   * `<dir>/.next-part` before that part is recorded: every batch that ends after `next.from` and the events from then
   * on, after the seed of parts.ts, numbered after the part being finished (`previous`). Of each stream only the
   * smaller side is copied, synchronously: the next part's batches into a file of its own, or, when the part's own are
   * fewer bytes (a short meeting before a night asleep, the longest part before a longer rest), those into
   * `.own-part` while the next part takes the stream's file whole (handOver). So a call cut again and again (past the
   * longest part every 12 h) copies each byte at most once, not the rest of the call at every cut. The directory itself
   * is left as it is. Throws when that cannot be written (a full disk): the finish fails and is tried again, rather than
   * publish the part with the rest of the call stranded behind its end.
   */
  prepareNext(page: string, next: CallNext, previous: { part: number; status: string; meetingPart?: number }): PreparedPart {
    const dir = join(this.o.callsDir, page);
    const to = join(dir, NEXT_PART_DIR);
    const own = join(dir, OWN_PART_DIR);
    // What an attempt that failed before its finish left; that this call cannot remove is a failed finish, tried again.
    for (const path of [to, own]) rmSync(path, { recursive: true, force: true });
    createRecordingDirectory(to);
    try {
      let n = 1;
      while (this.occupied(`${page}~${n}`)) n++;
      const events = readLines<StoredEvent>(join(dir, "events.jsonl"));
      const after = (e: StoredEvent): boolean => typeof e.t === "number" && e.t >= next.from;
      const { part, meetingPart, seed } = continuation({
        previousPart: previous.part,
        previousMeetingPart: previous.meetingPart,
        previousStatus: previous.status,
        previousEvents: events.filter((e) => !after(e)),
        lateEvents: events.filter(after),
        startedAt: next.from,
        byJoin: next.byJoin,
      });
      writeJsonAtomic(join(to, "part.json"), partFile(part, meetingPart, `${page}~${n}`));
      if (seed.length > 0) writeFileSync(join(to, "events.jsonl"), `${seed.map((e) => JSON.stringify(e)).join("\n")}\n`);
      // A kept call's part keeps every byte of its streams as they are (keep-audio: prune, compression and retention
      // leave it alone, and so does this).
      const keep = existsSync(join(dir, "keep-audio"));
      for (const file of readdirSync(dir)) {
        if (!STREAM_INDEX.test(file)) continue;
        const key = file.slice(0, -".jsonl".length);
        const all = readLines<IndexLine>(join(dir, file));
        const lines = all.filter((b) => batchEnd(b) > next.from);
        if (lines.length === 0) continue;
        const mine = all.filter((b) => b.t0 < next.from);
        if (!keep && bytesOf(lines) > bytesOf(mine) && handOver(dir, to, own, key, lines, mine)) continue;
        copyStream(dir, to, key, lines);
      }
      return { page, dir: to, part, ...(meetingPart === part ? {} : { meetingPart }), previous: `${page}~${n}`, next };
    } catch (error) {
      this.discardNext({ dir: to });
      throw error;
    }
  }

  /**
   * Drops a next part that was prepared and will not be used (the finish failed after all), or that an attempt cut
   * short left (the service stopped before the part was recorded), with what the part kept of its own beside it: they
   * only hold copies of the page's own files, and links to them.
   */
  discardNext(prepared: Pick<PreparedPart, "dir">): void {
    for (const path of [prepared.dir, join(dirname(prepared.dir), OWN_PART_DIR)]) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch (error) {
        this.o.log(`could not remove ${path}: ${String(error)}`);
      }
    }
  }

  /**
   * The prepared next part takes the page's directory, right after the part before it was recorded (its done.json) and
   * in the same turn of the event loop, so no batch lands in between: that part is kept as `<page>~n`, as reopen()
   * keeps one, and the page goes on in the new directory, its activity read from it (a leave in it is due, a call
   * still going is not). Returns the directory the finished part is in now; if the move fails, the part stays where it
   * is, the next one in its `.next-part` (logged), and nothing is lost. A crash between done.json and the move leaves
   * the same, which the service takes up at its next start (recover()).
   */
  continueWith(prepared: PreparedPart): string {
    const previous = this.takeNext(prepared.page, prepared.part, prepared.meetingPart);
    if (previous === null) return join(this.o.callsDir, prepared.page);
    const iso = (t: number) => new Date(t).toISOString();
    const other = prepared.next.newMeeting ? ", another meeting joined in the same tab," : "";
    this.o.log(`${prepared.page} goes on as part ${prepared.part}${other} from ${iso(prepared.next.from)} (the part before, ended at ${iso(prepared.next.at)}, kept as ${basename(previous)})`);
    return previous;
  }

  // `<page>/.next-part` takes the page's directory as part `part` (`meetingPart` within its meeting, when that differs),
  // the part in it kept as `<page>~n` (returned), or null when the page's directory could not be moved (logged).
  private takeNext(page: string, part: number, meetingPart?: number): string | null {
    const dir = join(this.o.callsDir, page);
    if (!this.canWrite(page) || !lstatSync(join(dir, NEXT_PART_DIR), { throwIfNoEntry: false })?.isDirectory()) return null;
    let n = 1;
    while (this.occupied(`${page}~${n}`)) n++;
    const previous = `${dir}~${n}`;
    try {
      renameSync(dir, previous);
    } catch (error) {
      this.o.log(`could not go on with ${page} as part ${part}: ${String(error)}; it is kept in ${join(dir, NEXT_PART_DIR)}`);
      return null;
    }
    try {
      renameSync(join(previous, NEXT_PART_DIR), dir);
      writeJsonAtomic(join(dir, "part.json"), partFile(part, meetingPart, `${page}~${n}`));
    } catch (error) {
      this.o.log(`could not go on with ${page} as part ${part}: ${String(error)}; it is kept in ${join(previous, NEXT_PART_DIR)}`);
    }
    this.keepOwn(previous);
    for (const key of [...this.seen.keys()]) if (key.startsWith(`${dir}/`)) this.seen.delete(key);
    this.activity.delete(page);
    try {
      if (existsSync(dir)) this.activityOf(page);
    } catch (error) {
      this.o.log(`could not read the activity of ${page}: ${String(error)}`);
    }
    return previous;
  }

  /**
   * The part before a next part took the page's place keeps its own copy of each stream the next part took whole
   * (prepareNext, handOver): it replaces the file the two share, which is then the next part's alone, and the index,
   * which then holds only the part's own lines; a stream none of whose lines were its own leaves it. Each file is
   * replaced atomically, and what a crash leaves undone is done at the next start (recover()). A stream whose audio
   * is gone meanwhile (pruned, compressed) is left as it is.
   */
  private keepOwn(dir: string): void {
    const own = join(dir, OWN_PART_DIR);
    try {
      if (!lstatSync(own, { throwIfNoEntry: false })?.isDirectory()) return;
      for (const file of readdirSync(own)) {
        if (!STREAM_INDEX.test(file)) continue;
        const key = file.slice(0, -".jsonl".length);
        const shared = join(dir, `${key}.pcm`);
        if (!existsSync(shared)) continue;
        // A copy's file goes in before its index, a stream that leaves loses its index before its file, and the staged
        // index goes last of all: while it waits, the next start finishes the job whatever a crash cut short.
        if (hasLines(join(own, file))) {
          if (existsSync(join(own, `${key}.pcm`))) renameSync(join(own, `${key}.pcm`), shared);
          renameSync(join(own, file), join(dir, file));
        } else {
          rmSync(join(dir, file), { force: true });
          rmSync(shared, { force: true });
        }
      }
      rmSync(own, { recursive: true, force: true });
    } catch (error) {
      this.o.log(`${basename(dir)} could not keep its own copy of the audio its next part took (${OWN_PART_DIR}): ${String(error)}; it shares that audio until the next start`);
    }
  }

  /**
   * Takes up, at the service's start and before anything is received, the next part a finish cut short left behind (a
   * power loss or a SIGKILL between done.json and continueWith's moves, which nothing else can come between). A
   * finished page's directory that still holds its `.next-part` goes on in it, as continueWith would have; an earlier
   * part `<page>~n` that holds one while there is no `<page>` (the first move made, not the second) gives it the page's
   * place, the newest such part first. One that can take no place (another part took the page's name since) stays
   * where it is, logged: it only holds copies of that part's own files or links to them, and retention deletes it with
   * their audio. An earlier part still holding the copy of its own audio its next part left it (`.own-part`) puts it
   * in place (keepOwn).
   */
  recover(): void {
    let names: string[];
    try {
      names = readdirSync(this.o.callsDir);
    } catch {
      return; // no calls yet
    }
    const suffix = (name: string): number => Number(/~(\d+)$/u.exec(name)?.[1] ?? Infinity);
    for (const name of names.sort((a, b) => suffix(b) - suffix(a))) {
      const dir = join(this.o.callsDir, name);
      const page = name.replace(/~\d+$/u, "");
      try {
        if (!ID.test(page) || !this.canWrite(name) || !this.canWrite(page)) continue;
        if (name !== page) this.keepOwn(dir); // after the next part's move: a crash cut keepOwn short
        if (!lstatSync(join(dir, NEXT_PART_DIR), { throwIfNoEntry: false })?.isDirectory()) continue;
        const numbers = readJson<{ part?: unknown; meetingPart?: unknown }>(join(dir, NEXT_PART_DIR, "part.json"));
        const part = numbers?.part;
        if (typeof part !== "number") continue;
        // Another meeting joined in the same tab counts its parts from 1 (its title's number).
        const meetingPart = typeof numbers?.meetingPart === "number" ? numbers.meetingPart : undefined;
        if (name === page) {
          // Not recorded (the service stopped before done.json): the finish that runs it again builds its own.
          const status = readJson<{ status?: unknown }>(join(dir, "done.json"))?.status;
          if (status !== "published" && status !== "empty") continue;
          const previous = this.takeNext(page, part, meetingPart);
          if (previous !== null) this.o.log(`${page} goes on as part ${part}, which a finish cut short left in its ${NEXT_PART_DIR} (the part before kept as ${basename(previous)})`);
        } else if (!existsSync(join(this.o.callsDir, page))) {
          renameSync(join(dir, NEXT_PART_DIR), join(this.o.callsDir, page));
          writeJsonAtomic(join(this.o.callsDir, page, "part.json"), partFile(part, meetingPart, name));
          this.o.log(`${page} goes on as part ${part}, which a finish cut short left in ${name}/${NEXT_PART_DIR}`);
        } else {
          this.o.log(`${name} holds a next part a finish cut short left (${NEXT_PART_DIR}), but ${page} goes on without it: it is kept there`);
        }
      } catch (error) {
        this.o.log(`could not take up the next part left in ${name}: ${String(error)}`);
      }
    }
  }

  // A call the finisher took up as over whose finish failed (attempts.json waits for the next try), and that speaks
  // again live with no leave standing, was not over: the wait is dropped, so the call is neither listed as retrying nor
  // held back past its real end, and the tries made on a part of it do not use up the retries of the whole. Not after
  // a join to another meeting: that meeting speaking says nothing about the call before it, which was over, and its
  // retries keep their schedule (dropping the wait on every batch would run the failed finish again on every sweep).
  private goesOn(page: string, state: Activity): void {
    if (state.endedAt !== null || state.otherMeeting != null) return;
    const path = join(this.o.callsDir, page, "attempts.json");
    if (!existsSync(path)) return;
    try {
      rmSync(path, { force: true });
      this.o.log(`${page} speaks again after a finish that failed: the call goes on, its retry wait is dropped`);
    } catch (error) {
      this.o.log(`could not drop the retry wait of ${page}: ${String(error)}`);
    }
  }

  // The page time of a directory's last call.joined, or null.
  private lastJoin(dir: string): number | null {
    let t: number | null = null;
    for (const e of readLines<StoredEvent>(join(dir, "events.jsonl"))) if (e.name === "call.joined" && typeof e.t === "number") t = e.t;
    return t;
  }

  private callDir(page: string): string {
    const dir = join(this.o.callsDir, page);
    if (!existsSync(dir)) {
      mkdirSync(this.o.callsDir, { recursive: true });
      createRecordingDirectory(dir);
    }
    return dir;
  }

  // Rebuilt from disk on first use, so a batch retried across a service restart is not appended twice.
  private seqsOf(dir: string, key: string): Set<number> {
    const id = `${dir}/${key}`;
    let seqs = this.seen.get(id);
    if (seqs === undefined) {
      seqs = new Set(readLines<{ seq: number }>(join(dir, `${key}.jsonl`)).map((b) => b.seq));
      this.seen.set(id, seqs);
    }
    return seqs;
  }

  // A closed directory's call on the page's clock (the batches' t0 are on it). `end`: the end the pipeline found
  // (debug.json), else its last leave or pause; null when neither is known. `start`: the pipeline's start, or null.
  private closedBounds(dir: string): { start: number | null; end: number | null } {
    const debug = readJson<{ callStartMs?: unknown; callEndMs?: unknown }>(join(dir, "debug.json"));
    const known = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
    const start = known(debug?.callStartMs);
    const end = known(debug?.callEndMs);
    let ended: number | null = null;
    for (const e of readLines<StoredEvent>(join(dir, "events.jsonl"))) {
      if ((e.name === "call.ended" || e.name === "capture.stopped") && typeof e.t === "number") ended = e.t;
      else if (e.name === "call.joined") ended = null;
    }
    // A leave that stands closes the part even where the pipeline ended it earlier, at its last words (a call left long
    // after them): audio from before that leave is the part's own, never the start of another.
    return { start, end: end === null ? ended : ended === null ? end : Math.max(end, ended) };
  }

  // The seqs of a stream's late batches a closed directory has noted (late-audio.jsonl), read on first use.
  private lateSeqsOf(dir: string, key: string): Set<number> {
    const id = `${dir}/${LATE_AUDIO}:${key}`;
    let seqs = this.seen.get(id);
    if (seqs === undefined) {
      seqs = new Set(readLines<{ key?: unknown; seq?: unknown }>(join(dir, LATE_AUDIO)).flatMap((l) => (l.key === key && typeof l.seq === "number" ? [l.seq] : [])));
      this.seen.set(id, seqs);
    }
    return seqs;
  }

  /**
   * A voiced batch for a closed directory that belongs to that finished part rather than to a next one: the very batch
   * it already holds (resent because its ack was lost: a worker's fetch timed out, a relay was replaced with batches
   * unacknowledged) is a duplicate, and audio from before that part's end (a backlog replayed after the finish) is
   * acknowledged and dropped. Either would otherwise open a spurious "(part 2)" holding a copy of a fragment. A dropped
   * batch is voice the part's transcript does not have (the finisher waits for a tab's backlog, but not for ever), so
   * it is never dropped silently: `late-audio.jsonl` in the part's directory keeps a line for each (once, however often
   * it is resent), which the call's page shows (calls.ts lateAudio), and the log says so. Audio from before the part's
   * call (its lobby) was never going to be transcribed, and the transcript read the voice of a covered stream (a
   * duplicate, the mix beside the per-person streams: coveredStreams) from another one: it lacks neither, and only the
   * log says those.
   */
  private lateForClosed(meta: PcmMeta): Response | null {
    const dir = join(this.o.callsDir, meta.page);
    if (this.seqsOf(dir, meta.key).has(meta.seq)) return new Response("dup");
    const { start, end } = this.closedBounds(dir);
    if (end === null || batchEnd(meta) > end) return null;
    const ignored = () => new Response("ignored: late for a finished part");
    if (start !== null && batchEnd(meta) <= start) {
      this.o.log(`pcm ${meta.page} ${meta.key} #${meta.seq} ignored: it ends before the finished part's call started (late for it, its lobby)`);
      return ignored();
    }
    if (coveredStreams(dir).has(meta.key)) {
      this.o.log(`pcm ${meta.page} ${meta.key} #${meta.seq} ignored: it ends before the finished part's end (late for it), and its transcript read that voice from another stream`);
      return ignored();
    }
    const noted = this.lateSeqsOf(dir, meta.key);
    if (noted.has(meta.seq)) return ignored(); // noted when it first came (its ack was lost)
    const { key, kind, seq, t0, samples, sampleRate } = meta;
    try {
      appendFileSync(join(dir, LATE_AUDIO), `${JSON.stringify({ key, kind, seq, t0, samples, sampleRate, received: Date.now() })}\n`);
      noted.add(seq);
    } catch (error) {
      this.o.log(`could not note late audio of ${meta.page}: ${String(error)}`); // the log line below still says it
    }
    this.o.log(`pcm ${meta.page} ${meta.key} #${meta.seq} ignored: it ends before the finished part's end (late for it, a backlog); its voice is not transcribed (${LATE_AUDIO})`);
    return ignored();
  }

  /**
   * Captions of a call closed for silence (no leave or pause after its last join, in its events or kept aside since)
   * with words spoken after its end: the call goes on with no voice in any stream (a same-room speaker, a remote
   * capture Meet broke), so it continues as the next part, from a little before those words, as voice would continue
   * it. The start of that part, or null: captions from before the end (sent late) are kept aside, and a call left or
   * paused is over whatever its captions say.
   */
  private reopenedByCaptions(event: { page: string; name: string; data?: unknown }): number | null {
    const times = captionTimes(event);
    if (times.length === 0) return null;
    const dir = join(this.o.callsDir, event.page);
    const end = this.closedBounds(dir).end;
    const after = end === null ? [] : times.filter((t) => t > end);
    if (after.length === 0 || readJson<{ status?: string }>(join(dir, "done.json"))?.status === "not_joined") return null;
    let joined = false;
    let left = false;
    for (const e of [...readLines<StoredEvent>(join(dir, "events.jsonl")), ...readLines<StoredEvent>(join(dir, "late-events.jsonl"))]) {
      if (e.name === "call.joined") [joined, left] = [true, false];
      else if (e.name === "call.ended" || e.name === "capture.stopped") left = true;
    }
    return joined && !left ? Math.max(end!, Math.min(...after) - CAPTION_LEAD_MS) : null;
  }

  handlePcm(raw: unknown, body: Uint8Array): Response {
    const problem = pcmProblem(raw, body.length);
    if (problem !== null) return new Response(problem, { status: 400 });
    const meta = raw as PcmMeta;
    if (!this.canWrite(meta.page)) return new Response("recording directory is unavailable", { status: 503 });
    if (meta.t0 < (this.deleted.get(meta.page) ?? -Infinity)) return new Response("ignored: call deleted");
    const rms = meta.rms.filter((r): r is number => typeof r === "number");
    const voiced = rms.some((r) => r > VOICE_RMS);
    if (!voiced && this.deleted.has(meta.page) && !existsSync(join(this.o.callsDir, meta.page))) return new Response("ignored: call deleted");
    // Heard from, whatever becomes of the batch: a tab left open on a finished call still sends (the lobby cleanup asks).
    this.heard.set(meta.page, Date.now());
    const closed = this.isClosed(meta.page) || this.sealed(meta.page, meta.key);
    if (closed && !voiced) return new Response("ignored: call finished"); // acknowledged, so the page drops it
    const late = closed ? this.lateForClosed(meta) : null;
    if (late !== null) return late; // acknowledged: nothing is written
    if (this.o.disk.critical()) return diskFull(); // before anything is written: the page keeps the batch
    if (closed) this.reopen(meta.page, meta.t0, null);
    const dir = this.callDir(meta.page);
    const seqs = this.seqsOf(dir, meta.key);
    if (seqs.has(meta.seq)) return new Response("dup");
    // Judged by the bytes, not by rms: rms is rounded to 1e-5 and hides tiny values. Whatever the client said.
    const zero = body.length === 0 || isSilent(body);
    const pcmPath = join(dir, `${meta.key}.pcm`);
    const indexPath = join(dir, `${meta.key}.jsonl`);
    const offset = sizeOf(pcmPath);
    const indexSize = sizeOf(indexPath);
    const { zero: _client, ...fields } = meta;
    const received = Date.now();
    const line = zero ? { ...fields, zero: true, offset, received } : { ...fields, offset, received };
    try {
      // A zero batch appends nothing, but the stream's first batch still creates its (possibly empty) PCM file.
      appendFileSync(pcmPath, zero ? NO_BYTES : body);
      appendFileSync(indexPath, `${JSON.stringify(line)}\n`);
    } catch (error) {
      // Keep the PCM file and its index consistent (a full disk can cut either write short); the retry writes both.
      truncateBack(pcmPath, offset);
      truncateBack(indexPath, indexSize);
      throw error;
    }
    seqs.add(meta.seq);
    this.stored.set(meta.page, received);
    const state = this.liveState(meta.page);
    if (voiced) state.lastVoice = received;
    state.lastBatch = received;
    const level = backlogLevel(meta, received, state.endedT);
    noteBacklog(state, level, received);
    if (voiced && level === 0) this.goesOn(meta.page, state);
    const peak = Math.max(0, ...rms);
    const loud = rms.filter((r) => r > 0.01).length;
    if (loud > 0 || meta.seq % 30 === 0) this.o.log(`pcm ${meta.page} ${meta.key.padEnd(9)} #${meta.seq} peakRms=${peak.toFixed(4)} voiced=${loud}/${rms.length}`);
    return new Response("ok");
  }

  handleEvent(raw: unknown): Response {
    const event = raw as { page?: unknown; name?: unknown; data?: unknown; t?: unknown } | null;
    if (typeof event !== "object" || event === null || typeof event.page !== "string" || !ID.test(event.page) || typeof event.name !== "string" || typeof event.t !== "number") {
      return new Response("bad event", { status: 400 });
    }
    return this.recordEvent(event as { page: string; name: string; t: number; data?: unknown });
  }

  // `page` is a validated call id: a page from the extension, or (for a rename) also an earlier part `page~n`, which
  // is always finished.
  recordEvent(event: { page: string; name: string; t: number; data?: unknown }): Response {
    if (!this.canWrite(event.page)) return new Response("recording directory is unavailable", { status: 503 });
    if (event.t < (this.deleted.get(event.page) ?? -Infinity)) return new Response("ignored: call deleted");
    if (this.o.disk.critical()) return diskFull();
    this.heard.set(event.page, Date.now());
    if (event.name === "call.joined") {
      if (this.isClosed(event.page)) {
        // A join the finished part already had, sent again (a relay replaced, the worker's state resent), is no new
        // call: reopening on it would publish a phantom "No speech" part.
        const lastJoin = this.lastJoin(join(this.o.callsDir, event.page));
        if (lastJoin !== null && event.t <= lastJoin) {
          this.o.log(`evt ${event.page} call.joined ignored: not later than the finished part's own join`);
          return new Response("ignored: joined before the finished part");
        }
        this.reopen(event.page, event.t, { code: joinCode(event as { data?: Record<string, unknown> }) });
      }
    } else if (this.isDone(event.page)) {
      // A title for a call already published renames its transcript in place (title.ts setTitle).
      if (event.name === "call.title") {
        const title = callTitle((event.data as { title?: unknown } | null | undefined)?.title);
        if (title !== null && setTitle(join(this.o.callsDir, event.page), title, this.o.onRetitled)) this.o.log(`renamed ${event.page}: ${title}`);
      }
      const startedAt = this.reopenedByCaptions(event);
      if (startedAt === null) {
        // Kept aside: if the page continues as a new part, these (roster changes, captions, titles) belong to it.
        appendFileSync(join(this.o.callsDir, event.page, "late-events.jsonl"), `${JSON.stringify({ ...event, received: Date.now() })}\n`);
        return new Response("ok");
      }
      this.reopen(event.page, startedAt, null);
    }
    const received = Date.now();
    appendFileSync(join(this.callDir(event.page), "events.jsonl"), `${JSON.stringify({ ...event, received })}\n`);
    const state = this.liveState(event.page);
    const spoken = captionTimes(event);
    if (spoken.length > 0) {
      state.lastVoice = Math.max(state.lastVoice, received);
      if (spoken.some((t) => received - t <= LATE_MS)) this.goesOn(event.page, state);
    }
    const inCall = inCallReport(event, received);
    if (inCall !== null) state.inCallAt = Math.max(state.inCallAt ?? 0, inCall);
    if (event.name === "call.ended" || event.name === "capture.stopped") {
      state.endedAt = Date.now();
      state.endedT = event.t;
      state.inCallAt = 0;
    }
    if (event.name === "call.joined") {
      state.endedAt = null;
      state.endedT = null;
      state.joined = true;
      if (state.otherMeeting == null) {
        const change = meetingChange(readLines<StoredEvent>(join(this.o.callsDir, event.page, "events.jsonl")));
        if (change !== null) {
          state.otherMeeting = change.received ?? received;
          this.o.log(`${event.page} joined another meeting (${joinCode(change) ?? "?"}) in the same tab: the call before it is finished, and this meeting becomes a part of its own`);
        }
      }
    }
    if (!QUIET_EVENTS.has(event.name)) this.o.log(`evt ${event.page} ${event.name} ${JSON.stringify(event.data).slice(0, 180)}`);
    return new Response("ok");
  }

  /**
   * The page's activity; after a service restart it is rebuilt from the files (last voiced batch or caption, last
   * leave, the last batch of a backlog, the tab's last report of being in the call, the last batch).
   */
  activityOf(page: string): Activity {
    const known = this.activity.get(page);
    if (known !== undefined) return known;
    const dir = join(this.o.callsDir, page);
    let endedAt: number | null = null;
    let endedT: number | null = null;
    let joined = false;
    let lastVoice = 0;
    let inCallAt = 0;
    let lastBatch = 0;
    const events = readLines<StoredEvent>(join(dir, "events.jsonl"));
    for (const e of events) {
      const inCall = inCallReport(e, e.received ?? Infinity);
      if (inCall !== null) inCallAt = Math.max(inCallAt, inCall);
      if (e.name === "call.ended" || e.name === "capture.stopped") {
        endedAt = e.received ?? null;
        endedT = typeof e.t === "number" ? e.t : null;
        inCallAt = 0;
      }
      if (e.name === "call.joined") {
        endedAt = endedT = null;
        joined = true;
      }
      if (captionTimes(e).length > 0) lastVoice = Math.max(lastVoice, e.received ?? 0);
    }
    const change = meetingChange(events);
    const otherMeeting = change === null ? null : change.received ?? 0;
    const state: Activity = { lastVoice: 0, endedAt, endedT, lastBacklog: 0, lastDeepBacklog: 0, joined, inCallAt, otherMeeting };
    for (const file of readdirSync(dir)) {
      if (!STREAM_INDEX.test(file)) continue;
      for (const b of readLines<{ rms: number[]; received?: number; t0: number; samples: number; sampleRate: number }>(join(dir, file))) {
        const received = b.received ?? 0;
        lastBatch = Math.max(lastBatch, received);
        if (b.rms.some((r) => r > VOICE_RMS)) lastVoice = Math.max(lastVoice, received);
        // Only what arrived after the leave was received counts as its tail; before, the end was not known yet.
        noteBacklog(state, backlogLevel(b, received, endedAt !== null && received > endedAt ? endedT : null), received);
      }
    }
    state.lastVoice = lastVoice || statSync(dir).mtimeMs;
    state.lastBatch = lastBatch;
    this.activity.set(page, state);
    return state;
  }

  /**
   * The machine was asleep for about `ms` from `before` on (the finisher's sweep found its clock that far ahead): the
   * times each page's silence, leave grace and late audio are counted from, when set before it, move on by `ms` (never
   * past `now`), so the sleep counts neither as silence nor as time to wait. Times set since the wake stay. The tab's
   * last report of being in the call and its last batch move on too: the tab slept as well, and reports and sends
   * again within a minute of the wake.
   */
  suspended(before: number, ms: number, now: number): void {
    const shift = (t: number): number => (t <= before ? Math.min(t + ms, now) : t);
    for (const state of this.activity.values()) {
      state.lastVoice = shift(state.lastVoice);
      if (state.endedAt !== null) state.endedAt = shift(state.endedAt);
      if (state.otherMeeting != null) state.otherMeeting = shift(state.otherMeeting);
      if (state.lastBacklog) state.lastBacklog = shift(state.lastBacklog);
      if (state.lastDeepBacklog) state.lastDeepBacklog = shift(state.lastDeepBacklog);
      if (state.inCallAt) state.inCallAt = shift(state.inCallAt);
      if (state.lastBatch) state.lastBatch = shift(state.lastBatch);
    }
  }
}
