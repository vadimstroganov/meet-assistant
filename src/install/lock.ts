/** A lock older than this is released even if its pid is alive: a stuck lock must not
 * silently stop scheduler ticks forever. */
export const STALE_LOCK_MS = 6 * 60 * 60 * 1000;
/** One grace window covers two transition states. First, a lock whose owner file has not
 * been fully written is considered live: there is a gap between mkdir and writing the owner,
 * and another process's lock must survive it. Second, a `<lock>.guard` directory older than
 * this is considered orphaned (the process was killed during the transition): it is removed
 * and the atomic mkdir is retried exactly once, or an abandoned guard would stop both ticks
 * and all lifecycle commands forever. A stuck guard appears in `doctor` as a nonfatal warning,
 * while `uninstall` reclaims adjacent `*.lock.guard` directories. */
export const OWNER_GRACE_MS = 30 * 1000;
export const OWNER_FILE = "owner";

/** `ai`: the summarizer and indexer, shared by the daemon's AI worker and the CLI (src/summarize/ai-lock.ts). */
export type LockKind = "tick" | "update" | "uninstall" | "manifest" | "install" | "ai";
const LOCK_KINDS: readonly string[] = ["tick", "update", "uninstall", "manifest", "install", "ai"];

export interface LockOwner {
  pid: number;
  kind: LockKind;
  started_at: string;
  /** Duplicates started_at in epoch seconds, so a shell script can compute the age without date parsing. */
  started_epoch: number;
}

export interface LockDeps {
  /** true means we created the directory; false means it already existed (EEXIST). */
  mkdir(path: string): boolean;
  /** path is the lock DIRECTORY; its owner file is join(path, OWNER_FILE); the binding joins it. */
  readOwner(path: string): LockOwner | null;
  /** path is the lock DIRECTORY; its owner file is join(path, OWNER_FILE); the binding joins it. */
  writeOwner(path: string, owner: LockOwner): void;
  remove(path: string): void;
  /** Directory mtime in milliseconds; null means unavailable. */
  mtimeMs(path: string): number | null;
  alive(pid: number): boolean;
  now(): Date;
  pid: number;
  log(line: string): void;
}

export interface LockHandle {
  release(): void;
}

export type AcquireResult =
  | { ok: true; handle: LockHandle }
  | { ok: false; owner: LockOwner | null };

export function formatOwner(owner: LockOwner): string {
  return `pid=${owner.pid}\nkind=${owner.kind}\nstarted_epoch=${owner.started_epoch}\n`
    + `started_at=${owner.started_at}\n`;
}

export function parseOwner(text: string): LockOwner | null {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const pid = Number(fields.get("pid"));
  const kind = fields.get("kind");
  const epoch = Number(fields.get("started_epoch"));
  const startedAt = fields.get("started_at");
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(epoch) || startedAt === undefined
    || kind === undefined || !LOCK_KINDS.includes(kind)) {
    return null;
  }
  return { pid, kind: kind as LockKind, started_at: startedAt, started_epoch: epoch };
}

function ourOwner(kind: LockKind, deps: LockDeps): LockOwner {
  const started = deps.now();
  return {
    pid: deps.pid,
    kind,
    started_at: started.toISOString(),
    started_epoch: Math.floor(started.getTime() / 1000),
  };
}

function claim(path: string, owner: LockOwner, deps: LockDeps): boolean {
  if (!deps.mkdir(path)) return false;
  try {
    deps.writeOwner(path, owner);
    return true;
  } catch (error) {
    // An ownerless claim quickly becomes stale. Do not leave it after a known write failure.
    deps.remove(path);
    throw error;
  }
}

function isStale(path: string, held: LockOwner | null, deps: LockDeps): boolean {
  const nowMs = deps.now().getTime();
  if (held === null) {
    // The owner is not fully written yet, or the file is corrupt. Only a genuinely abandoned
    // directory may be removed, or we would delete a live holder's lock during its write window.
    const mtime = deps.mtimeMs(path);
    return mtime !== null && nowMs - mtime >= OWNER_GRACE_MS;
  }
  if (!deps.alive(held.pid)) return true;
  return nowMs - held.started_epoch * 1000 >= STALE_LOCK_MS;
}

function claimTransitionGuard(path: string, deps: LockDeps): boolean {
  if (deps.mkdir(path)) return true;
  const mtime = deps.mtimeMs(path);
  if (mtime === null || deps.now().getTime() - mtime < OWNER_GRACE_MS) return false;
  deps.log(`[lock] removing stale transition guard ${path}`);
  deps.remove(path);
  return deps.mkdir(path);
}

/**
 * Every `no lock ↔ live lock` transition runs under a short-lived guard directory. Therefore,
 * stale takeover removes only a confirmed stale lock: a competitor cannot recreate path between
 * the check and removal. `mkdir` remains the only POSIX primitive; `flock` is unnecessary.
 */
export function acquireLock(path: string, kind: LockKind, deps: LockDeps): AcquireResult {
  const guard = `${path}.guard`;
  if (!claimTransitionGuard(guard, deps)) return { ok: false, owner: deps.readOwner(path) };

  const owner = ourOwner(kind, deps);
  try {
    if (!claim(path, owner, deps)) {
      const held = deps.readOwner(path);
      if (!isStale(path, held, deps)) return { ok: false, owner: held };
      deps.log(`[lock] removing stale lock ${path} (pid ${held?.pid ?? "unknown"})`);
      deps.remove(path);
      if (!claim(path, owner, deps)) return { ok: false, owner: deps.readOwner(path) };
    }
  } finally {
    deps.remove(guard);
  }

  let released = false;
  return {
    ok: true,
    handle: {
      release() {
        if (released) return;
        if (!claimTransitionGuard(guard, deps)) {
          deps.log(`[lock] ${path} transition is busy, not releasing it`);
          return;
        }
        try {
          const current = deps.readOwner(path);
          if (current === null
            || current.pid !== owner.pid || current.started_epoch !== owner.started_epoch) {
            deps.log(`[lock] ${path} is now held by pid ${current?.pid ?? "unknown"}, not releasing it`);
            released = true;
            return;
          }
          deps.remove(path);
          released = true;
        } finally {
          deps.remove(guard);
        }
      },
    },
  };
}
