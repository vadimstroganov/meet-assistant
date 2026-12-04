// When the service runs a newer build than the extension, the worker reloads itself onto it (worker.ts). A reload does
// not always land: Chrome can keep a cached worker, or the user loaded another copy of the extension that nothing
// rebuilds. Without a limit that is a reload every 30 s forever, so the attempts per target build are kept in
// chrome.storage.local (it survives the reload; session storage does not): after MAX_RELOADS that did not reach the
// target the worker stops and asks the user, once by notification and in the popup, to reload it in chrome://extensions.
// The attempts are spaced RELOAD_SPACING_MS apart: every reloaded worker checks the build as it starts, and three
// reloads in a row within seconds would spend the guard on a moment when files were still settling. Pure: the worker
// reads and writes the storage.

export const RELOAD_GUARD_KEY = "reloadGuard";
export const MAX_RELOADS = 3;
export const RELOAD_SPACING_MS = 30_000;

export interface ReloadGuard {
  target: string; // the service's build the reloads are trying to reach
  attempts: number; // reloads started for it
  lastAttemptAt?: number; // epoch ms of the latest of them
  notified?: true; // the user was told to reload by hand
}

export function isReloadGuard(value: unknown): value is ReloadGuard {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.target === "string" && typeof v.attempts === "number" && Number.isInteger(v.attempts) && v.attempts >= 0 &&
    (v.lastAttemptAt === undefined || (typeof v.lastAttemptAt === "number" && Number.isFinite(v.lastAttemptAt)));
}

/**
 * What to do when the service reports `target` and this worker was built as `running`. `guard` is what to store next:
 * null clears it (the extension runs the service's build). `wait`: the previous attempt was too recent, the next check
 * tries again. `notify` is true once, when the reloads are given up.
 */
export type ReloadPlan =
  | { action: "none"; guard: null; notify: false }
  | { action: "wait"; guard: ReloadGuard; notify: false }
  | { action: "reload"; guard: ReloadGuard; notify: false }
  | { action: "stuck"; guard: ReloadGuard; notify: boolean };

export function planReload(stored: unknown, running: string, target: string, now = Date.now()): ReloadPlan {
  if (target === running) return { action: "none", guard: null, notify: false };
  // A guard kept for another target counts nothing towards this one: a newer release gets its own attempts.
  const guard: ReloadGuard = isReloadGuard(stored) && stored.target === target ? stored : { target, attempts: 0 };
  const last = guard.lastAttemptAt;
  if (guard.attempts < MAX_RELOADS) {
    // A clock set back makes the last attempt look like the future: that counts as long ago.
    if (last !== undefined && now >= last && now - last < RELOAD_SPACING_MS) return { action: "wait", guard, notify: false };
    return { action: "reload", guard: { target, attempts: guard.attempts + 1, lastAttemptAt: now }, notify: false };
  }
  return {
    action: "stuck",
    guard: { target, attempts: guard.attempts, ...(last !== undefined ? { lastAttemptAt: last } : {}), notified: true },
    notify: guard.notified !== true,
  };
}

/** True when the reloads towards the service's build were given up and the user has to reload by hand. */
export function reloadStuck(stored: unknown, running: string): boolean {
  return isReloadGuard(stored) && stored.target !== running && stored.attempts >= MAX_RELOADS;
}

// ---- a worker under another manifest ---------------------------------------------------------------------------------
// Chrome can run a new worker.js under the manifest it had cached: the extension was re-enabled (Developer mode turned
// on again) after its files were replaced, and it keeps showing the old name and version. The worker then matches the
// service's build and nothing above ever reloads it. One reload per build loads both from disk again; the attempt is
// kept under its own key, so the build guard above clearing itself never re-arms it.

export const MANIFEST_GUARD_KEY = "manifestReload";
/** The name every build's manifest carries (extension/manifest.json). */
export const EXTENSION_NAME = "Meet Assistant";

/**
 * The manifest version a release build id was made for (`<version>-<8 hex>`, the manifest's `version` is its leading
 * numbers), or null for any other id (a development build's, a template's placeholder).
 */
export function manifestVersionOf(build: string): string | null {
  const match = /^(\d+(?:\.\d+){0,3})(?:-[0-9A-Za-z.]+)?-[0-9a-f]{8}$/.exec(build);
  return match === null ? null : match[1]!.split(".").map((part) => String(Math.min(65535, Number(part)))).join(".");
}

/** Why the running manifest is not the one this worker was built with, or null when it is (or cannot be told). */
export function manifestMismatch(manifest: { name?: unknown; version?: unknown } | null, build: string): string | null {
  if (manifest === null) return null;
  if (typeof manifest.name === "string" && manifest.name !== EXTENSION_NAME) return `the manifest is "${manifest.name}"`;
  const wanted = manifestVersionOf(build);
  if (wanted !== null && typeof manifest.version === "string" && manifest.version !== wanted) return `the manifest is ${manifest.version}, the worker ${wanted}`;
  return null;
}

export type ManifestPlan =
  | { action: "none"; guard: null }
  | { action: "reload"; guard: ReloadGuard }
  | { action: "gave_up"; guard: ReloadGuard };

/** One reload per build towards a manifest that matches the worker; null guard: nothing to do, forget the attempt. */
export function planManifestReload(stored: unknown, build: string, mismatch: string | null, now = Date.now()): ManifestPlan {
  if (mismatch === null) return { action: "none", guard: null };
  const guard: ReloadGuard = isReloadGuard(stored) && stored.target === build ? stored : { target: build, attempts: 0 };
  if (guard.attempts >= 1) return { action: "gave_up", guard };
  return { action: "reload", guard: { target: build, attempts: 1, lastAttemptAt: now } };
}
