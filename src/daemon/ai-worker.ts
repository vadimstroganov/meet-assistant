// The daemon's AI worker (docs/design-v2.md §7 "AI worker", "Indexer"): writes notes for new calls and keeps the search
// index current, without ever getting in the recorder's way.
//
//   - waits for the store (ctx.store.db()), then runs a pass when the outbox ingests a call and every 5 minutes;
//   - a pass holds the `ai` lock shared with the CLI's summarize/index, so two processes never spend quota on a call
//     (its heartbeat is refreshed as each call starts);
//   - summaries: only when a call from the last 7 days is pending (older ones: `summarize --backlog`), the provider
//     (llm_provider, `auto` = the logged-in CLI) is checked without a model call, then the breaker
//     (state/llm-status.json) decides whether to run, wait or probe; at most ai_max_summaries_per_hour model runs;
//     short transcripts get a stub;
//   - then the indexer, behind its own breaker (state/embed-status.json), a bounded number of calls per pass;
//   - on stop, running AI child process groups are killed and the indexer's requests cancelled; at start, an orphan a
//     previous daemon left is reaped (not the child of a CLI `summarize` that is still running).
//
// It adds the `ai` and `search` parts to /v2/status and POST /v2/ai/resume (reset the breakers, check the provider
// again at once, run now).

import { readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { ServiceStatusExtras } from "../../extension/src/shared";
import { summaryPromptFile, type Config } from "../config";
import { renderPromptTemplate } from "../core/prompt";
import { countBacklog, getCall, getPendingCalls } from "../core/queries";
import { embedKeyFingerprint, identityEnvOverrides, makeEmbedder, searchIndexOff, type Embedder } from "../embed";
import {
  applyIndexReport, embedGate, embedStatusFile, loadEmbedBreaker, resumeEmbedBreaker, saveEmbedBreaker, searchStatus,
  type SearchStatus,
} from "../embed/breaker";
import { indexCalls } from "../indexer";
import { killActiveChildren, reapStaleChild } from "../llm/process";
import { defaultProviderDeps, resolveProvider, type ProviderDeps, type Resolution } from "../llm/select";
import { backlogCutoff, recordingSummaryJob, summarizeJobs, SummaryBudgetExhausted } from "../summarize";
import { acquireAiLock, fsLockDeps, type AiLockHandle, type AiLockResult } from "../summarize/ai-lock";
import {
  aiStatus, checkFingerprint, failure, gate, hasEvidence, llmStatusFile, loadAiBreaker, noteRun, observe, resume,
  runsInLastHour, saveAiBreaker, success, type AiBreakerState,
} from "../summarize/breaker";
import { ROUTES } from "../recorder/wire-contract";
import { groupPersistenceRetries, meetingSummaryJobs } from "./group-summaries";
import type { DaemonContext, DaemonHooks } from "./main";

export const PASS_INTERVAL_MS = 5 * 60_000;
/** After an ingest, wait this long so a burst of calls (parts, a backlog) becomes one pass. */
export const INGEST_DEBOUNCE_MS = 2_000;
/** Calls embedded per pass: a full re-embed is paced instead of spending the whole corpus at once. */
export const INDEX_CALLS_PER_PASS = 50;
/** How long POST /v2/ai/resume waits for the provider's check: under the CLI's 5 s for a daemon call. */
export const RESUME_CHECK_MS = 4_000;

export interface AiWorkerDeps {
  now: () => Date;
  providerDeps: ProviderDeps;
  resolve: (cfg: Config, deps: ProviderDeps) => Promise<Resolution>;
  makeEmbedder: (cfg: Config) => Embedder | null;
  aiLock: () => AiLockResult;
  loadPrompt: (cfg: Config) => string;
  reap: (workDir: string) => Promise<unknown>;
  killChildren: () => Promise<void>;
  intervalMs: number;
  debounceMs: number;
  /** Delay before the n-th look at the store while it is not up yet. */
  dbPollMs: (attempt: number) => number;
  resumeCheckMs: number;
  timeZone?: string;
}

export interface PassReport {
  skipped?: "no_db" | "locked" | "stopping";
  summaries?: { ok: number; failed: number; stubbed: number; total: number } | { skipped: string };
  index?: { ok: number; failed: number; total: number } | { skipped: string };
}

export interface AiWorker {
  /** Starts waiting for the store and the timers. */
  start(): Promise<void>;
  /** Asks for a pass soon (after the running one, if any). */
  wake(delayMs?: number): void;
  /** One pass now (tests, resume). */
  runPass(): Promise<PassReport>;
  /** A pass is running (an update activation waits for this to clear). */
  busy(): boolean;
  /** The `ai` part of /v2/status. */
  status(): Partial<ServiceStatusExtras>;
  groupNotesOffReason(): string | null;
  checkGroupNotesOff(): Promise<string | null>;
  /** The `search` part of /v2/status. */
  searchStatus(): { search: SearchStatus };
  /** POST /v2/ai/resume: breakers reset, the provider checked again (up to resumeCheckMs), a pass soon. */
  resume(): Promise<Partial<ServiceStatusExtras>>;
  stop(): Promise<void>;
}

function defaultDeps(ctx: DaemonContext): AiWorkerDeps {
  return {
    now: () => new Date(),
    providerDeps: defaultProviderDeps(ctx.paths.llmWorkDir, { baseEnv: ctx.env }),
    resolve: resolveProvider,
    makeEmbedder: (cfg) => makeEmbedder(cfg),
    aiLock: () => acquireAiLock(ctx.paths.locksDir, fsLockDeps(ctx.log)),
    loadPrompt: (cfg) => renderPromptTemplate(readFileSync(summaryPromptFile(cfg), "utf8"), cfg.outputLanguage),
    reap: (workDir) => reapStaleChild(workDir),
    killChildren: () => killActiveChildren(),
    intervalMs: PASS_INTERVAL_MS,
    debounceMs: INGEST_DEBOUNCE_MS,
    dbPollMs: (attempt) => Math.min(30_000, 1_000 * 2 ** attempt),
    resumeCheckMs: RESUME_CHECK_MS,
  };
}

export function createAiWorker(ctx: DaemonContext, over: Partial<AiWorkerDeps> = {}): AiWorker {
  const deps: AiWorkerDeps = { ...defaultDeps(ctx), ...over };
  deps.providerDeps = { ...deps.providerDeps, deferredFallback: {} };
  const llmFile = llmStatusFile(ctx.paths.stateDir);
  const embedFile = embedStatusFile(ctx.paths.stateDir);
  const groupRetries = groupPersistenceRetries(ctx);
  let running: Promise<PassReport> | null = null;
  let again = false;
  let stopping = false;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let backlog = 0;
  let autoOffReason: string | null | undefined;
  // Aborted by stop(): cancels the indexer's requests in flight and ends its run between calls.
  const stopSignal = new AbortController();
  // startStore may replace ctx.store after a retry: listen on whichever handle is current.
  let listeningOn: DaemonContext["store"] | null = null;
  const listen = () => {
    if (listeningOn === ctx.store) return;
    listeningOn = ctx.store;
    listeningOn.onIngested(() => wake(deps.debounceMs));
  };
  const log = (line: string) => ctx.log(`ai: ${line}`);

  const save = (state: AiBreakerState) => {
    try {
      saveAiBreaker(llmFile, state);
    } catch (error) {
      log(`cannot write ${llmFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // The check a pass makes before any model call (a login, mostly), made at once for POST /v2/ai/resume: a provider
  // that still fails says so in the answer, instead of reading as fixed until the pass finds it again. A check that
  // takes longer than the caller waits records what it finds when it ends. Only a failure is recorded: a check that
  // works is the pass's to observe.
  async function recheck(): Promise<void> {
    try {
      const resolution = await deps.resolve(ctx.config(), deps.providerDeps);
      if (resolution.kind !== "ok") return; // off or misconfigured: the pass records it
      const checked = resolution.check ?? await resolution.provider.check();
      if (checked.ok || stopping) return;
      save({ ...loadAiBreaker(llmFile), provider: resolution.provider.name, off: null, check: { kind: checked.failure.kind, message: checked.failure.message } });
    } catch (error) {
      log(`check on resume failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function summariesPhase(db: Database, cfg: Config, lock: AiLockHandle): Promise<NonNullable<PassReport["summaries"]>> {
    const now = deps.now();
    const cutoff = backlogCutoff(now);
    const groups = meetingSummaryJobs(ctx, db, deps.now, groupRetries);
    const jobs = [...groups.jobs];
    for (const id of getPendingCalls(db, { now, since: cutoff, limit: -1 })) {
      const row = getCall(db, id);
      jobs.push({ ...recordingSummaryJob(db, id), startedAt: groups.recordingTime(id, row?.meeting_date ?? row?.synced_at ?? null),
        retryingAfterWrite: false });
    }
    if (jobs.length === 0) {
      // Nothing to write: no `--version`, no `auth status`, no keychain read every 5 minutes.
      backlog = countBacklog(db, cutoff, now);
      return { ok: 0, failed: 0, stubbed: 0, total: 0 };
    }
    let st = loadAiBreaker(llmFile);
    const resolution = await deps.resolve(cfg, deps.providerDeps);
    if (cfg.llmProvider === "auto") autoOffReason = resolution.kind === "off" ? resolution.reason : null;
    if (resolution.kind !== "ok") {
      st = { ...st, provider: resolution.provider, identity: null, off: resolution.kind === "off" ? resolution.reason : null, check: resolution.kind === "error" ? { kind: "cli_error", message: resolution.reason } : null };
      save(st);
      return { skipped: resolution.kind === "off" ? "off" : "config" };
    }
    const provider = resolution.provider;
    const checked = resolution.check ?? await provider.check();
    if (!checked.ok) {
      // Not observed: a failed check knows neither the version nor the account, and must not reset a pause.
      st = { ...st, provider: provider.name, off: null, check: { kind: checked.failure.kind, message: checked.failure.message } };
      save(st);
      return { skipped: `check: ${checked.failure.kind}` };
    }
    st = observe(st, checkFingerprint(provider.configKey, checked.version), provider.name, checked.identity ?? null);
    st = { ...st, check: null };
    const nowMs = deps.now().getTime();
    const g = gate(st, nowMs);
    if (g === "blocked") {
      save(st);
      return { skipped: `paused: ${st.kind}` };
    }
    const runsLeft = () => cfg.aiMaxSummariesPerHour - runsInLastHour(st, deps.now().getTime());
    const reserve = () => {
      if (runsLeft() <= 0) throw new SummaryBudgetExhausted();
      st = noteRun(st, deps.now().getTime());
      save(st);
    };
    if (g === "probe") {
      let probe: Awaited<ReturnType<typeof provider.probe>>;
      try {
        if (!provider.managesAttempts) reserve();
        probe = await provider.probe(reserve);
      } catch (error) {
        if (error instanceof SummaryBudgetExhausted) return { skipped: "budget" };
        throw error;
      }
      if (stopping) return { skipped: "stopping" }; // a probe killed by the daemon's stop says nothing about the provider
      if (!probe.ok) {
        st = failure(st, probe, deps.now().getTime());
        save(st);
        return { skipped: `probe: ${probe.kind}` };
      }
      st = success(st, deps.now().getTime());
      log(`${provider.name} works again`);
    }
    save(st);
    jobs.sort((a, b) => Number(a.retryingAfterWrite) - Number(b.retryingAfterWrite) || b.startedAt - a.startedAt);
    const report = await summarizeJobs(jobs, {
      summarizer: provider,
      now: deps.now,
      loadPrompt: () => deps.loadPrompt(cfg),
      outputLanguage: cfg.outputLanguage,
      timeZone: deps.timeZone,
      evidence: () => hasEvidence(st),
      runsLeft,
      onRun: reserve,
      onSuccess: () => { st = success(st, deps.now().getTime()); save(st); },
      onStop: (f) => {
        if (stopping) return; // a run killed by the daemon's own stop says nothing about the provider
        st = failure(st, f, deps.now().getTime());
        save(st);
        log(`${provider.name} paused (${f.kind}): ${f.message}`);
      },
      shouldStop: () => stopping,
      onCall: () => lock.refresh(),
      log,
    });
    for (const e of report.errors) log(`${e.callId}: ${e.kind} (${e.scope}): ${e.error}`);
    if (report.stopped?.reason === "budget") log(`hourly limit of ${cfg.aiMaxSummariesPerHour} model runs reached; the rest waits`);
    backlog = countBacklog(db, cutoff, deps.now());
    return { ok: report.ok, failed: report.failed, stubbed: report.stubbed, total: report.total };
  }

  async function indexPhase(db: Database, cfg: Config, lock: AiLockHandle): Promise<NonNullable<PassReport["index"]>> {
    let embedder: Embedder | null;
    try {
      embedder = deps.makeEmbedder(cfg);
    } catch (error) {
      return { skipped: error instanceof Error ? error.message : String(error) };
    }
    if (embedder === null) return { skipped: "off" }; // no embedder: search is keyword-only, nothing to do
    const nowMs = deps.now().getTime();
    const fingerprint = embedKeyFingerprint(cfg);
    const g = embedGate(loadEmbedBreaker(embedFile), fingerprint, nowMs);
    if (g.blocked) {
      saveEmbedBreaker(embedFile, g.state);
      return { skipped: g.state.state };
    }
    // A changed identity from config.json is rebuilt (probe first, paced by the per-pass limit); one that comes from the
    // daemon's own environment (a daemon started by hand in a shell) never wipes the index.
    const fromEnv = identityEnvOverrides(ctx.env);
    const report = await indexCalls(db, embedder, {
      limit: INDEX_CALLS_PER_PASS, maxBatch: cfg.embedMaxBatch, fingerprint, signal: stopSignal.signal, onCall: () => lock.refresh(),
      reindex: fromEnv.length === 0,
    }, deps.now);
    if (report.stopped?.kind === "identity_changed" && fromEnv.length > 0) {
      report.stopped.message += ` (${fromEnv.join(", ")} set in the service's environment; unset it, or rebuild on purpose with \`meet-assistant index --reindex\`)`;
    }
    const next = applyIndexReport(g.state, report, deps.now().getTime());
    saveEmbedBreaker(embedFile, next);
    for (const e of report.errors) log(`index ${e.callId}: ${e.error}`);
    if (report.stopped) log(`index stopped (${report.stopped.kind}): ${next.message ?? report.stopped.message}`);
    return { ok: report.ok, failed: report.failed, total: report.total };
  }

  async function pass(): Promise<PassReport> {
    if (stopping) return { skipped: "stopping" };
    listen();
    const db = ctx.store.db();
    if (db === null) return { skipped: "no_db" };
    const lock = deps.aiLock();
    if (!lock.ok) return { skipped: "locked" };
    try {
      const cfg = ctx.config();
      const result: PassReport = {};
      try {
        result.summaries = await summariesPhase(db, cfg, lock.handle);
      } catch (error) {
        log(`summaries failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        result.summaries = { skipped: "error" };
      }
      if (!stopping) {
        try {
          result.index = await indexPhase(db, cfg, lock.handle);
        } catch (error) {
          log(`index failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
          result.index = { skipped: "error" };
        }
      }
      return result;
    } finally {
      lock.handle.release();
    }
  }

  function runPass(): Promise<PassReport> {
    if (running !== null) {
      again = true;
      return running;
    }
    running = pass().finally(() => {
      running = null;
      if (again && !stopping) {
        again = false;
        wake(0);
      }
    });
    return running;
  }

  function wake(delayMs = 0): void {
    if (stopping) return;
    if (running !== null) {
      again = true;
      return;
    }
    if (wakeTimer !== null) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      void runPass();
    }, delayMs);
  }

  function status(): Partial<ServiceStatusExtras> {
    const st = loadAiBreaker(llmFile);
    const cfg = ctx.config();
    const off = groupNotesOffReason();
    if (off !== null) return { ai: { provider: cfg.llmProvider, state: "off", message: off } };
    if (st.provider === null || st.off !== null) {
      return { ai: { provider: cfg.llmProvider, state: "ok" } };
    }
    return { ai: aiStatus(st, deps.now().getTime(), { backlog }) };
  }

  function groupNotesOffReason(): string | null {
    const cfg = ctx.config();
    if (cfg.llmProvider === "none") return "AI notes are off (llm_provider is none)";
    if (cfg.llmProvider !== "auto") return null;
    if (autoOffReason !== undefined) return autoOffReason;
    const state = loadAiBreaker(llmFile);
    return state.provider === "auto" ? state.off : null;
  }

  async function checkGroupNotesOff(): Promise<string | null> {
    const cfg = ctx.config();
    if (cfg.llmProvider !== "auto") return groupNotesOffReason();
    const resolution = await deps.resolve(cfg, deps.providerDeps);
    autoOffReason = resolution.kind === "off" ? resolution.reason : null;
    return autoOffReason;
  }

  function searchStatusPart(): { search: SearchStatus } {
    const cfg = ctx.config();
    let off: string | null;
    try {
      off = deps.makeEmbedder(cfg) === null ? searchIndexOff(cfg) ?? "search index is off" : null;
    } catch (error) {
      return { search: { provider: cfg.embedProvider, state: "error", message: error instanceof Error ? error.message : String(error) } };
    }
    const current = { provider: cfg.embedProvider, fingerprint: embedKeyFingerprint(cfg), off };
    return { search: searchStatus(loadEmbedBreaker(embedFile), current, deps.now().getTime()) };
  }

  return {
    async start() {
      try {
        const reaped = await deps.reap(ctx.paths.llmWorkDir);
        if (reaped === "reaped") log("killed an AI child a previous daemon left running");
        if (reaped === "owned") log("an AI child of a running `meet-assistant summarize` was left alone");
      } catch (error) {
        log(`reaping a stale AI child failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      listen();
      interval = setInterval(() => wake(0), deps.intervalMs);
      (interval as { unref?: () => void }).unref?.();
      let attempt = 0;
      const waitForDb = () => {
        pollTimer = null;
        if (stopping) return;
        if (ctx.store.db() !== null) {
          listen();
          wake(0);
          return;
        }
        pollTimer = setTimeout(waitForDb, deps.dbPollMs(attempt++));
        (pollTimer as { unref?: () => void }).unref?.();
      };
      waitForDb();
    },
    wake,
    runPass,
    busy: () => running !== null,
    status,
    groupNotesOffReason,
    checkGroupNotesOff,
    searchStatus: searchStatusPart,
    async resume() {
      save(resume(loadAiBreaker(llmFile)));
      const embed = loadEmbedBreaker(embedFile);
      // A backoff ends now, and a rejected key gets one more try: the refusal may have been fixed on the provider's
      // side (region, billing) without a new key string.
      if (embed.state !== "ok") saveEmbedBreaker(embedFile, resumeEmbedBreaker(embed));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((done) => { timer = setTimeout(done, deps.resumeCheckMs); });
      await Promise.race([recheck(), late]);
      clearTimeout(timer);
      wake(0);
      return status();
    },
    async stop() {
      stopping = true;
      stopSignal.abort();
      for (const timer of [wakeTimer, pollTimer]) if (timer !== null) clearTimeout(timer);
      if (interval !== null) clearInterval(interval);
      wakeTimer = pollTimer = interval = null;
      await deps.killChildren();
      if (running !== null) await running.catch(() => undefined);
    },
  };
}

let current: AiWorker | null = null;

/** Whether the daemon's AI worker is in the middle of a pass (the updater waits for it before an activation). */
export function aiWorkerBusy(): boolean {
  return current?.busy() ?? false;
}

/** The worker, its status part, POST /v2/ai/resume and the stop hook, registered on the daemon context. */
export async function launchAiWorker(ctx: DaemonContext, over: Partial<AiWorkerDeps> = {}): Promise<AiWorker> {
  const worker = createAiWorker(ctx, over);
  current = worker;
  ctx.wakeGroupNotes = () => worker.wake();
  ctx.groupNotesOffReason = () => worker.groupNotesOffReason();
  ctx.checkGroupNotesOff = () => worker.checkGroupNotesOff();
  ctx.addStatus(() => {
    const parts: Partial<ServiceStatusExtras> = { ...worker.status() };
    try {
      parts.search = worker.searchStatus().search;
    } catch {
      // a status part must never break /v2/status
    }
    return parts;
  });
  ctx.addRoute("POST", ROUTES.aiResume, async () => Response.json({ ok: true, ...(await worker.resume()) }));
  ctx.onStop(() => worker.stop());
  await worker.start();
  return worker;
}

/** DaemonHooks.startAiWorker. */
export async function startAiWorker(ctx: DaemonContext): Promise<void> {
  await launchAiWorker(ctx);
}

/** The hook to pass to startDaemon (`hooks: { ...AI_WORKER_HOOK }`); typed here so its shape stays a DaemonHooks one. */
export const AI_WORKER_HOOK: Pick<DaemonHooks, "startAiWorker"> = { startAiWorker };
