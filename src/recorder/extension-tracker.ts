// Which extension talks to the daemon: every authorized request's build (the `x-ma-build` header newer workers send)
// and Origin (`chrome-extension://<id>`) are kept in memory as {build, origin, lastSeen}, and flushed to
// `<state>/extension.json` for the CLI (`status`, `doctor`, the installer's "Extension connected"): at once when the
// verified extension changes (the first bearer request, another build or origin), else at most once a minute (the
// recorder's sweep writes the rest). /v2/status reports the build and whether it is the daemon's own; audio from more
// than one extension origin in the last ten minutes (the extension loaded twice, in two Chrome profiles) is a warning.
//
// Only a request that carried the bearer counts as connected (and its build as current): any local process can send
// any header to the unauthenticated /v2/hello. A build heard only there is kept apart as `unverified` (the worker of
// an extension built for another secret knocks, gets a proof it cannot check, and never sends the bearer), and
// reported only while nothing verified came after it, and never once that same build has been verified (a verified
// worker says hello again every half minute). A hello never writes the file by itself: a worker says hello right
// before its bearer requests, and a first write of "unverified" would hold the verified state back for a minute.
// Nothing here may fail a request: every error is swallowed and logged once.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ServiceStatusExtras } from "../../extension/src/shared";
import { writeJsonAtomic, type Log } from "./files";
import { BUILD_HEADER } from "./wire-contract";

export const FLUSH_EVERY_MS = 60_000;
export const ORIGIN_WINDOW_MS = 10 * 60_000;

export interface ExtensionSeen { build: string | null; origin: string | null; lastSeen: number }

/**
 * /v2/status `extension`. `origin`, `origins` and `warning` are additions the shared type does not declare
 * (extension/src/shared.ts ServiceStatusExtras.extension); pages that do not know them ignore them.
 */
export type ExtensionStatus = NonNullable<ServiceStatusExtras["extension"]> & { origin?: string; origins?: number; warning?: string };

const HEADER_MAX = 200;
const clean = (value: string | null): string | null => {
  const text = value?.trim() ?? "";
  return text === "" ? null : text.slice(0, HEADER_MAX);
};

export class ExtensionTracker {
  private last: ExtensionSeen | null = null;
  private knocked: ExtensionSeen | null = null; // the last /v2/hello that named a build or an extension origin
  private readonly audio = new Map<string, number>(); // origin -> last pcm batch
  private dirty = false;
  private flushedAt = -Infinity;
  private warned = false;

  constructor(private readonly o: {
    /** `<state>/extension.json`, or null to keep it in memory only. */
    file: string | null;
    /** The running daemon's own build id (pinned at start), or null when there is none. */
    build: string | null;
    log: Log;
    now?: () => number;
  }) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private static from(request: Request): { build: string | null; origin: string | null } {
    const build = clean(request.headers.get(BUILD_HEADER));
    const rawOrigin = clean(request.headers.get("origin"));
    return { build, origin: rawOrigin !== null && rawOrigin.startsWith("chrome-extension://") ? rawOrigin : null };
  }

  /** Records an unauthenticated /v2/hello: seen, not verified (anyone can send it). Never throws. */
  hello(request: Request): void {
    try {
      const { build, origin } = ExtensionTracker.from(request);
      if (build === null && origin === null) return; // the CLI's own hello
      this.knocked = { build, origin, lastSeen: this.now() };
      this.dirty = true; // written by the next flush that has a reason to write (a bearer request, the sweep)
    } catch (error) {
      this.warnOnce(error);
    }
  }

  /** Records an authorized request; `audio` for a PCM batch. Never throws. */
  note(request: Request, audio: boolean): void {
    try {
      const { build, origin } = ExtensionTracker.from(request);
      if (build === null && origin === null) return; // not from a worker (the CLI, a test, an old worker's GET)
      const now = this.now();
      const previous = this.last;
      this.last = { build: build ?? previous?.build ?? null, origin: origin ?? previous?.origin ?? null, lastSeen: now };
      this.dirty = true;
      if (audio && origin !== null) this.audio.set(origin, now);
      // What the CLI waits for (the installer's "Extension connected", the migration's check that the build is current)
      // is written at once; a request that only moves lastSeen waits for the minute.
      const changed = previous === null || previous.build !== this.last.build || previous.origin !== this.last.origin;
      this.flush(changed);
    } catch (error) {
      this.warnOnce(error);
    }
  }

  /**
   * Writes extension.json: at most once a minute (the first time at once), and only with something new since the last
   * write. `force` writes now (on stop). The recorder calls it every minute too, so the last change is never lost.
   */
  flush(force = true): void {
    if (this.o.file === null || (this.last === null && this.knocked === null) || !this.dirty) return;
    const now = this.now();
    if (!force && now - this.flushedAt < FLUSH_EVERY_MS) return;
    try {
      mkdirSync(dirname(this.o.file), { recursive: true });
      const unverified = this.unverified();
      writeJsonAtomic(this.o.file, {
        ...(this.last ?? { build: null, origin: null }),
        current: this.last !== null && this.last.build !== null && this.last.build === this.o.build,
        origins: this.recentOrigins(now),
        ...(unverified === undefined ? {} : { unverified }),
      });
      this.flushedAt = now;
      this.dirty = false;
    } catch (error) {
      this.flushedAt = now; // try again in a minute, not on every batch
      this.warnOnce(error);
    }
  }

  private recentOrigins(now: number): string[] {
    return [...this.audio].filter(([, at]) => now - at <= ORIGIN_WINDOW_MS).map(([origin]) => origin).sort();
  }

  private warnOnce(error: unknown): void {
    if (this.warned) return;
    this.warned = true;
    this.o.log(`extension tracking: ${String(error)} (requests are not affected)`);
  }

  /** What the last authorized request said, or null when no extension was heard from since the start. */
  seen(): ExtensionSeen | null {
    return this.last;
  }

  // The last hello, while nothing verified came after it, unless it named the extension that has been verified.
  private unverified(): { build?: string; origin?: string; lastSeen: number } | undefined {
    const knocked = this.knocked;
    const last = this.last;
    if (knocked === null || (last !== null && last.lastSeen >= knocked.lastSeen)) return undefined;
    if (last !== null && knocked.build === last.build && (knocked.origin === null || last.origin === null || knocked.origin === last.origin)) return undefined;
    return { ...(knocked.build === null ? {} : { build: knocked.build }), ...(knocked.origin === null ? {} : { origin: knocked.origin }), lastSeen: knocked.lastSeen };
  }

  status(): ExtensionStatus | undefined {
    const unverified = this.unverified();
    if (this.last === null) return unverified === undefined ? undefined : { unverified };
    const origins = this.recentOrigins(this.now());
    const status: ExtensionStatus = { lastSeen: this.last.lastSeen };
    if (this.last.build !== null) status.build = this.last.build;
    status.current = this.last.build !== null && this.last.build === this.o.build;
    if (this.last.origin !== null) status.origin = this.last.origin;
    if (origins.length > 0) status.origins = origins.length;
    if (origins.length > 1) status.warning = `${origins.length} extensions sent audio in the last 10 minutes: remove the extra copy in chrome://extensions`;
    if (unverified !== undefined) status.unverified = unverified;
    return status;
  }
}
