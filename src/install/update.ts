// Updates from release tags (docs/design-v2.md §3). One code path for the daemon's 6-hourly timer and for
// `meet-assistant update`:
//
//   check     `git ls-remote --tags --refs` against the release repository's origin (cheap, no fetch), and only when a
//             newer vX.Y.Z exists `git fetch --force --tags` into the bare mirror <data>/repo.git. A tag is accepted
//             when it is annotated, reachable from origin/master, not blocked, and (automatic updates only) older than
//             auto_update_delay_hours by its tagger date. A release that changes the search-index scheme (a paid
//             re-embed of every call) is never applied automatically.
//   prepare   `git archive <tag> dist` into versions/<v>.partial, the pinned Bun installed when it differs, then the
//             new bundle's `__selftest` on a VACUUM INTO copy of the real database (the selftest child makes the copy:
//             `--source-db`, so the daemon never blocks on it); renamed into place on success.
//   activate  only in the daemon, when nothing is recorded or finished (src/install/idle.ts): a database snapshot
//             when the schema grows, state/activation.json, `current` (and runtime/bun) flipped, then the daemon exits
//             and the service manager starts the new version through boot.js, which reverts it if it cannot start.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { Config } from "../config";
import type { Paths } from "../paths";
import type { Env, Run } from "../platform/process";
import { failure, firstLine } from "../platform/process";
import { errorText, readLink, symlinkAtomic, writeJsonAtomic } from "./fsutil";
import { classifyGitError, git, httpsUrlFor, maskCredentials, parseRemoteTags, UPDATE_TOKEN_HINT, userSshCommand, type GitContext, type GitFailure } from "./git";
import type { InstallRecord } from "./record";
import {
  BUNDLE_FILE, compareVersions, isCompleteRelease, isVersion, parseReleaseInfo, readReleaseInfo, SOURCE_FILE, type ReleaseInfo,
} from "./release-info";
import { linkRuntimeBun, privateBunTarget, privateTargetVersion, runtimeLinkTarget, unusedPrivateBuns } from "./runtime";
import { freeBytesAt, removeDatabaseFiles, snapshotIfSchemaGrows } from "./snapshot";
import {
  blockedVersions, patchUpdateState, readUpdateState, writeActivation, type ActivationRecord, type UpdateStateFile,
} from "./update-state";

export const RELEASE_BRANCH = "master";
export const OFFLINE_GRACE_MS = 3 * 24 * 3600_000;
export const SELFTEST_TIMEOUT_MS = 10 * 60_000;
const RELEASE_TAG = /^v(\d+\.\d+\.\d+)$/;

export interface UpdaterEnv {
  paths: Paths;
  config: Config;
  run: Run;
  /** The environment git runs in: the process's own plus the captured ai_env (PATH, proxies). */
  env: Env;
  now: () => Date;
  log: (line: string) => void;
  /** The running version; tags are compared with it. */
  currentVersion: string;
  install: InstallRecord | null;
}

export interface Candidate {
  version: string;
  tag: string;
  commit: string;
  /** Tagger date, epoch ms. */
  taggedAt: number;
  release: ReleaseInfo;
  /** The release builds another search index: every call is embedded again (paid). */
  indexChange: boolean;
}

export type CheckOutcome =
  | { kind: "off"; reason: string }
  | { kind: "up_to_date" }
  | { kind: "available"; candidate: Candidate; auto: boolean; note: string | null; newest: string }
  | { kind: "needs_manual"; candidate: Candidate; reason: string }
  | { kind: "failed"; failure: GitFailure; error: string };

export function gitContext(u: UpdaterEnv): GitContext {
  return { run: u.run, gitDir: u.paths.repoGit, env: u.env, token: u.config.updateToken };
}

/** The URL fetches go to: the origin, or its HTTPS form when an update token is configured. */
export function fetchUrl(origin: string, token: string | null): string {
  if (token === null || token.trim() === "") return origin;
  return httpsUrlFor(origin) ?? origin;
}

async function readOrigin(u: UpdaterEnv): Promise<string | null> {
  const result = await git(gitContext(u), ["config", "--get", "remote.origin.url"]);
  return result.code === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : null;
}

function currentIndexScheme(u: UpdaterEnv): string | null {
  return readReleaseInfo(u.paths.currentLink)?.indexScheme ?? null;
}

async function inspectTag(u: UpdaterEnv, tag: string, version: string): Promise<{ candidate: Candidate } | { skip: string }> {
  const ctx = gitContext(u);
  const kind = await git(ctx, ["cat-file", "-t", `refs/tags/${tag}`]);
  if (kind.code !== 0) return { skip: `${tag}: ${failure(kind, "cat-file")}` };
  if (kind.stdout.trim() !== "tag") return { skip: `${tag} is not an annotated tag` };
  const commit = await git(ctx, ["rev-parse", `${tag}^{commit}`]);
  if (commit.code !== 0) return { skip: `${tag}: ${failure(commit, "rev-parse")}` };
  const sha = commit.stdout.trim();
  const reachable = await git(ctx, ["merge-base", "--is-ancestor", sha, `refs/remotes/origin/${RELEASE_BRANCH}`]);
  if (reachable.code !== 0) return { skip: `${tag} is not on ${RELEASE_BRANCH}` };
  const date = await git(ctx, ["for-each-ref", "--format=%(taggerdate:unix)", `refs/tags/${tag}`]);
  const taggedAt = Number(firstLine(date.stdout)) * 1000;
  if (!Number.isFinite(taggedAt) || taggedAt <= 0) return { skip: `${tag} has no tagger date` };
  const shown = await git(ctx, ["show", `${tag}:dist/release.json`]);
  if (shown.code !== 0) return { skip: `${tag} carries no dist/release.json` };
  let release: ReleaseInfo;
  try {
    release = parseReleaseInfo(shown.stdout);
  } catch (error) {
    return { skip: `${tag}: ${errorText(error)}` };
  }
  if (release.version !== version) return { skip: `${tag}: dist/release.json says ${release.version}` };
  const scheme = currentIndexScheme(u);
  return { candidate: { version, tag, commit: sha, taggedAt, release, indexChange: scheme !== null && scheme !== release.indexScheme } };
}

/**
 * Finds the release to move to. `manual` (the `update` command) ignores the delay and allows an index change;
 * `skipIndexChange` limits a manual check to releases the button may install; `allowBlocked` also considers blocked versions.
 */
export async function checkForUpdate(u: UpdaterEnv, opts: { manual: boolean; allowBlocked?: boolean; skipIndexChange?: boolean }): Promise<CheckOutcome> {
  if (!existsSync(u.paths.repoGit)) return { kind: "off", reason: "no release repository: install with ./install.sh from a clone" };
  if (u.install?.channel === "main") return { kind: "off", reason: "installed from main: update with ./install.sh --channel main" };
  const origin = await readOrigin(u);
  if (origin === null) return { kind: "failed", failure: "error", error: `${u.paths.repoGit} has no origin` };
  const url = fetchUrl(origin, u.config.updateToken);
  const ctx = gitContext(u);
  const sshCommand = await userSshCommand(ctx);

  const listed = await git(ctx, ["ls-remote", "--tags", "--refs", url], { network: true, sshCommand, url });
  if (listed.code !== 0) {
    return { kind: "failed", failure: classifyGitError(listed), error: maskCredentials(failure(listed, "git ls-remote")) };
  }
  const blocked = new Set(opts.allowBlocked ? [] : blockedVersions(readUpdateState(u.paths.stateDir)));
  const newer = parseRemoteTags(listed.stdout)
    .map(({ tag }) => ({ tag, version: RELEASE_TAG.exec(tag)?.[1] ?? null }))
    .filter((entry): entry is { tag: string; version: string } => entry.version !== null)
    .filter((entry) => compareVersions(entry.version, u.currentVersion) > 0 && !blocked.has(entry.version))
    .sort((a, b) => compareVersions(b.version, a.version));
  if (newer.length === 0) return { kind: "up_to_date" };

  const fetched = await git(ctx, ["fetch", "--force", "--tags", "--no-write-fetch-head", url,
    `+refs/heads/${RELEASE_BRANCH}:refs/remotes/origin/${RELEASE_BRANCH}`], { network: true, sshCommand, url });
  if (fetched.code !== 0) {
    return { kind: "failed", failure: classifyGitError(fetched), error: maskCredentials(failure(fetched, "git fetch")) };
  }

  const delayMs = u.config.autoUpdateDelayHours * 3600_000;
  const nowMs = u.now().getTime();
  let waiting: Candidate | null = null;
  let manualOnly: Candidate | null = null;
  const skipped: string[] = [];
  for (const entry of newer) {
    const inspected = await inspectTag(u, entry.tag, entry.version);
    if ("skip" in inspected) {
      skipped.push(inspected.skip);
      continue;
    }
    const candidate = inspected.candidate;
    if (candidate.indexChange && (!opts.manual || opts.skipIndexChange)) {
      manualOnly ??= candidate;
      continue;
    }
    if (opts.manual) return { kind: "available", candidate, auto: false, note: null, newest: newer[0]!.version };
    if (nowMs - candidate.taggedAt < delayMs) {
      waiting ??= candidate;
      continue;
    }
    return { kind: "available", candidate, auto: true, note: null, newest: waiting?.version ?? manualOnly?.version ?? candidate.version };
  }
  for (const line of skipped) u.log(`update: skipped ${line}`);
  if (manualOnly !== null && (waiting === null || compareVersions(manualOnly.version, waiting.version) > 0)) {
    return { kind: "needs_manual", candidate: manualOnly, reason: `${manualOnly.version} rebuilds the search index (every call is embedded again): run \`meet-assistant update\`` };
  }
  if (waiting !== null) {
    const at = new Date(waiting.taggedAt + delayMs).toISOString();
    return { kind: "available", candidate: waiting, auto: false, note: `applied automatically after ${at}`, newest: waiting.version };
  }
  if (skipped.length > 0) return { kind: "failed", failure: "error", error: `no usable release tag: ${skipped[0]}` };
  return { kind: "up_to_date" };
}

/** Writes a check's outcome to update.json; an offline failure stays silent for 3 days after the last good check. */
export function recordCheck(stateDir: string, outcome: CheckOutcome, now: Date, autoUpdate: boolean): UpdateStateFile {
  const stamp = now.toISOString();
  const previous = readUpdateState(stateDir);
  switch (outcome.kind) {
    case "off":
      return patchUpdateState(stateDir, { checkedAt: stamp, state: "off", available: null, error: outcome.reason });
    case "up_to_date":
      return patchUpdateState(stateDir, { checkedAt: stamp, lastSuccessAt: stamp, state: "up_to_date", available: null, error: null });
    case "available":
      return patchUpdateState(stateDir, {
        checkedAt: stamp, lastSuccessAt: stamp, state: "available", available: outcome.newest,
        error: autoUpdate ? outcome.note : "auto_update is off: run `meet-assistant update`",
      });
    case "needs_manual":
      return patchUpdateState(stateDir, { checkedAt: stamp, lastSuccessAt: stamp, state: "needs_manual", available: outcome.candidate.version, error: outcome.reason });
    case "failed": {
      const last = previous.lastSuccessAt === undefined ? Number.NaN : Date.parse(previous.lastSuccessAt);
      const recent = Number.isFinite(last) && now.getTime() - last < OFFLINE_GRACE_MS;
      if (outcome.failure === "offline" && recent) return patchUpdateState(stateDir, { checkedAt: stamp });
      return patchUpdateState(stateDir, {
        checkedAt: stamp,
        state: outcome.failure === "offline" ? "offline" : "error",
        error: outcome.failure === "auth"
          ? `${outcome.error} (the service cannot read the release repository without a prompt: ${UPDATE_TOKEN_HINT})`
          : outcome.error,
      });
    }
  }
}

export interface PrepareDeps {
  /** The Bun to run `version`'s selftest with: the private pinned Bun (installed if needed) or the override. */
  bunFor(version: string): Promise<string>;
  selftestTimeoutMs?: number;
}

/** Why the selftest failed, from its JSON report (the last line of stdout) or its exit. */
function selftestFailure(stdout: string, stderr: string, code: number): string {
  const lines = stdout.trim().split("\n");
  try {
    const report = JSON.parse(lines[lines.length - 1] ?? "") as { checks?: { name: string; ok: boolean; detail: string }[] };
    const bad = (report.checks ?? []).filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`);
    if (bad.length > 0) return bad.join("; ");
  } catch {
    // not a report
  }
  const detail = (stderr.trim() || stdout.trim()).split("\n").slice(-3).join(" ");
  return detail === "" ? `exit ${code}` : detail;
}

/**
 * Extracts `candidate` into versions/<v> and proves it runs here. Idempotent: a complete versions/<v> is kept as it
 * is; a leftover .partial is replaced.
 */
export async function prepareRelease(u: UpdaterEnv, candidate: Candidate, deps: PrepareDeps): Promise<{ ok: true; dir: string } | { ok: false; error: string }> {
  const dir = join(u.paths.versionsDir, candidate.version);
  if (isCompleteRelease(dir) && readReleaseInfo(dir)?.version === candidate.version) return { ok: true, dir };
  const partial = `${dir}.partial`;
  const tarball = `${partial}.tar`;
  const dbCopy = join(u.paths.stateDir, `selftest-${candidate.version}.db`);
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true, mode: 0o700 });
  try {
    const ctx = gitContext(u);
    const archived = await git(ctx, ["archive", "--format=tar", "-o", tarball, candidate.tag, "dist"]);
    if (archived.code !== 0) throw new Error(failure(archived, "git archive"));
    const extracted = await u.run(["tar", "-x", "-f", tarball, "-C", partial, "--strip-components", "1"], { timeoutMs: 120_000 });
    if (extracted.code !== 0) throw new Error(failure(extracted, "tar"));
    rmSync(tarball, { force: true });
    const release = readReleaseInfo(partial);
    if (release === null || release.version !== candidate.version || !existsSync(join(partial, BUNDLE_FILE))) {
      throw new Error(`${candidate.tag}: dist/ is not a complete release`);
    }
    writeJsonAtomic(join(partial, SOURCE_FILE), { channel: "stable", ref: candidate.tag, commit: candidate.commit }, 0o644);

    const bun = await deps.bunFor(release.bun);
    removeDatabaseFiles(dbCopy);
    // The child copies the live database itself (VACUUM INTO can take seconds on a large one): the daemon, which may
    // be receiving a call's audio right now, never blocks on it.
    const source = u.config.dbPath !== ":memory:" && existsSync(u.config.dbPath) ? ["--source-db", u.config.dbPath] : [];
    const started = Date.now();
    const selftest = await u.run([bun, join(partial, BUNDLE_FILE), "__selftest", ...source, "--db", dbCopy, "--data", u.paths.dataRoot], {
      cwd: partial,
      env: {
        PATH: u.env.PATH,
        HOME: u.env.HOME,
        MEET_ASSISTANT_HOME: u.paths.dataRoot,
        MEET_ASSISTANT_CONFIG_DIR: u.paths.configDir,
        // Nothing in a selftest may reach a provider.
        HTTPS_PROXY: "http://127.0.0.1:9",
        HTTP_PROXY: "http://127.0.0.1:9",
      },
      timeoutMs: deps.selftestTimeoutMs ?? SELFTEST_TIMEOUT_MS,
    });
    if (selftest.code !== 0) throw new Error(`selftest of ${candidate.version} failed: ${selftest.timedOut ? "timed out" : selftestFailure(selftest.stdout, selftest.stderr, selftest.code)}`);
    u.log(`update: ${candidate.version} passed its selftest in ${Math.round((Date.now() - started) / 1000)} s`);

    rmSync(dir, { recursive: true, force: true });
    renameSync(partial, dir);
    return { ok: true, dir };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    rmSync(tarball, { force: true });
    return { ok: false, error: maskCredentials(errorText(error)) };
  } finally {
    removeDatabaseFiles(dbCopy);
  }
}

export interface ActivateDeps {
  paths: Paths;
  config: Config;
  install: InstallRecord | null;
  now: () => Date;
  log: (line: string) => void;
  /** Free bytes on the volume holding `path`, or null when unknown. */
  freeBytes?: (path: string) => number | null;
}

/** The version `current` points to. */
export function activeVersion(paths: Paths): string | null {
  const target = readLink(paths.currentLink);
  return target === null ? null : basename(target);
}

/**
 * Switches to the prepared `version`: snapshot when its schema grows (and there is room), activation.json, then
 * `current` and runtime/bun. The caller (the daemon) exits right after, so the service manager starts the new one.
 * Never waits for idle itself: the caller checked.
 */
export function activateRelease(deps: ActivateDeps, version: string): { ok: true; activation: ActivationRecord } | { ok: false; error: string } {
  const { paths } = deps;
  if (!isVersion(version)) return { ok: false, error: `"${version}" is not a version` };
  const dir = join(paths.versionsDir, version);
  const release = readReleaseInfo(dir);
  if (release === null || !isCompleteRelease(dir)) return { ok: false, error: `${version} is not prepared (${dir})` };
  const from = activeVersion(paths);
  if (from === version) return { ok: false, error: `${version} is already active` };
  const stamp = deps.now().toISOString();

  const snapped = snapshotIfSchemaGrows({
    dbPath: deps.config.dbPath,
    backupsDir: paths.backupsDir,
    targetSchema: release.schemaVersion,
    label: `${from ?? "none"}-to-${version}`,
    freeBytes: (deps.freeBytes ?? freeBytesAt)(paths.dataRoot),
    now: deps.now(),
    log: (line) => deps.log(`update: ${line}`),
  });
  if (!snapped.ok) return snapped;
  const snapshot = snapped.snapshot;

  const fromBun = runtimeLinkTarget(paths.runtimeDir);
  let toBun = fromBun;
  if (deps.install?.bunOverride == null && fromBun !== null && privateTargetVersion(fromBun) !== null) {
    toBun = privateBunTarget(release.bun);
    if (!existsSync(join(paths.runtimeDir, toBun))) return { ok: false, error: `Bun ${release.bun} for ${version} is not installed` };
  }

  const activation: ActivationRecord = { from, to: version, startedAt: stamp, attempts: 0, fromBun, toBun, snapshot };
  writeActivation(paths.stateDir, activation);
  symlinkAtomic(join("versions", version), paths.currentLink);
  if (toBun !== null && toBun !== fromBun) linkRuntimeBun(paths.runtimeDir, toBun);
  patchUpdateState(paths.stateDir, { pending: null });
  deps.log(`update: current is now ${version} (was ${from ?? "none"})${snapshot === null ? "" : `, snapshot ${snapshot}`}`);
  return { ok: true, activation };
}

/** After a confirmed activation: deletes every version but `keep`, leftovers, and Buns nothing kept uses. */
export function pruneVersions(paths: Paths, keep: readonly string[], log: (line: string) => void): void {
  let names: string[] = [];
  try {
    names = readdirSync(paths.versionsDir);
  } catch {
    return;
  }
  const kept = new Set(keep);
  for (const name of names) {
    if (kept.has(name)) continue;
    rmSync(join(paths.versionsDir, name), { recursive: true, force: true });
    log(`update: removed ${join(paths.versionsDir, name)}`);
  }
  const buns = keep.map((version) => readReleaseInfo(join(paths.versionsDir, version))?.bun).filter((v): v is string => v !== undefined);
  for (const dir of unusedPrivateBuns(paths.runtimeDir, buns)) {
    rmSync(dir, { recursive: true, force: true });
    log(`update: removed ${dir}`);
  }
}
