// A benchmark fixture: one recorded call frozen with everything a replay needs (stream indexes and PCM, the STT
// cache, the events variants), a reference transcript and the published baseline, pinned by sha256.
//
//   bun run bench/fixture.ts verify <fixture> [--skip-pcm]   every file matches manifest.json
//   bun run bench/fixture.ts manifest <fixture>              re-hash every file into an existing manifest.json
//
// Fixtures live in the data root next to the recordings, outside the recordings directory, so the audio sweeper never
// sees them; tests resolve them from MEET_ASSISTANT_FIXTURES_DIR rather than MEET_ASSISTANT_HOME, which the e2e tests
// redirect. Tests only ever read fixtures (into tmp clones), and skip the benchmark when there are none.

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { resolveDataRoot } from "../src/paths";

export const FIXTURES_DIR = process.env.MEET_ASSISTANT_FIXTURES_DIR
  ?? join(resolveDataRoot(process.env as Record<string, string | undefined>, process.env.HOME ?? homedir()), "fixtures");

export type PcmFormat = "full" | "zero-index@1";
/** A stream's samples: raw `.pcm`, lossless `.flac` (compress.ts), or none (pruned after publishing, index only). */
export type StreamAudio = "pcm" | "flac" | "none";

export interface FixtureManifest {
  schema: "gmc2-fixture@1";
  id: string;
  title: string;
  callStartMs: number;
  callEndMs: number;
  language: string;
  selfName: string;
  pcmFormat: PcmFormat;
  audio?: Record<string, StreamAudio>; // how call/ keeps each stream's samples; absent in fixtures made before FLAC
  reference: { file: string; offsetSec: number };
  variants: Record<string, string>; // variant -> events file, relative to the fixture
  createdFromCommit: string;
  createdAt?: string;
  source?: string;
  sha256: Record<string, string>; // every file but manifest.json, relative path -> hex
}

export function readManifest(fixture: string): FixtureManifest | null {
  const path = join(fixture, "manifest.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as FixtureManifest;
}

export function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(8 << 20);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** Every regular file under dir, relative and sorted; manifest.json itself is not part of its own hash list. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(relative(dir, path));
    }
  };
  walk(dir);
  return out.filter((f) => f !== "manifest.json").sort();
}

/** A stream index with at least one `zero: true` line means the PCM files only hold the non-silent batches. */
export function detectPcmFormat(callDir: string): PcmFormat {
  for (const file of readdirSync(callDir)) {
    if (!/^(?:self|source|mix)-\d+\.jsonl$/u.test(file)) continue;
    if (readFileSync(join(callDir, file), "utf8").includes('"zero":true')) return "zero-index@1";
  }
  return "full";
}

/** Every stream index of a call directory and where its samples are, by key. */
export function streamAudio(callDir: string): Record<string, StreamAudio> {
  const out: Record<string, StreamAudio> = {};
  for (const file of readdirSync(callDir).sort()) {
    const key = /^((?:self|source|mix)-\d+)\.jsonl$/u.exec(file)?.[1];
    if (key === undefined) continue;
    out[key] = existsSync(join(callDir, `${key}.pcm`)) ? "pcm" : existsSync(join(callDir, `${key}.flac`)) ? "flac" : "none";
  }
  return out;
}

export interface FixtureCheck { ok: boolean; checked: number; missing: string[]; extra: string[]; mismatched: string[] }

export function verifyFixture(fixture: string, opts: { skipPcm?: boolean } = {}): FixtureCheck {
  const manifest = readManifest(fixture);
  if (manifest === null) return { ok: false, checked: 0, missing: ["manifest.json"], extra: [], mismatched: [] };
  const present = new Set(listFiles(fixture));
  const missing: string[] = [];
  const mismatched: string[] = [];
  let checked = 0;
  for (const [file, hex] of Object.entries(manifest.sha256)) {
    if (!present.has(file)) {
      missing.push(file);
      continue;
    }
    // PCM is 1 GB; a changed sample shows up anyway as an STT cache miss on replay.
    if (opts.skipPcm && file.endsWith(".pcm")) continue;
    checked++;
    if (sha256File(join(fixture, file)) !== hex) mismatched.push(file);
  }
  const extra = [...present].filter((f) => !(f in manifest.sha256));
  return { ok: missing.length === 0 && extra.length === 0 && mismatched.length === 0, checked, missing, extra, mismatched };
}

/** Re-hashes every file into manifest.json (written atomically) and records the PCM layout and audio of call/. */
export function rewriteManifest(fixture: string): FixtureManifest {
  const manifest = readManifest(fixture);
  if (manifest === null) throw new Error(`${fixture}: no manifest.json to update`);
  const sha256: Record<string, string> = {};
  for (const file of listFiles(fixture)) sha256[file] = sha256File(join(fixture, file));
  const call = join(fixture, "call");
  const { sha256: _, ...rest } = manifest; // the hashes stay last in the file
  const next: FixtureManifest = { ...rest, pcmFormat: detectPcmFormat(call), audio: streamAudio(call), sha256 };
  const tmp = join(fixture, `manifest.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, join(fixture, "manifest.json"));
  return next;
}

export function fixtureBytes(fixture: string): number {
  return listFiles(fixture).reduce((n, f) => n + statSync(join(fixture, f)).size, 0);
}

if (import.meta.main) {
  const [command, fixture, ...rest] = process.argv.slice(2);
  if ((command !== "verify" && command !== "manifest") || !fixture) {
    console.error("usage: bun run bench/fixture.ts verify|manifest <fixture> [--skip-pcm]");
    process.exit(2);
  }
  if (command === "manifest") {
    const m = rewriteManifest(fixture);
    console.log(`manifest: ${Object.keys(m.sha256).length} files, pcmFormat ${m.pcmFormat}, ${(fixtureBytes(fixture) / 1e6).toFixed(1)} MB`);
  } else {
    const r = verifyFixture(fixture, { skipPcm: rest.includes("--skip-pcm") });
    console.log(`verify: ${r.checked} files hashed, missing ${r.missing.length}, extra ${r.extra.length}, mismatched ${r.mismatched.length}`);
    for (const f of r.missing) console.log(`  missing ${f}`);
    for (const f of r.extra) console.log(`  extra ${f}`);
    for (const f of r.mismatched) console.log(`  mismatched ${f}`);
    process.exit(r.ok ? 0 : 1);
  }
}
