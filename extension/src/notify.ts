// What the worker tells the user in system notifications: a call's transcript is ready (or could not be made), a
// call is being recorded with a problem, the disk is running out, the extension needs a reload by hand. Pure: the worker polls the service and keeps the
// state in chrome.storage; no chrome.* here. Notifications are never the only signal (macOS may hide them): the
// badge, the popup and the meetings page say the same.

import { EXTENSIONS_PAGE, START_COMMAND, type CallSummary, type CaptureProblem } from "./shared";

type Status = CallSummary["status"];
const TERMINAL: ReadonlySet<Status> = new Set<Status>(["ready", "failed", "empty"]);
const KEEP_CALLS = 300;
export const PER_POLL = 3;
const EMPTY_WORTH_MS = 120_000; // a short empty page is a mis-click, not a call that lost its sound
export const HEALTH_AFTER_MS = 20_000; // a problem must outlast this before it is worth a notification
export const DISK_REARM_BYTES = 8e9; // warned below the service's "low" (5 GB); again only after rising above this

export interface Notice { id: string; title: string; message: string }

// An earlier part of a call is renamed `<page>~n` when the user rejoins; the part number stays with it.
export const callKey = (c: Pick<CallSummary, "id" | "part">): string => `${c.id.replace(/~\d+$/u, "")}#${c.part}`;

interface SeenCall {
  status: Status;
  at: number;
  final?: boolean; // a worthwhile terminal meeting has already been seen
  covered?: { parts: string[]; through: number };
}
export interface Seen { primedAt: number; calls: Record<string, SeenCall> }

export function isSeen(value: unknown): value is Seen {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.primedAt === "number" && typeof v.calls === "object" && v.calls !== null;
}

// The first run only records what is there, so installing or clearing storage never shows a storm of old calls. After
// that a call is announced once, when it reaches a final state: ready, failed, or empty when it was long enough and
// had people in it. A call first seen already final is announced only if it ended after the first run.
export function diffCalls(seen: Seen | null, calls: readonly CallSummary[], now: number): { seen: Seen; notify: CallSummary[] } {
  const next: Seen = { primedAt: seen?.primedAt ?? now, calls: { ...seen?.calls } };
  const notify: CallSummary[] = [];
  // A split of an already finished group should not announce its historical members as new meetings.
  const covered = new Map<string, number>();
  for (const before of Object.values(seen?.calls ?? {})) {
    if (!before.covered) continue;
    for (const id of before.covered.parts) covered.set(id, Math.max(before.covered.through, covered.get(id) ?? 0));
  }
  for (const c of calls) {
    const pagePart = callKey(c);
    const previously = next.calls[pagePart];
    // An empty visit can share its part number with the next recording in that tab.
    const key = previously && previously.at !== c.startedAt ? `${pagePart}@${c.startedAt}` : pagePart;
    const before = seen?.calls[key];
    const end = c.endedAt ?? c.startedAt;
    const terminal = TERMINAL.has(c.status) && (c.status !== "empty" || ((c.durationMs ?? 0) >= EMPTY_WORTH_MS && c.participants.length > 0));
    const wasFinal = before !== undefined && before.at === c.startedAt && (before.final ?? TERMINAL.has(before.status));
    const wasCovered = (covered.get(c.id) ?? -Infinity) >= end;
    const coverage = terminal && c.parts ? { parts: c.parts, through: end } : before?.covered;
    next.calls[key] = { status: c.status, at: c.startedAt, final: terminal || wasFinal || wasCovered, ...(coverage && { covered: coverage }) };
    if (seen === null || !terminal || wasFinal || wasCovered || (before === undefined && end < seen.primedAt)) continue;
    notify.push(c);
  }
  const recent = Object.entries(next.calls).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP_CALLS);
  return { seen: { primedAt: next.primedAt, calls: Object.fromEntries(recent) }, notify };
}

/** At most PER_POLL notifications: past that, the last one stands for the rest. */
export function callNotices(calls: readonly CallSummary[]): Notice[] {
  if (calls.length <= PER_POLL) return calls.map(callNotice);
  const rest = calls.length - (PER_POLL - 1);
  const title = `${rest} more ${rest === 1 ? "meeting" : "meetings"} processed`;
  return [...calls.slice(0, PER_POLL - 1).map(callNotice), { id: "calls:more", title, message: "Find them in My meetings." }];
}

export function callNotice(c: CallSummary): Notice {
  const id = `call:${c.id}`;
  const title = `“${c.title}”`;
  const length = duration(c.durationMs);
  const named = [title, length, c.parts && `${c.parts.length} recordings`].filter(Boolean).join(", ");
  if (c.status === "ready") return { id, title: "Transcript ready", message: named };
  if (c.status === "failed" && c.parts && c.turns > 0) return { id, title: "Some recordings couldn't be transcribed", message: named };
  if (c.status === "failed") return { id, title: "Couldn't prepare the transcript", message: `${title}. The audio is saved and won't be deleted automatically.` };
  return { id, title: "No speech found in the call", message: `${named}. If people were talking, their audio didn't reach the recorder.` };
}

const PROBLEM: Record<CaptureProblem, string> = {
  no_page: "This call isn't being recorded: the tab was opened before the extension was turned on. Reload it and rejoin the call.",
  no_audio: "No audio is coming from the Meet tab. Reload the tab and rejoin the call.",
  remote_silent: "Captions are coming in, but the other participants' audio isn't. Reload the Meet tab and rejoin the call.",
  service_down: `The recording service isn't responding, and the tab can hold the call for only a few minutes. Run ${START_COMMAND} in a terminal.`,
  disk_full: "The disk is full, and the tab can hold the call for only a few minutes. Free up space.",
};

export function healthNotice(call: string, problem: CaptureProblem | null): Notice {
  return { id: `health:${call}`, title: "Problem recording the call", message: problem === null ? "Open the Meet tab and the extension to see what's wrong." : PROBLEM[problem] };
}

/** Once, when the worker gives up reloading itself onto the service's build (reload-guard.ts). A click opens the page. */
export function reloadNotice(): Notice {
  return {
    id: RELOAD_NOTICE,
    title: "Reload Meet Assistant",
    message: `Chrome didn't switch to the extension's new version. Open ${EXTENSIONS_PAGE} and reload Meet Assistant.`,
  };
}
export const RELOAD_NOTICE = "extension:reload";

export interface Disk { free: number; total: number; state: "ok" | "low" | "critical" }

// Once when the disk gets low, and again only after it had room (above 8 GB) in between.
export function diskCheck(warned: boolean, disk: Disk | null): { warned: boolean; notice: Notice | null } {
  if (disk === null) return { warned, notice: null };
  if (disk.state !== "ok") {
    if (warned) return { warned, notice: null };
    return { warned: true, notice: { id: "disk:low", title: "Low disk space", message: `${gigabytes(disk.free)} GB left. New calls may not be recorded in full.` } };
  }
  return { warned: warned && disk.free <= DISK_REARM_BYTES, notice: null };
}

export const gigabytes = (bytes: number): string => new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(bytes / 1e9);

function duration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}
