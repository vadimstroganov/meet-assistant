import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/recorder/app";
import { DISK_CRITICAL_BYTES, DISK_LOW_BYTES, Disk, diskThresholds, levelOf, type StatFs } from "../../src/recorder/disk";
import { Ingest } from "../../src/recorder/ingest";

const root = mkdtempSync(join(tmpdir(), "gmc2-disk-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GB = 1e9;
const fs = (free: number, total = 500 * GB): StatFs => ({ bavail: free / 4096, bsize: 4096, blocks: total / 4096 });

function fakeDisk(free: number) {
  const clock = { now: 1_000_000 };
  const probe = { free, calls: 0, paths: [] as string[] };
  const logs: string[] = [];
  const disk = new Disk({
    path: "/data/calls", low: DISK_LOW_BYTES, critical: DISK_CRITICAL_BYTES, log: (l) => logs.push(l), now: () => clock.now,
    statfs: (path) => {
      probe.calls++;
      probe.paths.push(path);
      return fs(probe.free);
    },
  });
  return { disk, clock, probe, logs };
}

test("thresholds: low below 5 GB free, critical below 1 GB; the environment can move them", () => {
  expect(diskThresholds({})).toEqual({ low: 5e9, critical: 1e9 });
  expect(diskThresholds({ MEET_ASSISTANT_DISK_LOW_BYTES: "600000000000", MEET_ASSISTANT_DISK_CRITICAL_BYTES: "0" })).toEqual({ low: 6e11, critical: 0 });
  expect(diskThresholds({ MEET_ASSISTANT_DISK_LOW_BYTES: "lots", MEET_ASSISTANT_DISK_CRITICAL_BYTES: "-1" })).toEqual({ low: 5e9, critical: 1e9 });
  const t = diskThresholds({});
  expect([levelOf(18.7 * GB, t), levelOf(5 * GB, t), levelOf(4.99 * GB, t), levelOf(1 * GB, t), levelOf(0.99 * GB, t), levelOf(0, t)])
    .toEqual(["ok", "ok", "low", "low", "critical", "critical"]);
});

test("state comes from statfs, is cached for a few seconds, and only changes of state are logged", () => {
  const { disk, clock, probe, logs } = fakeDisk(18.7 * GB);
  expect(disk.sample()).toEqual({ free: 18.7 * GB, total: 500 * GB, state: "ok" });
  expect(logs).toEqual(["disk: 18.7 GB free of 500.0 GB"]);
  probe.free = 4 * GB;
  clock.now += 1_000;
  expect(disk.status()!.state).toBe("ok"); // cached
  expect(probe.calls).toBe(1);
  clock.now += 5_000;
  expect(disk.status()!.state).toBe("low");
  expect(disk.critical()).toBe(false);
  disk.sample();
  disk.sample();
  expect(logs).toEqual(["disk: 18.7 GB free of 500.0 GB", "disk low: 4.0 GB free of 500.0 GB"]);
  probe.free = 0.5 * GB;
  disk.sample();
  expect(disk.critical()).toBe(true);
  probe.free = 9 * GB;
  disk.sample();
  expect(disk.critical()).toBe(false);
  expect(logs.slice(2)).toEqual(["disk critical: 0.5 GB free of 500.0 GB; audio and events are refused and calls wait to be finished", "disk ok again: 9.0 GB free of 500.0 GB"]);
});

test("a write that failed for lack of space makes the disk critical until a later sample says otherwise", () => {
  const { disk, clock, logs } = fakeDisk(12 * GB);
  disk.sample();
  disk.markFull();
  expect(disk.critical()).toBe(true);
  expect(disk.status()!.state).toBe("critical");
  disk.sample(); // right away: the figures that missed it do not clear it
  expect(disk.critical()).toBe(true);
  clock.now += 5_000;
  disk.sample();
  expect(disk.critical()).toBe(false);
  expect(logs).toEqual([
    "disk: 12.0 GB free of 500.0 GB",
    "disk full: a write failed for lack of space; audio and events are refused until space is freed",
    "disk ok again: 12.0 GB free of 500.0 GB",
  ]);
});

test("a calls directory that does not exist yet is measured on its nearest existing parent; no volume at all is unknown", () => {
  const paths: string[] = [];
  const disk = new Disk({ path: "/data/calls", low: 5 * GB, critical: GB, log: () => {}, statfs: (path) => {
    paths.push(path);
    if (path !== "/data") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return fs(20 * GB);
  } });
  expect(disk.sample()?.state).toBe("ok");
  expect(paths).toEqual(["/data/calls", "/data"]);
  const none = new Disk({ path: "/x/y", low: 5 * GB, critical: GB, log: () => {}, statfs: () => { throw new Error("no"); } });
  expect(none.sample()).toBeNull();
  expect(none.critical()).toBe(false);
});

test("this machine's volume can be measured", () => {
  const info = new Disk({ path: join(root, "missing", "calls"), ...diskThresholds({}), log: () => {} }).sample();
  expect(info!.total).toBeGreaterThan(0);
  expect(info!.free).toBeGreaterThan(0);
});

test("HTTP: 507 disk_full for audio and events while critical, and for a write that hits a full disk", async () => {
  const callsDir = join(root, "calls");
  const { disk, probe } = fakeDisk(0.5 * GB);
  const ingest = new Ingest({ callsDir, disk, log: () => {} });
  const deps = { secret: "s3cret", callsDir, port: () => 4321, build: null, config: () => ({ apiKey: "k", selfName: "Me" }), disk, finishing: () => ({ current: null, queued: [] }), log: () => {} };
  const app = createApp({ ...deps, ingest });
  const auth = { authorization: "Bearer s3cret" };
  const meta = { type: "pcm", page: "page-1", key: "self-1", kind: "self", seq: 0, sampleRate: 16000, t0: 1, samples: 2, rms: [0.1] };
  const post = (path: string, headers: Record<string, string>, body: BodyInit) => app(new Request(`http://127.0.0.1:4321${path}`, { method: "POST", headers: { ...auth, ...headers }, body }));

  let r = await post("/v2/pcm", { "x-gmc-meta": JSON.stringify(meta) }, new Uint8Array([1, 0, 2, 0]));
  expect([r.status, await r.text()]).toEqual([507, "disk_full"]);
  r = await post("/v2/event", { "content-type": "application/json" }, JSON.stringify({ page: "page-1", t: 1, name: "roster", data: {} }));
  expect([r.status, await r.text()]).toEqual([507, "disk_full"]);
  expect(existsSync(callsDir)).toBe(false);
  // Malformed stays a 400 whatever the disk: the page must drop it, not keep it.
  r = await post("/v2/pcm", { "x-gmc-meta": "{not json" }, new Uint8Array(4));
  expect([r.status, await r.text()]).toEqual([400, "bad meta"]);
  r = await post("/v2/event", {}, "{not json");
  expect([r.status, await r.text()]).toEqual([400, "bad event"]);

  probe.free = 50 * GB;
  disk.sample();
  r = await post("/v2/pcm", { "x-gmc-meta": JSON.stringify(meta) }, new Uint8Array([1, 0, 2, 0]));
  expect([r.status, await r.text()]).toEqual([200, "ok"]);

  // statfs said there was room, the write said otherwise: 507, and the disk counts as full from then on.
  const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  const failing = createApp({ ...deps, ingest: { handlePcm: () => { throw enospc; }, handleEvent: () => { throw enospc; }, recordEvent: () => { throw enospc; } } });
  r = await failing(new Request("http://127.0.0.1:4321/v2/pcm", { method: "POST", headers: { ...auth, "x-gmc-meta": JSON.stringify({ ...meta, seq: 1 }) }, body: new Uint8Array([3, 0, 4, 0]) }));
  expect([r.status, await r.text()]).toEqual([507, "disk_full"]);
  expect(disk.critical()).toBe(true);
  r = await post("/v2/pcm", { "x-gmc-meta": JSON.stringify({ ...meta, seq: 2 }) }, new Uint8Array([5, 0, 6, 0]));
  expect(r.status).toBe(507);
});
