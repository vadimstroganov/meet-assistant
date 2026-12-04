import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STALE_LOCK_MS, type LockOwner } from "../src/install/lock";
import { acquireAiLock, HEARTBEAT_FILE, type AiLockDeps } from "../src/summarize/ai-lock";

const T0 = Date.parse("2026-09-26T10:00:00.000Z");
const HOUR = 3_600_000;

/** An in-memory filesystem shared by two processes (the CLI and the daemon), with one clock. */
function world() {
  const dirs = new Map<string, number>(); // path -> mtime
  const owners = new Map<string, LockOwner>();
  const files = new Map<string, number>(); // path -> mtime
  const clock = { now: T0 };
  const livePids = new Set<number>();
  const deps = (pid: number): AiLockDeps => ({
    mkdir(path) {
      if (dirs.has(path)) return false;
      dirs.set(path, clock.now);
      return true;
    },
    readOwner: (path) => owners.get(path) ?? null,
    writeOwner: (path, owner) => { owners.set(path, owner); },
    remove(path) {
      dirs.delete(path);
      owners.delete(path);
      for (const file of [...files.keys()]) if (file.startsWith(`${path}/`)) files.delete(file);
    },
    mtimeMs: (path) => files.get(path) ?? dirs.get(path) ?? null,
    alive: (p) => livePids.has(p),
    touch: (path) => { files.set(path, clock.now); },
    now: () => new Date(clock.now),
    pid,
    log: () => {},
  });
  return { deps, clock, livePids, files };
}

// acquireAiLock creates the locks directory itself (on disk); the lock inside it lives in the fake filesystem.
const root = mkdtempSync(join(tmpdir(), "meet-assistant-ai-lock-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const LOCKS = join(root, "locks");

test("a live holder that keeps its heartbeat is never taken over, even after the generic stale age", () => {
  const w = world();
  w.livePids.add(100).add(200);
  const cli = acquireAiLock(LOCKS, w.deps(100));
  expect(cli.ok).toBe(true);
  expect(w.files.get(`${LOCKS}/ai.lock/${HEARTBEAT_FILE}`)).toBe(T0);
  for (let hours = 1; hours <= 9; hours++) {
    w.clock.now = T0 + hours * HOUR;
    if (cli.ok) cli.handle.refresh(); // a `summarize --backlog` starting another call
  }
  expect(w.clock.now - T0).toBeGreaterThan(STALE_LOCK_MS);
  const daemon = acquireAiLock(LOCKS, w.deps(200));
  // The owner names its own kind: `ai`, not the old scheduler's `tick`.
  expect(daemon).toEqual({ ok: false, owner: expect.objectContaining({ pid: 100, kind: "ai" }) });
  if (cli.ok) cli.handle.release();
  expect(acquireAiLock(LOCKS, w.deps(200)).ok).toBe(true);
});

test("a holder that stopped beating (hung, or a reused pid) is taken over after the stale age", () => {
  const w = world();
  w.livePids.add(100).add(200);
  expect(acquireAiLock(LOCKS, w.deps(100)).ok).toBe(true);
  w.clock.now = T0 + 2 * HOUR;
  expect(acquireAiLock(LOCKS, w.deps(200)).ok).toBe(false);
  w.clock.now = T0 + STALE_LOCK_MS + 1;
  const daemon = acquireAiLock(LOCKS, w.deps(200));
  expect(daemon.ok).toBe(true);
  expect(w.files.get(`${LOCKS}/ai.lock/${HEARTBEAT_FILE}`)).toBe(T0 + STALE_LOCK_MS + 1);
});

test("a dead holder's lock is taken at once", () => {
  const w = world();
  w.livePids.add(200);
  expect(acquireAiLock(LOCKS, w.deps(100)).ok).toBe(true); // pid 100 then dies (never in livePids)
  expect(acquireAiLock(LOCKS, w.deps(200)).ok).toBe(true);
});
