// The recorder core: loopback ingest plus the post-call pipeline, started by the daemon (src/daemon/main.ts) before
// anything else and independent of the database.
//
// Ingest appends each stream's PCM batches to a file and keeps one line of metadata per batch (ingest.ts). A call is
// finished 30 s after Meet's Leave (and once the tab stopped delivering the call's own audio late), or after ten
// minutes without any voice, and published once (finish.ts); the pipeline itself runs in a child process of this same
// program (job.ts), so recording in other tabs never waits for it. A page that comes back to life afterwards (Rejoin in
// the same tab) continues as a separate part with its own transcript. The user can pause a tab from the popup: the
// relay then sends `capture.stopped`, which finishes the call like a leave. A finished call's audio is kept as lossless
// FLAC (compress.ts) and deleted `audio_retention_days` after its recording (retention.ts). The extension's pages list
// the calls, read transcripts and rename calls through /v2/calls (calls.ts); the HTTP routes are in app.ts.
//
// The HTTP port is bound with retries and never given up: while another program holds it, the recorder keeps finishing
// calls already recorded, `http()` says what is wrong, and the port is taken the moment it is free.

import type { Server } from "bun";
import { createApp, type AppDeps, type AppExtensions } from "./app";
import { createBuildAnswer, type BuildAnswer } from "./build-answer";
import type { HiddenLookup, NotesLookup, Runtime } from "./calls";
import { Compressor } from "./compress";
import { Disk, diskThresholds } from "./disk";
import { ExtensionTracker } from "./extension-tracker";
import type { Log } from "./files";
import { Finisher, type FinishConfig } from "./finish";
import { Ingest } from "./ingest";
import { pipelineRunner, type RunPipeline } from "./job";
import type { PipelineResult } from "./pipeline";
import { deletionProblems, removeCall, removeLeftovers, recoverRemovals, type CallStore } from "./remove";
import { startRetention, type LobbyIngest } from "./retention";
import { recoverTitles, type RetitleListener } from "./transcript-file";

export const SWEEP_MS = 15_000;
/** A page that stored a batch this recently, and is not finished, is being recorded (the extension sends every few s). */
export const RECORDING_WINDOW_MS = 2 * 60_000;
/**
 * A page whose call was joined and not left (no done.json) is being recorded too, however long its tab has been quiet
 * (a stalled worker, a tab in the background), until it was last heard from this long ago: a stale directory never
 * holds an update back for good.
 */
export const OPEN_CALL_CAP_MS = 3 * 3600_000;
/** Waits between attempts to bind the port; the last one repeats for as long as it takes. */
export const BIND_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];

export interface RecorderTiming {
  sweepMs: number;
  endedGraceMs: number;
  backlogQuietMs: number;
  bindRetryMs: readonly number[];
  /** The first retention pass after start, and the ones after it (retention.ts: a minute, then hourly). */
  retentionFirstMs?: number;
  retentionEveryMs?: number;
}

export interface RecorderOptions {
  callsDir: string;
  port: number;
  /** Loopback only, always; a parameter so a test can bind port 0. */
  hostname?: string;
  /** The shared secret, or null until install/repair creates it (app.ts then refuses the extension). */
  secret: string | null;
  /** Self name, language, the STT provider and its key, read for every request and every call. */
  config: () => FinishConfig;
  log: Log;
  /** The daemon's build id, fixed at start (what GET /v2/build answers once the extension directory holds it), or null. */
  build?: string | null;
  /** The extension directory the extension is loaded from (build-answer.ts reads its build.json); null: none. */
  extensionDir?: string | null;
  /** `<state>/extension.json`, where the extension tracker flushes what it heard; null keeps it in memory. */
  extensionFile?: string | null;
  /** The program the pipeline child runs (`<entry> __finish-child`); job.ts has the default. */
  childEntry?: string;
  env?: Record<string, string | undefined>;
  /** Added to the pipeline child's environment when it starts (the configuration's proxy and CA settings). */
  childEnv?: () => Record<string, string | undefined>;
  /** The daemon's own optional parts of /v2/status (app.ts AppDeps.statusExtras). */
  statusExtras?: AppDeps["statusExtras"];
  /** Routes and status parts registered by the daemon's parts. */
  extensions?: AppExtensions;
  /** The AI notes of a call, for its detail and markdown. */
  notes?: NotesLookup;
  groupNotesOffReason?: () => string | null;
  checkGroupNotesOff?: () => Promise<string | null>;
  onGroupChanged?: () => void;
  /** The calls the database hides (left out of the meetings list, marked in a detail). */
  hidden?: HiddenLookup;
  /** The database operations needed to delete a call, or null while it is unavailable. */
  callStore?: () => CallStore | null;
  /** After a published call was renamed. */
  onRetitled?: RetitleListener;
  /** After a call was finished (done.json written). */
  onFinished?: (dir: string, rt: Runtime) => void;
  onRecorded?: (page: string, dir: string, status: PipelineResult["status"]) => void;
  /** When the STT provider refused the key or the balance. */
  onAccountError?: (reason: string) => void;
  /** On every sweep, after the finisher's (the daemon checks the STT settings for a change). */
  onSweep?: () => void;
  /** When the HTTP state changes (bound, or a failed attempt to bind). */
  onHttp?: (state: HttpState) => void;
  /** audio_retention_days in ms, read for every retention pass; null pauses the pass (retention.ts). */
  retention?: () => number | null;
  /** A published call's audio also waits for the database (db.json with the transcript's hash). */
  requireDb?: boolean;
  /** Shorter waits for tests. */
  timing?: Partial<RecorderTiming>;
  /** Instead of the pipeline child (tests). */
  run?: RunPipeline;
}

/** What the recorder is doing right now: the calls being recorded, and the finisher's work. */
export interface RecorderActivity {
  /**
   * Pages (call directories) not finished that stored a batch in the last RECORDING_WINDOW_MS, or whose call was
   * joined and not left, heard from in the last OPEN_CALL_CAP_MS.
   */
  recording: string[];
  /** The call being transcribed and published, and how many wait for it. */
  finishing: { current: string | null; queued: number };
}

export type HttpState =
  | { state: "listening"; port: number }
  | { state: "retrying"; port: number; error: string; since: number; attempts: number };

export interface Recorder {
  /** The HTTP server, or null while the port could not be bound yet. */
  readonly server: Server<undefined> | null;
  /** The port being listened on, or null while it could not be bound yet. */
  port(): number | null;
  /**
   * Resolves with the port once the server listens (at once in the usual case), or with null when the recorder is
   * stopped before it could bind (a shutdown while another program holds the port). Never rejects.
   */
  readonly listening: Promise<number | null>;
  http(): HttpState;
  finisher: Finisher;
  ingest: Ingest;
  tracker: ExtensionTracker;
  /** What GET /v2/build answers, and whether the extension directory has been seen holding the daemon's build. */
  buildAnswer: BuildAnswer;
  runtime(): Runtime;
  /** Whether a call is being recorded or finished (an update waits until neither). From memory: no disk scan. */
  activity(now?: number): RecorderActivity;
  /** Stops the timers and the HTTP server; a pipeline child still running finishes on its own. */
  stop(): void;
}

/** A bind failure in words: which port, and why (another program holding it is the usual reason). */
export function bindProblem(port: number, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "EADDRINUSE") return `port ${port} is in use by another program (see: lsof -nP -iTCP:${port} -sTCP:LISTEN)`;
  if (code === "EACCES") return `port ${port} may not be used by this user`;
  return `cannot listen on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`;
}

export function startRecorder(o: RecorderOptions): Recorder {
  const log = o.log;
  const timing: RecorderTiming = { sweepMs: SWEEP_MS, endedGraceMs: 30_000, backlogQuietMs: 30_000, bindRetryMs: BIND_RETRY_MS, ...o.timing };
  const disk = new Disk({ path: o.callsDir, ...diskThresholds(o.env), log });
  const ingest = new Ingest({ callsDir: o.callsDir, disk, log, onRetitled: o.onRetitled });
  recoverRemovals(o.callsDir, log, ingest);
  recoverTitles(o.callsDir, log);
  // Before anything is received: a next part a finish cut short left takes the page's place first.
  ingest.recover();
  void removeLeftovers(o.callsDir, log);
  const compressor = new Compressor({ log, free: () => disk.status()?.free ?? null });
  const finisher = new Finisher({
    callsDir: o.callsDir,
    config: o.config,
    run: o.run ?? pipelineRunner({ log, entry: o.childEntry, env: o.env, childEnv: o.childEnv }),
    ingest,
    disk,
    log,
    compress: (dir) => compressor.request(dir),
    onFinished: (dir) => o.onFinished?.(dir, runtime()),
    onRecorded: o.onRecorded,
    onAccountError: o.onAccountError,
    endedGraceMs: timing.endedGraceMs,
    backlogQuietMs: timing.backlogQuietMs,
    sweepMs: timing.sweepMs,
  });
  const tracker = new ExtensionTracker({ file: o.extensionFile ?? null, build: o.build ?? null, log });
  const buildAnswer = createBuildAnswer({ pinned: o.build ?? null, extensionDir: o.extensionDir ?? null, log });

  let server: Server<undefined> | null = null;
  let http: HttpState = { state: "retrying", port: o.port, error: "not bound yet", since: Date.now(), attempts: 0 };
  let bindTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let resolveListening: (port: number | null) => void = () => {};
  const listening = new Promise<number | null>((resolve) => (resolveListening = resolve));
  const setHttp = (next: HttpState): void => {
    http = next;
    try {
      o.onHttp?.(next);
    } catch (error) {
      log(`http state: ${String(error)}`);
    }
  };

  const recording = (now = Date.now()): string[] => ingest.recording(now, RECORDING_WINDOW_MS, OPEN_CALL_CAP_MS);
  const runtime = (): Runtime => ({
    current: finisher.current, queued: finisher.queue,
    selfName: o.config().selfName, mergeGapMinutes: o.config().mergeGapMinutes,
    groupNotesOffReason: o.groupNotesOffReason?.(),
  });
  const fetch = createApp({
    secret: o.secret,
    callsDir: o.callsDir,
    port: () => server?.port ?? null,
    build: o.build ?? null,
    buildAnswer,
    config: () => o.config(),
    ingest,
    disk,
    finishing: () => ({ current: finisher.current, queued: finisher.queue }),
    log,
    statusExtras: () => {
      const problems = deletionProblems(o.callsDir);
      return { ...o.statusExtras?.(), ...(problems.length && { deletionProblems: problems }) };
    },
    extensions: o.extensions,
    tracker,
    notes: o.notes,
    hidden: o.hidden,
    recording: () => recording(),
    runtime,
    onGroupChanged: o.onGroupChanged,
    checkGroupNotesOff: o.checkGroupNotesOff,
    remove: (id, startedAt, parts, guard) => removeCall({
      callsDir: o.callsDir,
      runtime,
      recording: () => recording(), ingest, store: () => o.callStore?.() ?? null, log,
    }, id, startedAt, parts, guard),
  });

  const bind = (): void => {
    bindTimer = null;
    if (stopped) return;
    try {
      server = Bun.serve({ hostname: o.hostname ?? "127.0.0.1", port: o.port, fetch });
      const config = o.config();
      log(`listening on 127.0.0.1:${server.port}, calls in ${o.callsDir}, self "${config.selfName}", language ${config.language}, key ${config.apiKey ? "present" : "MISSING"}${o.secret === null ? ", NO SECRET (run meet-assistant install --repair)" : ""}`);
      setHttp({ state: "listening", port: server.port ?? o.port });
      resolveListening(server.port ?? o.port);
    } catch (error) {
      const attempts = http.state === "retrying" ? http.attempts + 1 : 1;
      const problem = bindProblem(o.port, error);
      const delay = timing.bindRetryMs[Math.min(attempts - 1, timing.bindRetryMs.length - 1)] ?? 60_000;
      if (http.state !== "retrying" || http.error !== problem || attempts === 1) log(`${problem}; the recorder keeps finishing recorded calls and tries again (every ${Math.round(delay / 1000)} s, up to a minute)`);
      setHttp({ state: "retrying", port: o.port, error: problem, since: http.state === "retrying" && attempts > 1 ? http.since : Date.now(), attempts });
      bindTimer = setTimeout(bind, delay);
    }
  };
  bind();

  disk.sample();
  const sweep = setInterval(() => {
    disk.sample();
    recoverRemovals(o.callsDir, log, ingest, false);
    finisher.sweep();
    tracker.flush(false);
    try {
      o.onSweep?.();
    } catch (error) {
      log(`sweep hook failed: ${String(error)}`);
    }
  }, timing.sweepMs);
  const lobbies: LobbyIngest = { lastHeard: (page) => ingest.lastHeard(page), forget: (page) => ingest.forget(page) };
  const stopRetention = startRetention({
    callsDir: o.callsDir, log, after: () => compressor.sweep(o.callsDir), retention: o.retention, requireDb: o.requireDb, ingest: lobbies,
    firstRunMs: timing.retentionFirstMs, everyMs: timing.retentionEveryMs,
  });
  return {
    get server() {
      return server;
    },
    port: () => server?.port ?? null,
    listening,
    http: () => http,
    finisher,
    ingest,
    tracker,
    buildAnswer,
    runtime,
    activity: (now = Date.now()) => ({ recording: recording(now), finishing: finisher.status() }),
    stop() {
      stopped = true;
      resolveListening(null); // no-op once it listened
      if (bindTimer !== null) clearTimeout(bindTimer);
      clearInterval(sweep);
      stopRetention();
      tracker.flush(true);
      server?.stop(true);
    },
  };
}
