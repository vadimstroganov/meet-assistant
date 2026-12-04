// Free space on the volume that holds the calls. Recording writes about 0.7-1.3 GB an hour, so the service watches
// it: below `low` the extension warns, below `critical` audio and events are refused with 507 before anything is
// written (the tab keeps them for several minutes and resends) and no call is finished until space is freed.

import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { ServiceStatus } from "../../extension/src/shared";
import type { Log } from "./files";

export type DiskInfo = NonNullable<ServiceStatus["disk"]>;
export type DiskLevel = DiskInfo["state"];
export interface StatFs { bavail: number; bsize: number; blocks: number }
export interface Thresholds { low: number; critical: number }

export const DISK_LOW_BYTES = 5e9;
export const DISK_CRITICAL_BYTES = 1e9;
const FRESH_MS = 5_000; // ingest asks on every batch; statfs is cheap, but not that cheap

/** Thresholds in bytes; MEET_ASSISTANT_DISK_LOW_BYTES and MEET_ASSISTANT_DISK_CRITICAL_BYTES override them (tests, previews). */
export function diskThresholds(env: Record<string, string | undefined> = process.env): Thresholds {
  const bytes = (value: string | undefined, fallback: number): number => {
    const n = value === undefined || value.trim() === "" ? NaN : Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return { low: bytes(env.MEET_ASSISTANT_DISK_LOW_BYTES, DISK_LOW_BYTES), critical: bytes(env.MEET_ASSISTANT_DISK_CRITICAL_BYTES, DISK_CRITICAL_BYTES) };
}

export const levelOf = (free: number, t: Thresholds): DiskLevel => (free < t.critical ? "critical" : free < t.low ? "low" : "ok");

const gb = (bytes: number): string => (bytes / 1e9).toFixed(1);

export class Disk {
  private info: DiskInfo | null = null;
  private sampledAt = -Infinity;
  // A write failed for lack of space. Counts as critical until a sample taken after it says otherwise, even when
  // statfs claimed there was room (a quota, space the volume could not reclaim in time).
  private fullSince: number | null = null;
  private shown: string | null = null;

  constructor(private readonly o: Thresholds & { path: string; log: Log; statfs?: (path: string) => StatFs; now?: () => number }) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  // The calls directory may not exist yet on a fresh install: its nearest existing parent is on the same volume.
  private measure(): StatFs | null {
    const statfs = this.o.statfs ?? ((path: string) => statfsSync(path));
    for (let path = this.o.path; ; path = dirname(path)) {
      try {
        return statfs(path);
      } catch {
        if (dirname(path) === path) return null;
      }
    }
  }

  /** Measures now; the sweep calls this every 15 s. */
  sample(): DiskInfo | null {
    const now = this.now();
    const s = this.measure();
    this.sampledAt = now;
    if (s !== null) {
      const free = s.bavail * s.bsize;
      this.info = { free, total: s.blocks * s.bsize, state: levelOf(free, this.o) };
      if (this.fullSince !== null && now - this.fullSince >= FRESH_MS && this.info.state !== "critical") this.fullSince = null;
    }
    this.report();
    return this.view();
  }

  /** The latest figures, measured again when they are more than a few seconds old. */
  status(): DiskInfo | null {
    if (this.now() - this.sampledAt >= FRESH_MS) this.sample();
    return this.view();
  }

  critical(): boolean {
    return this.status()?.state === "critical" || this.fullSince !== null;
  }

  /** A write failed with ENOSPC. */
  markFull(): void {
    this.fullSince = this.now();
    this.sampledAt = this.fullSince; // the figures that missed it do not get to clear it
    this.report();
  }

  private view(): DiskInfo | null {
    if (this.info === null) return null;
    return this.fullSince !== null ? { ...this.info, state: "critical" } : this.info;
  }

  // One line per change of state, never per request.
  private report(): void {
    const state = this.fullSince !== null ? "full" : this.info?.state ?? null;
    if (state === this.shown || state === null) return;
    const was = this.shown;
    this.shown = state;
    const free = this.info === null ? "unknown" : `${gb(this.info.free)} GB free of ${gb(this.info.total)} GB`;
    if (state === "full") this.o.log(`disk full: a write failed for lack of space; audio and events are refused until space is freed`);
    else if (state === "critical") this.o.log(`disk critical: ${free}; audio and events are refused and calls wait to be finished`);
    else if (state === "low") this.o.log(`disk low: ${free}`);
    else this.o.log(was === null ? `disk: ${free}` : `disk ok again: ${free}`);
  }
}
