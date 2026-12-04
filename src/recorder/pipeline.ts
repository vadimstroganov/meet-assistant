// repo-language: cyrillic-data (Russian speech examples and Meet's Russian UI labels).
// One recorded page -> one transcript. Everything here is fail-open: a hole, a failed request or a missing name
// is marked in the output and never stops the call from being published.
//
// Steps: lay every stream on the call timeline (holes are zeros) -> drop silent and duplicate streams -> choose the
// remote channels (Meet's own playback streams when they carry speech, otherwise the speaker mixes), and the user's
// shared tab audio as a channel of its own -> per-channel adaptive VAD -> speech islands packed into requests -> the
// STT provider (DeepInfra's Whisper by default) in the call's language -> hallucination filters -> names from the
// roster and the live captions -> transcript.json, which the daemon's store ingests into the database.

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ChannelVad, PROFILES } from "./stt/vad";
import { buildRequests, requestPcm, SR, type SttRequest } from "./stt/requests";
import { isAccountError, sttTimeouts, type SttResponse, type TranscribeOptions } from "./stt/deepinfra";
import { readCached, sttCacheKey, writeCached } from "./stt/cache";
import { DEFAULT_STT, createSttProvider, sttIdentity, type SttProvider, type SttSettings } from "./stt/provider";
import { mapResponse, type TimedWord } from "./stt/map";
import { decide, dropRepeatedShort, isFiller } from "./stt/filters";
import {
  attributeRemote, captionWords, containment, dropEcho, dropSpanEcho, estimateLag, isUnnamed, mergeTurns, nameFromContext, normText, rosterRemotes,
  selfLabels, selfUnnamedDevices, stripMarks, unnamedKey, unnamedTalking, type CapEvent, type CapWord, type Seg as NameSeg, type Turn,
} from "./attribution";
import { CAPTION_ONLY, captionOnlyTurns, captionUtterances } from "./caption-only";
import { chatTurns } from "./chat";
import { captionClock, captionItems, channelCaptions, type CaptionClock } from "./channel-captions";
import {
  ALIGN, alignChannels, captionTokens, claimedCaptions, contextLag, micTokens, NAMING, NARROW, nameByPhrases, nameSelfStream, remotePhrases,
  wordsOfText, type WordSeg,
} from "./word-align";
import { LANGUAGES, callLanguage, callTitle, rejoinLabel, speakerBlocks } from "../../extension/src/shared";
import { decodeToPcm } from "./audio-codec";
import { oneLine, speakerLabel } from "../core/chat";
import { PRESENTATION_SPEAKER, isPlaceholderSpeaker, isPresentationSpeaker, placeholderSpeaker } from "../core/speakers";
import { carriedJoin, earlyOfMeeting, meetingChange } from "./parts";

/** A stream's batch index (`self-5.jsonl`, `source-3.jsonl`, `mix-1.jsonl`); anything else in a call directory is not audio. */
export const STREAM_INDEX = /^(?:self|source|mix)-\d+\.jsonl$/u;

export { sttCacheKey };

// `zero`: `samples` of digital silence stored without bytes (`offset` then points at the next batch's bytes).
// `share`: the user's own shared tab or screen audio, a `source` stream the extension marks on every batch (an older
// extension sent it as a second `self` stream, which cannot be told from the microphone).
export interface BatchMeta { page: string; key: string; kind: "self" | "source" | "mix"; seq: number; sampleRate: number; t0: number; samples: number; rms: number[]; offset: number; zero?: boolean; share?: boolean }
export interface StoredEvent { page: string; t: number; name: string; data: Record<string, unknown> }

export interface PipelineOptions {
  /** The key of the configured STT provider (only that one's). */
  apiKey: string;
  /** Which provider, model and endpoint (DEFAULT_STT: DeepInfra's Whisper); also part of every STT cache key. */
  stt?: SttSettings;
  selfName: string;
  language: string; // the call's language unless the popup chose one (a `call.language` event)
  part?: number; // continuation parts of one page get their own id and title
  meetingPart?: number; // the part's number within its meeting, for the title (another meeting in the tab starts at 1); `part` when absent
  allowGaps?: boolean; // publish with holes where STT failed; otherwise a failure throws so the call is retried
  transcribe?: (pcm: Int16Array, language: string) => Promise<SttResponse>; // injectable for tests and replays
  fetch?: TranscribeOptions["fetch"]; // the built-in client's HTTP, when `transcribe` is not given; tests
  events?: StoredEvent[]; // instead of the dir's events.jsonl (a replay of another variant)
  concurrency?: number; // STT requests in flight across all channels; tests
  decode?: (flacPath: string) => Promise<Int16Array>; // how a stream stored as FLAC is read; tests
  log?: (message: string) => void;
}

export interface TranscriptTurn { index: number; text: string; speakerId: number; speakerName: string; startTime: number; endTime: number; sentiment: null; stream: string; via: string }
export interface Transcript {
  schema: "google-meet-catcher/transcript@1";
  id: string;
  title: string;
  meetingDate: string;
  duration: number; // minutes, the unit of calls.duration in the database
  meetingLink: string | null;
  language?: string; // what Whisper was told the call is spoken in (ISO-639-1); absent in transcripts written before it
  participants: { name: string; email: null }[];
  speakers: { id: number; name: string }[];
  turns: TranscriptTurn[];
  gaps: { channel: string; startTime: number; endTime: number; reason: string }[];
}

export interface PipelineResult {
  status: "published" | "empty" | "not_joined";
  transcript: Transcript | null;
  debug: Record<string, unknown>;
  sttGaps: number;
  usedStreams: string[]; // streams whose audio was read: every self stream and the chosen remote channels ([] before that)
  code: string | null; // the Meet code, xxx-xxxx-xxx
  /** The call goes on past this part (a long hole it resumed after, the longest part): the finisher makes that the next part. */
  next?: CallNext | null;
  /**
   * No stream carried audio in the call (callEnd `audio`): the transcript, if any, is Meet's captions, none of the
   * audio in the directory (the lobby's preview, exact silence) is the call's, and `usedStreams` is empty.
   */
  noAudio?: boolean;
}

// Thrown when STT failed for part of the call and gaps are not yet acceptable: the service retries later, and the
// cached responses mean a retry only pays for what failed. `reason`: the provider refused the key or the balance, so
// the rest of the call was not even sent; that is thrown even when gaps are allowed, since every request would fail.
// `unreachable`: gaps are allowed, but they would be most of the call (every request failed, or the holes cover most
// of its speech: the provider down, the laptop offline). That is no transcript: the call is not published as `empty`
// or as holes, it keeps waiting for the service at the longest retry delay (finish.ts).
export class SttIncomplete extends Error {
  constructor(readonly failed: number, readonly reason: string | null = null, readonly unreachable = false) {
    super(unreachable
      ? `transcription service unreachable: ${failed} STT request(s) failed, most of the call`
      : `${failed} STT request(s) failed${reason === null ? "" : `: ${reason}`}`);
  }
}

/** With gaps allowed, holes over more than this share of the speech sent still make the call wait (SttIncomplete). */
export const MOSTLY_GAPS = 0.5;

const ACTIVE_RMS = 0.004; // per 100 ms window; only used to rank and de-duplicate streams, never to drop speech
/** Per 100 ms window: a batch with a window above this has voice (ingest's lastVoice, the finisher, a call's end). */
export const VOICE_RMS = 0.003;
const WINDOW_MS = 100;

/**
 * Longer than this without a batch from any stream, the page was not running: every live stream sends a batch every
 * 2 s, silence included, so such a hole is a laptop asleep (or a frozen tab). Ten minutes, the finisher's SILENT_MS:
 * a service that was awake would have finished the call that long into it. It holds a call whose tab says it is still
 * in it through a longer silence (finish.ts IN_CALL_SILENT_MS), but only while the page's batches keep coming, never
 * over a hole this long. A call left this long after its last sign ends a minute after that sign (callEnd).
 */
export const PAGE_GAP_MS = 10 * 60_000;
/** A call that ends with no leave (closed for silence, the tab or laptop closed) ends this long after its last sign. */
export const QUIET_END_MS = 60_000;
/** After such a hole, this much voice on the remote streams (more than Meet's chime) or a caption: the call went on. */
const RESUMED_VOICE_MS = 3_000;
/** Captions this close to a hole's start were said before the sleep, sent after it (the page sends them every 1 s). */
const SLEEP_EDGE_MS = 60_000;
/**
 * A hole the call went on after is laid out as silence in the same part while it is shorter than this (a nap, a long
 * pause): at most 115 MB per channel. From this long on (a night, a weekend) the call goes on as the next part: the
 * channels never lay out the wall clock, and a meeting after the wake is not dated into the one before the sleep.
 */
export const SPLIT_GAP_MS = 3600_000;
/**
 * One part never spans more than this: each of its channels is laid out whole, 2 bytes a sample (1.4 GB for 12 h).
 * What goes on past it is the next part, never dropped.
 */
export const MAX_PART_MS = 12 * 3600_000;
const LEAVE_TAIL_MS = 5_000; // the call's audio still in flight when the leave was seen

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });
}

/** A stream's kind as stored, or "share" for the user's shared audio (BatchMeta.share). */
export type StreamKind = BatchMeta["kind"] | "share";
export interface StreamInfo { key: string; kind: StreamKind; batches: BatchMeta[]; activeWindows: Set<number>; firstMs: number; lastMs: number }

export function loadStreams(dir: string): StreamInfo[] {
  const streams: StreamInfo[] = [];
  // In name order, whatever the file system lists first (Linux does not sort): every choice made among equals below
  // then comes out the same on every machine.
  for (const file of readdirSync(dir).sort()) {
    if (!STREAM_INDEX.test(file)) continue;
    const batches = readJsonLines<BatchMeta>(join(dir, file)).sort((a, b) => a.t0 - b.t0);
    if (batches.length === 0) continue;
    const activeWindows = new Set<number>();
    for (const b of batches) b.rms.forEach((r, i) => { if (r > ACTIVE_RMS) activeWindows.add(Math.floor(b.t0 / WINDOW_MS) + i); });
    const last = batches.at(-1)!;
    const kind = batches.some((b) => b.share === true) ? "share" : batches[0]!.kind;
    streams.push({ key: batches[0]!.key, kind, batches, activeWindows, firstMs: batches[0]!.t0, lastMs: last.t0 + (last.samples / SR) * 1000 });
  }
  return streams;
}

const batchEndMs = (b: BatchMeta): number => b.t0 + (b.samples / SR) * 1000;

/** Someone else's audio: Meet's playback (a source) or the speakers' mix, not the user's microphone or shared audio. */
const isRemote = (s: StreamInfo): boolean => s.kind === "source" || s.kind === "mix";

/**
 * Where a call cut into parts goes on (callEnd): this part ends at `at`, the next one starts at `from` (after the hole,
 * or at the cut), with the join there when `byJoin` (the user came back: Rejoin, a resume), else with the call's own
 * join carried forward (parts.ts). `newMeeting`: that join is to another meeting in the same tab, a part of its own.
 */
export interface CallNext { at: number; from: number; byJoin: boolean; newMeeting?: true }

/**
 * A part's own events when the call goes on as the next part: those from before the next part starts (parts.ts gives
 * that one the rest), but for what another meeting, the next part, had before its join (parts.ts earlyOfMeeting: the
 * people Meet reported for it). The pipeline reads a part's roster, captions, title and language from these, and so
 * does the finisher's check for a language or a title that changed while it ran.
 */
export function partEvents<E extends { t: number; name: string; data: Record<string, unknown> }>(events: E[], next: CallNext | null | undefined): E[] {
  if (next == null) return events;
  const early = next.newMeeting ? earlyOfMeeting(events, next.from) : new Set<E>();
  return events.filter((e) => !(e.t >= next.from) && !early.has(e));
}

/**
 * Where a call ends and why: its leave, its last sign, a laptop's sleep, the longest part, or a join to another meeting
 * in the same tab with no leave before it, or before anything of a call (that meeting's lobby); and where it goes on.
 */
export interface CallEnd {
  callEndMs: number;
  by: "leave" | "last_activity" | "page_gap" | "max_part" | "new_meeting" | "lobby";
  lastActivityMs: number;
  gap: [number, number] | null;
  next: CallNext | null;
  /**
   * Whether any stream carried the audio of the people in the part (a batch with bytes; the user's shared audio is no
   * one's voice); without, Meet's captions are all of it.
   */
  audio: boolean;
}

/**
 * Where the call that started at `callStartMs` ends, on the page's clock:
 * - a leave or a pause after its last join (Rejoin in the same tab and a resume take an earlier one back): 5 s later;
 * - otherwise (closed for silence, the tab or the laptop closed without a leave), and after a leave or a pause more
 *   than PAGE_GAP_MS after the last sign (a break nobody came back from, the tab held in the call through it,
 *   finish.ts IN_CALL_SILENT_MS): a minute after its last sign, the last voice of any stream, caption or join. Never
 *   past the last audio received.
 * - A hole of PAGE_GAP_MS with no batch from any stream that nothing of the call follows ends it where the hole starts:
 *   the laptop slept. On waking the page sends what each stream had buffered, dated at the wake (the performance clock
 *   stood still), then silence, perhaps the microphone's noise and Meet's chime, and a leave: none of it is the call's.
 *   A join after the hole's start (Rejoin, a resume after a pause), captions, or remote voice beyond a chime, say it
 *   went on: a hole shorter than SPLIT_GAP_MS is then laid out as silence; a longer one ends this part where it starts,
 *   or 5 s after a leave or pause that stood when it began (a Rejoin after the wake takes that back only for the next
 *   part), and the call goes on as the next part (`next`) from the join, or from the hole's end when Meet came back first.
 * - Never more than MAX_PART_MS after the start: what goes on past it is the next part, so the channels' size never
 *   follows the wall clock and nothing is dropped.
 * - Never past a join to another meeting in the same tab (parts.ts meetingChange): Meet moved the page on to it without
 *   a load. Nothing from that join on is the call's; unless this part goes on as a next part of its own meeting (after
 *   a hole, or the longest part, whose next part is cut there in turn), the next part is that meeting (`newMeeting`).
 *   That join ends the call where it comes, or, like a leave, a minute after the last sign when it comes more than
 *   PAGE_GAP_MS after that sign (the tab held in the call before it through a break nobody came back from).
 *   A part that voice reopened after its meeting was left (parts.ts) with nothing of a call before that join, no join
 *   of its own, captions or remote voice, heard that meeting's lobby: it ends where it starts (`lobby`).
 * - A call no stream carried audio in (`audio` false: no batch with bytes from its start to its end, whatever came
 *   after that, the user's shared audio aside; Meet's companion mode, a phone for audio, a capture that got nothing) is
 *   only what Meet's captions say, and the streams (none, the lobby's preview, exact silence) bound nothing: it ends at
 *   its leave or pause, or at another meeting's join, else a minute after its last caption or join. A leave more than
 *   PAGE_GAP_MS after that (the tab closed, or the laptop woken, the next day) does not stretch it, as above. A hole
 *   still ends it as above, but it is PAGE_GAP_MS with no batch, caption or join (the page may send no batch in the
 *   call at all, and its captions say it ran); where it starts after a caption or a join, the part ends a minute after
 *   that sign. So a meeting whose tab was rejoined days after the lid closed on it is a part of its own, streams or
 *   none.
 * Captions are read on the page's clock (`clock`: processCall measures it once, for the names as well).
 */
export function callEnd(events: StoredEvent[], streams: StreamInfo[], callStartMs: number, clock: CaptionClock = captionClock(events)): CallEnd {
  const change = meetingChange(events);
  const until = change === null ? Infinity : change.t;
  const own = change === null ? events : events.filter((e) => !(e.t >= until));
  let leave: number | null = null;
  const joins: number[] = [];
  // Voice reopened the page after its meeting was left (parts.ts continuation): the events start with that leave, and
  // their first join is the one the voice carried forward. Not a directory the page itself began with a leave (a
  // recording paused in the lobby before the join), nor one a Rejoin reopened: their join is one the page sent.
  let leftFirst = false;
  let reopenedAfterLeave = false;
  for (const e of own) {
    if (typeof e.t !== "number") continue;
    if (e.name === "call.joined") {
      if (joins.length === 0) reopenedAfterLeave = leftFirst && carriedJoin(e);
      leave = null;
      joins.push(e.t);
    } else if (e.name === "call.ended" || e.name === "capture.stopped") {
      leave = e.t;
      if (joins.length === 0) leftFirst = true;
    }
  }
  let lastPcm = -Infinity;
  for (const s of streams) lastPcm = Math.max(lastPcm, s.lastMs);
  lastPcm = Math.min(lastPcm, until);
  // Nothing after a leave that stands is the call's, nor anything from a join to another meeting on.
  const leftAt = leave !== null && leave > callStartMs ? leave + LEAVE_TAIL_MS : Infinity;
  const bound = Math.min(leftAt, until);
  const inCall = (t: number) => t >= callStartMs && t <= bound;
  const captions = captionItems(own, clock).map((i) => i.t).filter(inCall);

  // Where nothing of the marks [from, to, whether a batch's] came for PAGE_GAP_MS, from the call's start on; each hole
  // says whether it starts after a caption or a join (the call's start included) rather than a batch.
  const holes = (marks: [number, number, boolean][]): [number, number, boolean][] => {
    marks.sort((a, b) => a[0] - b[0]);
    const out: [number, number, boolean][] = [];
    let [covered, byBatch] = [callStartMs, false];
    for (const [a, b, batch] of marks) {
      if (a - covered > PAGE_GAP_MS) out.push([covered, a, !byBatch]);
      if (b > covered || (b === covered && batch)) [covered, byBatch] = [b, batch];
    }
    return out;
  };
  // Where no stream sent anything.
  const spans: [number, number, boolean][] = [];
  for (const s of streams) for (const b of s.batches) if (batchEndMs(b) > callStartMs && b.t0 < bound) spans.push([b.t0, batchEndMs(b), true]);
  const gaps = holes(spans);
  // Where the page sent nothing at all, its captions and joins included: a call without audio may have no stream in it
  // (a phone for audio, or only the lobby's preview before its join), and its captions say that the page ran.
  const silent = holes([...spans, ...[...joins.filter(inCall), ...captions].map((t): [number, number, boolean] => [t, t, false])]);

  // The voice of every batch but a stream's first one after a hole (what it held from before the sleep).
  let last = callStartMs;
  for (const t of [...joins.filter(inCall), ...captions]) last = Math.max(last, t);
  const remote: { t0: number; voicedMs: number }[] = [];
  for (const s of streams) {
    let prevEnd = -Infinity;
    for (const b of s.batches) {
      const held = prevEnd > -Infinity && gaps.some(([a, z]) => prevEnd <= a && b.t0 >= z);
      prevEnd = Math.max(prevEnd, batchEndMs(b));
      if (held) continue;
      let voiced = 0;
      b.rms.forEach((r, i) => {
        if (r <= VOICE_RMS || !inCall(b.t0 + (i + 1) * WINDOW_MS)) return;
        voiced += WINDOW_MS;
        last = Math.max(last, b.t0 + (i + 1) * WINDOW_MS);
      });
      if (voiced > 0 && isRemote(s)) remote.push({ t0: b.t0, voicedMs: voiced });
    }
  }
  // Whether and where the call went on after a hole [a, z]: the user came back (a join after a, which a leave before it
  // cannot have undone: a leave that stands comes after the last join), or Meet did (captions said after the sleep,
  // voice of the other side beyond a chime; the microphone hears the room whether or not it did). From the join when
  // that came first: what the tab sent before it (Meet's "you left" screen) is not the call's.
  const wentOn = ([a, z]: [number, number]): CallNext | null => {
    const join = Math.min(Infinity, ...joins.filter((t) => t > a && inCall(t)));
    const heard = captions.some((t) => t > a + SLEEP_EDGE_MS && t < join)
      || remote.reduce((ms, r) => ms + (r.t0 >= z && r.t0 < join ? r.voicedMs : 0), 0) >= RESUMED_VOICE_MS;
    if (heard) return { at: a, from: z, byJoin: false };
    return join < Infinity ? { at: a, from: join, byJoin: true } : null;
  };
  // The leave or pause that stood when the hole starting at `a` began (the tab left open on Meet's "you left" screen
  // until the lid closed), or null: a join after the wake takes it back for what follows, never for the part before.
  const leftBefore = (a: number): number | null => {
    let left: number | null = null;
    for (const e of own) {
      if (typeof e.t !== "number" || e.t > a) continue;
      if (e.name === "call.joined") left = null;
      else if (e.name === "call.ended" || e.name === "capture.stopped") left = e.t;
    }
    return left !== null && left > callStartMs ? left : null;
  };
  // Voice that came after the meeting was left, and then a join to another meeting with nothing of a call in between
  // (no join of its own, no captions, no remote voice beyond a chime): the microphone's preview in that meeting's lobby.
  // This part has no call: it ends where it starts, and the other meeting is the next part.
  const lobby = change !== null && reopenedAfterLeave && joins.every((t) => t <= callStartMs) && captions.length === 0
    && remote.reduce((ms, r) => ms + r.voicedMs, 0) < RESUMED_VOICE_MS;
  if (lobby) return { callEndMs: callStartMs, by: "lobby", lastActivityMs: last, gap: null, next: { at: callStartMs, from: until, byJoin: true, newMeeting: true }, audio: false };

  // Audio of the call: a batch with bytes (exact silence is stored without them) begun after its start and before `to`,
  // of the people in it: the user's shared audio (a presentation) is no one's voice, and a tab in companion mode that
  // presents a video still hears nobody. One begun before the join is the lobby's preview, also where it runs a moment
  // past the join (the join is seen 1.5 s after Meet shows the call, and the page reads 2 s batches): a call with audio
  // has more after it.
  const audioBefore = (to: number): boolean => streams.some((s) => s.kind !== "share" && s.batches.some((b) => !b.zero && b.t0 >= callStartMs && b.t0 < to));
  const endWith = (audio: boolean, among = audio ? gaps : silent): CallEnd => {
    // A leave, a pause or a join to another meeting more than PAGE_GAP_MS after the last sign ends the call a minute
    // after that sign, as the silence would have: what the tab sent in between (a break nobody came back from, people
    // sitting silent before the user left or moved on, the laptop woken the next day on a call without audio) is not
    // the call's.
    const byLeave = leftAt <= until;
    const endedBy = byLeave ? leftAt - LEAVE_TAIL_MS : until;
    const bounded = bound !== Infinity && endedBy - last <= PAGE_GAP_MS;
    let callEndMs = bounded ? bound : last + QUIET_END_MS;
    if (audio) callEndMs = Math.min(lastPcm, callEndMs);
    let by: CallEnd["by"] = !bounded ? "last_activity" : byLeave ? "leave" : "new_meeting";
    let gap: [number, number] | null = null;
    let next: CallNext | null = null;
    for (const [a, z, afterSign] of among) {
      if (a >= callEndMs) break;
      const on = wentOn([a, z]);
      if (on !== null && z - a < SPLIT_GAP_MS) continue; // a short hole the call went on after: silence
      // Without audio, a hole after a caption or a join ends the part a minute after it, as its last sign: no stream
      // says when the page stopped. A leave or a pause that stood by then (when the hole began, with audio) ends it
      // there, if sooner.
      const sign = !audio && afterSign ? Math.min(callEndMs, a + QUIET_END_MS) : a;
      const stood = leftBefore(sign);
      const at = stood !== null && stood + LEAVE_TAIL_MS < sign ? stood + LEAVE_TAIL_MS : sign;
      [callEndMs, by, gap, next] = [at, "page_gap", [a, z], on === null ? null : { ...on, at }];
      break;
    }
    if (callEndMs - callStartMs > MAX_PART_MS) {
      // The next part starts at the cut and ends by the same rules (another hole after it included).
      callEndMs = callStartMs + MAX_PART_MS;
      by = "max_part";
      next = { at: callEndMs, from: callEndMs, byJoin: false };
    }
    if (next === null && change !== null) next = { at: callEndMs, from: until, byJoin: true, newMeeting: true };
    return { callEndMs, by, lastActivityMs: last, gap, next, audio };
  };
  // A part is judged by its own stretch: one that ends before audio came (where the lid closed before the meeting after
  // the wake, at the longest part, a minute after its last sign with only noise long after it) has none, and neither has
  // one whose only audio came after another meeting was joined in the same tab (bound).
  const end = endWith(audioBefore(bound));
  if (!end.audio || audioBefore(end.callEndMs)) return end;
  // Where its captions and joins say the page ran, unless that takes in the audio after it (captions went on through
  // the hole in its streams before the audio came: a phone for audio, then the laptop's), which would never be
  // transcribed: then by its streams, as the part with audio was, and the audio is the next part.
  const quiet = endWith(false);
  return audioBefore(quiet.callEndMs) ? endWith(false, gaps) : quiet;
}

// Meet can feed one playback stream into several nodes (playback plus level meter); transcribing both would
// duplicate every sentence. Two streams whose active windows mostly coincide are the same voice.
function overlapShare(a: Set<number>, b: Set<number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / Math.min(a.size, b.size);
}

// Ties go to the lower stream number, not to directory order: the choice must not change when the call is re-read
// from a copy, since the audio of the streams not chosen is deleted after publishing.
const keyNumber = (key: string): number => Number(/(\d+)$/u.exec(key)?.[1] ?? 0);
const byKey = (a: StreamInfo, b: StreamInfo): number => keyNumber(a.key) - keyNumber(b.key) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

// A mix window with no source active this many windows either side of it was heard only in the mixes. Each stream's
// windows start at its own batches' t0, so one sound can fall into neighbouring windows of a source and of a mix: every
// utterance of a long call would otherwise count a window or so that no source covers.
const MIX_SLACK = 2;
// Heard only in the mixes for this long (600 windows: 60 s of activity), they are what the user heard, whatever share
// of them the sources cover: a source-less stretch that long is speech, not a chime (a stray sound in another context).
const MIX_ONLY_WINDOWS = 600;

// 0.3 s: a participant who only said "yes" once still gets a channel; VAD decides the rest.
const MIN_ACTIVE_WINDOWS = 3;

/**
 * The self streams, and the remote streams: either the per-source streams, each its own channel, or the speaker mixes,
 * which processCall sums into one channel. There is one mix per AudioContext Meet plays through, and a context
 * replaced mid-call (a new output device, a restarted context) starts a new one: together, not the last of them, they
 * are what the user heard. The mixes replace the sources as a whole (nothing is transcribed twice) when the sources
 * cover too little of them, as a share or in absolute terms.
 * And the user's shared audio, whatever the remote channels are: Meet does not play it back, so neither the sources
 * nor the mixes carry it. Each presentation shared its own track; one sent twice is taken once.
 */
export function chooseChannels(streams: StreamInfo[]): { self: StreamInfo[]; remote: StreamInfo[]; share: StreamInfo[]; notes: string[] } {
  const notes: string[] = [];
  const self = streams.filter((s) => s.kind === "self");
  // The most active first, so a short stream inside a longer one's activity is the one taken for its duplicate.
  const distinct = (kind: "source" | "mix" | "share"): StreamInfo[] => {
    const kept: StreamInfo[] = [];
    const candidates = streams.filter((s) => s.kind === kind && s.activeWindows.size >= MIN_ACTIVE_WINDOWS).sort((a, b) => b.activeWindows.size - a.activeWindows.size || byKey(a, b));
    for (const s of candidates) {
      const dup = kept.find((k) => overlapShare(k.activeWindows, s.activeWindows) > 0.9);
      if (dup) notes.push(`${s.key} duplicates ${dup.key}`);
      else kept.push(s);
    }
    return kept;
  };
  const share = distinct("share").sort(byKey);
  const kept = distinct("source");
  const mixes = distinct("mix");
  if (mixes.length === 0) return { self, remote: kept, share, notes };
  const heard = new Set<number>();
  for (const m of mixes) for (const w of m.activeWindows) heard.add(w);
  const covered = new Set<number>();
  for (const k of kept) for (const w of k.activeWindows) covered.add(w);
  let both = 0;
  let alone = 0;
  for (const w of heard) {
    if (covered.has(w)) both++;
    else {
      let near = false;
      for (let d = 1; d <= MIX_SLACK && !near; d++) near = covered.has(w - d) || covered.has(w + d);
      if (!near) alone++;
    }
  }
  const coverage = both / heard.size;
  const keys = mixes.map((m) => m.key).join("+");
  if (kept.length === 0 || coverage < 0.6 || alone >= MIX_ONLY_WINDOWS) {
    // The mixes hear voices the per-source streams do not carry: they become the remote channel on their own.
    const why = kept.length > 0 && coverage >= 0.6 ? `, ${Math.round((alone * WINDOW_MS) / 1000)} s heard only in them` : "";
    notes.push(`${keys} used (source coverage ${coverage.toFixed(2)}${why})`);
    return { self, remote: mixes, share, notes };
  }
  notes.push(`${keys} skipped, sources cover ${coverage.toFixed(2)} of it`);
  return { self, remote: kept, share, notes };
}

/** Streams of a finished call stored as FLAC (compress.ts), decoded: the samples are the .pcm's bytes exactly. */
export type DecodedStreams = ReadonlyMap<string, Int16Array>;

// Lays one or more streams onto [callStartMs, callEndMs) as 16 kHz Int16. Holes stay zero, which the VAD reads as
// digital silence - the same thing Meet's mute produces. Zero batches are holes with an index line: skipping them
// gives the same samples as reading their zeros (x + 0 = x), so the requests and their cache keys do not change.
// A stream in `decoded` is read from there at the same offsets as from its .pcm.
export function channelPcm(dir: string, streams: StreamInfo[], callStartMs: number, callEndMs: number, decoded: DecodedStreams = new Map()): Int16Array {
  const out = new Int16Array(callSamples(callStartMs, callEndMs));
  for (const s of streams) addStream(out, dir, s, callStartMs, decoded.get(s.key));
  return out;
}

// One stream onto a channel's timeline, from its .pcm or from `decoded`, its FLAC's samples.
function addStream(out: Int16Array, dir: string, s: StreamInfo, callStartMs: number, decoded?: Int16Array): void {
  // Opened at the first batch with bytes: a stream that was silent throughout may have an empty .pcm or none.
  let fd: number | null = null;
  try {
    for (const b of s.batches) {
      const { at, from, to } = placeBatch(b, callStartMs, out.length);
      if (b.zero || from >= to) continue; // no bytes, or outside the call (the lobby, the open tab after Leave)
      let samples: Int16Array;
      if (decoded !== undefined) samples = decodedBatch(decoded, b);
      else {
        fd ??= openPcm(dir, s.key);
        const buf = Buffer.alloc(b.samples * 2);
        readSync(fd, buf, 0, buf.length, b.offset);
        samples = new Int16Array(buf.buffer, buf.byteOffset, b.samples);
      }
      // Summed, not overwritten: two streams of one channel (a second outgoing track, a reused stream) must
      // not erase each other; silence adds nothing.
      for (let i = from; i < to; i++) out[at + i] = Math.max(-32768, Math.min(32767, out[at + i]! + samples[i]!));
    }
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const callSamples = (callStartMs: number, callEndMs: number) => Math.max(0, Math.round(((callEndMs - callStartMs) / 1000) * SR));

// Where a batch lands on the call timeline ([from, to) of its samples falls inside the call).
function placeBatch(b: BatchMeta, callStartMs: number, total: number): { at: number; from: number; to: number } {
  const at = Math.round(((b.t0 - callStartMs) / 1000) * SR);
  return { at, from: Math.max(0, -at), to: Math.min(b.samples, total - at) };
}

// A batch out of a decoded stream: `offset` is in bytes of the .pcm it replaced, and past the end reads as zeros,
// as a short read of the .pcm leaves them.
function decodedBatch(stream: Int16Array, b: BatchMeta): Int16Array {
  const start = b.offset / 2;
  if (start + b.samples <= stream.length) return stream.subarray(start, start + b.samples);
  const out = new Int16Array(b.samples);
  if (start < stream.length) out.set(stream.subarray(start));
  return out;
}

// The audio of streams a published transcript did not use is deleted, and all of it after the retention period.
const missingAudio = (key: string) => new Error(`audio of ${key} is missing: pruned or deleted`);

/** finish.ts's record of the streams whose audio it deleted as unused after a publish (every publish of the call). */
export const PRUNED_FILE = "audio-pruned.json";

/** Whether a stream still has audio: `<key>.pcm` as recorded, or `<key>.flac` once a finished call was compressed. */
export const hasStreamAudio = (dir: string, key: string): boolean => existsSync(join(dir, `${key}.pcm`)) || existsSync(join(dir, `${key}.flac`));

// The streams whose audio finish.ts deleted as unused (audio-pruned.json); none when the file is missing or unreadable.
function prunedStreams(dir: string): Set<string> {
  try {
    const streams = (JSON.parse(readFileSync(join(dir, PRUNED_FILE), "utf8")) as { streams?: unknown }).streams;
    return new Set(Array.isArray(streams) ? streams.filter((s): s is string => typeof s === "string") : []);
  } catch {
    return new Set();
  }
}

// Whether any of a stream's batches with bytes falls inside the call: only then is its audio read.
const needsAudio = (s: StreamInfo, callStartMs: number, total: number): boolean =>
  s.batches.some((b) => { const { from, to } = placeBatch(b, callStartMs, total); return !b.zero && from < to; });

function openPcm(dir: string, key: string): number {
  try {
    return openSync(join(dir, `${key}.pcm`), "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw missingAudio(key);
    throw error;
  }
}

// The bytes of `.pcm` a stream's index refers to: the end of its last batch with bytes.
function pcmExtent(s: StreamInfo): number {
  let end = 0;
  for (const b of s.batches) end = Math.max(end, b.offset + (b.zero ? 0 : b.samples * 2));
  return end;
}

// Checked before the first request is sent, so a call whose audio is gone fails without paying for the channels
// that come before the missing one. A stream with both a .pcm and a .flac (compress.ts never replaces a FLAC) is read
// from its .pcm only when that holds exactly the bytes its index refers to: a .pcm started again under an index that
// meant the compressed one would otherwise be read in its place, silently losing the stream.
function checkAudio(dir: string, streams: StreamInfo[], callStartMs: number, callEndMs: number): void {
  const total = callSamples(callStartMs, callEndMs);
  for (const s of streams) {
    if (!needsAudio(s, callStartMs, total)) continue;
    const pcm = existsSync(join(dir, `${s.key}.pcm`)), flac = existsSync(join(dir, `${s.key}.flac`));
    if (!pcm && !flac) throw missingAudio(s.key);
    if (!pcm || !flac) continue;
    const size = statSync(join(dir, `${s.key}.pcm`)).size, extent = pcmExtent(s);
    if (size !== extent) {
      throw new Error(`audio of ${s.key} is ambiguous: there are both ${s.key}.pcm and ${s.key}.flac, and the .pcm has ${size} bytes where its index refers to ${extent}; move aside the one that is not this stream's audio`);
    }
  }
}

// A channel laid out one stream at a time. A stream a finished call keeps as FLAC (no .pcm) is decoded right before
// it is laid out and dropped right after: next to the channel there is at most one decoded stream at a time.
async function readChannel(dir: string, streams: StreamInfo[], callStartMs: number, callEndMs: number, decode: (path: string) => Promise<Int16Array>): Promise<Int16Array> {
  const out = new Int16Array(callSamples(callStartMs, callEndMs));
  for (const s of streams) {
    const flac = needsAudio(s, callStartMs, out.length) && !existsSync(join(dir, `${s.key}.pcm`)) ? join(dir, `${s.key}.flac`) : null;
    if (flac !== null && !existsSync(flac)) throw missingAudio(s.key);
    addStream(out, dir, s, callStartMs, flac === null ? undefined : await decode(flac));
  }
  return out;
}

// "share": the user's shared audio, decoded audio like a remote channel's, which names nobody (PRESENTATION_SPEAKER,
// src/core/speakers.ts).
type ChannelKind = "self" | "remote" | "share";
interface ChannelText { channel: string; kind: ChannelKind; segs: { start: number; end: number; text: string; voicedMs: number; dropped?: string; words?: TimedWord[] }[]; gaps: { start: number; end: number; reason: string }[]; vad: ReturnType<ChannelVad["stats"]>; islands: number; speechSeconds: number; failed: number }
type Dropped = { channel: string; start: number; end: number; text: string; reason: string }[];

// A channel between its VAD and its text: the requests, and their responses as they come in (null: none yet).
interface PreparedChannel { channel: string; kind: ChannelKind; vad: ChannelVad; islands: number; speechSeconds: number; requests: SttRequest[]; responses: (SttResponse | null)[] }
interface SttTask { ch: PreparedChannel; index: number; audio: Int16Array | null; key: string }

// Latency barely depends on the audio length (15-45 s per request), so the requests of all channels share one pool
// instead of waiting channel after channel.
const POOL_WIDTH = 8;
const VAD_CHUNK = 30 * SR;
const turn = () => new Promise((resolve) => setImmediate(resolve));

// The STT side of one processCall: the cache, one pool of requests across the channels, and one more try at the end
// for the requests that failed. Responses are cached by the exact audio sent, so a retry after a partial failure
// re-sends only what failed.
class SttPass {
  private readonly cacheDir: string;
  private readonly width: number;
  private readonly tasks: SttTask[] = [];
  private readonly queue: SttTask[] = [];
  private running = 0;
  private idle: (() => void)[] = [];
  private retrying = false;
  private stopped = false;
  requests = 0;
  cached = 0;
  sent = 0; // provider calls, retries included
  fatal: string | null = null; // the key or the balance was refused: nothing more is sent
  private readonly identity: string;
  private readonly provider: SttProvider | null;

  constructor(dir: string, private readonly opts: PipelineOptions) {
    this.cacheDir = join(dir, "stt-cache");
    this.width = Math.max(1, opts.concurrency ?? POOL_WIDTH);
    const stt = opts.stt ?? DEFAULT_STT;
    this.identity = sttIdentity(stt);
    // An injected transcribe (tests, replays) stands for the provider; an unknown provider fails the call like any error.
    this.provider = opts.transcribe ? null : createSttProvider(stt, opts.apiKey);
  }

  /** VAD, requests, cache lookups; the misses start right away while the next channel is prepared. */
  async prepare(channel: string, kind: ChannelKind, pcm: Int16Array): Promise<PreparedChannel> {
    const vad = new ChannelVad(PROFILES[kind === "self" ? "self" : "remote"]);
    // The VAD costs seconds per channel-hour. It is streaming (the same frames whatever the chunks), so it is fed in
    // 30 s pieces with a turn for other work in between.
    for (let at = 0; at < pcm.length; at += VAD_CHUNK) {
      if (at > 0) await turn();
      vad.push(pcm.subarray(at, at + VAD_CHUNK));
    }
    const islands = vad.islands();
    const speechSeconds = islands.reduce((n, i) => n + (i.end - i.start), 0) / SR;
    const requests = buildRequests(channel, islands);
    const ch: PreparedChannel = { channel, kind, vad, islands: islands.length, speechSeconds, requests, responses: [] };
    requests.forEach((req, index) => {
      const audio = requestPcm(req, (a, b) => pcm.subarray(a, b));
      const key = sttCacheKey(this.opts.language, audio, this.identity);
      ch.responses[index] = readCached(this.cacheDir, key);
      this.requests++;
      if (ch.responses[index] !== null) {
        this.cached++;
        return;
      }
      const task = { ch, index, audio, key };
      this.tasks.push(task);
      this.enqueue(task);
    });
    return ch;
  }

  /** Waits for every request, then gives each failed one a single further try at its longest deadline. */
  async finish(): Promise<void> {
    await this.drained();
    const failed = this.tasks.filter((t) => t.ch.responses[t.index] === null);
    if (failed.length === 0 || this.fatal !== null) return;
    this.opts.log?.(`stt: ${failed.length} request(s) failed, trying each once more`);
    this.retrying = true;
    for (const t of failed) this.enqueue(t);
    await this.drained();
  }

  /** The call failed while being prepared: requests not yet sent never will be; those in flight still fill the cache. */
  stop(): void {
    this.stopped = true;
    this.queue.length = 0;
  }

  private enqueue(task: SttTask): void {
    if (this.fatal !== null || this.stopped) return;
    this.queue.push(task);
    this.pump();
  }

  private pump(): void {
    while (this.running < this.width && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.running++;
      void this.run(task).finally(() => {
        this.running--;
        this.pump();
        if (this.running === 0 && this.queue.length === 0) for (const done of this.idle.splice(0)) done();
      });
    }
  }

  private drained(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  // Never throws: a failure leaves the response null, which becomes a gap or SttIncomplete.
  private async run(task: SttTask): Promise<void> {
    const { ch, index } = task;
    const audio = task.audio!;
    const seconds = (audio.length / SR).toFixed(1);
    const label = `${ch.channel}#${index}${this.retrying ? " retry" : ""}`;
    let attempts = 0;
    const started = Date.now();
    // The try at the end of the pass waits once, as long as the last rung of the ladder, instead of climbing it again:
    // with a provider that takes requests and never answers, a second ladder doubled the pass.
    const timeouts = this.retrying ? sttTimeouts(audio.length / SR).slice(-1) : undefined;
    this.sent++;
    try {
      const response = this.opts.transcribe
        ? (attempts++, await this.opts.transcribe(audio, this.opts.language))
        : await this.provider!.transcribe(audio, { language: this.opts.language, timeouts, fetch: this.opts.fetch, onAttempt: () => attempts++ });
      ch.responses[index] = response;
      task.audio = null;
      this.opts.log?.(`stt ${label} ${seconds}s ${Date.now() - started}ms attempts=${attempts}`);
      try {
        writeCached(this.cacheDir, task.key, response);
      } catch (error) {
        // The response is still used; only a later retry of this call would have to pay for it again.
        this.opts.log?.(`stt cache write failed for ${label}: ${String(error)}`);
      }
    } catch (error) {
      this.opts.log?.(`stt failed ${label} ${seconds}s ${Date.now() - started}ms attempts=${attempts}: ${String(error)}`);
      if (isAccountError(error) && this.fatal === null) {
        this.fatal = error.message;
        this.queue.length = 0;
      }
    }
  }
}

// Today's per-channel post-processing, over the responses in request order.
function finishChannel(p: PreparedChannel, dropped: Dropped): ChannelText {
  const { channel, kind, vad } = p;
  const segs: ChannelText["segs"] = [];
  const gaps: ChannelText["gaps"] = [];
  let failed = 0;
  p.requests.forEach((req, i) => {
    const response = p.responses[i] ?? null;
    if (response === null) {
      failed++;
      for (const piece of req.pieces) gaps.push({ start: piece.callStart / SR, end: (piece.callStart + piece.len) / SR, reason: "stt_failed" });
      return;
    }
    for (const seg of mapResponse(req, response)) {
      // Whisper's word times are off by 100-300 ms and can be zero-length; look for the voice around the words too.
      const support = vad.support(Math.max(0, seg.start - 0.25), seg.end + 0.25);
      const decision = decide(seg, support, false);
      if (!decision.keep) {
        dropped.push({ channel, start: seg.start, end: seg.end, text: seg.text, reason: decision.reason });
        continue;
      }
      // The words stay with the text the filters kept (a cut hallucination takes its words along).
      const words = seg.words === undefined ? undefined
        : decision.text === seg.text ? seg.words : wordsOfText(decision.text, seg.words, (w) => w.word) ?? undefined;
      segs.push({ start: seg.start, end: seg.end, text: decision.text, voicedMs: support.voicedMs, words });
    }
  });
  segs.sort((a, b) => a.start - b.start);
  dropRepeatedShort(segs);
  for (const s of segs) if (s.dropped) dropped.push({ channel, start: s.start, end: s.end, text: s.text, reason: s.dropped });
  return { channel, kind, segs: segs.filter((s) => !s.dropped), gaps, vad: vad.stats(), islands: p.islands, speechSeconds: p.speechSeconds, failed };
}

// The captions' language at a filler (see processCall): read from this many caption words closest to it, of those this
// far either side of it; fewer than that may be nothing but the odd Latin word of Russian captions ("Jira", "API").
const FILLER_LANGUAGE_MS = 30_000;
const FILLER_LANGUAGE_WORDS = 6;

export async function processCall(dir: string, opts: PipelineOptions): Promise<PipelineResult> {
  const recorded = opts.events ?? readJsonLines<StoredEvent>(join(dir, "events.jsonl"));
  const streams = loadStreams(dir);
  const joined = recorded.find((e) => e.name === "call.joined");
  // The call starts when the user joined. Before that Meet already sends the microphone to its lobby preview, and
  // that is never transcribed. If the join was not detected (Meet changed its DOM), the first voice of another
  // participant proves a call; with neither, the page was only a lobby and nothing is published.
  const firstRemoteVoice = Math.min(...streams.filter((s) => isRemote(s) && s.activeWindows.size > 0).map((s) => Math.min(...s.activeWindows) * WINDOW_MS));
  const callStartMs = Math.floor(joined?.t ?? firstRemoteVoice);
  // Meet's caption times on the page's clock, measured once over the whole directory: where the call ends, its names
  // and its caption-only turns read the captions at the same times (channel-captions.ts captionClock).
  const clock = captionClock(recorded);
  // After Leave the tab stays open and its graph keeps sending silence; the call ends at Leave (see callEnd).
  const end = Number.isFinite(callStartMs) ? callEnd(recorded, streams, callStartMs, clock) : null;
  const callEndMs = Math.ceil(end?.callEndMs ?? Math.max(...streams.map((s) => s.lastMs)));
  const next = end?.next ?? null;
  // No stream carried audio in the call (Meet's companion mode, a phone for audio, a capture that got nothing; see
  // callEnd): nothing of the people is laid out or sent, and the transcript is what Meet's captions say (caption-only
  // turns, below), with the user's shared audio if any. Not said of a part with no stretch at all (the next meeting's
  // lobby, one another meeting's join came before): there was no call to hear.
  const noAudio = end !== null && !end.audio && callEndMs > callStartMs;
  // Everything below reads this part's own events: when the call goes on as the next part, what came from its start on
  // (a Rejoin's language, a rename, the roster and captions of the meeting after the wake, all of another meeting
  // joined in the same tab and the people Meet reported for it before that join) is that part's.
  const events = partEvents(recorded, next);
  const iso = (t: number) => new Date(t).toISOString();
  const goesOn = next === null ? "" : `; it goes on as the next part from ${iso(next.from)}`;
  if (end?.by === "page_gap") {
    // A part without audio can end a minute after the hole starts (its last caption or join), and one left before the
    // hole at that leave: the hole is dated too.
    const [a, z] = end.gap!;
    const min = Math.round((z - a) / 60_000);
    const where = end.callEndMs < a ? `at its leave, ${iso(end.callEndMs)}: no stream sent anything for ${min} min from ${iso(a)} on`
      : `at ${iso(end.callEndMs)}: no stream sent anything for ${min} min after ${noAudio ? iso(a) : "it"}`;
    opts.log?.(`the call ends ${where} (the laptop slept)${next === null ? " and nothing of the call followed" : goesOn}`);
  }
  if (end?.by === "max_part") opts.log?.(`the part is cut at ${Math.round(MAX_PART_MS / 3_600_000)} h, the longest part${goesOn}`);
  if (end?.by === "lobby") opts.log?.(`another meeting was joined in the same tab at ${iso(next!.from)} with nothing of a call before it since the leave: this part heard its lobby, and that meeting is a part of its own`);
  else if (next?.newMeeting) opts.log?.(`another meeting was joined in the same tab at ${iso(next.from)}: the call ends at ${iso(callEndMs)}, and that meeting is a part of its own`);
  if (noAudio) opts.log?.(`no stream carried audio in the call (${streams.length} stream(s) in the directory): its transcript is what Meet's captions say`);
  const code = (joined?.data.code as string | undefined) ?? meetingCodeOf(events);
  // The whole call is transcribed in one language: the popup's choice, else the service's. It is part of every cache key.
  const language = latestCallLanguage(events) ?? opts.language;
  const debug: Record<string, unknown> = {
    callStartMs, callEndMs, ...(end === null ? {} : { callEnd: { by: end.by, lastActivityMs: end.lastActivityMs, gap: end.gap, next } }),
    ...(noAudio ? { noAudio: true } : {}), language,
    streams: streams.map((s) => ({ key: s.key, kind: s.kind, batches: s.batches.length, activeSeconds: s.activeWindows.size / 10 })),
  };
  if (!Number.isFinite(callStartMs)) return { status: "not_joined", transcript: null, debug: { ...debug, reason: "no join and no remote voice" }, sttGaps: 0, usedStreams: [], code: code || null };
  if (callEndMs <= callStartMs) {
    // Voice reopened the page as the meeting before going on, and the other meeting's join, which reached us after that
    // voice, is dated before it (parts.ts meetingChange): all of it is that meeting's, the next part.
    const before = next?.newMeeting === true && next.from <= callStartMs;
    const reason = end?.by === "lobby" ? "the next meeting's lobby" : before ? "another meeting was joined before it" : "no audio";
    return { status: "empty", transcript: null, debug: { ...debug, reason }, sttGaps: 0, usedStreams: [], code: code || null, next };
  }

  // A call finished again (by hand, after a repair) chooses among the streams it still has: the audio deleted as unused
  // after an earlier finish (audio-pruned.json) is no candidate, so a choice made differently since cannot fail on it.
  // Audio put back by hand is read again.
  const pruned = prunedStreams(dir);
  // Chosen by what each stream heard within this part: a directory cut into parts (a long hole, the longest part,
  // another meeting joined in the same tab) still holds the audio of the parts after it, and a lobby or the time after
  // a leave is not the call either.
  const [fromWindow, toWindow] = [Math.floor(callStartMs / WINDOW_MS), Math.ceil(callEndMs / WINDOW_MS)];
  const inPart = (s: StreamInfo): StreamInfo => ({ ...s, activeWindows: new Set([...s.activeWindows].filter((w) => w >= fromWindow && w < toWindow)) });
  // Without audio of the people, only the user's shared audio is (a tab in companion mode presenting a video).
  const candidates = streams.filter((s) => !pruned.has(s.key) || hasStreamAudio(dir, s.key)).map(inPart);
  const choice = chooseChannels(noAudio ? candidates.filter((s) => s.kind === "share") : candidates);
  debug.channelNotes = choice.notes;
  checkAudio(dir, [...choice.self, ...choice.remote, ...choice.share], callStartMs, callEndMs);
  const usedStreams = [...choice.self, ...choice.remote, ...choice.share].map((s) => s.key);
  // The remote streams not read because one that is read carries their voice: a duplicate, or the kind of remote stream
  // not chosen (the mixes when the sources are, or the other way round); never one silent in the part. What of them
  // arrives after the finish, the transcript does not lack (ingest.ts lateForClosed).
  const remoteKind = choice.remote[0]?.kind;
  debug.coveredStreams = remoteKind === undefined ? [] : streams.map(inPart)
    .filter((s) => s.kind !== "self" && s.kind !== "share" && !usedStreams.includes(s.key) && (s.kind !== remoteKind || s.activeWindows.size >= MIN_ACTIVE_WINDOWS))
    .map((s) => s.key).sort();
  const remote = choice.remote.some((s) => s.kind === "mix")
    ? [{ channel: choice.remote[0]!.key, kind: "remote" as const, streams: choice.remote }] // the speakers' mixes, summed
    : choice.remote.map((r) => ({ channel: r.key, kind: "remote" as const, streams: [r] }));
  const plan: { channel: string; kind: ChannelKind; streams: StreamInfo[] }[] = [
    ...(choice.self.length > 0 ? [{ channel: "self", kind: "self" as const, streams: choice.self }] : []),
    ...remote,
    ...(choice.share.length > 0 ? [{ channel: "share", kind: "share" as const, streams: choice.share }] : []),
  ];
  const stt = new SttPass(dir, { ...opts, language });
  const prepared: PreparedChannel[] = [];
  try {
    for (const [n, c] of plan.entries()) {
      // Between channels, the answers already in and the service's own work get a turn.
      if (n > 0) await turn();
      const pcm = await readChannel(dir, c.streams, callStartMs, callEndMs, opts.decode ?? decodeToPcm);
      prepared.push(await stt.prepare(c.channel, c.kind, pcm));
    }
  } catch (error) {
    stt.stop();
    throw error;
  }
  await stt.finish();
  const dropped: Dropped = [];
  const channels = prepared.map((p) => finishChannel(p, dropped));
  const sttGaps = channels.reduce((n, c) => n + c.failed, 0);
  opts.log?.(`stt: ${stt.requests} request(s), ${stt.cached} cached, ${stt.sent} sent, ${sttGaps} failed`);
  if (stt.fatal !== null) throw new SttIncomplete(sttGaps, stt.fatal);
  if (sttGaps > 0 && !opts.allowGaps) throw new SttIncomplete(sttGaps);
  if (sttGaps > 0) {
    // Holes are acceptable now, a transcript made mostly of them is not.
    const sent = prepared.reduce((n, p) => n + p.requests.reduce((m, r) => m + r.pieces.reduce((k, piece) => k + piece.len, 0), 0), 0) / SR;
    const lost = channels.reduce((n, c) => n + c.gaps.reduce((m, g) => m + (g.end - g.start), 0), 0);
    if (sent <= 0 || lost > MOSTLY_GAPS * sent) {
      opts.log?.(`stt: ${lost.toFixed(1)} s of ${sent.toFixed(1)} s of speech failed: waiting for the service instead of publishing holes`);
      throw new SttIncomplete(sttGaps, null, true);
    }
  }
  debug.channels = channels.map((c) => ({ channel: c.channel, kind: c.kind, islands: c.islands, speechSeconds: +c.speechSeconds.toFixed(1), vad: c.vad, kept: c.segs.length, gaps: c.gaps.length }));
  debug.dropped = dropped;

  // ---- names ----
  // The account the page was signed in with names the user for that call; the config is the fallback.
  const selfName = (joined?.data.selfName as string | undefined) || opts.selfName || "Me";
  // The structural caption reader can latch onto the people panel (measured: "devicesmore_vertДополнительные
  // действия" under a participant's name). Real captions never contain icon ligatures.
  const screenCaps = events.filter((e) => e.name === "cap").map((e) => e.data as unknown as CapEvent)
    .filter((c) => !/[a-z]{2,}_[a-z]{2,}/u.test(c.a) && !/^(Разрешить|Admit)/u.test(c.a));
  // Our own subscription to Meet's captions channel names speakers whether or not CC was ever on; the captions read
  // off the screen are the fallback for calls where it did not run.
  const channel = channelCaptions(events, callEndMs, selfName, clock);
  // An offset measured, not necessarily the clock's: a delivery slower than a second is moved as well.
  for (const m of clock.moved.filter((x) => x.from < (next?.from ?? Infinity))) {
    opts.log?.(`captions: from ${iso(m.from)} to ${iso(m.to)} Meet's caption times are ${(Math.abs(m.shiftMs) / 1000).toFixed(1)} s off the page's arrival times (clock or delivery), moved onto the page's clock`);
  }
  const fromChannel = channel.caps.length > 0;
  const capEvents = fromChannel ? channel.caps : screenCaps;
  const words = captionWords(capEvents);
  const rosters = events.filter((e) => e.name === "roster").map((e) => (e.data.names as string[]) ?? []);
  if (channel.names.size > 0) rosters.push([...channel.names.values()]);
  const toMs = (sec: number) => callStartMs + sec * 1000;
  const selfChannel = channels.find((c) => c.kind === "self");
  const selfSpeech: [number, number][] = (selfChannel?.segs ?? []).map((s) => [toMs(s.start), toMs(s.end)]);
  const tileNames0 = rosterRemotes(rosters, selfName, new Set());
  const labels = selfLabels(words, selfSpeech, selfName, tileNames0);
  const tileRemotes = rosterRemotes(rosters, selfName, labels);
  // The segments go to attributeRemote without their words (it names segments); the words come in after it.
  const segWords = new Map<NameSeg, WordSeg["words"]>();
  const remoteSegs: NameSeg[] = channels.filter((c) => c.kind === "remote").flatMap((c) => c.segs.map((s) => {
    const seg: NameSeg = { stream: c.channel, t0: toMs(s.start), t1: toMs(s.end), text: s.text };
    if (s.words !== undefined && s.words.length > 0) segWords.set(seg, s.words.map((w) => ({ w: w.word, t0: toMs(w.start), t1: toMs(w.end) })));
    return seg;
  }));
  const remoteSpeech: [number, number][] = remoteSegs.map((s) => [s.t0, s.t1]);
  const lag = estimateLag(remoteSpeech, words);
  // Captions name speakers only while they ran. The user may close them at the start of a call: outside that window
  // a single caption speaker must not be stamped on everyone, so those turns fall back to the roster (1:1) or stay
  // unnamed.
  const capTimes = capEvents.map((c) => c.t);
  const userOff = events.find((e) => e.name === "captions.state" && e.data.state === "user_off")?.t;
  const coverStart = capTimes.length > 0 ? Math.min(...capTimes) - 10_000 : Infinity;
  const coverEnd = capTimes.length > 0 ? userOff ?? Math.max(...capTimes) + 60_000 : -Infinity;
  const covered = fromChannel
    ? (s: NameSeg) => channel.windows.some(([a, b]) => s.t1 >= a && s.t0 <= b)
    : (s: NameSeg) => s.t1 >= coverStart && s.t0 <= coverEnd;
  // The caption revisions of devices nobody could name: someone talked there whom no name covers, not even the only
  // caption speaker's. Only with the channel's captions, which carry every device's revisions (the captions read off
  // the screen name their speakers by other means); the user's own devices the page did not mark are the user.
  const unnamedRevisions = channel.anonymous.map((a) => ({ t: a.t, who: a.d }));
  const ownUnnamed = selfUnnamedDevices(unnamedRevisions, selfSpeech);
  const othersUnnamed = fromChannel ? unnamedRevisions.filter((a) => !ownUnnamed.has(a.who)) : [];
  // What those devices' captions say, under a key no name can take (attribution.ts unnamedKey).
  const othersCaps = fromChannel ? channel.anonymousCaps.filter((c) => !ownUnnamed.has(c.s)).map((c) => ({ ...c, s: unnamedKey(c.s) })) : [];
  const othersWords = captionWords(othersCaps);
  // With captions running, a filler that nobody's caption carries around that moment was not said (see isFiller).
  // Nobody's: a device nobody could name confirms one too, unless it is the user's.
  const saysAt = (s: NameSeg): ((w: CapWord) => boolean) => {
    const said = new Set(normText(s.text).split(" "));
    return (w) => w.t - lag.lagMs >= s.t0 - 1500 && w.t - lag.lagMs <= s.t1 + 4000 && said.has(w.w);
  };
  // Only captions in the call's language can confirm anything: Meet's follow its own CC language, and Russian captions
  // under English speech would drop every real "Thank you". That language changes during the call: ours asks in the
  // call's, Meet's own CC while it is on in its own, for a stretch that may be short, sparse, or run into the goodbyes
  // at the end. So it is read at each filler from the caption words closest to it, any device's (the language is the
  // subscription's, not the speaker's), not from the whole minute around it; where too few came to tell, from the call's.
  const script = LANGUAGES.find((l) => l.code === language)?.script;
  const inScript = script === undefined ? null : new RegExp(`\\p{Script=${script}}`, "u");
  const mostlyInScript = (ws: CapWord[]): boolean => inScript !== null && ws.filter((w) => inScript.test(w.w)).length * 2 >= ws.length;
  const captionsInLanguage = mostlyInScript(words);
  const heard = fromChannel ? [...words, ...captionWords([...channel.selfCaps, ...channel.anonymousCaps])] : [];
  const inLanguageAt = (s: NameSeg): boolean => {
    const mid = (s.t0 + s.t1) / 2;
    const away = (w: CapWord) => Math.abs(w.t - lag.lagMs - mid);
    const near = heard.filter((w) => w.t - lag.lagMs >= s.t0 - FILLER_LANGUAGE_MS && w.t - lag.lagMs <= s.t1 + FILLER_LANGUAGE_MS);
    if (near.length < FILLER_LANGUAGE_WORDS) return captionsInLanguage;
    return mostlyInScript(near.sort((a, b) => away(a) - away(b)).slice(0, FILLER_LANGUAGE_WORDS));
  };
  // The fillers kept only because a device nobody could name confirmed them, or because the captions at them came in
  // another language: what moves when the rule does.
  const kept = { unnamed: 0, otherLanguage: 0 };
  const fillers = fromChannel ? remoteSegs.filter((s) => {
    if (!isFiller(s.text) || !covered(s)) return false;
    const says = saysAt(s);
    if (words.some(says)) return false;
    if (othersWords.some(says)) { kept.unnamed += 1; return false; }
    if (!inLanguageAt(s)) { kept.otherLanguage += 1; return false; }
    return true;
  }) : [];
  debug.fillers = { dropped: fillers.length, ...kept };
  if (fillers.length > 0) {
    for (const f of fillers) dropped.push({ channel: f.stream, start: (f.t0 - callStartMs) / 1000, end: (f.t1 - callStartMs) / 1000, text: f.text, reason: "filler_without_caption" });
    remoteSegs.splice(0, remoteSegs.length, ...remoteSegs.filter((s) => !fillers.includes(s)));
  }
  const onlyRemote = tileRemotes.length === 1 ? tileRemotes[0]! : null;
  const segTurns = mergeTurns([
    ...attributeRemote(remoteSegs.filter(covered), words,
      { lagMs: lag.lagMs, selfLabels: labels, tileRemotes, anonymous: othersUnnamed, anonymousWords: othersWords }),
    ...remoteSegs.filter((s) => !covered(s)).map((s): Turn => ({ ...s, name: onlyRemote, via: onlyRemote ? "roster" : "unknown", conf: onlyRemote ? 0.8 : 0 })),
  ]);
  // Not where a device nobody could name talked: the turn left unnamed there may be theirs, and only the named people's
  // lines are read here (a "Хорошо." of theirs, then "Хорошо, тогда решено." from the one caption speaker, would go to
  // that speaker).
  const unnamedTalks = unnamedTalking(othersUnnamed, lag.lagMs);
  nameFromCaptionText(segTurns.filter((t) => !unnamedTalks(t.t0, t.t1)), words.filter((w) => !labels.has(w.spk)));
  const unnamedBySegments = segTurns.filter((t) => t.name === null).length;
  // Each Whisper word aligned against every remote speaker's caption words (see word-align.ts). The user's own caption
  // words take part too: a remote word the user also said names nobody. So do those of the other devices nobody could
  // name, like anyone's: a phrase of theirs is nobody's, not the named speaker's who says the same a moment later or
  // talks right before them. The alignment does not depend on the names so far; it runs here because it also measures
  // where the captions fall behind the speech, which the next step uses.
  const wordSegs: WordSeg[] = remoteSegs.flatMap((s) => { const ws = segWords.get(s); return ws ? [{ ...s, words: ws }] : []; });
  const capTokens = captionTokens(fromChannel ? [...capEvents, ...channel.selfCaps, ...othersCaps] : capEvents, new Set([...labels, selfName]));
  const { aligned, offset } = alignChannels(wordSegs, capTokens, { lagMs: lag.lagMs, ...ALIGN, ...NARROW });
  // What is still unnamed while captions ran: from who else was talking then, on which slot (see nameFromContext).
  // Only with the channel's captions, which carry every device's revisions; the page shows a few lines and can miss
  // a speaker, and a speaker missing from the captions would look like silence. The user's captions and microphone
  // tell it where the user was talking.
  const contextLagMs = contextLag(lag, offset);
  const context = fromChannel
    ? nameFromContext(segTurns, capEvents, words, {
      lagMs: contextLagMs, selfLabels: labels, eligible: covered, roster: tileRemotes,
      anonymous: unnamedRevisions, selfCaps: channel.selfCaps, selfSpeech,
    })
    : null;
  const unnamedByContext = segTurns.filter((t) => t.name === null).length;
  // Then word by word: a phrase whose words clearly match one person names its words, in named turns too. The words
  // are direct evidence, so they have the last say over both the segment vote and the structure; a phrase they leave
  // open keeps its turn's name.
  const remoteTurns = nameByPhrases(segTurns, aligned, NAMING);
  // The user's microphone: the user, and anyone in the same room whose laptop Meet joined with the user's (see
  // word-align.ts nameSelfStream). Its words are aligned like a remote channel's, one turn per segment until they are
  // named. Only with the channel's captions, the user's own device's among them: without the user's own caption words
  // to compete, a word the user said like someone else's would go to them. Whoever the remote channels' words name at
  // least as often is never named here: they are on a remote channel, their speech in the microphone is echo, and would
  // be said twice.
  const selfSegTurns: Turn[] = (selfChannel?.segs ?? []).map((s) => ({ stream: "self", t0: toMs(s.start), t1: toMs(s.end), text: s.text, name: selfName, via: "self" as const, conf: 1 }));
  let selfTurns = mergeTurns(selfSegTurns);
  let selfNames: Record<string, unknown> | null = null;
  if (fromChannel && channel.selfCaps.length > 0 && selfChannel !== undefined) {
    const selfWordSegs: WordSeg[] = selfChannel.segs.flatMap((s) => s.words === undefined || s.words.length === 0 ? []
      : [{ stream: "self", t0: toMs(s.start), t1: toMs(s.end), text: s.text, words: s.words.map((w) => ({ w: w.word, t0: toMs(w.start), t1: toMs(w.end) })) }]);
    const mic = alignChannels(selfWordSegs, micTokens(capTokens, claimedCaptions(aligned), selfName), { lagMs: lag.lagMs, ...ALIGN, ...NARROW });
    const onRemote = remotePhrases(aligned, NAMING);
    const room = nameSelfStream(selfSegTurns, mic.aligned, selfName, onRemote);
    selfTurns = mergeTurns(room.turns);
    selfNames = { offset: mic.offset, phrases: room.phrases, named: room.named, onRemote: Object.fromEntries(onRemote),
      turns: selfTurns.filter((t) => t.name !== selfName).length };
  }
  // The user's shared audio names nobody, whoever the captions or the roster offer: it is the presentation. A screen's
  // system audio carries the others too, and the user's own channel may carry the presentation (the microphone hears
  // it from the speakers, as it may hear the others, or Meet sent a track it made of it, read as the user's): what
  // another channel already has is echo. Judged per segment against the other channel's segments over the same span
  // (dropSpanEcho): merged first, a conversation the shared audio carries with short pauses is one turn no remote turn
  // covers, and minutes of a narrated video would hold every short reply of the user's.
  const shareChannel = channels.find((c) => c.kind === "share");
  const shareSegs = (shareChannel?.segs ?? []).map((s): Turn => (
    { stream: "share", t0: toMs(s.start), t1: toMs(s.end), text: s.text, name: PRESENTATION_SPEAKER, via: "share", conf: 1 }));
  const remoteSaid = channels.filter((c) => c.kind === "remote").flatMap((c) => c.segs.map((s) => ({ t0: toMs(s.start), t1: toMs(s.end), text: s.text })));
  const shareTurns = mergeTurns(dropSpanEcho(shareSegs, remoteSaid));
  const turns = [...dropSpanEcho(dropEcho(selfTurns, remoteTurns), shareSegs), ...remoteTurns, ...shareTurns].sort((a, b) => a.t0 - b.t0);
  debug.names = { selfName, tileRemotes, selfLabels: [...labels], captionWords: words.length, lag, context, contextLagMs,
    captionsFrom: fromChannel ? "channel" : screenCaps.length > 0 ? "screen" : "none",
    words: { segments: wordSegs.length, captionTokens: capTokens.length, rewritten: capTokens.filter((c) => !c.final).length,
      own: capTokens.filter((c) => c.self).length, unnamed: capTokens.filter((c) => isUnnamed(c.spk)).length, offset,
      turns: remoteTurns.filter((t) => t.via === "words").length },
    // Unnamed remote turns after each step: the segment vote, the call's structure, the words.
    unnamed: { segments: unnamedBySegments, context: unnamedByContext, words: remoteTurns.filter((t) => t.name === null).length },
    // The self stream named by its words (null: not tried).
    self: selfNames,
    channel: { devices: Object.fromEntries(channel.names), windows: channel.windows, unnamedRevisions: channel.unnamed,
      self: channel.self, selfRevisions: channel.selfRevisions, selfUnnamed: [...ownUnnamed], clock } };

  // Speech that no transcribed stream carries, from the text of the captions (see caption-only.ts): Meet does not send
  // the user a device in the same room, and often stops sending the user's microphone while that device's owner talks.
  // Only from the channel's captions (the page shows a few lines and can miss a speaker), in the call's language, and
  // with the user's own devices known: a device of the user's taken for someone else's would add the user's words under
  // that name. A call without audio has nothing else: every device's words in the call's language are its transcript,
  // the user's own devices' under the user's name (no stream carries the user's words either), and those of a device
  // nobody could name under a label of its own ("Speaker 1", in the order they first spoke). A word on its own is kept
  // there too: no real audio is next to it, and a one-word "Нет." is often the answer a decision rests on.
  const ownDevices = new Set(channel.self);
  const captionOnly = inScript !== null && (noAudio || (fromChannel && captionsInLanguage && ownDevices.size > 0))
    ? captionOnlyTurns(captionUtterances(captionItems(events, clock), (d) => {
      const name = channel.names.get(d);
      if (ownDevices.has(d) || (name !== undefined && labels.has(stripMarks(name)))) return noAudio ? selfName : null;
      return name !== undefined ? stripMarks(name) : noAudio ? unnamedKey(d) : null;
    }), {
      lagMs: contextLagMs, callStartMs, callEndMs, audio: turns, script: inScript,
      // The user's shared audio carries no one's words Meet captions: a presentation playing hears nobody in the room.
      voiced: (a, b) => prepared.some((p) => p.kind !== "share" && p.vad.support((a - callStartMs) / 1000, (b - callStartMs) / 1000).voicedMs > 0),
    }, noAudio ? { ...CAPTION_ONLY, minWords: 1 } : CAPTION_ONLY)
    : null;
  if (captionOnly !== null && noAudio) {
    const placeholders = new Map<string, string>();
    const label = (key: string): string => placeholders.get(key) ?? placeholders.set(key, placeholderSpeaker(placeholders.size + 1)).get(key)!;
    for (const t of captionOnly.turns) if (t.name !== null && isUnnamed(t.name)) t.name = label(t.name);
    for (const d of Object.values(captionOnly.devices)) if (isUnnamed(d.name)) d.name = placeholders.get(d.name) ?? "(unnamed)";
  }
  debug.captionOnly = captionOnly === null ? null : { lagMs: contextLagMs, turns: captionOnly.turns.length, devices: captionOnly.devices };

  // Messages typed into the call's chat, named as the captions are: the user's own devices and labels are the user,
  // a device Meet's channel named is that person, one it did not stays unnamed (a placeholder below).
  const chat = chatTurns(events, {
    selfName, selfDevices: ownDevices, callStartMs, callEndMs,
    nameOf: (d) => {
      const name = channel.names.get(d);
      if (name === undefined) return null;
      return labels.has(stripMarks(name)) ? selfName : stripMarks(name);
    },
  });
  debug.chat = chat.debug;

  // Nothing left, and some of it never came back from the service: not "nobody spoke", only "not heard yet". The
  // captions' text never stands in for that: a failed request is audio with voice in it, which they do not fill.
  if (turns.length === 0 && sttGaps > 0) throw new SttIncomplete(sttGaps, null, true);
  const allTurns = [...turns, ...(captionOnly?.turns ?? []), ...chat.turns].sort((a, b) => a.t0 - b.t0);
  if (allTurns.length === 0) {
    if (noAudio) debug.reason = "no audio, and no caption words to keep";
    return { status: "empty", transcript: null, debug, sttGaps, usedStreams, code: code || null, next, ...(noAudio ? { noAudio } : {}) };
  }

  // ---- transcript ----
  // A voice nobody could name gets a placeholder label per stream ("Speaker 1"): the transcript still reads, and every
  // reader that treats speaker names as people recognises the label by the same pattern (src/core/speakers.ts).
  const speakerIds = new Map<string, number>([[selfName, 0]]);
  const unknownByStream = new Map<string, string>();
  const nameOf = (t: Turn): string => {
    if (t.name) return t.name;
    let label = unknownByStream.get(t.stream);
    if (label === undefined) {
      label = placeholderSpeaker(unknownByStream.size + 1);
      unknownByStream.set(t.stream, label);
    }
    return label;
  };
  const out: TranscriptTurn[] = allTurns.map((t, index) => {
    const name = nameOf(t);
    if (!speakerIds.has(name)) speakerIds.set(name, speakerIds.size);
    return {
      index,
      text: t.text.trim(),
      speakerId: speakerIds.get(name)!,
      speakerName: name,
      startTime: round3((t.t0 - callStartMs) / 1000),
      endTime: round3(Math.max(t.t0, t.t1) / 1000 - callStartMs / 1000),
      sentiment: null,
      stream: t.stream,
      via: t.via,
    };
  }).filter((t) => t.text !== "").map((t, index) => ({ ...t, index }));

  const participants = [...new Set([selfName, ...tileRemotes, ...[...speakerIds.keys()].filter((n) => !isPlaceholderSpeaker(n) && !isPresentationSpeaker(n))])];
  const part = opts.part ?? 1;
  const meetingPart = opts.meetingPart ?? part;
  // The user's own title (popup or meetings page) wins; otherwise Meet's, and continuation parts say which part of
  // their meeting they are (another meeting joined in the same tab starts again at 1; its id still counts the page's).
  const title = latestCallTitle(events) ?? cleanTitle((joined?.data.title as string | undefined) ?? "", code) + (meetingPart > 1 ? ` (part ${meetingPart})` : "");
  const pageId = events[0]?.page ?? dir.split("/").at(-1)!.replace(/~\d+$/u, "");
  const transcript: Transcript = {
    schema: "google-meet-catcher/transcript@1",
    id: `google-meet-catcher:${pageId}${part > 1 ? `-part${part}` : ""}`,
    title,
    meetingDate: new Date(callStartMs).toISOString(),
    duration: Math.round((callEndMs - callStartMs) / 60000),
    meetingLink: code ? `https://meet.google.com/${code}` : null,
    language,
    participants: participants.map((name) => ({ name, email: null })),
    speakers: [...speakerIds].map(([name, id]) => ({ id, name })),
    turns: out,
    gaps: channels.flatMap((c) => c.gaps.map((g) => ({ channel: c.channel, startTime: round3(g.start), endTime: round3(g.end), reason: g.reason }))),
  };
  validate(transcript);
  return { status: "published", transcript, debug, sttGaps, usedStreams, code: code || null, next, ...(noAudio ? { noAudio } : {}) };
}

// Caption timing can be missing for a stretch (a line first seen already complete, or the reader briefly lost the
// caption region), but the caption text still names who said it. An unnamed turn whose words are almost all in
// exactly one nearby caption line takes that line's speaker.
function nameFromCaptionText(turns: Turn[], words: ReturnType<typeof captionWords>): void {
  const lines = new Map<string, { spk: string; text: string; last: number }>();
  for (const w of words) {
    const line = lines.get(w.key) ?? { spk: w.spk, text: "", last: 0 };
    line.text += ` ${w.w}`;
    line.last = Math.max(line.last, w.t);
    lines.set(w.key, line);
  }
  for (const turn of turns) {
    if (turn.name !== null) continue;
    const speakers = new Set<string>();
    for (const line of lines.values()) {
      if (line.last < turn.t0 - 5_000 || line.last > turn.t1 + 60_000) continue;
      if (containment(turn.text, line.text) >= 0.6) speakers.add(line.spk);
    }
    if (speakers.size === 1) {
      turn.name = [...speakers][0]!;
      turn.via = "captions";
      turn.conf = 0.6;
    }
  }
}

// The newest `call.title` event (the user renamed the call); ties go to the one stored last.
export function latestCallTitle(events: { t: number; name: string; data: Record<string, unknown> }[]): string | null {
  let best: { t: number; title: string } | null = null;
  for (const e of events) {
    if (e.name !== "call.title") continue;
    const title = callTitle(e.data?.title);
    if (title !== null && (best === null || e.t >= best.t)) best = { t: e.t, title };
  }
  return best?.title ?? null;
}

// The newest `call.language` event: the user's choice in the popup, or null for none. The relay states the choice in
// force at every join (null when nobody chose one for that meeting), so a choice made for another meeting in the same
// tab stops counting. Unlisted values and events without the field are ignored; ties go to the one stored last.
export function latestCallLanguage(events: { t: number; name: string; data: Record<string, unknown> }[]): string | null {
  let best: { t: number; language: string | null } | null = null;
  for (const e of events) {
    if (e.name !== "call.language") continue;
    const raw = e.data?.language;
    const language = raw === null ? null : callLanguage(raw);
    if (raw !== null && language === null) continue;
    if (best === null || e.t >= best.t) best = { t: e.t, language };
  }
  return best?.language ?? null;
}

export function meetingCodeOf(events: { data: Record<string, unknown> }[]): string | null {
  for (const e of events) {
    const url = e.data?.url;
    if (typeof url === "string") {
      const m = /\/([a-z]{3}-[a-z]{4}-[a-z]{3})/.exec(url);
      if (m) return m[1]!;
    }
  }
  return null;
}

export function cleanTitle(title: string, code: string | null): string {
  const t = title.replace(/^Meet\s*[–-]\s*/u, "").trim();
  return t !== "" && t !== "Meet" ? t : code ?? "Google Meet";
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

// What the database ingest relies on: a UTC date, turns indexed 0..n-1 (sentences.idx is unique per call), sorted,
// non-blank, and every turn's speaker listed.
export function validate(t: Transcript): void {
  if (new Date(t.meetingDate).toISOString() !== t.meetingDate) throw new Error("meetingDate must be UTC toISOString");
  if (t.turns.length === 0) throw new Error("no turns");
  const ids = new Set(t.speakers.map((s) => s.id));
  t.turns.forEach((u, i) => {
    if (u.index !== i) throw new Error("turn index must be 0..n-1");
    if (!u.text.trim()) throw new Error("blank turn text");
    if (!Number.isFinite(u.startTime) || !Number.isFinite(u.endTime) || u.endTime < u.startTime) throw new Error("bad turn times");
    if (i > 0 && u.startTime < t.turns[i - 1]!.startTime) throw new Error("turns must be sorted");
    if (!ids.has(u.speakerId)) throw new Error("speakerId missing from speakers");
  });
}

/**
 * The transcript as markdown. `late`: the stretches whose audio reached the service only after it was made (calls.ts
 * lateAudio, seconds from the call's start), which it lacks like its gaps: the export adds them, the file never has any.
 */
export function toMarkdown(t: Transcript, late: readonly { startTime: number; endTime: number }[] = [],
  breaks: readonly { at: number; gap: number }[] = []): string {
  const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const lines = [`# ${t.title}`, "", `- Date: ${t.meetingDate}`, `- Participants: ${t.participants.map((p) => p.name).join(", ")}`];
  if (t.gaps.length > 0) lines.push(`- Gaps: ${t.gaps.map((g) => `${mmss(g.startTime)}–${mmss(g.endTime)} (${g.reason})`).join(", ")}`);
  if (late.length > 0) lines.push(`- Arrived after the transcript was made, not in it: ${late.map((g) => `${mmss(g.startTime)}–${mmss(g.endTime)}`).join(", ")}`);
  lines.push("");
  let next = 0;
  const addBreak = (marker: (typeof breaks)[number]) => lines.push(`[${mmss(marker.at)}] ${rejoinLabel(marker.gap)}`);
  for (const b of speakerBlocks(t.turns, breaks)) {
    while (next < breaks.length && breaks[next]!.at <= b.startTime) addBreak(breaks[next++]!);
    lines.push(`[${mmss(b.startTime)}] ${speakerLabel(b.speakerName, b.kind)}: ${oneLine(b.turns.map((x) => x.text).join(" "))}`);
  }
  while (next < breaks.length) addBreak(breaks[next++]!);
  return `${lines.join("\n")}\n`;
}
