// Source audio is only raw material for the transcript. It is deleted once the call has a transcript that parses and
// validates (and, in the daemon, that the database holds: db.json carries that transcript's hash) and
// `audio_retention_days` (3 by default) have passed since the recording started, so a bad transcript can still be
// redone from it for a while. Audio of a call without such a transcript (failed, still retrying, waiting for a key,
// unreadable, not in the database yet) is never deleted. Transcripts, captions, events and the batch indexes stay until
// the user deletes the call.
//
// Judged hourly per directory, earlier parts (`page~n`) each on their own. Deletes every stream's audio, `*.pcm` and
// the `*.flac` a finished call is compressed to (compress.ts), the compressor's work directories, and the STT cache
// (its keys are hashes of that audio, so it is dead weight without it), and leaves `audio-deleted.json`. A
// `keep-audio` file in a directory keeps its audio (fixtures, calls to investigate). After each run the compressor
// takes the finished calls still left in PCM.
//
// The same hourly run removes the directories of pages that never joined a call (Meet's home page, a lobby left
// without joining), a day after they were last touched, when nothing in them could be a real call (collectLobbies).

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { callId } from "./calls";
import { readJson, readLines, sha256File, writeJsonAtomic, type Log } from "./files";
import { NEXT_PART_DIR, OWN_PART_DIR, VOICE_RMS } from "./ingest";
import { STREAM_INDEX } from "./pipeline";
import { readTranscriptFile } from "./transcript-file";

const DAY_MS = 24 * 3600_000;
export const AUDIO_RETENTION_MS = 3 * DAY_MS;
/** A never-joined page's directory is removed this long after anything in it last changed. */
export const LOBBY_GC_MS = DAY_MS;
const FIRST_RUN_MS = 60_000;
const EVERY_MS = 3600_000;

export interface DoneFile { status?: unknown; callStartMs?: unknown }

/**
 * Where the call stands with the database, from its db.json (src/store/outbox.ts writes it). `skipped`: left out of
 * the database on purpose (the owner's migration), which settles it as much as an ingest does.
 */
export type DbState = "ingested" | "skipped" | "pending" | "failed" | "none";

/** What the verdict needs to know about a call directory; the costly facts are read only when they decide it. */
export interface AudioFacts {
  deleted: boolean; // audio-deleted.json: nothing left to delete
  keepAudio: boolean; // a `keep-audio` file
  done: DoneFile | "missing" | "torn";
  transcript: boolean; // transcript.json exists
  transcriptValid: () => boolean; // it parses and validates (what the pipeline writes and the database relies on)
  db: () => DbState; // db.json against transcript.json's hash
  startMs: () => number | null; // when the recording started, if known
  // some batch window of its own above VOICE_RMS (not the next part's, not a lobby's), in a call that had audio at all
  voiced: () => boolean;
}

export interface RetentionPolicy {
  /** How long audio stays after the recording started (audio_retention_days); AUDIO_RETENTION_MS by default. */
  retentionMs?: number;
  /** The daemon's store ingests transcripts: a published call's audio also waits until the database holds it. */
  requireDb?: boolean;
}

export type AudioVerdict = { keep: true; why: string } | { keep: false; why: string; startMs: number };

const keep = (why: string): AudioVerdict => ({ keep: true, why });
const days = (ms: number): string => {
  const n = ms / DAY_MS;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
};

export function audioVerdict(f: AudioFacts, now: number, policy: RetentionPolicy = {}): AudioVerdict {
  const retentionMs = policy.retentionMs ?? AUDIO_RETENTION_MS;
  if (f.deleted) return keep("already deleted");
  if (f.keepAudio) return keep("keep-audio");
  if (f.done === "missing") return keep("not finished");
  if (f.done === "torn") return keep("done.json unreadable");
  const status = f.done.status;
  if (status === "published") {
    if (!f.transcript) return keep("published without transcript.json");
  } else if (status !== "empty") {
    // failed: the audio is the only way to a transcript; not_joined: deleted when it was finished, unless it may have
    // been a call (lobbyMayBeCall), and then kept for a transcript by hand
    return keep(typeof status === "string" ? status : "unknown status");
  }
  const start = f.startMs();
  if (start === null) return keep("start unknown");
  if (now < start + retentionMs) return keep(`younger than ${days(retentionMs)} days`);
  if (status === "published") {
    if (!f.transcriptValid()) return keep("transcript.json does not validate");
    if (policy.requireDb === true) {
      const db = f.db();
      if (db === "failed") return keep("the database refused the transcript");
      if (db !== "ingested" && db !== "skipped") return keep("not in the database yet");
    }
  }
  // An empty call that had voice of its own may be a pipeline miss: its audio is kept to redo it.
  if (status === "empty" && f.voiced()) return keep("empty, but voiced");
  return { keep: false, why: status === "empty" ? "retention (empty call)" : "retention", startMs: start };
}

const moment = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);
const dateMs = (value: unknown): number | null => (typeof value === "string" ? moment(Date.parse(value)) : null);

// The first line of a stream's batch index, without reading the whole index.
function firstLine(path: string): string {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(65_536);
    const n = readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, n).toString("utf8").split("\n")[0] ?? "";
  } finally {
    closeSync(fd);
  }
}

/**
 * When the recording of this directory started: the call start the pipeline found (join, or first remote voice),
 * else the transcript's date, else the first batch received. Never a file time: repairs rewrite done.json.
 */
export function recordingStart(dir: string, done: DoneFile): number | null {
  const fromDone = moment(done.callStartMs);
  if (fromDone !== null) return fromDone;
  const fromDebug = moment(readJson<{ callStartMs?: unknown }>(join(dir, "debug.json"))?.callStartMs);
  if (fromDebug !== null) return fromDebug;
  const fromTranscript = dateMs(readJson<{ meetingDate?: unknown }>(join(dir, "transcript.json"))?.meetingDate);
  if (fromTranscript !== null) return fromTranscript;
  let first: number | null = null;
  for (const file of readdirSync(dir)) {
    if (!STREAM_INDEX.test(file)) continue;
    try {
      const received = moment((JSON.parse(firstLine(join(dir, file))) as { received?: unknown }).received);
      if (received !== null && (first === null || received < first)) first = received;
    } catch {
      // an empty or torn index says nothing
    }
  }
  return first;
}

// Voice of the call's own. A part the call went on after (pipeline.ts callEnd `next`) still holds the audio from where
// the next part starts, of which that part took a copy: it is that part's, kept and expired with it. A part that heard
// only the next meeting's lobby (`lobby`) had nothing of a call: the voice in it is the microphone's lobby preview and
// that meeting's, which is no pipeline miss.
function voiced(dir: string): boolean {
  const end = readJson<{ callEnd?: { by?: unknown; next?: { from?: unknown } | null } | null }>(join(dir, "debug.json"))?.callEnd;
  if (end?.by === "lobby") return false;
  const before = typeof end?.next?.from === "number" ? end.next.from : Infinity;
  for (const file of readdirSync(dir)) {
    if (!STREAM_INDEX.test(file)) continue;
    for (const b of readLines<{ rms?: unknown; t0?: unknown }>(join(dir, file))) {
      if (typeof b.t0 === "number" && b.t0 >= before) continue;
      if (Array.isArray(b.rms) && b.rms.some((r) => typeof r === "number" && r > VOICE_RMS)) return true;
    }
  }
  return false;
}

// The pipeline found no audio in the call (debug.json `noAudio`: Meet's companion mode, a phone for audio): what the
// streams hold is not the call's (the lobby's preview), so no voice in them makes its empty finish a miss to redo.
function noAudio(dir: string): boolean {
  return readJson<{ noAudio?: unknown }>(join(dir, "debug.json"))?.noAudio === true;
}

function transcriptValid(dir: string): boolean {
  try {
    return readTranscriptFile(dir) !== null;
  } catch {
    return false;
  }
}

/** Where the call stands with the database: db.json's hash against transcript.json's bytes. */
export function dbState(dir: string): DbState {
  if (!existsSync(join(dir, "db.json"))) return "none";
  const db = readJson<{ hash?: unknown; error?: unknown; skipped?: unknown }>(join(dir, "db.json"));
  if (db === null || typeof db !== "object") return "pending";
  if (db.skipped === true) return "skipped";
  const current = typeof db.hash === "string" && db.hash === sha256File(join(dir, "transcript.json"));
  if (!current) return "pending";
  return typeof db.error === "string" ? "failed" : "ingested";
}

export function audioFacts(dir: string): AudioFacts {
  let done: AudioFacts["done"] = "missing";
  if (existsSync(join(dir, "done.json"))) {
    const parsed = readJson<unknown>(join(dir, "done.json"));
    done = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as DoneFile) : "torn";
  }
  const known = done;
  return {
    deleted: existsSync(join(dir, "audio-deleted.json")),
    keepAudio: existsSync(join(dir, "keep-audio")),
    done,
    transcript: existsSync(join(dir, "transcript.json")),
    transcriptValid: () => transcriptValid(dir),
    db: () => dbState(dir),
    startMs: () => (typeof known === "object" ? recordingStart(dir, known) : null),
    voiced: () => !noAudio(dir) && voiced(dir),
  };
}

// A file that goes away meanwhile (a compression job's work file) counts as nothing.
function sizeOf(path: string): number {
  try {
    const s = statSync(path);
    if (!s.isDirectory()) return s.size;
    return readdirSync(path).reduce((n, file) => n + sizeOf(join(path, file)), 0);
  } catch {
    return 0;
  }
}

// A stream's audio as recorded or compressed, the STT cache, the work directories of a job that was cut short (the
// compressor's `.flac-work`, any other `.work`), and a next part a finish left behind that could not take the page's
// place, or the copy of its own audio a part could not put in place (ingest.ts recover(): copies of this directory's
// own files, or links to them).
const AUDIO = (file: string): boolean =>
  file.endsWith(".pcm") || file.endsWith(".flac") || file === "stt-cache" || file === ".flac-work" || file === ".work" || file.endsWith(".work")
  || file === NEXT_PART_DIR || file === OWN_PART_DIR;

/** Deletes a call's source audio (every `*.pcm` and `*.flac`, the STT cache, work dirs) and records it; indexes and events stay. */
export function deleteAudio(dir: string, reason: string, log: Log): void {
  let freed = 0;
  for (const file of readdirSync(dir)) {
    if (!AUDIO(file)) continue;
    freed += sizeOf(join(dir, file));
    rmSync(join(dir, file), { recursive: true, force: true });
  }
  writeJsonAtomic(join(dir, "audio-deleted.json"), { at: new Date().toISOString(), reason, bytes: freed });
  log(`audio of ${basename(dir)} deleted (${reason}, ${Math.round(freed / 1e6)} MB)`);
}

export function expireAudio(callsDir: string, now: number, log: Log, policy: RetentionPolicy = {}): void {
  if (!existsSync(callsDir)) return;
  for (const name of readdirSync(callsDir)) {
    if (callId(name) === null) continue;
    const dir = join(callsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      const verdict = audioVerdict(audioFacts(dir), now, policy);
      if (!verdict.keep) deleteAudio(dir, verdict.why, log);
    } catch (error) {
      log(`retention skipped ${name}: ${String(error)}`); // a directory changing under us is judged next hour
    }
  }
}

// ---- pages that never joined a call ----------------------------------------------------------------------------------

/** What the lobby cleanup asks the ingest: when the page was last heard from, and to forget a removed page. */
export interface LobbyIngest {
  lastHeard(page: string): number | null;
  forget(page: string): void;
}

// The newest change of anything directly in the directory (a late event, a batch the tab kept sending).
function lastTouched(dir: string): number {
  let newest = statSync(dir).mtimeMs;
  for (const file of readdirSync(dir)) {
    try {
      newest = Math.max(newest, statSync(join(dir, file)).mtimeMs);
    } catch {
      // gone meanwhile
    }
  }
  return newest;
}

// Captions in a lobby mean someone was talking: Meet shows them only in a call, so the join was missed, not absent.
const CAPTION_EVENT = /"name":"(?:cap|meet\.captions)"/u;
function hasCaptions(dir: string): boolean {
  for (const file of ["events.jsonl", "late-events.jsonl"]) {
    try {
      if (CAPTION_EVENT.test(readFileSync(join(dir, file), "utf8"))) return true;
    } catch {
      // no such file
    }
  }
  return false;
}

/** Voice for longer than this makes a page without a join a possible call (a lobby preview is a word or two). */
export const LOBBY_VOICE_MS = 5_000;

// How long a directory's streams carried voice: every batch window above VOICE_RMS (a batch's rms has one value per
// window), summed over the streams.
function voicedMs(dir: string): number {
  let total = 0;
  for (const file of readdirSync(dir)) {
    if (!STREAM_INDEX.test(file)) continue;
    for (const b of readLines<{ rms?: unknown; samples?: unknown; sampleRate?: unknown }>(join(dir, file))) {
      if (!Array.isArray(b.rms) || b.rms.length === 0) continue;
      const loud = b.rms.filter((r) => typeof r === "number" && r > VOICE_RMS).length;
      if (loud === 0) continue;
      const ms = typeof b.samples === "number" && typeof b.sampleRate === "number" && b.sampleRate > 0 ? (b.samples / b.sampleRate) * 1000 : 100 * b.rms.length;
      total += (loud * ms) / b.rms.length;
    }
  }
  return total;
}

/**
 * Why a page the pipeline found `not_joined` may have been a call after all (its join missed while its remote audio
 * failed too, or the user speaking alone): captions in it, or voice for more than LOBBY_VOICE_MS. Null when it was only
 * a lobby, whose audio the finish deletes at once (finish.ts); otherwise the audio stays for the lobby cleanup below.
 */
export function lobbyMayBeCall(dir: string): string | null {
  if (hasCaptions(dir)) return "captions";
  const ms = voicedMs(dir);
  return ms > LOBBY_VOICE_MS ? `${Math.round(ms / 1000)} s of voice` : null;
}

/**
 * Removes the directories of pages the pipeline found `not_joined` (a lobby, Meet's home page), but only when nothing
 * in them could be a real call whose join was missed: no `keep-audio`, no voiced batch ever, no captions, nothing
 * written for a day, and the page not heard from in this process for a day. A removed page is forgotten by the ingest,
 * so a tab still open that joins later starts clean. Returns the names removed.
 */
export function collectLobbies(callsDir: string, now: number, log: Log, ingest?: LobbyIngest): string[] {
  if (!existsSync(callsDir)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(callsDir)) {
    if (callId(name) === null) continue;
    const dir = join(callsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      if (readJson<{ status?: unknown }>(join(dir, "done.json"))?.status !== "not_joined") continue;
      if (existsSync(join(dir, "keep-audio"))) continue;
      if (now - lastTouched(dir) < LOBBY_GC_MS) continue;
      const page = name.replace(/~\d+$/u, "");
      const heard = ingest?.lastHeard(page) ?? null;
      if (heard !== null && now - heard < LOBBY_GC_MS) continue;
      if (voiced(dir) || hasCaptions(dir)) continue;
      rmSync(dir, { recursive: true, force: true });
      if (name === page) ingest?.forget(page);
      removed.push(name);
      log(`removed ${name}: the page never joined a call`);
    } catch (error) {
      log(`lobby cleanup skipped ${name}: ${String(error)}`);
    }
  }
  return removed;
}

export interface RetentionOptions extends RetentionPolicy {
  callsDir: string;
  log: Log;
  /** Runs after each pass on what retention kept (the compressor's sweep). */
  after?: () => void;
  /**
   * The retention read for every pass (config `audio_retention_days`, live). Overrides `retentionMs`. Null pauses the
   * pass (nothing expires, no lobby is removed): the daemon's configuration cannot be trusted yet (a broken file and no
   * good one seen since the start).
   */
  retention?: () => number | null;
  /** For the lobby cleanup: when a page was last heard from, and forgetting a removed one. */
  ingest?: LobbyIngest;
  firstRunMs?: number;
  everyMs?: number;
}

/** Runs retention and the lobby cleanup (then `after`) a minute after start and hourly; returns a function that stops the timers. */
export function startRetention(o: RetentionOptions): () => void {
  let pausedSaid = false;
  const run = (): void => {
    const now = Date.now();
    const retentionMs = o.retention === undefined ? o.retentionMs : o.retention();
    if (retentionMs === null) {
      if (!pausedSaid) o.log("retention paused: the configuration does not load, and no audio is deleted until it does");
      pausedSaid = true;
    } else {
      pausedSaid = false;
      try {
        expireAudio(o.callsDir, now, o.log, { retentionMs, requireDb: o.requireDb });
      } catch (error) {
        o.log(`retention failed: ${String(error)}`);
      }
      try {
        collectLobbies(o.callsDir, now, o.log, o.ingest);
      } catch (error) {
        o.log(`lobby cleanup failed: ${String(error)}`);
      }
    }
    try {
      o.after?.();
    } catch (error) {
      o.log(`after retention: ${String(error)}`);
    }
  };
  const first = setTimeout(run, o.firstRunMs ?? FIRST_RUN_MS);
  const every = setInterval(run, o.everyMs ?? EVERY_MS);
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
