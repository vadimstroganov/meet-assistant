// The product's own Bun (docs/design-v2.md §2, review finding 5): the service, the shim and every child run
// `<data>/runtime/bun`, a symlink to a private, pinned Bun in `<data>/runtime/bun-<version>/bin/bun`. A Homebrew
// upgrade, a mise shim or a garbage-collected nix path can then never swap the runtime under the daemon.
//
// The official release zip is downloaded directly (the official install script edits shell rc files and verifies
// nothing), checked against the release's SHASUMS256.txt and unpacked without it. MEET_ASSISTANT_BUN (development,
// nix) replaces all of that: runtime/bun then points at that path as given, never resolved (a profile symlink
// survives a Bun update; the /nix/store path behind it does not).

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { bunTarget, probeHost } from "../platform/detect";
import type { Env, Run } from "../platform/process";
import { failure, firstLine } from "../platform/process";
import { readLink, symlinkAtomic } from "./fsutil";

export const BUN_RELEASES = "https://github.com/oven-sh/bun/releases/download";
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** The link target (relative to runtime/) of the private Bun `version`. */
export function privateBunTarget(version: string): string {
  return join(`bun-${version}`, "bin", "bun");
}

/** MEET_ASSISTANT_BUN, validated: an absolute path kept as typed, or null. */
export function bunOverride(env: Env): string | null {
  const value = env.MEET_ASSISTANT_BUN?.trim();
  if (!value) return null;
  if (!isAbsolute(value)) throw new Error("MEET_ASSISTANT_BUN must be an absolute path");
  return normalize(value);
}

/** Whether runtime/bun points at one of our private Bun installs (not at a MEET_ASSISTANT_BUN path). */
export function isPrivateTarget(target: string): boolean {
  return !isAbsolute(target) && /^bun-\d+\.\d+\.\d+\//.test(target);
}

/** The Bun version a private link target names, or null. */
export function privateTargetVersion(target: string | null): string | null {
  if (target === null) return null;
  const match = /^bun-(\d+\.\d+\.\d+)\//.exec(target);
  return match === null ? null : match[1]!;
}

/** The line for `bun-<target>.zip` in a SHASUMS256.txt. */
export function expectedSha256(shasums: string, asset: string): string | null {
  for (const line of shasums.split("\n")) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (match !== null && match[2] === asset) return match[1]!.toLowerCase();
  }
  return null;
}

export interface RuntimeDeps {
  runtimeDir: string;
  fetch: typeof fetch;
  run: Run;
  /** Unpacks a zip into a directory (default: unzip -q). */
  extract?: (zip: string, dir: string) => Promise<void>;
  /** Download base, for mirrors and tests. */
  releases?: string;
  log?: (line: string) => void;
}

async function defaultExtract(run: Run, zip: string, dir: string): Promise<void> {
  const unzip = await run(["unzip", "-q", "-o", zip, "-d", dir], { timeoutMs: 120_000 });
  if (unzip.code === 0) return;
  if (unzip.code === 127) throw new Error("unzip is not installed: install it (e.g. `sudo apt install unzip`) and run again");
  throw new Error(failure(unzip, "unzip"));
}

async function download(deps: RuntimeDeps, url: string): Promise<Uint8Array> {
  const response = await deps.fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "follow" });
  if (!response.ok) throw new Error(`download ${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

function findBinary(dir: string): string | null {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === "bun") return path;
    if (entry.isDirectory()) {
      const found = findBinary(path);
      if (found !== null) return found;
    }
  }
  return null;
}

async function reportsVersion(run: Run, bun: string, version: string): Promise<boolean> {
  const result = await run([bun, "--version"], { timeoutMs: 30_000 });
  return result.code === 0 && firstLine(result.stdout) === version;
}

/**
 * Makes sure `runtime/bun-<version>/bin/bun` exists and runs, downloading the official build for `target` when it
 * does not. Returns its absolute path. Idempotent; a failed attempt leaves nothing behind but a `.partial` it clears
 * next time.
 */
export async function installPinnedBun(deps: RuntimeDeps, version: string, target: string): Promise<string> {
  const finalDir = join(deps.runtimeDir, `bun-${version}`);
  const binary = join(deps.runtimeDir, privateBunTarget(version));
  if (existsSync(binary) && await reportsVersion(deps.run, binary, version)) return binary;

  const log = deps.log ?? (() => {});
  const base = deps.releases ?? BUN_RELEASES;
  const asset = `bun-${target}.zip`;
  const partial = `${finalDir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(join(partial, "unpacked"), { recursive: true, mode: 0o700 });
  try {
    log(`downloading Bun ${version} (${target})`);
    const [zip, sums] = await Promise.all([
      download(deps, `${base}/bun-v${version}/${asset}`),
      download(deps, `${base}/bun-v${version}/SHASUMS256.txt`),
    ]);
    const expected = expectedSha256(new TextDecoder().decode(sums), asset);
    if (expected === null) throw new Error(`SHASUMS256.txt of Bun ${version} does not list ${asset}`);
    const actual = createHash("sha256").update(zip).digest("hex");
    if (actual !== expected) throw new Error(`${asset}: checksum mismatch (expected ${expected}, got ${actual})`);
    const zipPath = join(partial, asset);
    writeFileSync(zipPath, zip, { mode: 0o600 });
    await (deps.extract ?? ((z, d) => defaultExtract(deps.run, z, d)))(zipPath, join(partial, "unpacked"));
    const found = findBinary(join(partial, "unpacked"));
    if (found === null) throw new Error(`${asset} holds no bun binary`);
    mkdirSync(join(partial, "bin"), { recursive: true, mode: 0o700 });
    renameSync(found, join(partial, "bin", "bun"));
    rmSync(join(partial, "unpacked"), { recursive: true, force: true });
    rmSync(zipPath, { force: true });
    chmodSync(join(partial, "bin", "bun"), 0o755);
    if (!await reportsVersion(deps.run, join(partial, "bin", "bun"), version)) {
      throw new Error(`the downloaded Bun does not run here or is not ${version} (target ${target})`);
    }
    rmSync(finalDir, { recursive: true, force: true });
    renameSync(partial, finalDir);
    log(`Bun ${version} installed in ${finalDir}`);
    return binary;
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

/** Where runtime/bun points (as stored), or null. */
export function runtimeLinkTarget(runtimeDir: string): string | null {
  return readLink(join(runtimeDir, "bun"));
}

/** Points runtime/bun at `target` (relative private target or an absolute override); returns whether it changed. */
export function linkRuntimeBun(runtimeDir: string, target: string): boolean {
  if (runtimeLinkTarget(runtimeDir) === target) return false;
  symlinkAtomic(target, join(runtimeDir, "bun"));
  return true;
}

/** The absolute Bun a link target names. */
export function resolveBunTarget(runtimeDir: string, target: string): string {
  return isAbsolute(target) ? target : join(runtimeDir, target);
}

export interface EnsureRuntimeOptions extends RuntimeDeps {
  /** The Bun the release pins. */
  version: string;
  /** The official build for this machine (src/platform/detect.ts bunTarget); needed only to download. */
  target: () => Promise<string>;
  /** MEET_ASSISTANT_BUN at install (recorded in install.json), which wins over the pinned Bun. */
  override: string | null;
  /** Flip runtime/bun (install/repair: yes; the updater: no, activation flips it). */
  link: boolean;
}

/** The Bun a release runs on, installed if needed; `linkTarget` is what runtime/bun should point to. */
export async function ensureRuntimeBun(o: EnsureRuntimeOptions): Promise<{ bun: string; linkTarget: string; changed: boolean }> {
  if (o.override !== null) {
    const changed = o.link ? linkRuntimeBun(o.runtimeDir, o.override) : false;
    return { bun: o.override, linkTarget: o.override, changed };
  }
  const bun = await installPinnedBun(o, o.version, await o.target());
  const linkTarget = privateBunTarget(o.version);
  const changed = o.link ? linkRuntimeBun(o.runtimeDir, linkTarget) : false;
  return { bun, linkTarget, changed };
}

/** Private Bun installs no kept release pins and runtime/bun does not point at: safe to delete. */
export function unusedPrivateBuns(runtimeDir: string, keepVersions: readonly string[]): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(runtimeDir);
  } catch {
    return [];
  }
  const linked = privateTargetVersion(runtimeLinkTarget(runtimeDir));
  const keep = new Set([...keepVersions, ...(linked === null ? [] : [linked])]);
  return entries
    .filter((name) => /^bun-\d+\.\d+\.\d+$/.test(name) && !keep.has(name.slice(4)))
    .map((name) => join(runtimeDir, name));
}

export interface BunForOptions extends RuntimeDeps {
  override: string | null;
  platform: string;
  arch: string;
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
}

/** `bunFor(version)` for prepareRelease: the override, else the private pinned Bun, downloaded when missing. */
export function bunForRelease(o: BunForOptions): (version: string) => Promise<string> {
  let target: string | null = null;
  return async (version) => {
    if (o.override !== null) return o.override;
    target ??= bunTarget(await probeHost({ platform: o.platform, arch: o.arch, run: o.run, readFile: o.readFile, exists: o.exists }));
    return installPinnedBun(o, version, target);
  };
}
