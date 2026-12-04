// The data root's instance lock: one daemon at a time, a stale lock taken over, a live one never.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_MS, HEARTBEAT_MS, InstanceLock, OWNER_GRACE_MS, STALE_MS, WAKE_GAP_MS, liveInstance, pidAlive, type InstanceLockOptions, type InstanceOwner } from "../../src/recorder/instance";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-instance-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function lockIn(name: string, over: Partial<InstanceLockOptions> = {}) {
  const logs: string[] = [];
  const locksDir = join(root, name, "locks");
  const lock = new InstanceLock({ locksDir, log: (l) => logs.push(l), version: "9.9.9", bootTime: () => Date.parse("2026-01-01T00:00:00Z"), ...over });
  return { lock, logs, locksDir, owner: () => JSON.parse(readFileSync(join(locksDir, "daemon.lock", "owner.json"), "utf8")) };
}

test("the first daemon takes the lock; a second one with the holder alive does not, until it is released", () => {
  const a = lockIn("pair");
  const b = new InstanceLock({ locksDir: a.locksDir, log: () => {}, version: "9.9.9" });
  expect(a.lock.tryAcquire()).toEqual({ ok: true });
  expect(a.lock.held()).toBe(true);
  expect(a.owner()).toEqual({ pid: process.pid, token: a.lock.token, version: "9.9.9", startedAt: expect.any(String) });
  // Same pid (two daemons in one test process), another token: held by someone else.
  expect(b.tryAcquire()).toEqual({ ok: false, owner: a.owner() });
  expect(a.lock.tryAcquire()).toEqual({ ok: true }); // already held: nothing changes
  a.lock.release();
  expect(existsSync(join(a.locksDir, "daemon.lock"))).toBe(false);
  expect(b.tryAcquire()).toEqual({ ok: true });
  // A release by a daemon that no longer holds it leaves the new holder's lock alone.
  a.lock.release();
  expect(existsSync(join(a.locksDir, "daemon.lock"))).toBe(true);
  b.release();
  expect(existsSync(join(a.locksDir, "daemon.lock.guard"))).toBe(false);
});

test("a stale lock is taken over: a dead pid, a holder from before this boot, one not touched for STALE_MS, no owner", () => {
  const holder = { pid: 4_000_000, token: "old", version: "0.1.0", startedAt: "2026-09-20T10:00:00.000Z" };
  const write = (locksDir: string, owner: unknown) => {
    mkdirSync(join(locksDir, "daemon.lock"), { recursive: true });
    if (owner !== null) writeFileSync(join(locksDir, "daemon.lock", "owner.json"), JSON.stringify(owner));
  };

  const dead = lockIn("dead", { alive: () => false });
  write(dead.locksDir, holder);
  expect(dead.lock.tryAcquire()).toEqual({ ok: true });
  expect(dead.logs).toEqual([`taking over ${join(dead.locksDir, "daemon.lock")}: pid 4000000 is gone`]);
  expect(dead.owner().token).toBe(dead.lock.token);

  const rebooted = lockIn("rebooted", { alive: () => true, bootTime: () => Date.parse("2026-09-21T08:00:00Z") });
  write(rebooted.locksDir, holder);
  expect(rebooted.lock.tryAcquire()).toEqual({ ok: true });
  expect(rebooted.logs[0]).toEndWith("pid 4000000 ran before this boot");

  let clock = Date.now();
  const hung = lockIn("hung", { alive: () => true, now: () => clock });
  write(hung.locksDir, holder);
  const ownerFile = join(hung.locksDir, "daemon.lock", "owner.json");
  const old = new Date(clock - STALE_MS - 60_000);
  utimesSync(ownerFile, new Date(), new Date(clock - STALE_MS + 60_000)); // touched 9 min ago: still alive
  expect(hung.lock.tryAcquire()).toEqual({ ok: false, owner: holder });
  utimesSync(ownerFile, old, old);
  // The pid is alive: its heartbeat must stay where it is over CONFIRM_MS of the standby's own checks.
  for (let waited = 0; waited < CONFIRM_MS; waited += 5_000, clock += 5_000) expect(hung.lock.tryAcquire()).toEqual({ ok: false, owner: holder });
  expect(hung.lock.tryAcquire()).toEqual({ ok: true });
  expect(hung.logs[0]).toEndWith("pid 4000000 has not touched it for 12 min");

  // No owner.json: a holder still writing it is waited for; one that died there is taken over after the grace.
  let now = Date.now();
  const empty = lockIn("empty", { now: () => now });
  write(empty.locksDir, null);
  expect(empty.lock.tryAcquire()).toEqual({ ok: false, owner: null });
  now += OWNER_GRACE_MS + 1_000;
  expect(empty.lock.tryAcquire()).toEqual({ ok: true });
  expect(empty.logs[0]).toEndWith("it names no owner");
});

test("the holder's heartbeat keeps its lock fresh; a holder whose lock was taken over is told once and releases nothing", () => {
  let now = Date.now();
  const lost: (InstanceOwner | null)[] = [];
  const a = lockIn("heartbeat", { now: () => now, onLost: (by) => lost.push(by) });
  expect(a.lock.tryAcquire()).toEqual({ ok: true });
  const ownerFile = join(a.locksDir, "daemon.lock", "owner.json");
  utimesSync(ownerFile, new Date(now - 60_000), new Date(now - 60_000));
  a.lock.touch();
  expect(statSync(ownerFile).mtimeMs).toBeGreaterThan(now - 5_000);
  // Stuck for longer than STALE_MS (and seen stuck over CONFIRM_MS): another daemon takes it over.
  now += STALE_MS + 1_000;
  const b = new InstanceLock({ locksDir: a.locksDir, log: () => {}, version: "9.9.9", now: () => now, alive: () => true, bootTime: () => 0 });
  for (let waited = 0; waited < CONFIRM_MS; waited += 5_000, now += 5_000) expect(b.tryAcquire()).toMatchObject({ ok: false });
  expect(b.tryAcquire()).toEqual({ ok: true });
  // The old holder's next heartbeat finds another token: it says so once and is told to stop (the daemon exits).
  a.lock.touch();
  a.lock.touch();
  expect(a.logs.filter((l) => l.includes("was taken over"))).toHaveLength(1);
  expect(lost).toEqual([expect.objectContaining({ token: b.token, pid: process.pid })]);
  expect(a.lock.held()).toBe(false);
  a.lock.release(); // not its lock any more
  expect(JSON.parse(readFileSync(ownerFile, "utf8")).token).toBe(b.token);
});

test("after a sleep a standby never takes a live holder's lock on its first look: the heartbeat after the wake keeps it", () => {
  // The holder's pid is alive and its owner.json is 20 min old (the laptop slept); the standby's 5 s poll fires first.
  let now = Date.parse("2026-09-26T10:00:00Z");
  const holder = { pid: 4_000_000, token: "holder", version: "0.9.0", startedAt: "2026-09-26T08:00:00.000Z" };
  const s = lockIn("sleep", { alive: () => true, now: () => now });
  mkdirSync(join(s.locksDir, "daemon.lock"), { recursive: true });
  const ownerFile = join(s.locksDir, "daemon.lock", "owner.json");
  writeFileSync(ownerFile, JSON.stringify(holder));
  const touch = (at: number) => utimesSync(ownerFile, new Date(at), new Date(at));
  touch(now - 20 * 60_000);
  expect(s.lock.tryAcquire()).toEqual({ ok: false, owner: holder });
  // The holder's heartbeat comes within HEARTBEAT_MS of its own wake: the lock stays with it.
  now += 5_000;
  expect(s.lock.tryAcquire()).toMatchObject({ ok: false });
  touch(now);
  for (let i = 0; i < 20; i++, now += 5_000) expect(s.lock.tryAcquire()).toMatchObject({ ok: false });
  expect(s.logs.filter((l) => l.startsWith("taking over"))).toEqual([]);

  // Seen stuck, then the standby itself sleeps: a gap between its checks starts the observation over.
  touch(now - STALE_MS - 60_000);
  expect(s.lock.tryAcquire()).toMatchObject({ ok: false });
  now += CONFIRM_MS + WAKE_GAP_MS + 1; // asleep
  expect(s.lock.tryAcquire()).toMatchObject({ ok: false });
  for (let waited = 5_000; waited < CONFIRM_MS; waited += 5_000) {
    now += 5_000;
    expect(s.lock.tryAcquire()).toMatchObject({ ok: false });
  }
  now += 5_000;
  expect(s.lock.tryAcquire()).toEqual({ ok: true }); // CONFIRM_MS of the standby's own awake checks, nothing moved
  expect(CONFIRM_MS).toBe(2 * HEARTBEAT_MS);
});

test("liveInstance: a held, fresh lock names its owner; a free or dead one is null (import-db asks it)", () => {
  const a = lockIn("live");
  expect(liveInstance(a.locksDir)).toBeNull(); // nothing there
  expect(a.lock.tryAcquire()).toEqual({ ok: true });
  expect(liveInstance(a.locksDir)).toEqual({ owner: a.owner() });
  expect(liveInstance(a.locksDir, { alive: () => false })).toBeNull();
  a.lock.release();
  expect(liveInstance(a.locksDir)).toBeNull();
  // A lock whose owner.json is not written yet counts as held until its grace is over.
  mkdirSync(join(a.locksDir, "daemon.lock"));
  expect(liveInstance(a.locksDir)).toEqual({ owner: null });
  expect(liveInstance(a.locksDir, { now: () => Date.now() + OWNER_GRACE_MS + 1_000 })).toBeNull();
});

test("a guard left by a killed process is removed after its grace; a fresh one makes the take-over wait", () => {
  let now = Date.now();
  const a = lockIn("guard", { now: () => now, alive: () => false });
  mkdirSync(join(a.locksDir, "daemon.lock"), { recursive: true });
  writeFileSync(join(a.locksDir, "daemon.lock", "owner.json"), JSON.stringify({ pid: 4_000_000, token: "x", version: "1", startedAt: new Date().toISOString() }));
  mkdirSync(join(a.locksDir, "daemon.lock.guard"));
  expect(a.lock.tryAcquire()).toMatchObject({ ok: false });
  now += OWNER_GRACE_MS + 1_000;
  expect(a.lock.tryAcquire()).toEqual({ ok: true });
  expect(existsSync(join(a.locksDir, "daemon.lock.guard"))).toBe(false);
});

test("pidAlive: this process is, a pid that cannot exist is not", () => {
  expect(pidAlive(process.pid)).toBe(true);
  expect(pidAlive(4_000_000)).toBe(false);
});
