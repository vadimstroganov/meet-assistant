// The page realm (extension/src/main.ts) as a whole, in its own process (main-realm.harness.ts: fake browser classes
// as globals, which must not reach the other test files): what it reads from the senders Meet attaches tracks to, and
// from the WebAudio nodes Meet feeds them into.
import { expect, test } from "bun:test";
import { join } from "node:path";

interface Seen {
  started: { key: string; kind: string; label: string; share?: boolean }[];
  sources: { label: string; capture: boolean; share?: boolean }[];
  batches: { key: string; kind: string; share: boolean | null; samples: number }[];
}

function run(shape: "clone" | "derived"): Seen {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "main-realm.harness.ts"), shape], {
    env: { PATH: process.env.PATH ?? "", HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
  const seen = JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!) as Seen;
  expect(seen.batches.every((b) => b.samples > 15_000)).toBe(true);
  // Meet's level meter on the shared audio is read as shared audio, never as someone else's voice.
  expect(seen.sources).toEqual([{ label: "Tab audio", capture: false, share: true }]);
  return seen;
}

test("a shared tab's audio on its own sender is a stream of its own marked `share`, never the user's own voice", () => {
  const seen = run("clone");
  // The microphone is the user's voice; the shared audio (a clone of what getDisplayMedia returned, on the
  // presentation's connection) is a `source` stream, which every service takes, marked on every batch. So is the
  // meter's copy of it: the service keeps one of the two.
  expect(seen.started).toEqual([
    { key: "self-1", kind: "self", label: "MacBook Pro Microphone" },
    { key: "source-2", kind: "source", label: "Tab audio", share: true },
    { key: "source-3", kind: "source", label: "Tab audio", share: true },
  ]);
  expect(seen.batches.map(({ key, kind, share }) => ({ key, kind, share }))).toEqual([
    { key: "self-1", kind: "self", share: null },
    { key: "source-2", kind: "source", share: true },
    { key: "source-3", kind: "source", share: true },
  ]);
});

test("a track Meet makes of the shared audio in WebAudio and sends is the user's, and the node it came from says what in it is shared", () => {
  const seen = run("derived");
  // Nothing tells the sent track from the microphone's: it is read as the user's, as before. The node that fed it is
  // the shared audio, which the service drops from the user's words as echo.
  expect(seen.started).toEqual([
    { key: "self-1", kind: "self", label: "MacBook Pro Microphone" },
    { key: "source-2", kind: "source", label: "Tab audio", share: true },
    { key: "self-3", kind: "self", label: "" },
  ]);
  expect(seen.batches.map(({ key, kind, share }) => ({ key, kind, share }))).toEqual([
    { key: "self-1", kind: "self", share: null },
    { key: "self-3", kind: "self", share: null },
    { key: "source-2", kind: "source", share: true },
  ]);
});
