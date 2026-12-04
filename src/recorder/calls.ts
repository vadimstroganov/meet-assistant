// The meetings the extension's UI lists, read straight from the call directories: the files are the only state, the
// service adds just which page it is finishing right now and, best effort, which calls the database hides (found by
// the id in db.json; a hidden call is left out of the list and its detail says so).
//
// A directory is a recording only when a call was joined in it (a `call.joined` event, or a published
// transcript). Lobbies and empty continuations without a leave are omitted. A finished
// directory changes only when it is renamed, so its summary is cached until one of its files does; a directory still
// recording is read again each time, skipping the captions that make up most of it.

import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CALL_ID, DEFAULT_LANGUAGE, callLanguage, type CallDetail, type CallNotes, type CallSummary, type NotesState } from "../../extension/src/shared";
import { DEFAULTS } from "../config";
import { rosterRemotes } from "./attribution";
import { readJson, readLines } from "./files";
import { groupHasTranscript, groupNotesEligible, groupStateFor, readGroupNotes, storedGroupNotes } from "./group-notes";
import { LATE_AUDIO } from "./ingest";
import { GROUP_BOUNDARY, groupRecordings, mergedDetail, recordingIdentities, type GroupBoundary, type Recording } from "./meeting-groups";
import { earlyOfMeeting, meetingChange } from "./parts";
import { STREAM_INDEX, cleanTitle, latestCallLanguage, latestCallTitle, meetingCodeOf, toMarkdown, type Transcript } from "./pipeline";
import { recordingIdentity } from "./recording-id";

export interface Runtime {
  current: string | null; // the page being finished right now
  queued: readonly string[]; // pages waiting to be finished
  selfName: string; // the configured display name, for calls whose join did not carry one
  now?: number;
  mergeGapMinutes?: number;
  perRecording?: boolean;
  groupNotesOffReason?: string | null;
}

interface Event { t: number; name: string; data: Record<string, unknown> }
interface Done { status?: string; error?: string; published?: string | null }
interface Retry { nextAt?: number; error?: string }

// A call id names a directory under CALLS_DIR only when it matches CALL_ID; nothing else ever becomes a path.
export const callId = (value: unknown): string | null => (typeof value === "string" && CALL_ID.test(value) ? value : null);

export const pageOf = (name: string): string => name.replace(/~\d+$/u, "");
// The directories of one page, oldest first: `<page>~1`, `<page>~2`, ..., then `<page>` itself (the newest part).
export const partSuffix = (name: string): number => {
  const m = /~(\d+)$/u.exec(name);
  return m === null ? Infinity : Number(m[1]);
};

/**
 * The part number of directory `name`: its part.json, else inferred from the page's directories before it (a reopen
 * cut short before part.json was written must not take part 1's id): one more than the previous directory's part, the
 * same when that one never joined a call or nobody spoke in it (its number is not used up, parts.ts continuation).
 */
export function partOf(callsDir: string, name: string, names: readonly string[]): number {
  const own = readJson<{ part?: unknown }>(join(callsDir, name, "part.json"))?.part;
  if (typeof own === "number" && Number.isInteger(own) && own >= 1) return own;
  const page = pageOf(name);
  const siblings = names.filter((n) => pageOf(n) === page).sort((a, b) => partSuffix(a) - partSuffix(b));
  const at = siblings.indexOf(name);
  if (at <= 0) return 1;
  const previous = siblings[at - 1]!;
  const previousPart = partOf(callsDir, previous, siblings.slice(0, at));
  const previousStatus = readJson<{ status?: unknown }>(join(callsDir, previous, "done.json"))?.status;
  return previousStatus === "not_joined" || previousStatus === "empty" ? previousPart : previousPart + 1;
}

// Only these events matter here. A long call's events.jsonl is mostly captions: a line is parsed only when it names
// one of them (an escaped quote inside caption text cannot fake the marker).
const WANTED = new Set(["call.joined", "call.ended", "capture.stopped", "call.title", "call.language", "page.loaded", "meet.device", "roster"]);
const MARKERS = [...WANTED].map((name) => `"name":"${name}"`);

function readEvents(path: string): Event[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: Event[] = [];
  for (const line of text.split("\n")) {
    if (!MARKERS.some((marker) => line.includes(marker))) continue;
    try {
      const e = JSON.parse(line) as Event;
      if (Number.isFinite(e.t) && WANTED.has(e.name) && typeof e.data === "object" && e.data !== null) out.push(e);
    } catch {
      // a torn last line
    }
  }
  return out;
}

// The first and the last line of a stream's batch index, without reading the whole index.
function edgeLines(path: string): [string, string] {
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const span = Math.min(size, 65_536);
    const head = Buffer.alloc(span);
    readSync(fd, head, 0, span, 0);
    const tail = Buffer.alloc(span);
    readSync(fd, tail, 0, span, size - span);
    const lines = tail.toString("utf8").split("\n").filter(Boolean);
    return [head.toString("utf8").split("\n")[0] ?? "", lines.at(-1) ?? ""];
  } finally {
    closeSync(fd);
  }
}

interface Batch { t0: number; samples: number; sampleRate: number }
const batchOf = (line: string): Batch | null => {
  try {
    const b = JSON.parse(line) as Batch;
    return Number.isFinite(b.t0) && Number.isFinite(b.samples) && b.sampleRate > 0 ? b : null;
  } catch {
    return null; // an empty or torn index says nothing
  }
};

// When audio started and stopped arriving, from the first and last batch of every stream.
function audioSpan(dir: string): { first: number | null; last: number | null } {
  let first = Infinity;
  let last = -Infinity;
  for (const file of readdirSync(dir)) {
    if (!STREAM_INDEX.test(file)) continue;
    const [head, tail] = edgeLines(join(dir, file)).map(batchOf);
    if (head) first = Math.min(first, head.t0);
    if (tail) last = Math.max(last, tail.t0 + (tail.samples / tail.sampleRate) * 1000);
  }
  return { first: Number.isFinite(first) ? first : null, last: Number.isFinite(last) ? Math.round(last) : null };
}

const oneLine = (text: unknown): string | undefined =>
  typeof text === "string" && text.trim() !== "" ? text.trim().split("\n")[0]!.slice(0, 200) : undefined;

// Everything about a directory except what depends on the moment and on the finishing queue.
interface Base {
  identity: string | null;
  legacyStart: number;
  notesDigest: string | null;
  listable: boolean;
  groupOnly: boolean;
  summary: Omit<CallSummary, "status" | "durationMs">;
  done: Done | null;
  retry: Retry | null;
  exactMs: number | null;
  dbId: string | null;
  boundary: GroupBoundary | null;
}

// An earlier part (`<page>~n`, parts.ts) in which nobody said anything: the user waited alone before the meeting began,
// and the call that followed in the same tab is the meeting, under the same part number.
const EARLIER_PART = /~\d+$/u;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function readBase(dir: string, id: string, selfName: string, identity: string | null): Base {
  const done = readJson<Done>(join(dir, "done.json"));
  const published = done?.status === "published";
  // Only the directory's first meeting: another one joined in the same tab (parts.ts meetingChange) becomes a part of
  // its own when this one is finished, and until then neither its leave, title, language nor people are this one's.
  const recorded = readEvents(join(dir, "events.jsonl"));
  const change = meetingChange(recorded);
  const early = change === null ? new Set<Event>() : earlyOfMeeting(recorded, change.t);
  const events = change === null ? recorded : recorded.filter((e) => !(e.t >= change.t) && !early.has(e));
  const joined = events.find((e) => e.name === "call.joined");
  const joinedSelfName = typeof joined?.data.selfName === "string" ? joined.data.selfName : undefined;
  const boundary = readJson<GroupBoundary>(join(dir, GROUP_BOUNDARY));
  // Keep actual empty visits after a same-tab rejoin. A silent continuation without a leave remains omitted.
  const left = events.some(e => e.t >= (joined?.t ?? Infinity) && (e.name === "call.ended" || e.name === "capture.stopped"));
  const groupOnly = done?.status === "empty" && EARLIER_PART.test(id) && !boundary;
  const listable = (joined !== undefined || published) && done?.status !== "not_joined" &&
    (!groupOnly || left);
  const transcript = published ? readJson<Transcript>(join(dir, "transcript.json")) : null;
  const notesDigest = transcript && Array.isArray(transcript.turns) ? digest([
    transcript.turns.map(t => [t?.speakerName, t?.text, t?.startTime, t?.endTime, t?.via]),
    Array.isArray(transcript.gaps) ? transcript.gaps.map(g => [g?.startTime, g?.endTime, g?.reason]) : undefined,
  ]) : null;
  const code = (typeof joined?.data.code === "string" ? joined.data.code : null) ?? meetingCodeOf(events) ??
    (transcript?.meetingLink ? meetingCodeOf([{ data: { url: transcript.meetingLink } }]) : null);
  // The pipeline counts the call from its first join, so the list does too.
  let endedAt: number | null = null;
  for (const e of events) {
    if (e.name === "call.joined") endedAt = null;
    else if (e.name === "call.ended" || e.name === "capture.stopped") endedAt = e.t;
  }
  // The meeting before another one's join ended there at the latest, as the pipeline ends it (callEnd).
  if (change !== null && endedAt === null) endedAt = change.t;
  const span = listable && (done !== null || joined === undefined) ? audioSpan(dir) : { first: null, last: null };
  // The pipeline's own bounds of the call (debug.json, written with done.json).
  const debug = done !== null ? readJson<{ callStartMs?: number; callEndMs?: number; callEnd?: { by?: unknown } }>(join(dir, "debug.json")) : null;
  const transcriptStart = Date.parse(transcript?.meetingDate ?? "");
  const startedAt = joined?.t ?? (Number.isFinite(transcriptStart) ? transcriptStart : undefined) ??
    (Number.isFinite(debug?.callStartMs) ? debug!.callStartMs : undefined) ?? span.first ?? statSync(join(dir, done !== null ? "done.json" : ".")).mtimeMs;
  const legacyStart = Math.round(joined?.t ?? span.first ?? debug?.callStartMs ?? startedAt);
  const pipelineEnd = Number.isFinite(debug?.callEndMs) ? debug!.callEndMs! : null;
  // A finished call closed for silence has no end event: it ended where the pipeline ended it (a minute after its last
  // voice, before a laptop's sleep), else with its last audio. One the pipeline cut before a night asleep or at the
  // longest part ended there, whatever leave its events hold after it (the tab's on waking, the next part's), and so
  // did one it ended a minute after its last sign although a leave came later (after a break the tab was held in the
  // call through, a call with no audio left the next day, a leave that arrived while it was being finished).
  const by = debug?.callEnd?.by;
  const cut = by === "page_gap" || by === "max_part" || by === "last_activity";
  if (done !== null && cut && pipelineEnd !== null) endedAt = pipelineEnd;
  if (done !== null && endedAt === null) endedAt = pipelineEnd ?? span.last ?? statSync(join(dir, "done.json")).mtimeMs;
  // A title given after the call was finished waits in late-events.jsonl (a done page keeps new events aside).
  const late = done !== null ? readEvents(join(dir, "late-events.jsonl")) : [];
  const title = (typeof transcript?.title === "string" ? transcript.title : undefined) ?? latestCallTitle([...events, ...late]) ?? cleanTitle(typeof joined?.data.title === "string" ? joined.data.title : "", code);
  // The language it was transcribed in, or will be; a choice kept aside after the finish changed nothing. A transcript
  // from before languages has none.
  const language = transcript !== null ? callLanguage(transcript.language) : latestCallLanguage(events);
  let participants: string[];
  if (transcript !== null) participants = (Array.isArray(transcript.participants) ? transcript.participants : [])
    .map(p => p?.name).filter(name => typeof name === "string");
  else {
    const self = joinedSelfName || selfName || null;
    const rosters = events.filter((e) => e.name === "roster").map((e) => (Array.isArray(e.data.names) ? e.data.names.filter((n): n is string => typeof n === "string") : []));
    const devices = events.filter((e) => e.name === "meet.device" && typeof e.data.name === "string").map((e) => e.data.name as string);
    participants = rosterRemotes([...rosters, devices], self, new Set());
  }
  // The transcript's duration is in whole minutes; the pipeline's own call bounds are exact.
  const exactMs = transcript === null ? null
    : Number.isFinite(debug?.callStartMs) && Number.isFinite(debug?.callEndMs) ? debug!.callEndMs! - debug!.callStartMs! : transcript.duration * 60_000;
  return {
    identity,
    legacyStart,
    notesDigest,
    listable,
    groupOnly,
    done,
    retry: done === null ? readJson<Retry>(join(dir, "attempts.json")) : null,
    exactMs: Number.isFinite(exactMs) ? exactMs : null,
    dbId: dbIdOf(dir),
    boundary,
    summary: {
      id,
      part: readJson<{ part?: number }>(join(dir, "part.json"))?.part ?? 1,
      title,
      code,
      startedAt: Math.round(startedAt),
      endedAt: endedAt === null ? null : Math.round(endedAt),
      participants,
      turns: Array.isArray(transcript?.turns) ? transcript.turns.length : 0,
      ...(language !== null && language !== DEFAULT_LANGUAGE ? { language } : {}),
    },
  };
}

const DONE_STATUS: Record<string, CallSummary["status"]> = { published: "ready", failed: "failed", empty: "empty" };

function withStatus(base: Base, rt: Runtime): CallSummary {
  const s: CallSummary = { ...base.summary, status: "recording", durationMs: null };
  if (base.identity) recordingIdentities.set(s, base.identity);
  const id = s.id;
  if (base.done !== null) {
    s.status = DONE_STATUS[base.done.status ?? ""] ?? "failed";
    if (s.status === "failed") s.error = oneLine(base.done.error) ?? "failed";
  } else if (rt.current === id || rt.queued.includes(id)) {
    s.status = "processing"; // a retry being run now included: its nextAt is already past
  } else if (typeof base.retry?.nextAt === "number") {
    s.status = "retrying";
    s.nextAttemptAt = base.retry.nextAt;
    const error = oneLine(base.retry.error);
    if (error !== undefined) s.error = error;
  } else if (s.endedAt !== null) {
    s.status = "processing"; // left or stopped: waiting for the last batches, then finished
  }
  const end = s.endedAt ?? rt.now ?? Date.now();
  s.durationMs = Math.max(0, Math.round(base.exactMs ?? end - s.startedAt));
  return s;
}

const cache = new Map<string, { key: string; base: Base }>();
const FILES = ["done.json", "transcript.json", "events.jsonl", "late-events.jsonl", "attempts.json", "part.json", "db.json",
  "debug.json", GROUP_BOUNDARY];

// Renames write through a temporary file, so the inode changes even when size and mtime would not.
function fingerprint(dir: string, selfName: string): string {
  return [...FILES.map((file) => {
    try {
      const s = statSync(join(dir, file));
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return "-";
    }
  }), selfName].join("|");
}

// The directory's cached reading, or null when there is no such directory.
function baseOf(callsDir: string, id: string, selfName: string): Base | null {
  if (callId(id) === null) return null;
  const dir = join(callsDir, id);
  try {
    if (!lstatSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  // Re-read the identity even when the file fingerprints match (a replacement can reuse their inodes).
  const identity = recordingIdentity(dir);
  const key = `${identity ?? ""}|${fingerprint(dir, selfName)}`;
  let entry = cache.get(dir);
  if (entry?.key !== key) {
    entry = { key, base: readBase(dir, id, selfName, identity) };
    cache.set(dir, entry);
  }
  return entry.base;
}

/** The call's summary, or null when there is no such directory or it is not a meeting. */
export function callSummary(callsDir: string, id: string, rt: Runtime): CallSummary | null {
  const base = baseOf(callsDir, id, rt.selfName);
  return base !== null && base.listable ? withStatus(base, rt) : null;
}

/**
 * The time a title the meetings page gives call `id` is dated at: `now`, but just before the join of another meeting
 * its directory still holds (parts.ts meetingChange): the page lists the meeting before that join (readBase), and the
 * title is that one's, not the other meeting's that the finisher makes a part of its own from that join on.
 */
export function titleTime(callsDir: string, id: string, now: number): number {
  const change = meetingChange(readEvents(join(callsDir, id, "events.jsonl")));
  return change === null ? now : Math.min(now, change.t - 1);
}

/**
 * Meetings, newest first. With `hidden`, a call whose database row is hidden (`meet-assistant hide`: a duplicate, a
 * test) is left out, as everywhere else; a database that cannot say (null) hides nothing.
 */
export function listCalls(callsDir: string, limit: number, rt: Runtime, hidden?: HiddenLookup): CallSummary[] {
  if (!existsSync(callsDir)) return [];
  const recordings: Recording[] = [];
  const names = readdirSync(callsDir).filter(id => callId(id) !== null);
  const read = recordingListing(callsDir, rt, hidden);
  for (const id of names) {
    const entry = read(id);
    if (entry?.listable && !entry.hidden) recordings.push(entry.recording);
  }
  const present = new Set(names.map(id => join(callsDir, id)));
  for (const dir of cache.keys()) if (dirname(dir) === callsDir && !present.has(dir)) cache.delete(dir);
  const summaries = rt.perRecording ? recordings.filter(r => !r.groupOnly).map(r => r.summary)
    : groupRecordings(recordings, rt.mergeGapMinutes ?? DEFAULTS.mergeGapMinutes);
  return summaries.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id)).slice(0, Math.max(0, limit));
}

/** Take one visibility snapshot and let the caller set the pace of directory reads. */
function recordingListing(callsDir: string, rt: Runtime, hidden?: HiddenLookup) {
  let hiddenIds: ReadonlyMap<string, HiddenInfo> | null = null;
  try {
    hiddenIds = hidden?.() ?? null;
  } catch {
    // best effort: the list stays directory-based
  }
  return (id: string) => {
    try {
      const base = baseOf(callsDir, id, rt.selfName);
      if (base === null) return null;
      const recording: Recording = { summary: withStatus(base, rt), boundary: base.boundary, groupOnly: base.groupOnly,
        canGroup: !hidden || hiddenIds !== null || base.dbId === null };
      return { recording, listable: base.listable,
        hidden: base.dbId !== null && hiddenIds?.has(base.dbId) === true };
    } catch {
      return null; // A directory can move into an earlier part or lose audio while being read.
    }
  };
}

/** An old member URL still opens its meeting. A hidden recording has its own detail. */
export function meetingSummary(callsDir: string, id: string, rt: Runtime, hidden?: HiddenLookup): CallSummary | null {
  if (callId(id) === null) return null;
  if (!rt.perRecording) {
    const meeting = listCalls(callsDir, Infinity, rt, hidden).find(s => s.id === id || s.parts?.includes(id));
    if (meeting) return meeting;
  }
  const base = baseOf(callsDir, id, rt.selfName);
  return base?.listable && !base.groupOnly ? withStatus(base, rt) : null;
}

export function groupNotesFor(callsDir: string, summary: CallSummary, rt: Runtime) {
  const membership = summary.guard?.digest;
  if (!membership) throw new Error("Cannot identify the meeting's recordings.");
  const members = (summary.parts ?? [summary.id]).map(id => baseOf(callsDir, id, rt.selfName));
  const memberInput = (base: Base | null, key: string | null | undefined) => {
    if (!base) return null;
    if (recordingSkipped(callsDir, base.summary.id)) return [key, "skipped"];
    return [key, base.done?.status, base.notesDigest, null,
      base.done?.status === "failed" ? base.summary.endedAt : undefined];
  };
  // Keep the reserved revision slot in the shared input format.
  const hash = digest(members.map(base => memberInput(base, base?.identity)));
  const dir = join(callsDir, summary.id);
  const saved = storedGroupNotes(dir, membership);
  if (saved?.membership === membership) return groupStateFor(saved, hash, membership);
  if (!members.every(base => base?.identity?.startsWith("legacy:"))) return groupStateFor(null, hash, membership);

  // Recover already generated notes from the earlier layouts only for the same transcript input.
  const oldKeys = members.map(base => base && JSON.stringify([pageOf(base.summary.id), base.summary.part, base.summary.startedAt]));
  const oldMembership = digest(oldKeys);
  const old = storedGroupNotes(dir, oldMembership);
  if (old?.state === "ready" && old.membership === oldMembership) {
    const oldHash = digest(members.map((base, i) => memberInput(base, oldKeys[i])));
    if (old.hash === oldHash) return groupStateFor({ ...old, membership: undefined }, hash, membership, oldHash);
  }
  const legacyHash = digest(members.map(base => [
    base && pageOf(base.summary.id), base?.legacyStart, base?.done?.status, base?.notesDigest,
    null, base?.done?.status === "failed" ? base.summary.endedAt : undefined,
  ]));
  return groupStateFor(saved, hash, membership, legacyHash);
}

export function recordingSkipped(callsDir: string, id: string): boolean {
  return readJson<{ skipped?: boolean }>(join(callsDir, id, "db.json"))?.skipped === true;
}

// ---- the database's side of a call ----------------------------------------------------------------------------------

/** A call's AI notes as the store knows them (src/store/notes.ts); the recorder only passes them through. */
export interface NotesInfo { notesState: NotesState; notes: CallNotes | null }
/** The notes of the database row `dbId` (null: the call is not in the database yet), or null when unknown. */
export type NotesLookup = (dbId: string | null) => NotesInfo | null;
/** A hidden database row: why it is hidden, and the visible call it duplicates. */
export interface HiddenInfo { reason: string | null; duplicateOf: string | null }
/** The hidden rows of the database by id (src/store/hidden.ts), or null when the database cannot say right now. */
export type HiddenLookup = () => ReadonlyMap<string, HiddenInfo> | null;

/** The call's id in the database, from the db.json the store's outbox writes after an ingest (null: not in it yet). */
export function dbIdOf(dir: string): string | null {
  const id = readJson<{ id?: unknown }>(join(dir, "db.json"))?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/**
 * The stretches of a finished call whose voice reached the service only after it was transcribed, acknowledged and not
 * stored (late-audio.jsonl, ingest.ts lateForClosed): whole seconds from the call's start, as the transcript's gaps,
 * merged and within the call's bounds (debug.json). None when nothing arrived late or the bounds are unknown.
 */
export function lateAudio(dir: string): { startTime: number; endTime: number }[] {
  const debug = readJson<{ callStartMs?: unknown; callEndMs?: unknown }>(join(dir, "debug.json"));
  const start = debug?.callStartMs, end = debug?.callEndMs;
  if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) return [];
  const length = Math.ceil((end - start) / 1000);
  const spans: { startTime: number; endTime: number }[] = [];
  for (const b of readLines<Partial<Batch>>(join(dir, LATE_AUDIO))) {
    if (!Number.isFinite(b.t0) || !Number.isFinite(b.samples) || !(b.sampleRate! > 0)) continue;
    const from = Math.max(0, Math.floor((b.t0! - start) / 1000));
    const to = Math.min(length, Math.ceil((b.t0! + (b.samples! / b.sampleRate!) * 1000 - start) / 1000));
    if (from < to) spans.push({ startTime: from, endTime: to });
  }
  spans.sort((a, b) => a.startTime - b.startTime);
  const merged: { startTime: number; endTime: number }[] = [];
  for (const s of spans) {
    const last = merged.at(-1);
    // One stream's batches follow each other, and every stream of the call replays the same stretch.
    if (last !== undefined && s.startTime <= last.endTime + 1) last.endTime = Math.max(last.endTime, s.endTime);
    else merged.push({ ...s });
  }
  return merged;
}

/**
 * The call's summary and transcript; with `notes`, a published call also carries its database id and AI notes, and
 * with `hidden` whether its database row is hidden; a transcribed call (or an empty one) also says what of it arrived
 * too late for its transcript (lateAudio). The ids stay directory ids: the pages open a call by the id they listed, whatever its
 * database id.
 */
export function readCall(callsDir: string, id: string, rt: Runtime, notes?: NotesLookup, hidden?: HiddenLookup): CallDetail<Transcript> | null {
  const summary = meetingSummary(callsDir, id, rt, hidden);
  if (summary === null) return null;
  if (!summary.parts) return recordingDetail(callsDir, summary, notes, hidden);
  const detail = combinedDetail(callsDir, summary, rt);
  if (!detail) return null;
  if (summary.guard && groupHasTranscript(summary)) {
    const state = groupNotesFor(callsDir, summary, rt);
    const eligible = groupNotesEligible(summary, state, rt.now ?? Date.now());
    Object.assign(detail, readGroupNotes(state, !!rt.groupNotesOffReason, eligible));
  }
  return detail;
}

export function readGroupNotesInput(callsDir: string, summary: CallSummary, rt: Runtime): CallDetail<Transcript> | null {
  return combinedDetail(callsDir, summary, rt, true);
}

function combinedDetail(callsDir: string, summary: CallSummary, rt: Runtime, omitSkipped = false): CallDetail<Transcript> | null {
  const members: CallDetail<Transcript>[] = [];
  for (const part of summary.parts ?? [summary.id]) {
    if (omitSkipped && recordingSkipped(callsDir, part)) continue;
    const member = callSummary(callsDir, part, rt);
    if (member === null) return null;
    members.push(recordingDetail(callsDir, member));
  }
  const first = members[0]?.summary;
  const inputSummary = omitSkipped && first
    ? { ...summary, title: first.title, startedAt: first.startedAt, language: first.language,
      durationMs: members.reduce((total, member) => total + (member.summary.durationMs ?? 0), 0),
      participants: [...new Set(members.flatMap(m => m.summary.participants))] }
    : summary;
  return mergedDetail(inputSummary, members);
}

function recordingDetail(callsDir: string, summary: CallSummary, notes?: NotesLookup, hidden?: HiddenLookup): CallDetail<Transcript> {
  const dir = join(callsDir, summary.id);
  const detail: CallDetail<Transcript> = { summary, transcript: readJson<Transcript>(join(dir, "transcript.json")) };
  const dbId = dbIdOf(dir);
  if (dbId !== null) detail.dbId = dbId;
  if (dbId !== null && hidden !== undefined) {
    try {
      const info = hidden()?.get(dbId);
      if (info !== undefined) detail.hidden = { reason: info.reason, duplicateOf: info.duplicateOf };
    } catch {
      // best effort: the detail is shown as it is
    }
  }
  if (summary.status === "ready" && notes !== undefined) {
    const info = notes(dbId);
    if (info !== null) {
      detail.notesState = info.notesState;
      detail.notes = info.notes;
    }
  }
  if (summary.status === "ready" || summary.status === "empty") {
    const late = lateAudio(dir);
    if (late.length > 0) detail.lateAudio = late;
  }
  return detail;
}

/**
 * transcript.md, followed by the call's AI notes when there are any. The stretches that arrived too late for the
 * transcript (lateAudio) came after the file was written: with any, it is made again from transcript.json with them.
 */
export function callMarkdown(callsDir: string, id: string, rt: Runtime, notes?: NotesLookup, hidden?: HiddenLookup): string | null {
  const summary = meetingSummary(callsDir, id, rt, hidden);
  if (summary === null) return null;
  if (summary.parts) {
    const detail = readCall(callsDir, summary.id, rt, notes, hidden);
    if (!detail?.transcript) return null;
    const text = toMarkdown(detail.transcript, detail.lateAudio, detail.breaks);
    return detail.notes ? `${text}\n${notesMarkdown(detail.notes)}` : text;
  }
  let text: string;
  try {
    text = readFileSync(join(callsDir, id, "transcript.md"), "utf8");
  } catch {
    return null;
  }
  const late = summary.status === "ready" ? lateAudio(join(callsDir, id)) : [];
  const transcript = late.length > 0 ? readJson<Transcript>(join(callsDir, id, "transcript.json")) : null;
  if (transcript !== null) {
    try {
      text = toMarkdown(transcript, late);
    } catch {
      // a transcript.json that does not read as one: the file as it is
    }
  }
  const info = summary.status === "ready" ? notes?.(dbIdOf(join(callsDir, id))) ?? null : null;
  return info?.notes ? `${text.replace(/\n*$/u, "\n")}\n${notesMarkdown(info.notes)}` : text;
}

const bullets = (items: readonly string[]): string[] => items.map((item) => `- ${item}`);

/** The notes as a markdown section: overview, action items, decisions, open questions. Empty parts are left out. */
export function notesMarkdown(notes: CallNotes): string {
  const lines = ["## Notes", ""];
  const overview = notes.overview.trim() || notes.short_summary.trim();
  if (overview !== "") lines.push(overview, "");
  const sections: [string, string[]][] = [
    ["Action items", notes.action_items.map((a) => `- ${a.owner ? `**${a.owner}**: ` : ""}${a.task}${a.due ? ` (due ${a.due})` : ""}`)],
    ["Decisions", bullets(notes.decisions)],
    ["Open questions", bullets(notes.open_questions)],
  ];
  for (const [heading, items] of sections) if (items.length > 0) lines.push(`### ${heading}`, "", ...items, "");
  if (notes.keywords.length > 0) lines.push(`Keywords: ${notes.keywords.join(", ")}`, "");
  return `${lines.join("\n").replace(/\n+$/u, "")}\n`;
}
