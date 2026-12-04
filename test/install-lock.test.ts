import { expect, test } from "bun:test";
import {
  acquireLock,
  formatOwner,
  OWNER_GRACE_MS,
  parseOwner,
  STALE_LOCK_MS,
} from "../src/install/lock";
import type { AcquireResult, LockDeps, LockOwner } from "../src/install/lock";

const NOW = "2026-08-03T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function owner(over: Partial<LockOwner> = {}): LockOwner {
  const started = over.started_at ?? "2026-08-03T11:59:00.000Z";
  return {
    pid: 42,
    kind: "tick",
    started_at: started,
    started_epoch: Math.floor(Date.parse(started) / 1000),
    ...over,
  };
}

function box(opts: {
  existing?: LockOwner | null;
  exists?: boolean;
  alive?: boolean;
  mtime?: number;
  guardExists?: boolean;
  guardMtime?: number;
  ownerWriteFails?: boolean;
  onRemoveStale?: () => void;
  onRead?: () => void;
} = {}) {
  const dirs = new Set<string>();
  const owners = new Map<string, LockOwner>();
  if (opts.exists || opts.existing !== undefined) dirs.add("/l");
  if (opts.guardExists) dirs.add("/l.guard");
  if (opts.existing) owners.set("/l", opts.existing);
  const calls: string[] = [];
  const lines: string[] = [];
  const deps: LockDeps = {
    mkdir: (path) => {
      calls.push(`mkdir ${path}`);
      if (dirs.has(path)) return false;
      dirs.add(path);
      return true;
    },
    readOwner: (path) => {
      calls.push(`read ${path}`);
      const result = owners.get(path) ?? null;
      opts.onRead?.();
      return result;
    },
    writeOwner: (path, next) => {
      calls.push(`write ${path}`);
      if (opts.ownerWriteFails && path === "/l") throw new Error("disk full");
      owners.set(path, next);
    },
    remove: (path) => {
      calls.push(`remove ${path}`);
      if (path === "/l" && owners.has(path)) opts.onRemoveStale?.();
      dirs.delete(path);
      owners.delete(path);
    },
    mtimeMs: (path) => {
      calls.push(`mtime ${path}`);
      return path.endsWith(".guard") ? opts.guardMtime ?? NOW_MS : opts.mtime ?? NOW_MS;
    },
    alive: () => opts.alive ?? true,
    now: () => new Date(NOW),
    pid: 777,
    log: (line) => lines.push(line),
  };
  return { dirs, owners, calls, lines, deps };
}

test("a free lock is claimed while the transition guard is held", () => {
  const b = box();
  const result = acquireLock("/l", "update", b.deps);
  expect(result.ok).toBe(true);
  expect(b.owners.get("/l")).toEqual({
    pid: 777,
    kind: "update",
    started_at: NOW,
    started_epoch: Math.floor(NOW_MS / 1000),
  });
  expect(b.calls.slice(0, 4)).toEqual([
    "mkdir /l.guard", "mkdir /l", "write /l", "remove /l.guard",
  ]);
});

test("a live owner remains busy and is never moved or removed", () => {
  const held = owner();
  const b = box({ existing: held, alive: true });
  expect(acquireLock("/l", "update", b.deps)).toEqual({ ok: false, owner: held });
  expect(b.calls).not.toContain("remove /l");
});

test("stale takeover is serialized so a racing contender cannot replace a live claim", () => {
  const contenders: AcquireResult[] = [];
  const b = box({
    existing: owner(),
    alive: false,
    onRemoveStale: () => {
      contenders.push(acquireLock("/l", "tick", b.deps));
    },
  });
  const winner = acquireLock("/l", "update", b.deps);
  expect(winner.ok).toBe(true);
  expect(contenders).toHaveLength(1);
  expect(contenders[0]?.ok).toBe(false);
  expect(b.owners.get("/l")?.pid).toBe(777);
  expect(b.calls.indexOf("remove /l.guard")).toBeGreaterThan(b.calls.lastIndexOf("write /l"));
});

test("owner write failure removes the new claim before any work can start", () => {
  const b = box({ ownerWriteFails: true });
  expect(() => acquireLock("/l", "tick", b.deps)).toThrow("disk full");
  expect(b.dirs.has("/l")).toBe(false);
  expect(b.dirs.has("/l.guard")).toBe(false);
  expect(b.calls).toContain("remove /l");
});

test("transition guard blocks before 30 seconds and is reclaimed at the boundary", () => {
  for (const age of [0, OWNER_GRACE_MS - 1]) {
    const fresh = box({ guardExists: true, guardMtime: NOW_MS - age });
    expect(acquireLock("/l", "tick", fresh.deps)).toEqual({ ok: false, owner: null });
    expect(fresh.calls.filter((call) => call === "mkdir /l.guard")).toHaveLength(1);
    expect(fresh.calls).not.toContain("remove /l.guard");
  }

  for (const age of [OWNER_GRACE_MS, OWNER_GRACE_MS + 1]) {
    const stale = box({ guardExists: true, guardMtime: NOW_MS - age });
    expect(acquireLock("/l", "tick", stale.deps).ok).toBe(true);
    expect(stale.calls.filter((call) => call === "mkdir /l.guard")).toHaveLength(2);
    expect(stale.calls).toContain("mtime /l.guard");
  }
});

test("a missing owner is protected during its publication grace and stale afterwards", () => {
  const fresh = box({ exists: true, mtime: NOW_MS - OWNER_GRACE_MS + 1 });
  expect(acquireLock("/l", "tick", fresh.deps)).toEqual({ ok: false, owner: null });
  const stale = box({ exists: true, mtime: NOW_MS - OWNER_GRACE_MS });
  expect(acquireLock("/l", "tick", stale.deps).ok).toBe(true);
});

test("a live pid does not save a lock at the stale age boundary", () => {
  const started = new Date(NOW_MS - STALE_LOCK_MS).toISOString();
  const b = box({
    existing: owner({ started_at: started, started_epoch: Math.floor(Date.parse(started) / 1000) }),
    alive: true,
  });
  expect(acquireLock("/l", "tick", b.deps).ok).toBe(true);
});

test("release is idempotent and refuses to remove a different owner", () => {
  const own = box();
  const result = acquireLock("/l", "tick", own.deps);
  if (!result.ok) throw new Error("expected lock");
  result.handle.release();
  result.handle.release();
  expect(own.dirs.has("/l")).toBe(false);
  expect(own.calls.filter((call) => call === "remove /l")).toHaveLength(1);

  const replaced = box();
  const replacedResult = acquireLock("/l", "tick", replaced.deps);
  if (!replacedResult.ok) throw new Error("expected lock");
  replaced.owners.set("/l", owner({ pid: 99 }));
  replacedResult.handle.release();
  expect(replaced.dirs.has("/l")).toBe(true);
  expect(replaced.lines.join("\n")).toContain("not releasing");
});

test("release holds the transition guard so a stale contender cannot replace the live claim", () => {
  const contenders: AcquireResult[] = [];
  let racing = false;
  const b = box({
    alive: false,
    onRead: () => {
      if (racing) return;
      racing = true;
      b.deps.pid = 888;
      contenders.push(acquireLock("/l", "update", b.deps));
      b.deps.pid = 777;
    },
  });
  const result = acquireLock("/l", "tick", b.deps);
  if (!result.ok) throw new Error("expected lock");
  result.handle.release();
  expect(contenders[0]?.ok).toBe(false);
  expect(b.dirs.has("/l")).toBe(false);
});

test("owner files round-trip for every TS lock kind", () => {
  for (const kind of ["tick", "update", "uninstall", "manifest", "install", "ai"] as const) {
    const value = owner({ kind });
    expect(parseOwner(formatOwner(value))).toEqual(value);
  }
  expect(parseOwner("garbage")).toBeNull();
});
