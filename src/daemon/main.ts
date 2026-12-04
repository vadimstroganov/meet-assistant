// The background service, `meet-assistant daemon`, run by launchd or systemd. It composes the parts in the order of
// docs/design-v2.md §7, and the recorder comes first because a call being recorded must never depend on the rest:
//
//   1. config      read through a live reader (a changed file applies on the next request; POST /v2/config/reload
//                  re-reads it at once). A file that stops parsing leaves the last good configuration in force and
//                  says so in /v2/status (`config: {error}`). A daemon that STARTS on a broken file has no good one:
//                  the recorder takes its port and extension dir from install.json, finishes no call (a transcript in
//                  the default language would be final), and the store, the AI worker, the updater (reconcile included)
//                  and retention wait until the file parses. ai_env's proxies are applied to this process's environment
//                  (Bun's fetch reads them per request: STT, embeddings, the updater's downloads) whenever the
//                  configuration changes, and the pipeline child gets them with NODE_EXTRA_CA_CERTS and SSL_CERT_FILE
//   2. instance    <data>/locks/daemon.lock (src/recorder/instance.ts): one daemon per data root. While another live
//                  daemon holds it, this one stands by (nothing started, the port not bound, `standby` in
//                  state/daemon.json) and takes over when that one stops. A holder that finds its lock taken over
//                  (it was stuck, a standby confirmed it) stops everything and exits: the service manager starts it
//                  again, as a standby
//   3. secret      loaded, never created (install/repair creates it; without it the recorder refuses the extension)
//   4. build id    fixed at start: a release computes its own (buildIdFor(version, secret, port), the id the fill
//                  bakes into the extension), a checkout reads the dev build's build.json once. /v2/build answers it,
//                  so an extension reloads only into a daemon that is already up, never onto files written for the
//                  next one; until the extension dir holds it (reconcile, in the updater, fills it after the recorder
//                  listens) and to a legacy worker whose files are another build, the dir's own build.json
//                  (src/recorder/build-answer.ts)
//   5. recorder    HTTP /v2/* (the port is retried until free, never given up), ingest, finisher, retention,
//                  compression, the STT key monitor: no database
//   6. store       startStore: open + migrate the DB, the outbox (transcript.json → calls)            (src/store)
//   7. AI worker   startAiWorker: summaries, then the search index                          (src/daemon/ai-worker.ts)
//   8. updater     startUpdaterHook: reconcile, activation confirm, the update timer         (src/daemon/updater.ts)
//
// The log is <data>/logs/daemon.log (src/daemon/logger.ts: rotating, shared with boot.js), echoed to stdout unless
// stdout is itself a file: launchd and systemd append stdout to logs/service.out, which must stay small.
//
// A hook returns quickly and runs its loop in the background: the hooks are started in order without waiting for each
// other, so one retrying (a locked database) never holds the next back, and a failure (thrown or rejected) is logged
// while the recorder keeps running. Hooks reach the daemon through DaemonContext: ctx.store, addStatus (a part of
// /v2/status), addRoute (a bearer-protected, loopback-only /v2 route) and onStop (cleanups, run in reverse order).
//
// runDaemon (the real process) also keeps the process alive through anything thrown by accident (uncaughtException,
// unhandledRejection: logged) and stops cleanly on SIGTERM/SIGINT: the cleanups in reverse order, then exit 0.

import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ServiceStatusExtras } from "../../extension/src/shared";
import { createConfigReader, sttApiKey, type Config, type ConfigReader } from "../config";
import { buildIdFor } from "../install/extension-fill";
import { installRecordOrNull } from "../install/record";
import { readReleaseInfo } from "../install/release-info";
import { appRoot, resolvePaths, type Env, type Paths } from "../paths";
import type { RouteHandler } from "../recorder/app";
import { readBuildJson } from "../recorder/build-answer";
import { dbIdOf } from "../recorder/calls";
import { readJson, writeJsonAtomic, type Log } from "../recorder/files";
import type { FinishConfig } from "../recorder/finish";
import type { RunPipeline } from "../recorder/job";
import { recorderPaths, type RecorderPaths } from "../recorder/paths";
import { HEARTBEAT_MS, InstanceLock, type InstanceLockOptions, type InstanceOwner, type StandbyEntry } from "../recorder/instance";
import { loadSecret } from "../recorder/secret";
import { startRecorder, type HttpState, type Recorder, type RecorderTiming } from "../recorder/service";
import { deletionStore } from "../recorder/removal-store";
import { SttMonitor, type ProbeResult, type SttKeyState } from "../recorder/stt/monitor";
import type { SttSettings } from "../recorder/stt/provider";
import { ROUTES } from "../recorder/wire-contract";
import { startStore, type StoreOptions } from "../store/index";
import { hiddenCalls } from "../store/hidden";
import { activateGroupNotes, groupActivationWarning } from "../recorder/group-notes";
import { authorizeFinishedGroupNotes } from "./group-summaries";
import { readNotes } from "../store/notes";
import { updateTitle } from "../store/title";
import { VERSION } from "../version";
import { startAiWorker } from "./ai-worker";
import { daemonLogger, stdoutEcho } from "./logger";
import { startUpdaterHook } from "./updater";

export type { RouteHandler } from "../recorder/app";

/** The store, once startStore has opened it. Until then db() is null and state() says why. */
export interface StoreHandle {
  /** The open database, or null while it is starting, failed or unavailable. Callers must handle null. */
  db(): Database | null;
  state(): { state: "starting" | "ok" | "error"; error?: string };
  /**
   * Called with the DB id of every call the outbox has just (re)ingested. A hook that subscribes when it starts hears
   * every ingest: the store opens on the next turn of the event loop, after all hooks have started.
   */
  onIngested(listener: (callId: string) => void): void;
  /** Runs the outbox soon (a call was published or renamed). The placeholder ignores it. */
  wake?(): void;
  /** Whether the outbox is working right now (an update waits for it). */
  busy?(): boolean;
}

export interface DaemonContext {
  env: Env;
  home: string;
  paths: Paths;
  /** The current configuration (re-read when the file changes, or at once on POST /v2/config/reload). */
  config: () => Config;
  /** Fixed for the process's lifetime: the port and extension dir the recorder was started with. */
  recorderPaths: RecorderPaths;
  recorder: Recorder;
  log: Log;
  /** The build id the running daemon answers on /v2/build, fixed at start (daemonBuildId), or null without a secret. */
  build: string | null;
  /** Set by startStore; a placeholder that reports "starting" before that. */
  store: StoreHandle;
  wakeGroupNotes?: () => void;
  groupNotesOffReason?: () => string | null;
  checkGroupNotesOff?: () => Promise<string | null>;
  /** Adds a part to /v2/status (merged into ServiceStatusExtras; later parts win on the same field). */
  addStatus(part: () => Partial<ServiceStatusExtras>): void;
  /** Registers `METHOD /v2/...` on the recorder's server (the recorder's routes always win). */
  addRoute(method: "GET" | "POST", path: string, handler: RouteHandler): void;
  /** Runs on SIGTERM/stop, in reverse order of registration (kill AI children, close the DB, flush state). */
  onStop(cleanup: () => void | Promise<void>): void;
}

/** Registry behind ctx.addStatus / addRoute / onStop, filled by the daemon parts and read by the recorder's server. */
export interface DaemonRegistry {
  statusParts: Array<() => Partial<ServiceStatusExtras>>;
  routes: Map<string, RouteHandler>; // key "POST /v2/ai/resume"
  stops: Array<() => void | Promise<void>>;
}

export function createRegistry(): DaemonRegistry {
  return { statusParts: [], routes: new Map(), stops: [] };
}

/** The placeholder store until startStore replaces ctx.store. */
export const PENDING_STORE: StoreHandle = {
  db: () => null,
  state: () => ({ state: "starting" }),
  onIngested: () => {},
};

/**
 * The daemon's extension points, in start order. Each returns quickly (its loop runs in the background) and may be
 * async: the next hook starts without waiting for it.
 */
export interface DaemonHooks {
  /** Open the DB at config.dbPath with migrate(), start the outbox; retry with backoff on failure (src/store). */
  startStore(ctx: DaemonContext): void | Promise<void>;
  /** The summary worker and the indexer: waits for the store, then passes on ingests and every 5 min. */
  startAiWorker(ctx: DaemonContext): void | Promise<void>;
  /** reconcileInstall, the activation confirm (a real store must say ok), the 6-hourly update check. */
  startUpdater(ctx: DaemonContext): void | Promise<void>;
}

export const NO_HOOKS: DaemonHooks = {
  startStore: () => {},
  startAiWorker: () => {},
  startUpdater: () => {},
};

export interface DaemonOptions {
  env?: Env;
  home?: string;
  log?: Log;
  /** Replaces the default hooks (startStore, startAiWorker, startUpdaterHook), each on its own. */
  hooks?: Partial<DaemonHooks>;
  /** Overrides the configured port (tests bind 0). */
  port?: number;
  /** The program the pipeline child runs; job.ts defaults to this process's own entry. */
  childEntry?: string;
  /** Shorter waits for tests: the recorder's sweep, grace and bind retries. */
  timing?: Partial<RecorderTiming>;
  /** The store's options (tests: shorter retries, an injected open). */
  store?: Partial<Omit<StoreOptions, "dbPath" | "callsDir" | "log">>;
  /** Instead of the pipeline child (tests). */
  run?: RunPipeline;
  /** Instead of the real 0.5 s probe of the STT provider (tests). */
  sttProbe?: (stt: SttSettings, apiKey: string) => Promise<ProbeResult>;
  /** Ends a standby (another daemon holds the data root) early: startDaemon then rejects with StandbyAborted. */
  signal?: AbortSignal;
  /** How often a standby daemon tries the instance lock again (the last wait repeats). */
  standbyPollMs?: readonly number[];
  /** The instance lock's liveness checks and clock, and the heartbeat (tests). */
  instance?: Partial<Omit<InstanceLockOptions, "locksDir" | "log" | "version" | "onLost">> & { heartbeatMs?: number };
  /**
   * How the process leaves once another daemon has taken its data root over (after everything was stopped): runDaemon
   * exits, so the service manager starts it again as a standby. Default: stop only (tests).
   */
  exit?: (code: number) => void;
  /** How often a daemon that started on a broken config file looks whether it parses now (default CONFIG_POLL_MS). */
  configPollMs?: number;
  /** Where this code's release.json would be (default appRoot()): a release pins its own build id, a checkout does not. */
  releaseDir?: string;
}

/** A standby daemon was stopped before it could take over the data root. */
export class StandbyAborted extends Error {}

/** Waits between a standby daemon's attempts to take the instance lock; the last one repeats. */
export const STANDBY_POLL_MS = [1_000, 1_000, 2_000, 2_000, 5_000];
/** How often a daemon started on a config file that does not parse looks again (besides POST /v2/config/reload). */
export const CONFIG_POLL_MS = 5_000;

export interface Daemon {
  ctx: DaemonContext;
  /** Runs the onStop cleanups in reverse order, then stops the recorder. Safe to call twice. */
  stop(): Promise<void>;
}

/** The configured STT provider, model and endpoint. */
export function sttSettings(cfg: Config): SttSettings {
  return { provider: cfg.sttProvider, model: cfg.sttModel, baseUrl: cfg.sttBaseUrl };
}

/**
 * The parts of /v2/status the daemon itself knows: its version, the default call language and the STT key's state
 * (`rejected` once the provider refused it, until a probe, a new key or `stt retry`). The store, the AI worker, the
 * updater and the extension tracker add theirs as status parts.
 */
export function statusExtras(cfg: Config, sttKey?: SttKeyState): ServiceStatusExtras {
  const key: SttKeyState = sttApiKey(cfg) === null ? "missing" : sttKey === "rejected" ? "rejected" : "ok";
  return { version: VERSION, language: cfg.language, stt: { provider: cfg.sttProvider, key } };
}

/** What the recorder needs from the configuration, read for every request and call: only the selected provider's key. */
export function recorderConfig(cfg: Config): FinishConfig {
  return { selfName: cfg.selfName ?? "", language: cfg.language, apiKey: sttApiKey(cfg), stt: sttSettings(cfg), mergeGapMinutes: cfg.mergeGapMinutes };
}

// ---- proxies ------------------------------------------------------------------------------------------------------

/** Proxy variables, in pairs (upper, lower case): Bun's fetch reads them for every request. */
const PROXY_PAIRS = [["HTTP_PROXY", "http_proxy"], ["HTTPS_PROXY", "https_proxy"], ["NO_PROXY", "no_proxy"]] as const;
/** Read by Bun only when a process starts: they reach the pipeline child through its environment. */
export const CA_VARS = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"] as const;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

/**
 * The proxy variables this daemon's requests should use: each from the configuration's `ai_env` (captured from the
 * login shell at install: launchd and systemd start the service without the user's proxy), else what the process
 * started with; both spellings of a pair get the same value. NO_PROXY and no_proxy always list 127.0.0.1 and localhost:
 * a request to the daemon's own loopback port never goes through a proxy. undefined: unset.
 */
export function proxyEnv(aiEnv: Record<string, string>, started: Env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [upper, lower] of PROXY_PAIRS) {
    const value = [aiEnv[upper], aiEnv[lower], started[upper], started[lower]].map((v) => v?.trim()).find((v) => v !== undefined && v !== "");
    out[upper] = out[lower] = value;
  }
  const hosts = (out.NO_PROXY ?? "").split(",").map((h) => h.trim()).filter((h) => h !== "");
  for (const host of LOOPBACK_HOSTS) if (!hosts.includes(host)) hosts.push(host);
  out.NO_PROXY = out.no_proxy = hosts.join(",");
  return out;
}

/**
 * Sets each variable in `target`; undefined clears it to "" rather than deleting it: Bun 1.3.14's fetch keeps using a
 * proxy variable that was deleted from process.env, but honours an empty one.
 */
export function applyEnv(target: Env, values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) target[name] = value ?? "";
}

/** What the pipeline child's environment adds to the daemon's: the proxies, and the CA files ai_env names. */
export function pipelineChildEnv(cfg: Pick<Config, "aiEnv">, started: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(proxyEnv(cfg.aiEnv, started))) if (value !== undefined) out[name] = value;
  for (const name of CA_VARS) {
    const value = cfg.aiEnv[name]?.trim();
    if (value) out[name] = value;
  }
  return out;
}

/**
 * The build id this daemon answers on /v2/build for its whole life. A release knows it without reading any file:
 * buildIdFor(its version, the secret, the configured port), exactly what reconcile, install and `extension rebuild`
 * bake into the extension and write into build.json. Reading build.json instead would advertise whatever the files
 * say, and reconcile rewrites them only after the recorder has started. A checkout has no release: the dev build
 * (scripts/build-extension.ts) gives every build its own id, read once from build.json. No secret: no build.
 */
export function daemonBuildId(o: { release: boolean; version: string; secret: string | null; port: number; extensionDir: string }): string | null {
  if (o.secret === null) return null;
  return o.release ? buildIdFor(o.version, o.secret, o.port) : readBuildJson(o.extensionDir);
}

/**
 * The port and extension dir the recorder starts with. From the configuration, unless no configuration has loaded
 * (the file is broken since before this start): then install.json's, what the extension was built for, rather than the
 * defaults (a default port would be written into the extension and install.json by the next reconcile). An explicit
 * MEET_ASSISTANT_PORT / MEET_ASSISTANT_EXTENSION_DIR still wins.
 */
export function placement(cfg: Config, good: boolean, env: Env, installJson: string): Pick<Config, "port" | "extensionDir"> {
  if (good) return { port: cfg.port, extensionDir: cfg.extensionDir };
  const record = installRecordOrNull(installJson);
  const set = (name: string) => (env[name] ?? "").trim() !== "";
  return {
    port: set("MEET_ASSISTANT_PORT") || record === null ? cfg.port : record.port,
    extensionDir: set("MEET_ASSISTANT_EXTENSION_DIR") || record === null ? cfg.extensionDir : record.extensionDir,
  };
}

const DAY_MS = 24 * 3600_000;

/** state/daemon.json as the CLI reads it when the daemon cannot be asked over HTTP. */
export interface DaemonStateFile {
  pid?: number;
  version?: string;
  startedAt?: string;
  http?: HttpState;
  /** A second daemon waiting for this data root (it takes over when the holder stops). */
  standby?: StandbyEntry;
}

// Adds, replaces or (null) removes this process's standby entry, keeping what the holder wrote. Never throws.
function writeStandby(file: string, entry: DaemonStateFile["standby"] | null, log: Log): void {
  try {
    const current = readJson<DaemonStateFile>(file);
    const state: DaemonStateFile = typeof current === "object" && current !== null && !Array.isArray(current) ? current : {};
    if (entry === null) {
      if (state.standby?.pid !== process.pid) return;
      delete state.standby;
    } else {
      if (JSON.stringify(state.standby) === JSON.stringify(entry)) return;
      state.standby = entry;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeJsonAtomic(file, state);
  } catch (error) {
    log(`could not write ${file}: ${String(error)}`);
  }
}

/**
 * Takes the data root's instance lock, standing by for as long as another live daemon holds it. A lock that cannot be
 * taken at all (the locks directory is not writable) is logged and the daemon runs without it: recording comes first.
 */
async function takeInstance(lock: InstanceLock, o: { log: Log; stateFile: string; dataRoot: string; pollMs: readonly number[]; signal?: AbortSignal }): Promise<void> {
  const since = new Date().toISOString();
  let reported: string | null = null;
  for (let attempt = 0; ; attempt++) {
    if (o.signal?.aborted) {
      writeStandby(o.stateFile, null, o.log);
      throw new StandbyAborted(`stopped while another daemon holds ${o.dataRoot}`);
    }
    let got;
    try {
      got = lock.tryAcquire();
    } catch (error) {
      o.log(`cannot take ${lock.path} (${String(error)}): running without it; a second daemon on ${o.dataRoot} would not be noticed`);
      return;
    }
    if (got.ok) {
      if (attempt > 0) {
        writeStandby(o.stateFile, null, o.log);
        o.log(`took over ${o.dataRoot}: the other daemon stopped`);
      }
      return;
    }
    const holder = got.owner;
    const who = holder === null ? "a daemon that is still starting" : `pid ${holder.pid}, version ${holder.version}, since ${holder.startedAt}`;
    if (who !== reported) o.log(`another daemon (${who}) runs on ${o.dataRoot}: this one stands by and takes over when it stops`);
    reported = who;
    writeStandby(o.stateFile, { pid: process.pid, version: VERSION, since, holder }, o.log);
    const wait = o.pollMs[Math.min(attempt, o.pollMs.length - 1)] ?? 5_000;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, wait);
      o.signal?.addEventListener("abort", done, { once: true });
    });
  }
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const env = opts.env ?? (process.env as Env);
  const home = opts.home ?? env.HOME ?? homedir();
  const paths = resolvePaths(env, home);
  const log = opts.log ?? daemonLogger(paths.logsDir, stdoutEcho());
  const reader = createConfigReader({ env, home });
  // The proxies this process started with: what a configuration without them in ai_env leaves in place.
  const started: Env = { ...env };
  let applied: Config | null = null;
  const config = (): Config => {
    const cfg = reader();
    if (cfg !== applied) {
      applied = cfg;
      applyEnv(env, proxyEnv(cfg.aiEnv, started));
    }
    return cfg;
  };
  const reloadConfig = (): Config => {
    reader.reload();
    return config();
  };

  const initial = config();
  const broken = reader.error();
  if (broken !== null) {
    log(`config: ${broken.replace(/\.$/u, "")}. Until it parses, the recorder records on install.json's port and finishes no call, and the database, AI notes, the search index, retention and updates wait: nothing runs on default settings`);
  }
  for (const warning of initial.warnings) log(`config: ${warning}`);

  // <state>/daemon.json: what the CLI can read when the daemon cannot be asked over HTTP (its port is taken).
  const stateFile = join(paths.stateDir, "daemon.json");
  const { heartbeatMs, ...lockOptions } = opts.instance ?? {};
  let lost: (by: InstanceOwner | null) => void = () => {};
  const lock = new InstanceLock({ locksDir: paths.locksDir, log, version: VERSION, ...lockOptions, onLost: (by) => lost(by) });
  await takeInstance(lock, { log, stateFile, dataRoot: paths.dataRoot, pollMs: opts.standbyPollMs ?? STANDBY_POLL_MS, signal: opts.signal });
  const heartbeat = setInterval(() => lock.touch(), heartbeatMs ?? HEARTBEAT_MS);
  let daemon: Daemon;
  try {
    daemon = composeDaemon(opts, { env, home, log, paths, reader, config, reloadConfig, stateFile, started }, () => {
      clearInterval(heartbeat);
      lock.release();
    });
  } catch (error) {
    clearInterval(heartbeat);
    lock.release();
    throw error;
  }
  // Two daemons must never work on the same recordings: one that lost the lock stops at once and leaves (the service
  // manager brings it back, and it stands by).
  lost = (by) => {
    log(`stopping: pid ${by?.pid ?? "unknown"} now holds ${paths.dataRoot}; this daemon exits and comes back as its standby`);
    void daemon.stop().finally(() => opts.exit?.(1));
  };
  return daemon;
}

// Everything after the instance lock: the recorder, the daemon's own parts and the hooks.
function composeDaemon(
  opts: DaemonOptions,
  base: { env: Env; home: string; log: Log; paths: Paths; reader: ConfigReader; config: () => Config; reloadConfig: () => Config; stateFile: string; started: Env },
  releaseInstance: () => void,
): Daemon {
  const { env, home, log, paths, reader, config, reloadConfig, stateFile, started } = base;
  const where = recorderPaths(paths, placement(config(), reader.good(), env, paths.installJson));
  const secret = loadSecret(where.secretFile);
  if (secret === null) log(`no secret at ${where.secretFile}: the extension is refused until \`meet-assistant install --repair\``);
  const build = daemonBuildId({ release: readReleaseInfo(opts.releaseDir ?? appRoot()) !== null, version: VERSION, secret, port: where.port, extensionDir: where.extensionDir });

  const registry = createRegistry();
  // The recorder is started before the context exists; its callbacks reach the store through the context later.
  let ctx: DaemonContext | null = null;
  const store = (): StoreHandle => ctx?.store ?? PENDING_STORE;

  const monitor = new SttMonitor({
    callsDir: where.callsDir,
    settings: () => ({ stt: sttSettings(config()), apiKey: sttApiKey(config()) }),
    log,
    wake: () => {
      recorder.finisher.release();
      recorder.finisher.sweep();
    },
    probe: opts.sttProbe,
  });

  const startedAt = new Date().toISOString();
  let activationWarning: string | null;
  try {
    activateGroupNotes(paths.stateDir, Date.parse(startedAt));
    activationWarning = groupActivationWarning(paths.stateDir);
  } catch (error) {
    log(`could not persist whole-meeting notes activation: ${String(error)}`);
    activationWarning = "The daemon could not persist the whole-meeting notes activation file.";
  }
  const writeState = (http: HttpState): void => {
    try {
      mkdirSync(paths.stateDir, { recursive: true });
      const state: DaemonStateFile = { pid: process.pid, version: VERSION, startedAt, http };
      writeJsonAtomic(stateFile, state);
    } catch (error) {
      log(`could not write ${stateFile}: ${String(error)}`);
    }
  };

  const recorder = startRecorder({
    callsDir: where.callsDir,
    port: opts.port ?? where.port,
    secret,
    // No configuration has loaded yet: no call is finished (it would be final, in the default language and name).
    config: () => (reader.good() ? recorderConfig(config()) : { ...recorderConfig(config()), apiKey: null }),
    log,
    build,
    extensionDir: where.extensionDir,
    extensionFile: join(paths.stateDir, "extension.json"),
    childEntry: opts.childEntry,
    env,
    childEnv: () => pipelineChildEnv(config(), started),
    statusExtras: () => ({ ...statusExtras(config(), monitor.keyState()),
      ...(activationWarning && { groupNotesActivationWarning: activationWarning }),
    }),
    extensions: registry,
    // No store hook replaced the placeholder: no database at all, so no notes ("off"); a store still opening: unknown.
    notes: (dbId) => readNotes(store().db(), dbId, config().llmProvider === "none", store() !== PENDING_STORE),
    groupNotesOffReason: () => config().llmProvider === "none" ? "AI notes are off (llm_provider is none)"
      : ctx?.groupNotesOffReason?.() ?? null,
    checkGroupNotesOff: async () => config().llmProvider === "none" ? "AI notes are off (llm_provider is none)"
      : await ctx?.checkGroupNotesOff?.() ?? null,
    onGroupChanged: () => ctx?.wakeGroupNotes?.(),
    onFinished: (dir, rt) => authorizeFinishedGroupNotes(where.callsDir, dir, rt, () => hiddenCalls(store().db()), Date.now()),
    hidden: () => hiddenCalls(store().db()),
    callStore: () => {
      const db = store().db();
      return db === null ? null : deletionStore(db);
    },
    onRetitled: (dir, title) => {
      const db = store().db();
      const id = dbIdOf(dir);
      if (db !== null && id !== null) {
        try {
          updateTitle(db, id, title);
        } catch (error) {
          log(`could not rename ${id} in the database (the outbox will): ${String(error)}`);
        }
      }
      store().wake?.();
    },
    onRecorded: (_page, _dir, status) => {
      if (status === "published") store().wake?.();
      ctx?.wakeGroupNotes?.();
    },
    onAccountError: (reason) => monitor.refused(reason),
    onSweep: () => monitor.check(),
    onHttp: writeState,
    retention: () => (reader.good() ? config().audioRetentionDays * DAY_MS : null),
    requireDb: true,
    timing: opts.timing,
    run: opts.run,
  });

  const context: DaemonContext = {
    env, home, paths, config, recorderPaths: where, recorder, log, build,
    store: PENDING_STORE,
    addStatus: (part) => { registry.statusParts.push(part); },
    addRoute: (method, path, handler) => { registry.routes.set(`${method} ${path}`, handler); },
    onStop: (cleanup) => { registry.stops.push(cleanup); },
  };
  ctx = context;
  monitor.start();

  // The daemon's own parts: the extension it hears from, the STT key, the config.
  context.addStatus(() => {
    const extension = recorder.tracker.status();
    return extension === undefined ? {} : { extension };
  });
  // `config` is not in the shared ServiceStatusExtras yet: pages that do not know it ignore it.
  context.addStatus(() => {
    const error = reader.error();
    return error === null ? {} : ({ config: { error, lastGood: reader.good() } });
  });
  context.addRoute("POST", ROUTES.sttRetry, () => Response.json({ released: monitor.retry() }));
  context.addRoute("POST", ROUTES.configReload, () => {
    const cfg = reloadConfig();
    monitor.check();
    startWhenConfigured();
    context.wakeGroupNotes?.();
    const error = reader.error();
    return Response.json({ ok: error === null, error, warnings: error === null ? cfg.warnings : [] });
  });
  context.onStop(() => monitor.stop());

  // Referenced here, not at module level: updater.ts imports this module back, and neither may need the other's
  // bindings while it loads.
  const defaults: DaemonHooks = { startStore: (c) => void startStore(c, opts.store), startAiWorker, startUpdater: startUpdaterHook };
  const hooks: DaemonHooks = { ...defaults, ...opts.hooks };
  const startHooks = (): void => {
    for (const name of ["startStore", "startAiWorker", "startUpdater"] as const) {
      const failed = (error: unknown): void => log(`${name} failed: ${error instanceof Error ? error.message : String(error)}; the recorder keeps running`);
      try {
        const began = hooks[name](context);
        if (began instanceof Promise) began.catch(failed);
      } catch (error) {
        failed(error);
      }
    }
  };
  // The store, the AI worker and the updater act on the configuration (db_path, llm_provider, auto_update, the port
  // reconcile writes into the extension): never on defaults that stand in for a file that does not parse.
  let hooksStarted = false;
  let stopped = false;
  let configWait: ReturnType<typeof setInterval> | null = null;
  const startWhenConfigured = (): void => {
    if (hooksStarted || stopped || !reader.good()) return;
    hooksStarted = true;
    if (configWait !== null) {
      clearInterval(configWait);
      configWait = null;
      log("config: it loads now; starting the database, AI notes, the search index and updates");
      recorder.finisher.sweep(); // calls waited for a configuration to be finished with
    }
    startHooks();
  };
  context.onStop(() => {
    stopped = true;
    if (configWait !== null) clearInterval(configWait);
    configWait = null;
  });
  if (reader.good()) startWhenConfigured();
  else configWait = setInterval(startWhenConfigured, opts.configPollMs ?? CONFIG_POLL_MS);

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      for (const cleanup of [...registry.stops].reverse()) {
        try {
          await cleanup();
        } catch (error) {
          log(`stop: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      recorder.stop();
      releaseInstance(); // last: a standby daemon may start on these recordings from here on
    })();
    return stopping;
  };
  return { ctx: context, stop };
}

/** The process events runDaemon listens to (process itself; a fake in tests). */
export interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * Keeps the daemon alive through an error thrown or rejected by accident anywhere in it (logged, never fatal: a call
 * may be being recorded), and stops it cleanly on SIGTERM/SIGINT: `stop()`, then exit 0 (after `graceMs` at the
 * latest). A second signal exits at once.
 */
export function guardProcess(o: { log: Log; stop: () => Promise<void> | void; exit?: (code: number) => void; proc?: ProcessLike; graceMs?: number }): void {
  const proc = o.proc ?? (process as unknown as ProcessLike);
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const describe = (error: unknown): string => (error instanceof Error ? error.stack ?? error.message : String(error));
  proc.on("uncaughtException", (error) => o.log(`uncaught exception (the daemon keeps running): ${describe(error)}`));
  proc.on("unhandledRejection", (reason) => o.log(`unhandled rejection (the daemon keeps running): ${describe(reason)}`));
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"]) {
    proc.on(signal, () => {
      if (stopping) {
        o.log(`${signal} again: exiting now`);
        exit(0);
        return;
      }
      stopping = true;
      o.log(`${signal}: stopping`);
      const grace = new Promise<void>((resolve) => setTimeout(resolve, o.graceMs ?? 10_000));
      Promise.race([Promise.resolve().then(() => o.stop()), grace])
        .catch((error: unknown) => o.log(`stopping failed: ${describe(error)}`))
        .finally(() => exit(0));
    });
  }
}

/**
 * The `daemon` route of src/cli/main.ts: starts and keeps the process alive (the HTTP server and timers hold it). A
 * signal while it stands by for another daemon ends the wait, and the guard exits 0.
 */
export async function runDaemon(): Promise<void> {
  let daemon: Daemon | null = null;
  const standby = new AbortController();
  const env = process.env as Env;
  const home = env.HOME ?? homedir();
  const log = daemonLogger(resolvePaths(env, home).logsDir, stdoutEcho());
  guardProcess({ log, stop: () => (daemon === null ? standby.abort() : daemon.stop()) });
  try {
    daemon = await startDaemon({ env, home, log, signal: standby.signal, exit: (code) => process.exit(code) });
  } catch (error) {
    if (!(error instanceof StandbyAborted)) throw error;
  }
}
