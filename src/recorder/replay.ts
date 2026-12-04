// Runs the post-call pipeline again on a finished call or a benchmark fixture, fully offline: every STT request must
// come from the call's stt-cache. Nothing is published and the source directory is never written.
//
//   bun run src/recorder/replay.ts <call-or-fixture-dir> [--events repaired|original|<file>] [--out <dir>]
//
// A cache miss means the code under test sends different audio than the cached run did (VAD, request packing,
// channel choice, call bounds, the language or the key formula changed): the missing keys are printed and the exit
// code is 1. Otherwise transcript.json/.md, debug.json and replay.json land in --out (a new temp dir by default).
//
// The pipeline runs on a scratch view of the call: APFS clones of the stream indexes and their audio (the PCM, or the
// FLAC a finished call is compressed to), a copy of the chosen events file and a private copy of the cache. That
// picks an events variant with any pipeline version (older ones have no `events` option), keeps a pipeline that
// writes next to its input away from the source, and lets hits be counted from the copies' atimes where the
// pipeline does not log its own count. Clones, not symlinks: a call replayed while the service still works on it
// (compressing it deletes each .pcm) keeps the files the view started with.

import {
  constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { loadConfig } from "../config";
import * as pipeline from "./pipeline";
import { STREAM_INDEX, processCall, toMarkdown, type PipelineOptions, type Transcript } from "./pipeline";

export interface ReplaySource {
  dir: string; // what was asked for: a call directory or a fixture
  callDir: string; // where the streams and the cache are
  fixture: string | null; // fixture id
  id: string;
  variant: string;
  eventsFile: string;
  language: string;
  selfName: string;
  part: number;
  meetingPart?: number; // part.json's, when the part is another meeting's (its title counts from there)
}

export interface ReplayMiss { key: string; seconds: number }

export interface ReplayInfo {
  commit: string | null;
  dirty: boolean | null;
  fixture: string | null;
  variant: string;
  requests: number | null;
  hits: number | null;
  ms: number;
  source: string;
  eventsFile: string;
  status: string | null;
  turns: number;
  misses: ReplayMiss[];
}

export interface ReplayResult {
  ok: boolean; // every request came from the cache
  source: ReplaySource;
  transcript: Transcript | null;
  debug: Record<string, unknown> | null;
  info: ReplayInfo;
  out: string | null;
  error: string | null;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** The service's own defaults, from the unified config, so a plain call replays with the name and language it had. */
export type ServiceDefaults = () => { selfName?: string; language?: string };

const serviceDefaults: ServiceDefaults = () => {
  const cfg = loadConfig();
  return { selfName: cfg.selfName ?? undefined, language: cfg.language };
};

export function resolveSource(
  dir: string,
  events = "repaired",
  over: { language?: string; selfName?: string; defaults?: ServiceDefaults } = {},
): ReplaySource {
  const root = resolve(dir);
  const manifest = readJson<{ id: string; language: string; selfName: string; variants: Record<string, string> }>(join(root, "manifest.json"));
  const callDir = manifest ? join(root, "call") : root;
  if (!existsSync(callDir)) throw new Error(`${callDir}: no such directory`);
  const variants: Record<string, string> = manifest
    ? Object.fromEntries(Object.entries(manifest.variants).map(([k, v]) => [k, join(root, v)]))
    : { repaired: join(root, "events.jsonl"), ...(existsSync(join(root, "events.before-repair.bak")) ? { original: join(root, "events.before-repair.bak") } : {}) };
  const eventsFile = variants[events] ?? resolve(events);
  if (!existsSync(eventsFile)) throw new Error(`events "${events}": ${eventsFile} does not exist (variants: ${Object.keys(variants).join(", ")})`);
  // A fixture carries its own; the config is read only when an explicit value is missing too.
  const config = manifest || (over.language !== undefined && over.selfName !== undefined) ? {} : (over.defaults ?? serviceDefaults)();
  return {
    dir: root,
    callDir,
    fixture: manifest?.id ?? null,
    id: manifest?.id ?? basename(root),
    variant: variants[events] !== undefined ? events : eventsFile,
    eventsFile,
    language: over.language ?? manifest?.language ?? config.language ?? "ru",
    selfName: over.selfName ?? manifest?.selfName ?? config.selfName ?? "",
    part: readJson<{ part?: number }>(join(callDir, "part.json"))?.part ?? 1,
    meetingPart: readJson<{ meetingPart?: number }>(join(callDir, "part.json"))?.meetingPart,
  };
}

// The pipeline's cache key; its own export when it has one, so a replay reports exactly the key it looked for.
const localCacheKey = (language: string, audio: Int16Array): string =>
  createHash("sha256").update(language).update(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength)).digest("hex").slice(0, 32);
const cacheKey = (pipeline as unknown as { sttCacheKey?: (language: string, audio: Int16Array) => string }).sttCacheKey ?? localCacheKey;

function gitInfo(): { commit: string | null; dirty: boolean | null } {
  if (process.env.MEET_ASSISTANT_BENCH_COMMIT) return { commit: process.env.MEET_ASSISTANT_BENCH_COMMIT, dirty: false }; // a pristine export has no .git
  const v2 = resolve(import.meta.dir, "..", "..");
  const git = (...args: string[]) => {
    try {
      const r = Bun.spawnSync(["git", "-C", v2, ...args], { stdout: "pipe", stderr: "ignore" });
      return r.exitCode === 0 ? r.stdout.toString().trim() : null;
    } catch {
      return null;
    }
  };
  const commit = git("rev-parse", "--short", "HEAD");
  const status = commit === null ? null : git("status", "--porcelain", "--", ".");
  return { commit, dirty: status === null ? null : status !== "" };
}

interface View { dir: string; cache: string; atime: boolean }

// A stream file into the view: an APFS clone (instant, no space until one side changes, never writes the source), or
// a hard link where the volume cannot clone. Either keeps reading after the source's name is deleted. A symlink only
// for a source on another volume, which is no call the service is working on.
function viewOf(from: string, to: string): void {
  try {
    copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE);
  } catch {
    try {
      linkSync(from, to);
    } catch {
      symlinkSync(from, to);
    }
  }
}

function makeView(source: ReplaySource): View {
  const dir = mkdtempSync(join(tmpdir(), "gmc2-replay-view-"));
  for (const file of readdirSync(source.callDir)) {
    if (!STREAM_INDEX.test(file)) continue;
    // The index first: audio taken after it holds at least every byte the index refers to.
    viewOf(join(source.callDir, file), join(dir, file));
    for (const audio of [".pcm", ".flac"].map((ext) => file.replace(/\.jsonl$/u, ext))) {
      if (existsSync(join(source.callDir, audio))) viewOf(join(source.callDir, audio), join(dir, audio));
    }
  }
  copyFileSync(source.eventsFile, join(dir, "events.jsonl"));
  // Which streams' audio was deleted as unused: the pipeline does not choose them again.
  if (existsSync(join(source.callDir, "audio-pruned.json"))) copyFileSync(join(source.callDir, "audio-pruned.json"), join(dir, "audio-pruned.json"));
  // Reading a file moves its atime past the epoch; existsSync does not. Probed first: a volume mounted noatime
  // cannot count hits, and the replay then reports them as unknown instead of zero.
  const probe = join(dir, ".atime-probe");
  writeFileSync(probe, "x");
  utimesSync(probe, 0, statSync(probe).mtime);
  readFileSync(probe);
  const atime = statSync(probe).atimeMs > 0;
  unlinkSync(probe);
  const cache = join(dir, "stt-cache");
  mkdirSync(cache);
  const sourceCache = join(source.callDir, "stt-cache");
  if (existsSync(sourceCache)) {
    for (const file of readdirSync(sourceCache)) {
      if (!file.endsWith(".json")) continue;
      copyFileSync(join(sourceCache, file), join(cache, file));
      utimesSync(join(cache, file), 0, statSync(join(sourceCache, file)).mtime);
    }
  }
  return { dir, cache, atime };
}

// Unlinks the view's files one by one (never following a symlink) and removes the private copies.
function dropView(view: View): void {
  for (const file of readdirSync(view.dir)) {
    const path = join(view.dir, file);
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) unlinkSync(path);
  }
  rmSync(view.cache, { recursive: true, force: true });
  rmdirSync(view.dir);
}

function inside(path: string, dir: string): boolean {
  const p = resolve(path), d = resolve(dir);
  return p === d || p.startsWith(d + sep);
}

export function defaultOut(source: ReplaySource): string {
  const variant = source.variant.includes(sep) ? basename(source.variant).replace(/\W+/gu, "_") : source.variant;
  return join(tmpdir(), `gmc2-replay-${source.id}-${variant}-${Date.now()}`);
}

/**
 * Replays one call. `out: null` writes nothing (tests); a miss never writes either. Throws only on errors that are
 * not cache misses (a pipeline bug, a missing file), with the network kept off for the whole run.
 */
export async function replay(dir: string, opts: { events?: string; out?: string | null; language?: string; selfName?: string; defaults?: ServiceDefaults } = {}): Promise<ReplayResult> {
  const source = resolveSource(dir, opts.events ?? "repaired", opts);
  const out = opts.out === undefined ? defaultOut(source) : opts.out;
  if (out !== null && (inside(out, source.dir) || inside(out, source.callDir))) throw new Error(`--out ${out} is inside the source; a replay never writes there`);
  const misses: ReplayMiss[] = [];
  const log: string[] = [];
  const transcribe = async (pcm: Int16Array, language?: string): Promise<never> => {
    // A pipeline that retries failed requests asks again for the same audio: one miss per key. The language is the
    // one the pipeline looked up (a call chosen to be English); an older pipeline does not pass it.
    const key = cacheKey(language ?? source.language, pcm);
    if (!misses.some((m) => m.key === key)) misses.push({ key, seconds: +(pcm.length / 16_000).toFixed(1) });
    throw new Error("stt cache miss: a replay never calls the provider");
  };
  const options: PipelineOptions = { apiKey: "", selfName: source.selfName, language: source.language, part: source.part, meetingPart: source.meetingPart, allowGaps: false, transcribe, log: (m) => log.push(m) };
  const view = makeView(source);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("network is off during a replay");
  }) as unknown as typeof fetch;
  const started = performance.now();
  let result: Awaited<ReturnType<typeof processCall>> | null = null;
  let error: string | null = null;
  let hits: number | null = null;
  let ms = 0;
  try {
    try {
      result = await processCall(view.dir, options);
    } catch (e) {
      if (misses.length === 0) throw e;
      error = String(e);
    }
    ms = Math.round(performance.now() - started);
    if (view.atime) hits = readdirSync(view.cache).filter((f) => statSync(join(view.cache, f)).atimeMs > 0).length;
  } finally {
    globalThis.fetch = realFetch;
    dropView(view);
  }
  const debug = result?.debug ?? null;
  // The pipeline's own count when it logs one ("stt: 15 request(s), 15 cached, ..."); otherwise every request was
  // a hit or a miss.
  const counted = log.map((l) => /^stt: (\d+) request\(s\), (\d+) cached/u.exec(l)).find((m) => m !== null);
  const requests = counted ? Number(counted[1]) : hits === null ? null : hits + misses.length;
  if (counted) hits = Number(counted[2]);
  const info: ReplayInfo = {
    ...gitInfo(), fixture: source.fixture, variant: source.variant, requests, hits, ms,
    source: source.dir, eventsFile: source.eventsFile, status: result?.status ?? null, turns: result?.transcript?.turns.length ?? 0, misses,
  };
  const ok = misses.length === 0 && result !== null;
  if (ok && out !== null) {
    mkdirSync(out, { recursive: true });
    // Same bytes as the service writes (finish.ts record), so outputs diff cleanly against a published call.
    if (result!.transcript !== null) {
      writeFileSync(join(out, "transcript.json"), `${JSON.stringify(result!.transcript, null, 2)}\n`);
      writeFileSync(join(out, "transcript.md"), toMarkdown(result!.transcript));
    }
    writeFileSync(join(out, "debug.json"), `${JSON.stringify(debug, null, 2)}\n`);
    writeFileSync(join(out, "replay.json"), `${JSON.stringify(info, null, 2)}\n`);
  }
  return { ok, source, transcript: result?.transcript ?? null, debug, info, out: ok ? out : null, error };
}

function parseArgs(argv: string[]): { dir: string | null; events?: string; out?: string } {
  const args: { dir: string | null; events?: string; out?: string } = { dir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--events") args.events = argv[++i];
    else if (a.startsWith("--events=")) args.events = a.slice(9);
    else if (a === "--out") args.out = argv[++i];
    else if (a.startsWith("--out=")) args.out = a.slice(6);
    else if (args.dir === null && !a.startsWith("--")) args.dir = a;
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  if (args.dir === null) {
    console.error("usage: bun run src/recorder/replay.ts <call-or-fixture-dir> [--events repaired|original|<file>] [--out <dir>]");
    process.exit(2);
  }
  const r = await replay(args.dir, { events: args.events, out: args.out === undefined ? undefined : resolve(args.out) });
  const i = r.info;
  const label = `${r.source.id} (${basename(dirname(r.source.eventsFile))}/${basename(r.source.eventsFile)})`;
  if (!r.ok) {
    console.error(`replay ${label}: ${i.misses.length} STT request(s) not in the cache, requests ${i.requests ?? "?"}, hits ${i.hits ?? "?"}`);
    for (const m of i.misses) console.error(`  miss ${m.key} ${m.seconds}s`);
    if (r.error) console.error(`  ${r.error}`);
    process.exit(1);
  }
  console.log(`replay ${label}: ${i.status}, ${i.turns} turns, requests ${i.requests ?? "?"} (hits ${i.hits ?? "?"}, misses 0) in ${i.ms} ms at ${i.commit ?? "?"}${i.dirty ? "+dirty" : ""}`);
  console.log(`  -> ${r.out}`);
}
