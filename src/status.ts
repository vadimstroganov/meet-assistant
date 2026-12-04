// `meet-assistant status [--json]` (docs/design-v2.md §9): one fast screen of what matters, asked from the running
// daemon (GET /v2/status with the shared secret: the daemon's own view of its AI login, its STT key, its updates, the
// extension it last heard from) and completed with local facts. When the daemon is down, the local facts explain why:
// the service manager's view (launchd "not loaded" usually means it was turned off in Login Items), the last update
// check, the database.

import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ServiceStatus } from "../extension/src/shared";
import { sttApiKey, type Config } from "./config";
import { MAX_SUMMARY_ATTEMPTS, NEEDS_SUMMARY } from "./core/queries";
import { daemonStatus, hello, type HelloResult } from "./install/daemon-client";
import { buildIdFor, installedBuildId } from "./install/extension-fill";
import { idleVerdict, recordingNow } from "./install/idle";
import { installRecordOrNull, servicePort, type InstallRecord } from "./install/record";
import { readReleaseInfo } from "./install/release-info";
import { activeVersion } from "./install/update";
import { readUpdateState, updateView } from "./install/update-state";
import type { Paths } from "./paths";
import type { Run } from "./platform/process";
import { defaultServiceKind, describeServiceState, serviceState, unitPath, type ServiceKind, type ServiceState } from "./platform/service";
import { liveStandby, pidAlive } from "./recorder/instance";
import { pendingRemovalProblems } from "./recorder/remove";
import { deletionStore } from "./recorder/removal-store";
import { loadSecret } from "./recorder/secret";

export interface StatusDeps {
  paths: Paths;
  config: Config;
  home: string;
  run: Run;
  fetch: typeof fetch;
  uid: number;
  platform: string;
  now: () => Date;
  /** The running code's version (what `version` would say). */
  version: string;
  openDbReadonly: (path: string) => Database;
  /** Whether a pid is a live process (a standby daemon's); the real check by default. */
  alive?: (pid: number) => boolean;
}

export interface StatusLine {
  /** Short state word for scripts: ok, warn, off, error. */
  level: "ok" | "warn" | "off" | "error";
  text: string;
}

export interface StatusReport {
  version: string;
  install: { installed: boolean; channel: string | null; dataRoot: string };
  service: StatusLine & { daemon: HelloResult; manager: ServiceState["state"] };
  extension: StatusLine & { build: string | null; expected: string | null; lastSeen: number | null };
  recording: StatusLine & { state: "idle" | "recording" | "processing" | "unknown" };
  stt: StatusLine & { provider: string; key: "ok" | "missing" | "rejected" };
  ai: StatusLine & { provider: string; identity: string | null; model: string | null };
  search: StatusLine & { provider: string; indexed: number | null; total: number | null };
  updates: StatusLine & { state: string; current: string; available: string | null };
  calls: StatusLine & { total: number; today: number; failed: number; pending: number } | (StatusLine & { total: null });
  /** Set when the daemon reports that config.json does not parse. */
  config?: StatusLine;
  /** The daemon's raw /v2/status, when it answered. */
  daemon: ServiceStatus | null;
  deletions?: StatusLine;
  rejoins?: StatusLine & { mergeGapMinutes: number };
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

interface CallCounts {
  total: number;
  today: number;
  failed: number;
  pending: number;
  indexed: number;
}

/**
 * A call that needs notes, as the AI worker and get_stats see it (src/core/queries.ts NEEDS_SUMMARY): it has sentences,
 * and it has no notes, or notes for an older transcript. Archived rows whose hashes are both NULL are summarized, not
 * pending.
 */
const NEEDS_NOTES = NEEDS_SUMMARY;

function callCounts(db: Database, now: Date): CallCounts {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const one = (sql: string, params: Record<string, string> = {}): number => Number((db.query(sql).get(params) as { n: number } | null)?.n ?? 0);
  const visible = "COALESCE(c.hidden, 0) = 0";
  const attempts = "COALESCE(c.summary_attempts, 0)";
  return {
    total: one(`SELECT COUNT(*) AS n FROM calls c WHERE ${visible}`),
    today: one(`SELECT COUNT(*) AS n FROM calls c WHERE ${visible} AND c.meeting_date >= $since`, { $since: midnight.toISOString() }),
    failed: one(`SELECT COUNT(*) AS n FROM calls c WHERE ${visible} AND ${NEEDS_NOTES} AND ${attempts} >= ${MAX_SUMMARY_ATTEMPTS}`),
    pending: one(`SELECT COUNT(*) AS n FROM calls c WHERE ${visible} AND ${NEEDS_NOTES} AND ${attempts} < ${MAX_SUMMARY_ATTEMPTS}`),
    // A call whose input the provider refused (indexed_hash `skipped:<config>`) is not in the index.
    indexed: one(`SELECT COUNT(*) AS n FROM calls c WHERE ${visible} AND c.indexed_at IS NOT NULL AND COALESCE(c.indexed_hash, '') NOT LIKE 'skipped:%'`),
  };
}

export async function collectStatus(d: StatusDeps): Promise<StatusReport> {
  const now = d.now();
  const install: InstallRecord | null = installRecordOrNull(d.paths.installJson);
  const secret = loadSecret(d.paths.secretFile);
  const port = servicePort(d.config, install);
  const address = { port, secret, fetch: d.fetch };
  // Nothing installed and no secret: nothing of ours can be listening, and a port that answers belongs to someone else.
  const who: HelloResult = install === null && secret === null ? "down" : await hello(address);
  const status = who === "ours" ? await daemonStatus(address) : null;
  const daemon = status !== null && status.ok && status.status === 200 && typeof status.body === "object" ? status.body : null;
  const kind: ServiceKind = install?.serviceKind ?? defaultServiceKind(d.platform);
  const unit = unitPath(kind, d.home);
  const manager = install === null && !existsSync(unit ?? "/nonexistent")
    ? { state: "none" as const }
    : await serviceState(kind, { run: d.run, uid: d.uid }, unit !== null && existsSync(unit));
  const version = daemon?.version ?? activeVersion(d.paths) ?? d.version;

  // service
  let service: StatusReport["service"];
  if (who === "ours") service = { level: "ok", text: `running on 127.0.0.1:${port} (${describeServiceState(manager)})`, daemon: who, manager: manager.state };
  else if (who === "foreign") service = { level: "error", text: `another program answers on port ${port}; the service cannot start there`, daemon: who, manager: manager.state };
  else if (who === "no-secret") service = { level: "error", text: "running without its secret: run meet-assistant install --repair", daemon: who, manager: manager.state };
  else if (install === null) service = { level: "off", text: "not installed: run ./install.sh from a clone", daemon: who, manager: manager.state };
  else service = { level: "error", text: `not running: ${describeServiceState(manager)}`, daemon: who, manager: manager.state };
  // A second daemon on this data root (one started by hand next to the service) waits and records nothing.
  const standby = liveStandby(join(d.paths.stateDir, "daemon.json"), d.alive ?? pidAlive);
  if (standby !== null) {
    const since = Date.parse(standby.since);
    const waited = Number.isFinite(since) ? ` since ${ago(since, now.getTime())}` : "";
    service = { ...service, level: service.level === "ok" ? "warn" : service.level, text: `${service.text}; a second daemon (pid ${standby.pid}) stands by for this data root${waited}` };
  }

  // extension
  const release = readReleaseInfo(d.paths.currentLink);
  const expected = secret !== null && release !== null ? buildIdFor(release.version, secret, port) : null;
  const dirBuild = installedBuildId(install?.extensionDir ?? d.config.extensionDir ?? d.paths.defaultExtensionDir);
  const seen = daemon?.extension;
  let extension: StatusReport["extension"];
  if (seen?.build) {
    const current = seen.current ?? (expected !== null && seen.build === expected);
    extension = {
      level: current ? "ok" : "warn",
      text: current
        ? `connected${seen.lastSeen ? ` (seen ${ago(seen.lastSeen, now.getTime())})` : ""}`
        : `connected with build ${seen.build}; it reloads itself onto ${expected ?? "the new build"} (if it does not: reload Meet Assistant in chrome://extensions)`,
      build: seen.build, expected, lastSeen: seen.lastSeen ?? null,
    };
  } else if (daemon !== null && seen?.lastSeen !== undefined) {
    // Verified (it sent the bearer) but without x-ma-build: an extension from before builds named themselves. It is
    // connected; a hello it sent since is not a reason to call it unverified.
    extension = {
      level: "warn",
      text: `connected (seen ${ago(seen.lastSeen, now.getTime())}) with an older build that does not name itself; it reloads itself onto ${expected ?? "the new build"} (if it does not: reload Meet Assistant in chrome://extensions)`,
      build: null, expected, lastSeen: seen.lastSeen,
    };
  } else if (daemon !== null && seen?.unverified) {
    // Only said hello, never sent the bearer (and nothing verified is known): most likely built for another secret
    // (or not ours at all).
    extension = {
      level: "warn",
      text: `not connected: an extension${seen.unverified.build ? ` (build ${seen.unverified.build}, unverified)` : ""} knocks without the service's secret; run meet-assistant extension rebuild, then reload Meet Assistant in chrome://extensions`,
      build: null, expected, lastSeen: null,
    };
  } else if (daemon !== null) {
    extension = { level: "warn", text: `not seen since the service started: load it in Chrome (${install?.extensionDir ?? d.paths.defaultExtensionDir}), or open a Meet tab`, build: null, expected, lastSeen: null };
  } else {
    extension = {
      level: dirBuild === null ? "warn" : "off",
      text: dirBuild === null ? "not built yet: run meet-assistant install --repair" : `built (${dirBuild}); the service is not running`,
      build: dirBuild, expected, lastSeen: null,
    };
  }

  // recording: the daemon's own view (its recorder's activity) when it answers; the files only when it does not
  const activity = { recording: recordingNow(daemon, d.paths.recordingsDir, now.getTime()) };
  const finishing = daemon?.finishing ?? { current: null, queued: 0 };
  const verdict = idleVerdict(activity, finishing);
  const recording: StatusReport["recording"] = activity.recording.length > 0
    ? { level: "ok", state: "recording", text: `recording ${activity.recording.join(", ")}` }
    : !verdict.idle
      ? { level: "ok", state: "processing", text: verdict.reason ?? "processing" }
      : daemon === null
        ? { level: "off", state: "unknown", text: "unknown (the service is not running)" }
        : { level: "ok", state: "idle", text: "idle" };

  // speech to text
  const sttKey = daemon?.stt?.key ?? (sttApiKey(d.config) === null ? "missing" : "ok");
  const stt: StatusReport["stt"] = {
    level: sttKey === "ok" ? "ok" : "error",
    provider: daemon?.stt?.provider ?? d.config.sttProvider,
    key: sttKey,
    text: sttKey === "ok" ? `${daemon?.stt?.provider ?? d.config.sttProvider}, key ok`
      : sttKey === "missing" ? "no key: calls are kept and wait (meet-assistant config set deepinfra_api_key <key>)"
        : "the provider refuses the key or the balance: calls wait (check the key and the balance)",
  };

  // AI notes. Turned off on purpose (llm_provider none): no model, and no call waits for notes.
  const aiStatus = daemon?.ai;
  // The running daemon's own view when it answers, else the configuration.
  const notesOff = aiStatus !== undefined ? aiStatus.provider === "none" && aiStatus.state === "off" : d.config.llmProvider === "none";
  const model = d.config.llmProvider === "codex" ? d.config.codexModel : d.config.llmProvider === "openai" ? d.config.llmModel : d.config.claudeModel;
  const ai: StatusReport["ai"] = notesOff
    ? { level: "off", provider: "none", identity: null, model: null, text: "off (llm_provider none)" }
    : aiStatus?.state === "off"
      // Nothing to write with (auto found no signed-in CLI): what to do, without a model that is not used.
      ? { level: "off", provider: aiStatus.provider, identity: null, model: null, text: `off${aiStatus.message ? ` — ${aiStatus.message}` : ""}` }
      : aiStatus
        ? {
          level: aiStatus.state === "ok" ? "ok" : "warn",
          provider: aiStatus.provider, identity: aiStatus.identity ?? null, model,
          text: `${aiStatus.provider}${aiStatus.identity ? ` (${aiStatus.identity})` : ""}${model ? `, ${model}` : ""}: ${aiStatus.state}${aiStatus.message ? ` — ${aiStatus.message}` : ""}`,
        }
        : { level: daemon === null ? "off" : "warn", provider: d.config.llmProvider, identity: null, model, text: `${d.config.llmProvider}${model ? `, ${model}` : ""}${daemon === null ? "" : " (the service does not report AI state yet)"}` };

  // calls and search (the database, read-only)
  let counts: CallCounts | null = null;
  let dbError: string | null = null;
  let deletionIssues = daemon?.deletionProblems;
  if (d.config.dbPath !== ":memory:" && existsSync(d.config.dbPath)) {
    try {
      const db = d.openDbReadonly(d.config.dbPath);
      try {
        deletionIssues ??= pendingRemovalProblems(d.paths.recordingsDir, deletionStore(db));
        counts = callCounts(db, now);
      } finally {
        db.close();
      }
    } catch (error) {
      dbError = error instanceof Error ? error.message : String(error);
    }
  }
  const embedKey = d.config.embedProvider === "voyage" ? d.config.voyageApiKey : d.config.embedProvider === "openai" ? d.config.embedApiKey : null;
  const daemonSearch = daemon?.search;
  const search: StatusReport["search"] = daemonSearch?.state === "error"
    // The daemon's own view first: a refused key or a configuration the provider rejects stops the index.
    ? { level: "warn", provider: daemonSearch.provider, indexed: counts?.indexed ?? null, total: counts?.total ?? null, text: `${daemonSearch.provider}: ${daemonSearch.message ?? "the index stopped"}; search matches words only until this is fixed` }
    : d.config.embedProvider === "none" || embedKey === null
    ? { level: "off", provider: embedKey === null && d.config.embedProvider !== "none" ? `${d.config.embedProvider} (no key)` : "none", indexed: null, total: counts?.total ?? null, text: "word search only" + (embedKey === null && d.config.embedProvider !== "none" ? ` (add a key: meet-assistant config set ${d.config.embedProvider === "voyage" ? "voyage_api_key" : "embed_api_key"} <key>)` : "") }
    : { level: "ok", provider: d.config.embedProvider, indexed: counts?.indexed ?? null, total: counts?.total ?? null, text: counts === null ? `${d.config.embedProvider}` : `${d.config.embedProvider}: ${counts.indexed} of ${counts.total} calls indexed` };

  // updates: the last check, then what boot.js noted (a rollback by the user, a revert of a version that did not start),
  // which are not failed checks and stay visible until a version at least as new is confirmed (the updater clears them).
  const view = updateView(readUpdateState(d.paths.stateDir));
  const upd = daemon?.update ?? { current: version, state: view.state ?? (install === null ? "off" : "checking"), available: view.available ?? undefined, error: view.error ?? undefined };
  const updateText: Record<string, string> = {
    up_to_date: "up to date",
    available: `${upd.available ?? "a new version"} available${upd.error ? ` (${upd.error})` : ""}`,
    needs_manual: `${upd.available ?? "a new version"} needs \`meet-assistant update\`${upd.error ? `: ${upd.error}` : ""}`,
    checking: view.checkedAt === null ? "not checked yet" : "",
    offline: `offline for a while${upd.error ? `: ${upd.error}` : ""}`,
    error: `check failed: ${upd.error ?? "unknown error"}`,
    off: `off${upd.error ? ` (${upd.error})` : ""}`,
  };
  const since = (at: string | null): string => (at === null || !Number.isFinite(Date.parse(at)) ? "" : ` ${ago(Date.parse(at), now.getTime())}`);
  const parts = [
    [updateText[upd.state] ?? upd.state, view.checkedAt === null ? "" : `checked${since(view.checkedAt)}`].filter((part) => part !== "").join("; "),
    view.rollback === null ? "" : `rolled back from ${view.rollback.from} to ${view.rollback.to} by you${since(view.rollback.at)} (${view.rollback.from} is not installed automatically; \`meet-assistant update --allow-blocked\` takes it)`,
    view.revert === null ? "" : `${view.revert.reason} and was reverted to ${view.revert.from}${since(view.revert.at)}`,
  ];
  const updates: StatusReport["updates"] = {
    level: upd.state === "error" || upd.state === "offline" || view.revert !== null ? "warn" : upd.state === "off" ? "off" : "ok",
    state: upd.state, current: upd.current, available: upd.available ?? null,
    text: parts.filter((part) => part !== "").join("; "),
  };

  // Recorded calls the database refused (the store's view): `meet-assistant retry` once the cause is fixed.
  const refused = daemon?.store?.failed ?? 0;
  const refusedText = refused > 0 ? `; ${refused} recorded call(s) the database refused (see meet-assistant logs, then meet-assistant retry)` : "";
  const calls: StatusReport["calls"] = counts === null
    ? { level: dbError === null ? (refused > 0 ? "warn" : "off") : "error", total: null, text: `${dbError === null ? "no database yet" : `database unreadable: ${dbError}`}${refusedText}` }
    : notesOff
      ? { level: refused > 0 ? "warn" : "ok", ...counts, pending: 0, text: `${counts.total} total, ${counts.today} today, AI notes off${refusedText}` }
      : { level: counts.failed > 0 || refused > 0 ? "warn" : "ok", ...counts, text: `${counts.total} total, ${counts.today} today, ${counts.pending} waiting for notes, ${counts.failed} failed${refusedText}` };

  deletionIssues ??= pendingRemovalProblems(d.paths.recordingsDir);
  return {
    version,
    ...(deletionIssues.length > 0 ? { deletions: { level: "warn" as const, text: deletionIssues.join("; ") } } : {}),
    ...(daemon?.mergeGapMinutes !== undefined && { rejoins: {
      mergeGapMinutes: daemon.mergeGapMinutes, level: daemon.mergeGapMinutes > 0 ? "ok" as const : "off" as const,
      text: daemon.mergeGapMinutes > 0 ? `group within ${daemon.mergeGapMinutes} min` : "automatic grouping off",
    } }),
    install: { installed: install !== null, channel: install?.channel ?? null, dataRoot: d.paths.dataRoot },
    service, extension, recording, stt, ai, search, updates, calls,
    ...(daemon?.config?.error
      ? { config: { level: "error" as const, text: `config.json does not parse (${daemon.config.error}); ${daemon.config.lastGood === false ? "calls are recorded but not transcribed" : "the service keeps its last good settings"} until it is fixed: meet-assistant config edit` } }
      : {}),
    daemon,
  };
}

const MARK: Record<StatusLine["level"], string> = { ok: "  ", warn: "! ", off: "- ", error: "x " };

export function formatStatus(r: StatusReport): string {
  const rows: [string, StatusLine][] = [
    ["service", r.service], ["extension", r.extension], ["recording", r.recording], ["speech", r.stt],
    ["AI notes", r.ai], ["search", r.search], ["updates", r.updates], ["calls", r.calls],
    ...(r.rejoins ? [["rejoins", r.rejoins] as [string, StatusLine]] : []),
    ...(r.deletions ? [["deletions", r.deletions] as [string, StatusLine]] : []),
    ...(r.config ? [["config", r.config] as [string, StatusLine]] : []),
  ];
  return [`Meet Assistant ${r.version}${r.install.channel === "main" ? " (main channel)" : ""}`,
    ...rows.map(([name, line]) => `${MARK[line.level]}${name.padEnd(10)} ${line.text}`)].join("\n");
}
