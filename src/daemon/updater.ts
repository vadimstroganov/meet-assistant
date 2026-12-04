// The daemon's lifecycle part (startUpdater, docs/design-v2.md §3 and §7), started after the recorder and the store:
//
// 1. reconcileInstall: this release fills the extension directory for this machine, refreshes the shim and the unit
//    file (never reloading the unit from inside the service), and records itself in install.json.
// 2. Activation confirm: when this start is a pending update's new version, it confirms itself (activation.json
//    confirmedAt, then install.json's version) once the recorder listens on its port and a REAL store handle reports
//    `ok`; old versions are pruned only then, and the confirmed version (taken with --allow-blocked, say) and the one
//    it came from leave the blocked list: a version that runs is never blocked. The placeholder store (startStore
//    never replaced it, e.g. because it threw) counts as starting: a store that does not come up, or a port never
//    bound, makes the daemon exit, so boot.js reverts to the previous version. A daemon without a store at all must
//    say so explicitly (`storeless`).
// 3. Updates: a check 5 minutes after start and every 6 hours; a newer acceptable release is prepared (extracted,
//    selftested) at the first idle moment (no call recorded or being finished) and then activated at the next one,
//    waiting at most 24 h for each. Activation ends this process so the service manager starts the new version: only
//    an install with a service does that. Without one (`--no-service`, where the user runs `meet-assistant daemon`
//    themselves) nothing would bring the daemon back, so the release is only prepared and status says how to switch.
//    `POST /v2/update/check` runs a check now (the installer uses it to prove the daemon's own git access);
//    `POST /v2/update/activate {version?, now?, allowBlocked?}` activates a prepared, newer version (the CLI prepares,
//    the daemon activates). `POST /v2/update/install` checks and installs in the background even with auto_update
//    off, skipping the release delay but never the idle gate, blocked versions or an index change's CLI confirmation.
// 4. /v2/status gets `update: {current, available, state, error, checkedAt, lastSuccessAt, installing?}`: the last
//    check's, never a rollback or a revert that boot.js noted (status and doctor show those apart). `installing`
//    reports checking, preparing, waiting (with the idle reason), activating, or the last install failure.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServiceStatusExtras, UpdateProgress, UpdateState } from "../../extension/src/shared";
import { errorText } from "../install/fsutil";
import { maskCredentials } from "../install/git";
import { idleVerdict, type IdleVerdict } from "../install/idle";
import { withLock, LockBusyError } from "../install/locks";
import { installRecordOrNull, updateInstallRecord, type InstallRecord } from "../install/record";
import { reconcileInstall, type ReconcileReport } from "../install/reconcile";
import { compareVersions, isCompleteRelease, isVersion, readReleaseInfo, type ReleaseInfo } from "../install/release-info";
import { bunForRelease } from "../install/runtime";
import {
  activateRelease, checkForUpdate, prepareRelease, pruneVersions, recordCheck, type Candidate, type CheckOutcome,
  type UpdaterEnv,
} from "../install/update";
import {
  blockedVersions, isPendingActivation, patchUpdateState, readActivation, readUpdateState, settledNotes, unblockVersions,
  updateView, writeActivation,
} from "../install/update-state";
import { appRoot } from "../paths";
import type { Run } from "../platform/process";
import { runProcess } from "../platform/process";
import { loadSecret } from "../recorder/secret";
import { ROUTES } from "../recorder/wire-contract";
import { VERSION } from "../version";
import { aiWorkerBusy } from "./ai-worker";
import { PENDING_STORE, type DaemonContext } from "./main";

export const FIRST_CHECK_MS = 5 * 60_000;
export const CHECK_INTERVAL_MS = 6 * 3600_000;
export const IDLE_POLL_MS = 60_000;
export const IDLE_WAIT_CAP_MS = 24 * 3600_000;
export const CONFIRM_POLL_MS = 2_000;
/** A store in `error` this long during a pending activation: the new version is not healthy, exit and let boot.js revert. */
export const STORE_ERROR_GRACE_MS = 60_000;
/** A store still `starting` (a long migration, or startStore never set one) this long: give up the same way. */
export const STORE_START_CAP_MS = 30 * 60_000;

function describeHttp(http: ReturnType<DaemonContext["recorder"]["http"]>): string {
  return http.state === "listening" ? `listening on ${http.port}` : http.error;
}

/** Why a daemon without a service never switches by itself. */
export function readyWithoutService(version: string): string {
  return `${version} is ready: no service restarts this daemon, so stop \`meet-assistant daemon\`, run \`meet-assistant update\`, then start the daemon again`;
}

type Timer = ReturnType<typeof setTimeout>;

/** An ISO stamp from update.json as epoch ms, or null when it is missing or does not parse. */
const epochMs = (stamp: string | null): number | null => {
  const ms = stamp === null ? Number.NaN : Date.parse(stamp);
  return Number.isFinite(ms) ? ms : null;
};

export interface UpdaterOptions {
  now?: () => Date;
  run?: Run;
  fetch?: typeof fetch;
  /** The running release's directory (the bundle's own); a checkout has no release.json there (dev: no reconcile). */
  releaseDir?: string;
  version?: string;
  /** How the daemon leaves after an activation or an unhealthy new version (default: SIGTERM to itself). */
  exit?: (code: number) => void;
  firstCheckMs?: number;
  intervalMs?: number;
  idlePollMs?: number;
  confirmPollMs?: number;
  storeErrorGraceMs?: number;
  storeStartCapMs?: number;
  /**
   * This daemon runs without a store (no startStore hook): an activation confirms once the recorder is up. Off by
   * default, so a store that never comes up is never mistaken for a healthy one.
   */
  storeless?: boolean;
  /** The Bun a release's selftest runs on; default: the private pinned Bun (downloaded when missing) or the override. */
  bunFor?: (version: string) => Promise<string>;
  /** Timers are started (tests drive ticks themselves with false). */
  timers?: boolean;
  /** Whether the AI worker is in the middle of a pass (default: the daemon's own worker). */
  aiBusy?: () => boolean;
}

export interface Updater {
  /** One timer tick: check, and prepare + schedule when a release applies automatically. */
  tick(): Promise<CheckOutcome | null>;
  /** True once a pending activation is confirmed, or at once when there was none; false when this version gives up. */
  confirmed: Promise<boolean>;
  /** Tries the pending activation now (idle gate unless forced). */
  tryActivate(force: boolean): Promise<{ ok: boolean; reason: string | null }>;
  reconcile: ReconcileReport | null;
  stop(): void;
}

function defaultExit(code: number): void {
  // SIGTERM runs the daemon's stop hooks (AI children, the database) the same way launchd/systemd would; the service
  // manager then starts the new version. The fallback covers a daemon without a SIGTERM handler that exits.
  setTimeout(() => process.exit(code), 15_000).unref();
  process.kill(process.pid, "SIGTERM");
}

export async function startUpdater(ctx: DaemonContext, opts: UpdaterOptions = {}): Promise<Updater> {
  const now = opts.now ?? (() => new Date());
  const run = opts.run ?? runProcess;
  const fetchFn = opts.fetch ?? fetch;
  const version = opts.version ?? VERSION;
  const releaseDir = opts.releaseDir ?? appRoot();
  const exit = opts.exit ?? defaultExit;
  const idlePollMs = opts.idlePollMs ?? IDLE_POLL_MS;
  const release: ReleaseInfo | null = readReleaseInfo(releaseDir);
  const { paths, log } = ctx;
  const timers: Timer[] = [];
  let stopped = false;
  let installFailure: UpdateProgress | null = null;
  let preparing: string | null = null;
  let waitingForConfirmation = false;
  const startingReason = "the running version is still starting";

  const install = (): InstallRecord | null => installRecordOrNull(paths.installJson);
  /** A service manager restarts this daemon when it exits (not so with --no-service, or without an install record). */
  const serviceManaged = (): boolean => {
    const record = install();
    return record !== null && record.serviceKind !== "none";
  };

  // 1. reconcile ---------------------------------------------------------------------------------------------------
  let reconcile: ReconcileReport | null = null;
  if (release !== null) {
    try {
      reconcile = reconcileInstall({
        paths,
        home: ctx.home,
        releaseDir,
        release,
        port: ctx.recorderPaths.port,
        extensionDir: ctx.recorderPaths.extensionDir,
        secret: loadSecret(ctx.recorderPaths.secretFile),
        includeKey: ctx.config().extensionKey,
        install: install(),
        now,
        log,
      });
      if (reconcile.buildId !== null) log(`reconcile: extension ${reconcile.buildId} in ${ctx.recorderPaths.extensionDir}`);
    } catch (error) {
      log(`reconcile failed: ${errorText(error)}`);
    }
  }

  const updaterEnv = (): UpdaterEnv => {
    const cfg = ctx.config();
    return {
      paths,
      config: cfg,
      run,
      env: { ...ctx.env, ...cfg.aiEnv },
      now,
      log,
      currentVersion: version,
      install: install(),
    };
  };
  const bunFor = opts.bunFor ?? ((v: string) => bunForRelease({
    runtimeDir: paths.runtimeDir,
    fetch: fetchFn,
    run,
    log,
    override: install()?.bunOverride ?? null,
    platform: process.platform,
    arch: process.arch,
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    exists: existsSync,
  })(v));

  // 2. activation confirm -----------------------------------------------------------------------------------------
  const confirmed = new Promise<boolean>((resolve) => {
    const activation = readActivation(paths.stateDir);
    if (!isPendingActivation(activation) || activation.to !== version) {
      // Not an activation: this release simply runs (installed, rolled back to, or confirmed earlier). A version that
      // runs is not blocked, nor is the one the confirmed update into it came from (an older release confirmed without
      // taking them off the list, so a rollback found no version to go back to).
      if (release !== null) {
        try {
          const cameFrom = activation !== null && activation.to === version && activation.confirmedAt && !activation.rollback ? activation.from : null;
          const unblocked = unblockVersions(paths.stateDir, [version, ...(cameFrom === null ? [] : [cameFrom])]);
          if (unblocked.length > 0) log(`update: no longer blocked: ${unblocked.join(", ")} (${version} runs, confirmed)`);
          // A version at least as new as the one a rollback or a revert left (installed with ./install.sh) settles it.
          const settled = settledNotes(readUpdateState(paths.stateDir), version);
          if (Object.keys(settled).length > 0) patchUpdateState(paths.stateDir, settled);
        } catch (error) {
          log(`update: could not update the blocked versions: ${errorText(error)}`);
        }
      }
      resolve(true);
      return;
    }
    const started = now().getTime();
    let errorSince: number | null = null;
    const poll = () => {
      if (stopped) return resolve(false);
      // The placeholder is not a store: startStore never replaced it (it threw, or this build has none).
      const store = ctx.store === PENDING_STORE ? { state: "starting" as const, error: "the store has not started" } : ctx.store.state();
      // The extension can deliver only once the HTTP server listens (the port is retried while another program holds it).
      const listening = ctx.recorder.port() !== null;
      const t = now().getTime();
      if (listening && (opts.storeless === true || store.state === "ok")) {
        const stamp = now().toISOString();
        // Confirmed: this version runs (taken again with --allow-blocked, say), and the one it came from ran right
        // before it. Neither stays blocked, or a later rollback would find no version to go back to.
        const unblocked = unblockVersions(paths.stateDir, [version, ...(activation.from === null ? [] : [activation.from])]);
        writeActivation(paths.stateDir, { ...activation, confirmedAt: stamp, ...(unblocked.length > 0 ? { unblocked } : {}) });
        updateInstallRecord(paths.installJson, { version, previousVersion: activation.from, updatedAt: stamp });
        log(`update: ${version} confirmed (from ${activation.from ?? "none"})${unblocked.length > 0 ? `; no longer blocked: ${unblocked.join(", ")}` : ""}`);
        try {
          // A release prepared meanwhile (by the CLI, or the activate route while this version was still starting) waits
          // for its own activation: pruning it would leave that activation pointing at a version that is gone.
          const next = readUpdateState(paths.stateDir).pending?.version;
          const keep = [version, ...(activation.from === null ? [] : [activation.from]), ...(next !== undefined && isVersion(next) ? [next] : [])];
          if (preparing === null) pruneVersions(paths, keep, log);
        } catch (error) {
          log(`update: pruning old versions failed: ${errorText(error)}`);
        }
        patchUpdateState(paths.stateDir, { state: "up_to_date", available: null, error: null, ...settledNotes(readUpdateState(paths.stateDir), version) });
        installFailure = null;
        return resolve(true);
      }
      if (store.state === "error") errorSince ??= t;
      else errorSince = null;
      const errorTooLong = errorSince !== null && t - errorSince >= (opts.storeErrorGraceMs ?? STORE_ERROR_GRACE_MS);
      const startTooLong = t - started >= (opts.storeStartCapMs ?? STORE_START_CAP_MS);
      if (errorTooLong || startTooLong) {
        const why = !listening && (opts.storeless === true || store.state === "ok")
          ? `cannot listen on its port (${describeHttp(ctx.recorder.http())})`
          : `cannot open the database (${store.state}${"error" in store && store.error ? `: ${store.error}` : ""})`;
        log(`update: ${version} ${why}; exiting so the previous version comes back`);
        resolve(false);
        exit(1);
        return;
      }
      timers.push(setTimeout(poll, opts.confirmPollMs ?? CONFIRM_POLL_MS));
    };
    poll();
  });

  // 3. updates ------------------------------------------------------------------------------------------------------
  let busy: Promise<unknown> | null = null;
  let manualJob: Promise<void> | null = null;
  let waiting: { version: string; since: number; force: boolean; reason: string | null } | null = null;
  /** A release found while a call was recorded: prepared at the first idle moment. */
  let deferred: { candidate: Candidate; reason: string | null } | null = null;
  let lastError: string | null = null;

  // Idle: no call recorded or finished (the recorder's own view), the outbox not ingesting, no AI pass running (a
  // restart would kill its model run halfway).
  const aiBusy = opts.aiBusy ?? aiWorkerBusy;
  const idleNow = (): IdleVerdict => {
    const activity = ctx.recorder.activity(now().getTime());
    const verdict = idleVerdict(activity, activity.finishing);
    if (!verdict.idle) return verdict;
    if (ctx.store.busy?.() === true) return { idle: false, reason: "a call is being written into the database" };
    if (aiBusy()) return { idle: false, reason: "AI notes or the search index are being written" };
    return verdict;
  };

  let activating: string | null = null;

  function installing(): UpdateProgress | null {
    if (waitingForConfirmation) return { step: "waiting", reason: startingReason };
    if (activating !== null) return { step: "activating", version: activating };
    if (waiting !== null) return { step: "waiting", version: waiting.version, ...(waiting.reason ? { reason: waiting.reason } : {}) };
    if (preparing !== null) return { step: "preparing", version: preparing };
    if (deferred !== null) return { step: "waiting", version: deferred.candidate.version, ...(deferred.reason ? { reason: deferred.reason } : {}) };
    if (manualJob !== null) return { step: "checking" };
    return installFailure;
  }

  async function tryActivate(force: boolean): Promise<{ ok: boolean; reason: string | null }> {
    if (activating !== null || stopped) return { ok: false, reason: "already switching" };
    const activation = readActivation(paths.stateDir);
    if (isPendingActivation(activation) && activation.to === version) return { ok: false, reason: startingReason };
    const target = waiting ?? (() => {
      const pending = readUpdateState(paths.stateDir).pending;
      return pending && isVersion(pending.version) ? { version: pending.version, since: now().getTime(), force: pending.now === true } : null;
    })();
    if (target === null) return { ok: false, reason: "nothing prepared" };
    if (!serviceManaged()) {
      waiting = null;
      return { ok: false, reason: readyWithoutService(target.version) };
    }
    if (!force && !target.force) {
      const verdict = idleNow();
      if (waiting !== null) waiting.reason = verdict.reason;
      if (!verdict.idle) return { ok: false, reason: verdict.reason };
    }
    const cfg = ctx.config();
    activating = target.version;
    const result = await withLock(paths.locksDir, "update", "update", async () => activateRelease({ paths, config: cfg, install: install(), now, log }, target.version), log)
      .catch((error: unknown) => ({ ok: false as const, error: errorText(error) }));
    if (!result.ok) {
      activating = null;
      lastError = result.error;
      installFailure = { step: "failed", version: target.version, error: result.error };
      waiting = null;
      patchUpdateState(paths.stateDir, { state: "error", error: result.error, pending: null });
      log(`update: activation of ${target.version} failed: ${result.error}`);
      return { ok: false, reason: result.error };
    }
    waiting = null;
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    log(`update: restarting into ${target.version}`);
    exit(0);
    return { ok: true, reason: null };
  }

  function waitForIdle(target: string, force: boolean): void {
    waiting = { version: target, since: now().getTime(), force, reason: null };
    patchUpdateState(paths.stateDir, { pending: { ...(readUpdateState(paths.stateDir).pending ?? { version: target, preparedAt: now().toISOString() }), version: target, waitingSince: now().toISOString(), now: force } });
    let lastReason: string | null = null;
    const poll = async () => {
      if (stopped || waiting === null || waiting.version !== target) return;
      if (now().getTime() - waiting.since > IDLE_WAIT_CAP_MS) {
        log(`update: ${target} waited 24 h for an idle moment; trying again at the next check`);
        waiting = null;
        return;
      }
      const result = await tryActivate(false);
      if (!result.ok && waiting !== null) {
        // Once per reason, not once a minute for a whole day of calls.
        if (result.reason !== lastReason) log(`update: ${target} waits: ${result.reason}`);
        lastReason = result.reason;
        waiting.reason = result.reason;
        timers.push(setTimeout(() => void poll(), idlePollMs));
      }
    };
    void poll();
  }

  /** Prepares `candidate` (extract, pinned Bun, selftest in a child), then schedules its activation or reports it ready. */
  async function prepareAndSchedule(candidate: Candidate): Promise<void> {
    if (stopped) return;
    preparing = candidate.version;
    const u = updaterEnv();
    const prepared = await withLock(paths.locksDir, "update", "update", () => prepareRelease(u, candidate, { bunFor }), log)
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof LockBusyError ? error.message : errorText(error) }));
    preparing = null;
    if (stopped) return;
    if (!prepared.ok) {
      lastError = prepared.error;
      installFailure = { step: "failed", version: candidate.version, error: prepared.error };
      patchUpdateState(paths.stateDir, { state: "error", error: prepared.error });
      log(`update: preparing ${candidate.version} failed: ${prepared.error}`);
      return;
    }
    patchUpdateState(paths.stateDir, { pending: { version: candidate.version, preparedAt: now().toISOString() } });
    if (!serviceManaged()) {
      log(`update: ${readyWithoutService(candidate.version)}`);
      return;
    }
    log(`update: ${candidate.version} is ready; it is activated when no call is recorded`);
    waitForIdle(candidate.version, false);
  }

  /** Preparing reads the database, downloads and runs a selftest: never while a call is recorded or transcribed. */
  function prepareWhenIdle(candidate: Candidate, reason: string | null): void {
    const target = { candidate, reason };
    deferred = target;
    const since = now().getTime();
    log(`update: ${candidate.version} is prepared when no call is recorded (${reason ?? "busy"})`);
    const poll = async () => {
      if (stopped || deferred !== target) return;
      if (now().getTime() - since > IDLE_WAIT_CAP_MS) {
        log(`update: ${candidate.version} waited 24 h for an idle moment to be prepared; trying again at the next check`);
        deferred = null;
        return;
      }
      const verdict = idleNow();
      target.reason = verdict.reason;
      if (!verdict.idle) {
        timers.push(setTimeout(() => void poll(), idlePollMs));
        return;
      }
      deferred = null;
      await prepareAndSchedule(candidate);
    };
    timers.push(setTimeout(() => void poll(), idlePollMs));
  }

  async function tick(): Promise<CheckOutcome | null> {
    if (busy !== null || manualJob !== null || stopped) return null;
    const job = (async () => {
      if (release === null) return null;
      if (!await confirmed || stopped) return null;
      const u = updaterEnv();
      const outcome = await checkForUpdate(u, { manual: false });
      recordCheck(paths.stateDir, outcome, now(), u.config.autoUpdate);
      if (outcome.kind === "up_to_date") installFailure = null;
      if (outcome.kind === "failed") log(`update: check failed (${outcome.failure}): ${outcome.error}`);
      if (outcome.kind !== "available" || !outcome.auto || !u.config.autoUpdate) return outcome;
      if (manualJob !== null || waiting !== null || deferred !== null || preparing !== null || activating !== null) return outcome;
      const verdict = idleNow();
      if (verdict.idle) await prepareAndSchedule(outcome.candidate);
      else prepareWhenIdle(outcome.candidate, verdict.reason);
      return outcome;
    })();
    busy = job;
    try {
      return await job;
    } finally {
      busy = null;
    }
  }

  async function installNewest(): Promise<void> {
    const activation = readActivation(paths.stateDir);
    waitingForConfirmation = isPendingActivation(activation) && activation.to === version;
    const healthy = await confirmed;
    waitingForConfirmation = false;
    if (!healthy || stopped) return;
    // A timer already checking owns repo.git until it finishes; later ticks leave this job alone.
    await busy;
    if (stopped) return;
    const u = updaterEnv();
    const outcome = await checkForUpdate(u, { manual: true, skipIndexChange: true });
    recordCheck(paths.stateDir, outcome, now(), u.config.autoUpdate);
    if (stopped) return;
    if (outcome.kind === "up_to_date") {
      installFailure = null;
      return;
    }
    if (outcome.kind === "failed" || outcome.kind === "off") {
      installFailure = { step: "failed", error: outcome.kind === "failed" ? outcome.error : outcome.reason };
      return;
    }
    const candidate = outcome.candidate;
    if (outcome.kind === "needs_manual") {
      installFailure = { step: "failed", version: candidate.version, error: `${candidate.version} rebuilds the search index (every call is embedded again): run meet-assistant update` };
      return;
    }
    if (waiting?.version === candidate.version) return;
    if (isCompleteRelease(join(paths.versionsDir, candidate.version))) {
      waitForIdle(candidate.version, false);
      return;
    }
    const verdict = idleNow();
    if (verdict.idle) await prepareAndSchedule(candidate);
    else prepareWhenIdle(candidate, verdict.reason);
  }

  // A version prepared before this start (by the CLI, or before a restart) is picked up, when a service restarts us.
  const pending = readUpdateState(paths.stateDir).pending;
  if (pending && isVersion(pending.version) && release !== null && serviceManaged() && compareVersions(pending.version, version) > 0
    && isCompleteRelease(join(paths.versionsDir, pending.version))
    && !blockedVersions(readUpdateState(paths.stateDir)).includes(pending.version)) {
    void confirmed.then((healthy) => {
      if (healthy && !stopped) waitForIdle(pending.version, pending.now === true);
    });
  }

  if (opts.timers !== false && release !== null) {
    const first = setTimeout(() => {
      void tick();
      const every = setInterval(() => void tick(), opts.intervalMs ?? CHECK_INTERVAL_MS);
      every.unref?.();
      timers.push(every as unknown as Timer);
    }, opts.firstCheckMs ?? FIRST_CHECK_MS);
    first.unref?.();
    timers.push(first);
  }

  // 4. status and routes ------------------------------------------------------------------------------------------
  /** A newer release prepared for a daemon no service restarts: what `status` shows instead of switching. */
  const preparedWithoutService = (): string | null => {
    if (serviceManaged()) return null;
    const prepared = readUpdateState(paths.stateDir).pending?.version;
    return prepared && isVersion(prepared) && compareVersions(prepared, version) > 0 && isCompleteRelease(join(paths.versionsDir, prepared)) ? prepared : null;
  };

  ctx.addStatus((): Partial<ServiceStatusExtras> => {
    if (release === null) return { update: { current: version, state: "off", error: "running from a checkout", selfUpdate: false } };
    const progress = installing();
    const extra = progress === null ? {} : { installing: progress };
    const ready = preparedWithoutService();
    if (ready !== null) return { update: { current: version, state: "available", available: ready, error: readyWithoutService(ready), selfUpdate: false, ...extra } };
    // A rollback or a revert that boot.js noted is not a failed check (status and doctor show those from the file).
    const state = updateView(readUpdateState(paths.stateDir));
    const current: UpdateState = waiting !== null ? "available" : state.state ?? "checking";
    const available = state.available ?? (waiting?.version ?? undefined);
    const error = state.error ?? lastError ?? undefined;
    // The times let the popup leave a check that failed within a day of a good one to `status` (an outage of the repository's host, an
    // ssh-agent empty until the user runs git) and speak up once it lasts.
    const checkedAt = epochMs(state.checkedAt);
    const lastSuccessAt = epochMs(state.lastSuccessAt);
    return {
      update: {
        current: version,
        selfUpdate: serviceManaged(),
        state: current,
        ...(available ? { available } : {}),
        ...(error ? { error } : {}),
        ...(checkedAt !== null ? { checkedAt } : {}),
        ...(lastSuccessAt !== null ? { lastSuccessAt } : {}),
        ...extra,
      },
    };
  });

  ctx.addRoute("POST", ROUTES.updateCheck, async () => {
    if (release === null) return Response.json({ current: version, state: "off", error: "running from a checkout" });
    const u = updaterEnv();
    const outcome = await checkForUpdate(u, { manual: false });
    const state = recordCheck(paths.stateDir, outcome, now(), u.config.autoUpdate);
    if (outcome.kind === "up_to_date") installFailure = null;
    return Response.json({
      current: version,
      state: state.state,
      available: state.available ?? null,
      error: outcome.kind === "failed" ? outcome.error : state.error ?? null,
      failure: outcome.kind === "failed" ? outcome.failure : null,
    });
  });

  ctx.addRoute("POST", ROUTES.updateInstall, () => {
    if (release === null) return Response.json({ state: "refused", error: "Meet Assistant runs from a checkout and doesn't update itself" });
    if (!serviceManaged()) {
      const ready = preparedWithoutService();
      return Response.json({ state: "refused", error: ready !== null ? readyWithoutService(ready)
        : "No service restarts this daemon, so stop `meet-assistant daemon`, run `meet-assistant update`, then start the daemon again" });
    }
    const progress = installing();
    if (progress !== null && progress.step !== "failed") {
      return Response.json({ state: "started", step: progress.step, ...(progress.version ? { version: progress.version } : {}) }, { status: 202 });
    }
    installFailure = null;
    manualJob = installNewest().catch((error: unknown) => {
      installFailure = { step: "failed", error: maskCredentials(errorText(error)) };
    }).finally(() => { manualJob = null; });
    return Response.json({ state: "started", step: installing()?.step ?? "checking" }, { status: 202 });
  });

  ctx.addRoute("POST", ROUTES.updateActivate, async (req) => {
    const body = (await req.json().catch(() => ({}))) as { version?: unknown; now?: unknown; allowBlocked?: unknown };
    if (body.version !== undefined && (typeof body.version !== "string" || !isVersion(body.version))) {
      return Response.json({ error: "version must be X.Y.Z (a release version)" }, { status: 400 });
    }
    const target = typeof body.version === "string" ? body.version : readUpdateState(paths.stateDir).pending?.version;
    if (target === undefined || !isVersion(target)) return Response.json({ error: "no prepared version: run meet-assistant update" }, { status: 409 });
    if (!isCompleteRelease(join(paths.versionsDir, target))) return Response.json({ error: `${target} is not prepared` }, { status: 409 });
    if (compareVersions(target, version) === 0) return Response.json({ error: `${target} is already running` }, { status: 409 });
    if (compareVersions(target, version) < 0) return Response.json({ error: `${target} is older than the running ${version}: use meet-assistant rollback` }, { status: 409 });
    if (blockedVersions(readUpdateState(paths.stateDir)).includes(target) && body.allowBlocked !== true) {
      return Response.json({ error: `${target} is blocked (it failed to start or was rolled back from): meet-assistant update --allow-blocked` }, { status: 409 });
    }
    if (!serviceManaged()) return Response.json({ error: readyWithoutService(target) }, { status: 409 });
    const force = body.now === true;
    patchUpdateState(paths.stateDir, { pending: { version: target, preparedAt: now().toISOString(), now: force } });
    // Not even --now switches away from a version that has not confirmed yet (tryActivate refuses): it waits, and the
    // idle poll tries again until the confirm, instead of one refused attempt that leaves the version waiting for good.
    const activation = readActivation(paths.stateDir);
    const starting = isPendingActivation(activation) && activation.to === version;
    const verdict = starting ? { idle: false, reason: startingReason } : force ? { idle: true, reason: null } : idleNow();
    waiting = { version: target, since: now().getTime(), force, reason: verdict.reason };
    // Answer first, then act: the activation ends this process.
    setTimeout(() => {
      if (verdict.idle) void tryActivate(force);
      else waitForIdle(target, force);
    }, 200);
    return Response.json({ version: target, state: verdict.idle ? "activating" : "waiting", reason: verdict.reason }, { status: 202 });
  });

  ctx.onStop(() => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
  });

  return {
    tick,
    confirmed,
    tryActivate,
    reconcile,
    stop: () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
    },
  };
}

/** The shape the daemon hook needs: `hooks.startUpdater = startUpdaterHook`. */
export async function startUpdaterHook(ctx: DaemonContext): Promise<void> {
  await startUpdater(ctx);
}

/** A hook with options, e.g. `makeStartUpdaterHook({ storeless: true })` for a build that has no startStore yet. */
export function makeStartUpdaterHook(opts: UpdaterOptions): (ctx: DaemonContext) => Promise<void> {
  return async (ctx) => {
    await startUpdater(ctx, opts);
  };
}
