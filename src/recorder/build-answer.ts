// What GET /v2/build answers (docs/design-v2.md §3 step 6). The running daemon's own build id, pinned at its start,
// so an extension reloads only into files written for a daemon that is already up, never onto files written for the
// next one. The worker reloads itself whenever the answer differs from the build baked into it, so the answer must
// never name a build the extension directory does not hold: the reload would load the same files again, and again.
// Two moments where the pinned id alone would do that:
//
//   - Before the directory holds this daemon's build. The recorder listens before reconcile (the updater, started
//     after it) fills the directory, and reconcile waits for a configuration that loads; a failed reconcile never fills
//     it. Until the directory's build.json names the pinned build, the answer is the build the directory holds (none:
//     `{}`, which no worker reloads on). From the first request that finds the pinned build there, it is pinned for good.
//   - A legacy worker (Meet Catcher, from before `x-ma-build`: it sends no such header, and reloads at once, without a
//     guard, whenever the answer differs) while the directory holds another build than this daemon's: old files
//     restored while the daemon runs, a rollback done in the wrong order. Answered the pinned id, it reloads into those
//     same old files forever until Chrome terminates the extension. It is answered the directory's build instead (and
//     that is logged), so it stays where it is. A legacy worker whose directory holds this daemon's build (the owner's
//     migration: new files, the old worker still running) gets the pinned id and reloads into the new build, once.

import { join } from "node:path";
import { readJson, type Log } from "./files";

/** The `build` of an extension directory's build.json, or null (none, unreadable, not ours). */
export function readBuildJson(extensionDir: string): string | null {
  const file = readJson<{ build?: unknown }>(join(extensionDir, "build.json"));
  return typeof file === "object" && file !== null && typeof file.build === "string" && file.build !== "" ? file.build : null;
}

export interface BuildAnswer {
  /** The build id to answer a worker with; `legacy`: the request carried no x-ma-build. */
  answer(legacy: boolean): string | null;
  /** Whether the directory has been seen holding the pinned build (from then on new workers get the pinned id). */
  confirmed(): boolean;
}

export function createBuildAnswer(o: {
  /** The daemon's own build id, pinned at start; null without a secret (then nothing is answered). */
  pinned: string | null;
  /** The extension directory the extension is loaded from; null: the pinned id is answered as it is. */
  extensionDir: string | null;
  log: Log;
  read?: (extensionDir: string) => string | null;
}): BuildAnswer {
  const read = o.read ?? readBuildJson;
  let confirmed = o.pinned === null || o.extensionDir === null;
  let said: string | null = null;
  const sayOnce = (key: string, line: string): void => {
    if (said === key) return;
    said = key;
    o.log(line);
  };
  return {
    confirmed: () => confirmed,
    answer(legacy) {
      if (o.pinned === null || o.extensionDir === null) return o.pinned;
      let held: string | null;
      try {
        held = read(o.extensionDir);
      } catch {
        held = null;
      }
      if (!confirmed) {
        if (held === o.pinned) {
          confirmed = true;
          said = null;
        } else {
          sayOnce(`unfilled:${held}`, `/v2/build: ${o.extensionDir} holds ${held ?? "no build"}, not this daemon's ${o.pinned} yet; the extension is told that build until the directory is filled`);
          return held;
        }
      }
      if (legacy && held !== o.pinned) {
        sayOnce(`legacy:${held}`, `/v2/build: a worker without x-ma-build (an old Meet Catcher) is told ${held ?? "no build"}, the build in ${o.extensionDir}, not ${o.pinned}: it would otherwise reload into those files forever`);
        return held;
      }
      return o.pinned;
    },
  };
}
