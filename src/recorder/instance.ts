// One daemon per data root. Two daemons on the same recordings would both finish the same calls (paying for the STT
// twice and racing on their files), both run retention and the lobby cleanup (and one of them, never hearing from any
// tab, would take a page still open for gone), and both write state/daemon.json. The daemon therefore takes this lock
// before it starts anything that touches the recordings (src/daemon/main.ts); a second one finds it held and stands
// by: nothing started, the port not bound, and it takes over once the holder stops.
//
// The lock is the directory `<data>/locks/daemon.lock` (mkdir is atomic) with `owner.json` {pid, token, version,
// startedAt} in it; the holder touches owner.json every HEARTBEAT_MS. A lock is stale, and taken over, when
//   - its pid is gone;
//   - its holder started before this boot (after a reboot its pid may belong to anything);
//   - owner.json has not been touched for STALE_MS (a hung holder, or a pid reused without a reboot), and, since that
//     pid is alive, the heartbeat stayed where it was over CONFIRM_MS on the standby's own clock: after a laptop's sleep
//     the standby's poll can fire before the holder's heartbeat, and a stale-looking file alone would hand the lock to a
//     second daemon while the first one runs on. Two observations of the same mtime at least CONFIRM_MS apart, with no
//     gap of WAKE_GAP_MS between the standby's checks (a gap is a sleep: it starts over), prove the holder is stuck;
//   - owner.json is missing or torn for longer than OWNER_GRACE_MS (a holder killed between mkdir and the write).
// Every removal (a take-over, a release) runs under the short-lived directory `<lock>.guard`, so a daemon never removes
// a lock another one has just taken; a guard left by a killed process is removed after OWNER_GRACE_MS. A holder whose
// lock was taken over anyway (its heartbeat finds another token) is told (`onLost`): the daemon then stops and exits,
// and the service manager starts it again as a standby.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { readJson, writeJsonAtomic, type Log } from "./files";

export const LOCK_NAME = "daemon.lock";
export const HEARTBEAT_MS = 30_000;
export const STALE_MS = 10 * 60_000;
export const OWNER_GRACE_MS = 30_000;
/** A live holder's unchanged heartbeat must be seen this long (two observations apart) before its lock is taken. */
export const CONFIRM_MS = 2 * HEARTBEAT_MS;
/** Checks further apart than this on the standby's clock mean it was asleep (or stopped): its observation starts over. */
export const WAKE_GAP_MS = HEARTBEAT_MS;
const OWNER_FILE = "owner.json";

export interface InstanceOwner {
  pid: number;
  /** Tells two holders with one pid apart (two daemons in one test process). */
  token: string;
  version: string;
  startedAt: string;
}

export interface InstanceLockOptions {
  /** `<data>/locks`. */
  locksDir: string;
  log: Log;
  version: string;
  /** Whether a pid is running; `kill(pid, 0)` by default. */
  alive?: (pid: number) => boolean;
  now?: () => number;
  /** When this machine booted, epoch ms; from os.uptime() by default. */
  bootTime?: () => number;
  staleMs?: number;
  /** Told once when the heartbeat finds that another daemon has taken the lock over (see the module comment). */
  onLost?: (by: InstanceOwner | null) => void;
}

export type Acquired = { ok: true } | { ok: false; owner: InstanceOwner | null };

/** Whether a process with this pid exists (EPERM: it does, run by someone else). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "EPERM";
  }
}

/** A second daemon waiting for the data root, as it records itself in <state>/daemon.json (src/daemon/main.ts). */
export interface StandbyEntry {
  pid: number;
  version: string;
  since: string;
  holder: InstanceOwner | null;
}

/**
 * The daemon holding `<locksDir>/daemon.lock` while it counts as alive (what a standby would wait for), or null when
 * the lock is free or stale. A lock whose owner.json is still being written counts as held (`owner` null). One look,
 * nothing taken: for commands that must not run under a live daemon (import-db --force).
 */
export function liveInstance(locksDir: string, o: Partial<Pick<InstanceLockOptions, "alive" | "now" | "bootTime" | "staleMs">> = {}): { owner: InstanceOwner | null } | null {
  const lock = new InstanceLock({ locksDir, log: () => {}, version: "", ...o });
  let exists: boolean;
  try {
    exists = statSync(lock.path).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) return null;
  const owner = lock.current();
  return lock.staleReason(owner) === null ? { owner } : null;
}

/** The standby entry of `<state>/daemon.json` while its process still runs (a stale entry is ignored), else null. */
export function liveStandby(stateFile: string, alive: (pid: number) => boolean = pidAlive): StandbyEntry | null {
  const standby = readJson<{ standby?: Partial<StandbyEntry> }>(stateFile)?.standby;
  if (typeof standby !== "object" || standby === null || typeof standby.pid !== "number" || !alive(standby.pid)) return null;
  return {
    pid: standby.pid,
    version: typeof standby.version === "string" ? standby.version : "unknown",
    since: typeof standby.since === "string" ? standby.since : "unknown",
    holder: standby.holder ?? null,
  };
}

function parseOwner(value: unknown): InstanceOwner | null {
  const o = value as Partial<InstanceOwner> | null;
  if (typeof o !== "object" || o === null) return null;
  if (typeof o.pid !== "number" || !Number.isInteger(o.pid) || o.pid <= 0 || typeof o.token !== "string" || typeof o.startedAt !== "string") return null;
  return { pid: o.pid, token: o.token, version: typeof o.version === "string" ? o.version : "unknown", startedAt: o.startedAt };
}

const mtimeOf = (path: string): number | null => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

// true: created; false: it already exists. Anything else (no permission, a full disk) is thrown.
function makeDir(path: string): boolean {
  try {
    mkdirSync(path);
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "EEXIST") return false;
    throw error;
  }
}

export class InstanceLock {
  readonly path: string;
  readonly token = randomBytes(8).toString("hex");
  private readonly guard: string;
  private owner: InstanceOwner | null = null;
  private lostWarned = false;
  // A live holder's heartbeat that looked stale: when it was first seen so (this process's clock), and the last check.
  private suspect: { token: string; mtime: number; since: number; checked: number } | null = null;

  constructor(private readonly o: InstanceLockOptions) {
    this.path = join(o.locksDir, LOCK_NAME);
    this.guard = `${this.path}.guard`;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** Whether this process holds the lock (as far as it knows). */
  held(): boolean {
    return this.owner !== null;
  }

  /** The owner recorded in the lock now, or null (none, or unreadable). */
  current(): InstanceOwner | null {
    return parseOwner(readJson<unknown>(join(this.path, OWNER_FILE)));
  }

  /** Why the held lock may be taken over, or null while its holder counts as alive. */
  staleReason(owner: InstanceOwner | null): string | null {
    const now = this.now();
    if (owner === null) {
      const mtime = mtimeOf(this.path);
      return mtime !== null && now - mtime >= OWNER_GRACE_MS ? "it names no owner" : null;
    }
    if (!(this.o.alive ?? pidAlive)(owner.pid)) return `pid ${owner.pid} is gone`;
    const boot = this.o.bootTime?.() ?? now - uptime() * 1000;
    const started = Date.parse(owner.startedAt);
    if (Number.isFinite(started) && started < boot - 5_000) return `pid ${owner.pid} ran before this boot`;
    const touched = mtimeOf(join(this.path, OWNER_FILE));
    if (touched === null || now - touched < (this.o.staleMs ?? STALE_MS)) {
      this.suspect = null;
      return null;
    }
    // The pid is alive: the old heartbeat must hold still over CONFIRM_MS of this process's own waking time.
    const seen = this.suspect;
    if (seen === null || seen.token !== owner.token || seen.mtime !== touched || now - seen.checked > WAKE_GAP_MS || now < seen.checked) {
      this.suspect = { token: owner.token, mtime: touched, since: now, checked: now };
      return null;
    }
    seen.checked = now;
    if (now - seen.since < CONFIRM_MS) return null;
    this.suspect = null;
    return `pid ${owner.pid} has not touched it for ${Math.round((now - touched) / 60_000)} min`;
  }

  // The guard of every removal. A guard older than OWNER_GRACE_MS was left by a process killed in between.
  private claimGuard(): boolean {
    if (makeDir(this.guard)) return true;
    const mtime = mtimeOf(this.guard);
    if (mtime === null || this.now() - mtime < OWNER_GRACE_MS) return false;
    this.o.log(`removing the stale guard ${this.guard}`);
    rmSync(this.guard, { recursive: true, force: true });
    return makeDir(this.guard);
  }

  private claim(): boolean {
    if (!makeDir(this.path)) return false;
    const owner: InstanceOwner = { pid: process.pid, token: this.token, version: this.o.version, startedAt: new Date(this.now()).toISOString() };
    try {
      writeJsonAtomic(join(this.path, OWNER_FILE), owner);
    } catch (error) {
      rmSync(this.path, { recursive: true, force: true }); // an ownerless lock would hold every other daemon back
      throw error;
    }
    this.owner = owner;
    this.lostWarned = false;
    return true;
  }

  /** Takes the lock if it is free or stale. Throws only when the locks directory cannot be written at all. */
  tryAcquire(): Acquired {
    if (this.owner !== null) return { ok: true };
    mkdirSync(this.o.locksDir, { recursive: true });
    if (this.claim()) return { ok: true };
    if (!this.claimGuard()) return { ok: false, owner: this.current() };
    try {
      const owner = this.current();
      const why = this.staleReason(owner);
      if (why === null) return { ok: false, owner };
      this.o.log(`taking over ${this.path}: ${why}`);
      rmSync(this.path, { recursive: true, force: true });
      return this.claim() ? { ok: true } : { ok: false, owner: this.current() };
    } finally {
      rmSync(this.guard, { recursive: true, force: true });
    }
  }

  /**
   * The holder's heartbeat. When another daemon took the lock over (this one was stuck for STALE_MS), it says so once
   * and tells `onLost`: two daemons must not work on the same recordings.
   */
  touch(): void {
    if (this.owner === null) return;
    const now = new Date(this.now());
    try {
      const current = this.current();
      // Only a parsed owner with another token (or a lock directory that is gone) means another daemon took over: a
      // read that failed for a moment (EMFILE, EIO) is not a reason to stop recording.
      if (current === null && existsSync(this.path)) {
        this.o.log(`could not read the owner of ${this.path}; keeping it`);
        return;
      }
      if (current?.token !== this.token) {
        if (!this.lostWarned) {
          this.lostWarned = true;
          this.o.log(`${this.path} was taken over by pid ${current?.pid ?? "unknown"}: this daemon stops, so that only one works on these recordings`);
          this.owner = null; // not ours: a release must leave it alone
          try {
            this.o.onLost?.(current ?? null);
          } catch (error) {
            this.o.log(`after losing ${this.path}: ${String(error)}`);
          }
        }
        return;
      }
      utimesSync(join(this.path, OWNER_FILE), now, now);
    } catch (error) {
      this.o.log(`could not touch ${this.path}: ${String(error)}`);
    }
  }

  /** Removes the lock if it is still this process's. Never throws. */
  release(): void {
    if (this.owner === null) return;
    this.owner = null;
    try {
      if (!this.claimGuard()) {
        this.o.log(`${this.path} is being taken over or released by another daemon: left as it is`);
        return;
      }
      try {
        if (this.current()?.token === this.token) rmSync(this.path, { recursive: true, force: true });
      } finally {
        rmSync(this.guard, { recursive: true, force: true });
      }
    } catch (error) {
      this.o.log(`could not release ${this.path}: ${String(error)}`);
    }
  }
}
