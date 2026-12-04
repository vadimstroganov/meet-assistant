// Small file helpers the service modules share. Every reader is lenient: a missing or torn file reads as nothing.
// Every state file of a call directory (debug.json, transcript.json/.md, done.json, attempts.json, part.json, db.json)
// is written with writeFileAtomic, so a crash or a full disk leaves either the old file or the new one, never half.

import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type Log = (line: string) => void;

export function log(line: string): void {
  console.log(`${new Date().toISOString().slice(11, 23)} ${line}`);
}

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as T] : [];
    } catch {
      return []; // a torn last line
    }
  });
}

/** The volume is full (or the user's quota is): the write can succeed later, once space is freed. */
export const isDiskFull = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
};

/**
 * Writes `text` to `path` through a temporary file in the same directory: write, fsync, rename. A reader sees the old
 * file or the new one, never a torn one. The temporary name is unique, so two writers never share it, and it is
 * removed when anything fails (the error is rethrown).
 */
export function writeFileAtomic(path: string, text: string | Uint8Array): void {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o644);
    writeSync(fd, typeof text === "string" ? Buffer.from(text) : text);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // the original error says why
      }
    }
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** One JSON value per file, one trailing newline, written atomically. */
export const writeJsonAtomic = (path: string, value: unknown, pretty = false): void =>
  writeFileAtomic(path, `${JSON.stringify(value, null, pretty ? 2 : undefined)}\n`);

/** sha256 of a file's bytes (hex), or null when it cannot be read. */
export function sha256File(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}
