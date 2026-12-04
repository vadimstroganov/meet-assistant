// File-system helpers the installer, the updater and the daemon share. Every write that another process may read at
// any moment (the extension directory Chrome loads, install.json, the state files, the `current` and `runtime/bun`
// links) goes to a temporary name in the same directory first and is renamed into place, so a reader sees either the
// old content or the new one, never half of it.

import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync,
  symlinkSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

let sequence = 0;

function tempName(path: string): string {
  return join(dirname(path), `.${basename(path)}.${process.pid}.${sequence++}.tmp`);
}

/** Writes `data` to `path` through a temporary file and a rename; creates the parent directory (0700). */
export function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = tempName(path);
  let fd: number | null = null;
  try {
    fd = openSync(temp, "wx", mode);
    writeSync(fd, typeof data === "string" ? Buffer.from(data) : data);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    // umask may have narrowed the mode; an executable (the shim) must stay executable.
    chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
}

export function writeJsonAtomic(path: string, value: unknown, mode = 0o600): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}

/** The parsed JSON in `path`, or null when it is missing or not valid JSON. */
export function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Points the symlink `link` at `target` atomically (a new link under a temporary name, renamed over the old one). */
export function symlinkAtomic(target: string, link: string): void {
  mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
  const temp = tempName(link);
  symlinkSync(target, temp);
  try {
    renameSync(temp, link);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** The target of the symlink at `link` as stored (never resolved), or null when it is not a symlink. */
export function readLink(link: string): string | null {
  try {
    if (!lstatSync(link).isSymbolicLink()) return null;
    return readlinkSync(link);
  } catch {
    return null;
  }
}

export function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
