// The file-system binding of lock.ts's mkdir locks under <data>/locks: one `update.lock` serializes preparing and
// activating a release between the daemon and a terminal's `meet-assistant update`, one `install.lock` guards
// install, repair and uninstall.

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, formatOwner, OWNER_FILE, parseOwner, type LockDeps, type LockKind, type LockOwner } from "./lock";

export function fsLockDeps(log: (line: string) => void = () => {}): LockDeps {
  return {
    mkdir: (path) => {
      try {
        mkdirSync(path, { mode: 0o700 });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    },
    readOwner: (path) => {
      try {
        return parseOwner(readFileSync(join(path, OWNER_FILE), "utf8"));
      } catch {
        return null;
      }
    },
    writeOwner: (path, owner) => writeFileSync(join(path, OWNER_FILE), formatOwner(owner), { mode: 0o600 }),
    remove: (path) => rmSync(path, { recursive: true, force: true }),
    mtimeMs: (path) => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return null;
      }
    },
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    now: () => new Date(),
    pid: process.pid,
    log,
  };
}

export class LockBusyError extends Error {
  constructor(readonly owner: LockOwner | null, what: string) {
    super(owner === null
      ? `${what} is busy: another meet-assistant process holds its lock`
      : `${what} is busy: pid ${owner.pid} (${owner.kind}) holds its lock since ${owner.started_at}`);
  }
}

/** Runs `fn` holding `<locksDir>/<name>.lock`; throws LockBusyError when another live process holds it. */
export async function withLock<T>(locksDir: string, name: string, kind: LockKind, fn: () => Promise<T>, log?: (line: string) => void): Promise<T> {
  mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const lock = acquireLock(join(locksDir, `${name}.lock`), kind, fsLockDeps(log));
  if (!lock.ok) throw new LockBusyError(lock.owner, name);
  try {
    return await fn();
  } finally {
    lock.handle.release();
  }
}
