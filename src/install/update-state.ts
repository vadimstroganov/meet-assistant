// The updater's state files under <data>/state (docs/design-v2.md §2-§3):
//
//   update.json      the last check (when, what is available, why it failed), the prepared version waiting for
//                    activation, `blocked`: versions never applied automatically again (failed to start, rolled back
//                    from), `lastRevert`: the last automatic revert, and `lastRollback`: the last rollback the user ran.
//                    Status and doctor show the last two (neither is a failed check) until a version at least as new
//                    as the one left is confirmed. boot.js writes `blocked`, `lastRevert` and `lastRollback` too, so
//                    the shape is plain JSON and every writer merges. A version that runs confirmed is never blocked:
//                    taking one again (`update --allow-blocked`, `install --allow-blocked`, `rollback --to`) unblocks it.
//   activation.json  one activation: {from, to, startedAt, attempts, confirmedAt?, revertedAt?, fromBun?, toBun?,
//                    snapshot?, unblocked?}. The old daemon writes it, boot.js counts attempts and reverts, the new daemon
//                    confirms.

import { join } from "node:path";
import type { UpdateState } from "../../extension/src/shared";
import { readJsonFile, writeJsonAtomic } from "./fsutil";
import { compareVersions } from "./release-info";

export interface PendingUpdate {
  version: string;
  preparedAt: string;
  /** When the daemon started waiting for an idle moment (the wait is capped at 24 h). */
  waitingSince?: string;
  /** Activate without waiting for idle (`meet-assistant update --now`). */
  now?: boolean;
}

/** An update boot.js reverted because the new version did not start or confirm (written by boot.js). */
export interface LastRevert {
  version: string;
  from: string;
  reason: string;
  at: string;
}

/** A rollback the user ran (`meet-assistant rollback`, written by boot.js): `from` is the version left (now blocked). */
export interface LastRollback {
  from: string;
  to: string;
  /** Null when only an older boot.js's note of it is known (it wrote the rollback as the check's error). */
  at: string | null;
}

export interface UpdateStateFile {
  checkedAt?: string;
  /** The last check that reached the repository (offline failures stay silent for 3 days after it). */
  lastSuccessAt?: string;
  state?: UpdateState;
  available?: string | null;
  error?: string | null;
  blocked?: string[];
  pending?: PendingUpdate | null;
  lastRevert?: LastRevert | null;
  lastRollback?: LastRollback | null;
}

export interface ActivationRecord {
  from: string | null;
  to: string;
  startedAt: string;
  attempts: number;
  confirmedAt?: string;
  revertedAt?: string;
  revertReason?: string;
  /** runtime/bun's target before and after (restored on revert). */
  fromBun?: string | null;
  toBun?: string | null;
  /** The pre-migration database snapshot, when one was taken. */
  snapshot?: string | null;
  rollback?: boolean;
  /** Versions the confirm took off the blocked list (`to` taken again with --allow-blocked, and the like). */
  unblocked?: string[];
}

export const updateFile = (stateDir: string): string => join(stateDir, "update.json");
export const activationFile = (stateDir: string): string => join(stateDir, "activation.json");

export function readUpdateState(stateDir: string): UpdateStateFile {
  const value = readJsonFile<UpdateStateFile>(updateFile(stateDir));
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Merges `patch` into update.json (re-read right before writing: boot.js may have added a blocked version). */
export function patchUpdateState(stateDir: string, patch: Partial<UpdateStateFile>): UpdateStateFile {
  const next = { ...readUpdateState(stateDir), ...patch };
  writeJsonAtomic(updateFile(stateDir), next, 0o600);
  return next;
}

/** The last automatic revert, when update.json holds a well-formed one. */
export function lastRevert(state: UpdateStateFile): LastRevert | null {
  const value = state.lastRevert;
  if (value === null || value === undefined || typeof value !== "object") return null;
  return typeof value.version === "string" && typeof value.from === "string" && typeof value.reason === "string" && typeof value.at === "string" ? value : null;
}

/** The last rollback the user ran, when update.json holds a well-formed one. */
export function lastRollback(state: UpdateStateFile): LastRollback | null {
  const value = state.lastRollback;
  if (value === null || value === undefined || typeof value !== "object") return null;
  return typeof value.from === "string" && typeof value.to === "string" && (typeof value.at === "string" || value.at === null) ? value : null;
}

export function blockedVersions(state: UpdateStateFile): string[] {
  return Array.isArray(state.blocked) ? state.blocked.filter((v): v is string => typeof v === "string") : [];
}

/**
 * What a confirmed `version` settles in update.json: the last revert and the last rollback are cleared once a version
 * at least as new as the one they left is confirmed (a patch for patchUpdateState; empty when nothing changes).
 */
export function settledNotes(state: UpdateStateFile, version: string): Partial<UpdateStateFile> {
  const reverted = lastRevert(state);
  const rolledBack = lastRollback(state);
  return {
    ...(reverted !== null && compareVersions(version, reverted.version) >= 0 ? { lastRevert: null } : {}),
    ...(rolledBack !== null && compareVersions(version, rolledBack.from) >= 0 ? { lastRollback: null } : {}),
  };
}

/** Takes `versions` off the blocked list; returns the ones that were on it (nothing is written when none was). */
export function unblockVersions(stateDir: string, versions: readonly string[]): string[] {
  const blocked = blockedVersions(readUpdateState(stateDir));
  const removed = blocked.filter((v) => versions.includes(v));
  if (removed.length > 0) patchUpdateState(stateDir, { blocked: blocked.filter((v) => !versions.includes(v)) });
  return removed;
}

// What an older boot.js wrote as the check's state and error on a rollback, and on a revert (`<reason>; back on <v>`).
const LEGACY_ROLLBACK = /^rolled back from (\S+) to (\S+)$/u;

/** update.json as status, doctor and the daemon's /v2/status show it: the last check apart from what boot.js noted. */
export interface UpdateView {
  /** The last check's outcome; null when nothing says (never checked, or only an older boot.js's note is there). */
  state: UpdateState | null;
  /** Why the last check failed, or what the available version waits for: never a rollback or a revert. */
  error: string | null;
  available: string | null;
  checkedAt: string | null;
  /** The last check that reached the release repository. */
  lastSuccessAt: string | null;
  revert: LastRevert | null;
  rollback: LastRollback | null;
}

export function updateView(file: UpdateStateFile): UpdateView {
  const view: UpdateView = {
    state: file.state ?? null,
    error: typeof file.error === "string" ? file.error : null,
    available: typeof file.available === "string" ? file.available : null,
    checkedAt: typeof file.checkedAt === "string" ? file.checkedAt : null,
    lastSuccessAt: typeof file.lastSuccessAt === "string" ? file.lastSuccessAt : null,
    revert: lastRevert(file),
    rollback: lastRollback(file),
  };
  if (view.state === "error" && view.error !== null) {
    const legacy = LEGACY_ROLLBACK.exec(view.error);
    const revertNote = view.revert !== null && view.error === `${view.revert.reason}; back on ${view.revert.from}`;
    if (legacy !== null || revertNote) {
      if (legacy !== null) view.rollback ??= { from: legacy[1]!, to: legacy[2]!, at: null };
      view.state = null;
      view.error = null;
    }
  }
  return view;
}

export function readActivation(stateDir: string): ActivationRecord | null {
  const value = readJsonFile<ActivationRecord>(activationFile(stateDir));
  return value !== null && typeof value === "object" && typeof value.to === "string" ? value : null;
}

export function writeActivation(stateDir: string, record: ActivationRecord): void {
  writeJsonAtomic(activationFile(stateDir), record, 0o600);
}

/** An activation still waiting for the new daemon to confirm itself. */
export function isPendingActivation(record: ActivationRecord | null): record is ActivationRecord {
  return record !== null && !record.confirmedAt && !record.revertedAt;
}
