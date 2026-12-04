// "Is a call being recorded or processed right now?" — the gate every activation passes (an update never restarts
// the daemon during a call) and the recording line of `status`.
//
// The daemon asks its recorder (Recorder.activity(): the pages that stored a batch in the last 2 minutes, the pages
// whose call was joined and not left yet, for up to 3 hours since they were last heard from, and the finisher's queue),
// and publishes the same list as /v2/status `recording`. A process that cannot ask it (the CLI's `status` and the
// installer while the daemon is down, or a daemon too old to say) reads what the recorder leaves on disk instead: a call
// directory without done.json is still open, and one whose files changed in the last 2 minutes is being recorded (the
// extension delivers audio every few seconds while a call runs, and events on every change). A directory idle for
// longer is either a call that ended (the finisher closes it soon) or one the tab stopped feeding; neither blocks an
// update forever. The finisher's own queue (a call being transcribed) comes from the daemon's /v2/status.

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const IDLE_WINDOW_MS = 2 * 60_000;

export interface DiskActivity {
  /** Call directories written in the last window, not finished yet. */
  recording: string[];
  /** Call directories not finished yet (done.json missing), recent or not. */
  open: string[];
}

/** The newest mtime among a directory's files (not recursive: a call directory is flat, apart from .work/). */
function newestMtime(dir: string): number {
  let newest = 0;
  try {
    newest = statSync(dir).mtimeMs;
    for (const name of readdirSync(dir)) {
      try {
        newest = Math.max(newest, statSync(join(dir, name)).mtimeMs);
      } catch {
        // removed while we looked
      }
    }
  } catch {
    return 0;
  }
  return newest;
}

export function recorderActivity(recordingsDir: string, nowMs: number, windowMs = IDLE_WINDOW_MS): DiskActivity {
  const activity: DiskActivity = { recording: [], open: [] };
  let names: string[] = [];
  try {
    names = readdirSync(recordingsDir);
  } catch {
    return activity;
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const dir = join(recordingsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      statSync(join(dir, "done.json"));
      continue; // finished
    } catch {
      // no done.json: still open
    }
    activity.open.push(name);
    if (nowMs - newestMtime(dir) < windowMs) activity.recording.push(name);
  }
  activity.open.sort();
  activity.recording.sort();
  return activity;
}

/**
 * The calls being recorded right now: the daemon's own list when it answered /v2/status with one (`status`), else the
 * files' heuristic (the daemon is down, or too old to say).
 */
export function recordingNow(status: { recording?: unknown } | null, recordingsDir: string, nowMs: number): string[] {
  const told = status?.recording;
  if (Array.isArray(told)) return told.filter((page): page is string => typeof page === "string");
  return recorderActivity(recordingsDir, nowMs).recording;
}

export interface IdleVerdict {
  idle: boolean;
  reason: string | null;
}

/** The activation gate: no call being recorded and nothing being finished. */
export function idleVerdict(activity: { recording: readonly string[] }, finishing: { current: string | null; queued: number }): IdleVerdict {
  if (activity.recording.length > 0) return { idle: false, reason: `recording ${activity.recording.join(", ")}` };
  if (finishing.current !== null) return { idle: false, reason: `transcribing ${finishing.current}` };
  if (finishing.queued > 0) return { idle: false, reason: `${finishing.queued} call(s) waiting to be transcribed` };
  return { idle: true, reason: null };
}
