// The `ai` lock (`<data>/locks/ai.lock`): one summarizer and indexer at a time across the daemon's AI worker and the
// CLI's `summarize` / `index`, so two processes never spend quota on the same call. The mkdir lock of
// src/install/lock.ts, bound to the real filesystem here, plus a heartbeat: the holder touches `<lock>/heartbeat` as
// each call starts, and a live holder with a fresh heartbeat is never taken over, however long it runs (a
// `summarize --backlog` of hundreds of calls outlasts the generic 6 h stale age). A holder that stops beating for that
// long (hung, or a reused pid) is taken over as before.

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  acquireLock, formatOwner, OWNER_FILE, parseOwner, STALE_LOCK_MS, type LockDeps, type LockHandle, type LockKind, type LockOwner,
} from "../install/lock";

export const AI_LOCK_NAME = "ai.lock";
export const AI_LOCK_KIND: LockKind = "ai";
export const HEARTBEAT_FILE = "heartbeat";

export interface AiLockDeps extends LockDeps {
  /** Rewrites the file at `path` (the heartbeat), so its mtime is now. */
  touch(path: string): void;
}

export interface AiLockHandle extends LockHandle {
  /** The heartbeat: call it as each call starts. Never throws. */
  refresh(): void;
}

export type AiLockResult = { ok: true; handle: AiLockHandle } | { ok: false; owner: LockOwner | null };

export function fsLockDeps(log: (line: string) => void = () => {}, now: () => Date = () => new Date()): AiLockDeps {
  return {
    mkdir(path) {
      try {
        mkdirSync(path, { mode: 0o700 });
        return true;
      } catch (error) {
        if ((error as { code?: string }).code === "EEXIST") return false;
        throw error;
      }
    },
    readOwner(path) {
      try {
        return parseOwner(readFileSync(join(path, OWNER_FILE), "utf8"));
      } catch {
        return null;
      }
    },
    writeOwner(path, owner) {
      writeFileSync(join(path, OWNER_FILE), formatOwner(owner), { mode: 0o600 });
    },
    remove(path) {
      rmSync(path, { recursive: true, force: true });
    },
    mtimeMs(path) {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return null;
      }
    },
    alive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as { code?: string }).code === "EPERM";
      }
    },
    touch(path) {
      writeFileSync(path, `${now().toISOString()}\n`, { mode: 0o600 });
    },
    now,
    pid: process.pid,
    log,
  };
}

export function acquireAiLock(locksDir: string, deps: AiLockDeps = fsLockDeps()): AiLockResult {
  mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const path = join(locksDir, AI_LOCK_NAME);
  const heartbeat = join(path, HEARTBEAT_FILE);
  // A live holder that is still beating keeps the lock, whatever its age.
  const held = deps.readOwner(path);
  if (held !== null && held.pid !== deps.pid && deps.alive(held.pid)) {
    const beat = deps.mtimeMs(heartbeat);
    if (beat !== null && deps.now().getTime() - beat < STALE_LOCK_MS) return { ok: false, owner: held };
  }
  const result = acquireLock(path, AI_LOCK_KIND, deps);
  if (!result.ok) return result;
  const refresh = () => {
    try {
      deps.touch(heartbeat);
    } catch {
      // the lock dir was taken over or removed: release() finds that out
    }
  };
  refresh();
  return { ok: true, handle: { release: () => result.handle.release(), refresh } };
}
