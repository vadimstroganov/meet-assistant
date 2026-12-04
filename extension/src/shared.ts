// repo-language: cyrillic-data (language names shown in their own language).
// Shared between the three extension realms and the service. Kept dependency-free (the wire contract it imports is
// too): every realm bundles its own copy.

import { linkProofInput } from "../../src/recorder/wire-contract";
import { chatKind, type ChatKind } from "../../src/core/chat";

// PCM leaves the page as 16 kHz mono Int16: what Whisper consumes, and 1/6 of the bytes of 48 kHz float.
export const TARGET_RATE = 16000;

// Short batches bound what a closed tab can lose. The old implementation sent every 10 ms frame separately through a
// strictly ordered queue with per-frame receipts and lost most of each call to backpressure; a few batches per
// second per stream is cheap for runtime messaging and for a loopback HTTP service.
export const BATCH_SECONDS = 2;

export type StreamKind = "self" | "source" | "mix";

export interface PcmBatch {
  type: "pcm";
  page: string; // one id per page load, so two tabs never mix
  key: string; // stream id within the page
  kind: StreamKind;
  seq: number;
  sampleRate: number;
  t0: number; // wall clock (ms) of the first sample
  samples: number;
  rms: number[]; // one value per 100 ms window, 0..1
  pcm: ArrayBuffer; // Int16 little-endian; empty when `zero`
  // Exact digital silence: `samples` of zeros that travel and are stored without bytes (about half of a group call's
  // streams are muted or unused slots). Only set when the relay advertised it can carry such batches.
  zero?: true;
  // The user's own shared tab or screen audio (display-audio.ts), on every batch of its stream, whose kind is "source":
  // a service that knows the mark transcribes it as the presentation; an older one takes it for someone else's audio.
  share?: true;
}

export interface PageEvent {
  type: "event";
  page: string;
  t: number; // wall clock (ms)
  name: string;
  data: Record<string, unknown>;
}

export type PageMessage = PcmBatch | PageEvent;

// Page realm <-> relay protocol over the relay-owned MessagePort. `resend` asks the page realm to repeat what it knows
// about the call (devices, caption subscriptions) for a recording started mid-call. `recording` is the user's choice
// for this page: the page realm outlives the relay across extension updates and hands the choice to the next relay
// in its welcome, so a paused call does not silently resume after an update. `language` is the language chosen in
// the popup for one meeting (null: none, follow Meet's own CC): the page realm asks Meet's captions in it and hands it
// back in its welcome for the same reason.
// `zero` is the relay saying it carries batches of exact silence without their bytes (PcmBatch.zero); a page realm
// hands a relay that never said so the full zero-filled buffer instead. `cc` is Meet's CC button as the relay reads
// it: while it is off, the page realm subscribes Meet's captions on a channel of its own. `ccOff` is the meeting in
// which the user switched Meet's CC off themselves (null: switched on again, or the call ended): the page realm keeps
// it for that call and hands it back in its welcome, so a relay injected mid-call does not switch CC on against it.
export type ToRelay =
  | { id: number; message: PageMessage }
  | { welcome: string; recording?: boolean; language?: { meeting: string | null; language: string }; ccOff?: string };
// `defaultLanguage` is the service's default call language (config `language`), which the page realm asks Meet's
// captions in while nobody chose one and Meet's own CC has not named one; a page realm from before it ignores it.
export type ToPage =
  | { ack: number } | { ping: 1 } | { resend: 1 } | { recording: boolean } | { zero: 1 } | { language: string | null; meeting: string | null }
  | { defaultLanguage: string } | { cc: boolean } | { stalled: 1 } | { ccOff: string | null };

// The handshake key and every other wire identifier live in the frozen contract shared with the daemon.
export { MAIN_HELLO } from "../../src/recorder/wire-contract";

/** The user switched CC off in the call on screen (`offIn`: the meeting they did it in, `inCall`: the one joined now). */
export function userCcOffHolds(offIn: string | null, inCall: string | null | undefined): boolean {
  return offIn !== null && offIn === inCall;
}

/**
 * A frame of meet.google.com inside another site's page (Meet in a Google Docs side panel): the popup and the badge
 * only reach a Meet tab's top frame, so a recording there could be neither seen nor paused. `ancestors`: the frame's
 * location.ancestorOrigins, the top page's origin last.
 */
export function framedOutsideMeet(isTop: boolean, ancestors: ArrayLike<string> | undefined): boolean {
  if (isTop || ancestors === undefined || ancestors.length === 0) return false;
  return ancestors[ancestors.length - 1] !== "https://meet.google.com";
}

// Batches are 2 s; anything up to 10 s at the target rate is plausible, and a zero batch has no body to bound it.
export const MAX_BATCH_SAMPLES = 160_000;

/** True when every byte is 0: exact digital silence (rms is rounded to 1e-5, so it cannot tell). */
export function isAllZero(buffer: ArrayBuffer): boolean {
  const words = new Uint32Array(buffer, 0, buffer.byteLength >>> 2);
  for (let i = 0; i < words.length; i++) if (words[i] !== 0) return false;
  const tail = new Uint8Array(buffer, words.length * 4);
  for (let i = 0; i < tail.length; i++) if (tail[i] !== 0) return false;
  return true;
}

/** A zero batch in its full form, for a relay that cannot carry the compact one. */
export function expandZero(batch: PcmBatch): PcmBatch {
  if (batch.zero !== true) return batch;
  const { zero: _zero, ...rest } = batch;
  return { ...rest, pcm: new ArrayBuffer(batch.samples * 2) };
}

export async function linkProof(digest: (algorithm: string, data: BufferSource) => Promise<ArrayBuffer>, secret: string, nonce: string): Promise<string> {
  const bytes = await digest("SHA-256", new TextEncoder().encode(linkProofInput(secret, nonce)));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- extension UI (popup, meetings page) --------------------------------------------------------------------------

// What the popup, the meetings page and the notifications tell the user to run when the recording service does not
// answer: the product CLI starts it, and its status says what is wrong.
export const START_COMMAND = "meet-assistant start";
export const STATUS_COMMAND = "meet-assistant status";
// Where the user reloads the extension by hand (the list, whose card for an unpacked extension has the reload button).
export const EXTENSIONS_PAGE = "chrome://extensions";

// A call directory: one per page load, or an earlier part of it kept as `page~n`. Nothing else ever becomes a path.
export const CALL_ID = /^[a-z0-9-]{1,80}(~\d{1,4})?$/;
export const TITLE_MAX = 200;

// A user's title for a call: trimmed, runs of whitespace and control characters collapsed to one space (a newline
// would break the transcript's markdown heading); null when empty or longer than TITLE_MAX.
export function callTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
  const length = [...title].length;
  return length >= 1 && length <= TITLE_MAX ? title : null;
}

// The language a call is spoken in, chosen in the popup: Whisper transcribes the whole call in it and Meet's captions
// (which name the speakers) are asked for in it. A new language is one more line here: `code` is what Whisper takes
// (ISO-639-1), `name` is how the popup shows it (in that language), `captions` is Meet's BCP-47 caption language,
// `script` the Unicode script it is written in (to tell whether Meet's captions are in it).
export const LANGUAGES = [
  { code: "ru", name: "Русский", captions: "ru-RU", script: "Cyrillic" },
  { code: "en", name: "English", captions: "en-US", script: "Latin" },
] as const satisfies readonly { code: string; name: string; captions: string; script: string }[];
export const DEFAULT_LANGUAGE = "ru";
/** chrome.storage.local: the service's default call language (/v2/status `language`) as the worker last read it; the
 *  relay uses it for a meeting nobody chose a language for. DEFAULT_LANGUAGE stands in until the worker has read it. */
export const DEFAULT_LANGUAGE_KEY = "defaultLanguage";

/** A listed language code, or null. */
export function callLanguage(value: unknown): string | null {
  return LANGUAGES.find((l) => l.code === value)?.code ?? null;
}

export function captionsLanguage(code: string): string {
  return (LANGUAGES.find((l) => l.code === code) ?? LANGUAGES.find((l) => l.code === DEFAULT_LANGUAGE)!).captions;
}

// What the relay of a Meet tab reports to the popup (chrome.tabs.sendMessage to frame 0).
export interface TabState {
  phase: "idle" | "lobby" | "in_call";
  code: string | null;
  title: string | null;
  language: string; // the call's language: the user's choice for this meeting, else the default
  languageChosen: boolean; // whether `language` is the user's choice (else the service's default, as last known)
  joinedAt: number | null;
  recording: boolean;
  recordingSince: number | null;
  participants: { name: string; present: boolean }[];
  autoCapture: boolean;
  service: "ok" | "failing";
  health: CaptureHealth;
}

// Whether the call in a tab is really being captured, most severe first. `no_page`: the page realm never connected
// (tab opened before the extension); `no_audio`: in a call but no audio batches arrive; `disk_full`/`service_down`:
// batches wait in the tab; `remote_silent`: others' captions arrive while none of their audio does.
export type CaptureProblem = "no_page" | "no_audio" | "disk_full" | "service_down" | "remote_silent";
export interface CaptureHealth {
  problem: CaptureProblem | null; // null: healthy, or nothing to judge
  since: number | null; // wall ms the problem started
  lost: number; // batches the page realm evicted from its buffer
}
// Relay -> worker. The worker answers every delivery (a pcm batch or an event) with a DeliveryReply; `disk_full` is the
// service refusing to write (507), and the tab keeps the data.
export type DeliveryReply = { ok: boolean; error?: "disk_full" | "offline" | "failed" };
// The top frame's relay drives the toolbar badge: REC while a call is recorded and healthy, "!" while it is recorded
// with a problem, nothing otherwise. Sent on every change and every 5 s while shown; the worker clears a badge that
// was not repeated for 15 s (a closed tab, a dead relay). `call` identifies the call for a one-time notification.
export type BadgeState = "rec" | "warn" | "off";
export interface BadgeControl { control: "badge"; state: BadgeState; problem: CaptureProblem | null; call: string; at: number }
export type TabRequest =
  | { ui: "tab.state" } | { ui: "tab.record"; on: boolean } | { ui: "tab.title"; title: string } | { ui: "tab.language"; language: string };

export interface MembershipGuard {
  count: number;
  digest: string;
}

export function validMembershipGuard(value: unknown): value is MembershipGuard {
  if (typeof value !== "object" || value === null) return false;
  const { count, digest } = value as Partial<MembershipGuard>;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 &&
    typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest);
}

// One meeting as the service lists it. A meeting with rejoins uses its first recording's id.
export interface CallSummary {
  id: string;
  part: number;
  title: string;
  code: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: "recording" | "processing" | "retrying" | "ready" | "failed" | "empty";
  participants: string[];
  turns: number;
  language?: string; // the call's language, only when it is not the default
  nextAttemptAt?: number;
  error?: string;
  parts?: string[]; // the group's ordered recording ids, including its first
  guard?: MembershipGuard;
  mergePreviousGuard?: MembershipGuard;
  mergePrevious?: string; // the preceding recording id, when a merge is available
}

// GET /v2/status (bearer). Disk states: low below 5 GB free, critical below 1 GB (then pcm and events get 507).
// The first three fields are what every daemon sends; the optional rest (ServiceStatusExtras) come from newer daemons
// and from the parts that own them (docs/design-v2.md §7), so a page must treat each as possibly absent.
export interface ServiceStatus extends ServiceStatusExtras {
  disk: { free: number; total: number; state: "ok" | "low" | "critical" } | null;
  apiKey: boolean;
  finishing: { current: string | null; queued: number };
}

export interface ServiceStatusExtras {
  mergeGapMinutes?: number; // live grouping window
  groupNotesActivationWarning?: string;
  meetingGuards?: 1; // identity-based membership guards
  /** Staged deletions that could not be completed or rolled back. */
  deletionProblems?: string[];
  /** The running daemon's version (package.json). */
  version?: string;
  /**
   * The calls (page ids) being recorded right now, as the recorder itself sees them: a batch stored in the last two
   * minutes, or a call joined and not left yet (for up to three hours since it was last heard from).
   */
  recording?: string[];
  /** The default call language (config `language`): what the popup shows when no language was chosen. */
  language?: string;
  /** AI notes. `paused`: waiting for the user (login, quota); `off`: llm_provider none or no provider found. */
  ai?: AiStatus;
  /** Speech to text. `rejected`: the provider refused the key or the balance (401/402/403). */
  stt?: { provider: string; key: "ok" | "missing" | "rejected" };
  /**
   * Releases. `available` is the newer version when there is one; `error` says why a check failed. `checkedAt`: the
   * last check (epoch ms); `lastSuccessAt`: the last one that reached the release repository (absent: none ever did).
   * `installing`: an update on its way in (asked for from the popup, or found by the daemon's own check).
   * `selfUpdate`: this service can install a release itself (POST /v2/update/install): it runs from a release and a
   * service manager restarts it. Absent on older services, which have no such route.
   */
  update?: {
    current: string; available?: string; state: UpdateState; error?: string; checkedAt?: number; lastSuccessAt?: number;
    installing?: UpdateProgress; selfUpdate?: boolean;
  };
  /**
   * The extension the daemon last heard from with the bearer (x-ma-build); `current`: that build is the daemon's own.
   * `unverified`: a build that only said hello since (no bearer: built for another secret, or not ours at all).
   */
  extension?: { build?: string; current?: boolean; lastSeen?: number; unverified?: { build?: string; origin?: string; lastSeen: number } };
  /**
   * The database side (ingest, AI, search): recording never depends on it. `pending`: calls waiting to be ingested;
   * `failed`: calls the database refused for good (`meet-assistant retry` tries them again).
   */
  store?: { state: "ok" | "error" | "starting"; error?: string; pending?: number; failed?: number };
  /**
   * Semantic search (the embedding index). `off`: keyword search only, on purpose (no provider or no key); `error`: the
   * user must fix something (the key, the model), search matches words only meanwhile; `ok` with `retryAt`: a busy
   * provider being waited out.
   */
  search?: SearchStatus;
  /**
   * config.json does not parse: the service keeps its last good settings (lastGood true) or, when it started on the
   * broken file, records on install.json's port and holds everything else back (lastGood false).
   */
  config?: { error: string; lastGood?: boolean };
}

export interface SearchStatus {
  provider: string;
  state: "ok" | "off" | "error";
  message?: string;
  /** Epoch ms of the next attempt. */
  retryAt?: number;
}

export interface AiStatus {
  provider: string;
  /** Who the provider is signed in as, when known (e.g. an email and plan). */
  identity?: string;
  state: "ok" | "paused" | "off" | "error";
  /** What is wrong and what fixes it, for the popup. */
  message?: string;
  /** Epoch ms of the next automatic retry. */
  retryAt?: number;
}

export type UpdateState = "up_to_date" | "available" | "needs_manual" | "checking" | "offline" | "error" | "off";

/**
 * An update on its way in: `checking` the release repository, `preparing` the release (download, selftest on a copy of
 * the database), `waiting` for no call to be recorded or processed (`reason`: what it waits for), `activating` (the
 * service restarts into it), or `failed` (`error`: why; the popup offers to try again). `version` once it is known.
 */
export interface UpdateProgress {
  step: "checking" | "preparing" | "waiting" | "activating" | "failed";
  version?: string;
  reason?: string;
  error?: string;
}

/**
 * POST /v2/update/install: the daemon checks for the newest release and installs it between calls. `started` with
 * the step it is at (an install already under way answers the same); `refused` when this daemon cannot update itself
 * (run from a checkout, or no service restarts it), with what to do instead.
 */
export type UpdateInstallReply = { state: "started"; step: UpdateProgress["step"]; version?: string } | { state: "refused"; error: string };

// ---- a call's AI notes, shown above its transcript -----------------------------------------------------------------

/** ready: notes for the current transcript; pending: queued; updating: the transcript changed, new notes queued;
 *  unwritten: historical whole-meeting notes awaiting an explicit request; off: AI notes are turned off; failed: gave up (a retry from the page resets it). */
export type NotesState = "unwritten" | "ready" | "pending" | "updating" | "off" | "failed";

export interface CallNotes {
  overview: string;
  short_summary: string;
  action_items: { owner: string; task: string; due: string | null }[];
  decisions: string[];
  open_questions: string[];
  keywords: string[];
}

export const EMPTY_NOTES: CallNotes = { overview: "", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] };

/**
 * GET /v2/calls/:id. `summary` and `transcript` are what every daemon sends; `dbId` (the call's id in the database, e.g.
 * `meet:<page>`), `notesState` and `notes` come once the call is in the database. `hidden` is set when the database row
 * is hidden (`meet-assistant hide`: a duplicate recording, a test): such a call is left out of GET /v2/calls, and its
 * detail still opens. `T` is the transcript's shape, which the service (src/recorder/pipeline.ts) and the pages
 * (extension/ui/shared.ts) each describe.
 */
export interface CallDetail<T = unknown> {
  summary: CallSummary;
  transcript: T | null;
  dbId?: string;
  notesState?: NotesState;
  notesError?: string;
  notes?: CallNotes | null;
  hidden?: { reason: string | null; duplicateOf: string | null };
  breaks?: { at: number; gap: number }[]; // rejoin offset and seconds spent outside the call
  /**
   * Stretches of a finished call (seconds from its start, as the transcript's gaps) whose audio reached the service
   * only after the transcript was made (a tab's backlog after a long outage): they are not in it. Absent when none.
   */
  lateAudio?: { startTime: number; endTime: number }[];
}

// How a transcript reads: one person's consecutive turns (the STT's sentence-sized pieces) as one block, the way
// meeting notes apps show them, unless they pause longer than this. The stored turns stay as they are.
export const BLOCK_PAUSE_S = 30;
/**
 * Consecutive turns of one speaker within BLOCK_PAUSE_S as one block, the way the meetings page and the markdown show
 * them. A chat message (via "chat" / "chat_private") is a block of its own: a message is a unit, and it never joins the
 * speech around it. Turns without a `via` (transcripts from before) group as speech.
 */
export function speakerBlocks<T extends { speakerName: string; startTime: number; endTime: number; via?: string }>(
  turns: T[], breaks: readonly { at: number }[] = [],
): { speakerName: string; startTime: number; endTime: number; kind: ChatKind | null; turns: T[] }[] {
  const out: { speakerName: string; startTime: number; endTime: number; kind: ChatKind | null; turns: T[] }[] = [];
  let boundary = 0;
  for (const turn of turns) {
    const afterBreak = boundary < breaks.length && breaks[boundary]!.at <= turn.startTime;
    while (boundary < breaks.length && breaks[boundary]!.at <= turn.startTime) boundary++;
    const kind = chatKind(turn.via);
    const last = out.at(-1);
    if (!afterBreak && last && kind === null && last.kind === null && last.speakerName === turn.speakerName && turn.startTime - last.endTime <= BLOCK_PAUSE_S) {
      last.turns.push(turn);
      last.endTime = Math.max(last.endTime, turn.endTime);
    } else out.push({ speakerName: turn.speakerName, startTime: turn.startTime, endTime: turn.endTime, kind, turns: [turn] });
  }
  return out;
}

export function rejoinLabel(gap: number): string {
  if (gap <= 0) return "Rejoined";
  if (gap < 1) return "Rejoined in under 1 sec";
  if (gap < 60) return `Rejoined after ${Math.floor(gap)} sec`;
  const minutes = Math.floor(gap / 60);
  if (minutes < 60) return `Rejoined after ${minutes} min`;
  const hours = `${Math.floor(minutes / 60)} hr`;
  return `Rejoined after ${hours}${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

// Extension pages -> worker. Content scripts are refused.
type MeetingGuard = { id: string; startedAt?: number; guard?: MembershipGuard };
export type UiRequest =
  | { ui: "service" }
  | { ui: "calls"; limit?: number }
  | { ui: "call"; id: string }
  | { ui: "markdown"; id: string }
  | ({ ui: "rename"; title: string } & MeetingGuard)
  | ({ ui: "delete" } & MeetingGuard)
  | ({ ui: "notes" } & MeetingGuard)
  | ({ ui: "group"; previousId: string; previousGuard?: MembershipGuard; action: "split" | "merge" } & MeetingGuard)
  | { ui: "update" };
// `busy`: the service will not do it now (a call being recorded or processed cannot be deleted). `changed`: the call
// at that id is another one now (the tab joined again and the call it was moved to an earlier part).
export type UiError = "offline" | "not_found" | "bad_request" | "busy" | "changed" | "failed";
export type UiReply<T = unknown> = { ok: true; data: T } | { ok: false; error: UiError; reason?: string };

export function isPageMessage(value: unknown): value is PageMessage {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  if (typeof m.page !== "string") return false;
  if (m.type === "event") return typeof m.name === "string" && typeof m.t === "number" && typeof m.data === "object";
  const samples = m.samples;
  return (
    m.type === "pcm" && typeof m.key === "string" && typeof m.kind === "string" && typeof m.seq === "number" &&
    typeof m.t0 === "number" && typeof samples === "number" && Number.isInteger(samples) && samples >= 1 &&
    samples <= MAX_BATCH_SAMPLES && Array.isArray(m.rms) && m.pcm instanceof ArrayBuffer &&
    m.pcm.byteLength === (m.zero === true ? 0 : samples * 2)
  );
}
