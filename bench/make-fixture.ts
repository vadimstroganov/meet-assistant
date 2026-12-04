// Freezes one finished call into a benchmark fixture (the layout of fixture.ts), as muf8t6af-o7re18 was made by hand:
//
//   call/       events.jsonl, every stream index, the audio each stream still has, stt-cache/, the prune and
//               compression records: what a replay reads
//   reference/  fireflies.json, the Fireflies export of the same call
//   baseline/   the published transcript.json/.md, done.json, the published run's debug, and the metrics and debug of
//               the replay that proved the fixture (the current code at creation)
//   manifest.json  via fixture.ts, with the reference offset estimated by score.ts from that replay
//
//   bun run bench/make-fixture.ts <call-dir> --reference <fireflies.json> [--id <id>] [--into <fixtures-dir>]
//
// The call directory is only read (APFS clones, `cp -c`). The service may still be compressing it (compress.ts writes
// `.flac-work/`, then swaps `<key>.pcm` for `<key>.flac`), so only a consistent state is copied: nothing while a
// `.flac-work/` exists, a stream with both a .pcm and a .flac only when the .pcm holds exactly the bytes its index
// refers to (then the .pcm is the stream and the .flac stays behind, as the pipeline itself decides), and the copy is
// redone when the directory changed while it was taken. The fixture is assembled under a hidden name and appears only
// once a replay of it hit the STT cache for every request.

import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { COMPRESSED_FILE, WORK_DIR } from "../src/recorder/compress";
import { STREAM_INDEX, type Transcript } from "../src/recorder/pipeline";
import { replay, type ReplayInfo } from "../src/recorder/replay";
import { FIXTURES_DIR, fixtureBytes, rewriteManifest, verifyFixture, type FixtureManifest, type StreamAudio } from "./fixture";
import { estimateOffset, parseFireflies, scoreFixture, summary, transcriptSentences, turnWords, type OffsetEstimate } from "./score";

const PRUNED_FILE = "audio-pruned.json";
// Copied into baseline/ under these names: what the service published.
const BASELINE_FILES: Record<string, string> = {
  "transcript.json": "transcript.json",
  "transcript.md": "transcript.md",
  "done.json": "done.json",
  "debug.json": "debug.published-run.json",
  "attempts.json": "attempts.json",
};

/** The bytes of `.pcm` a stream index refers to: the end of its last batch with bytes. */
export function indexExtent(indexFile: string): number {
  let end = 0;
  for (const line of readFileSync(indexFile, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const b = JSON.parse(line) as { offset: number; samples: number; zero?: boolean };
    end = Math.max(end, b.offset + (b.zero ? 0 : b.samples * 2));
  }
  return end;
}

export interface CopyPlan { files: string[]; audio: Record<string, StreamAudio>; dropped: string[] }

/** What of a call directory goes into a fixture's call/ right now (paths relative to the call), or why not yet. */
export function copyPlan(callDir: string): CopyPlan | { wait: string } {
  if (existsSync(join(callDir, WORK_DIR))) return { wait: `${WORK_DIR}/ exists: the service is compressing this call` };
  if (!existsSync(join(callDir, "done.json"))) return { wait: "no done.json: the call is not finished" };
  const files = ["events.jsonl"];
  const audio: Record<string, StreamAudio> = {};
  const dropped: string[] = [];
  for (const index of readdirSync(callDir).filter((f) => STREAM_INDEX.test(f)).sort()) {
    const key = index.replace(/\.jsonl$/u, "");
    files.push(index);
    const pcm = existsSync(join(callDir, `${key}.pcm`)), flac = existsSync(join(callDir, `${key}.flac`));
    if (pcm && flac) {
      const size = statSync(join(callDir, `${key}.pcm`)).size, extent = indexExtent(join(callDir, index));
      if (size !== extent) return { wait: `${key} has both .pcm (${size} bytes) and .flac, and the .pcm is not the ${extent} bytes its index refers to` };
      dropped.push(`${key}.flac`);
    }
    audio[key] = pcm ? "pcm" : flac ? "flac" : "none";
    if (audio[key] !== "none") files.push(`${key}.${audio[key]}`);
  }
  for (const extra of ["part.json", PRUNED_FILE, COMPRESSED_FILE]) if (existsSync(join(callDir, extra))) files.push(extra);
  const cache = join(callDir, "stt-cache");
  if (existsSync(cache)) for (const f of readdirSync(cache).filter((f) => f.endsWith(".json")).sort()) files.push(join("stt-cache", f));
  return { files, audio, dropped };
}

// Every file of the directory (and its stt-cache) with inode, size and mtime, and whether compression is at work.
function state(callDir: string): string {
  const lines: string[] = [];
  for (const sub of ["", "stt-cache", WORK_DIR]) {
    const dir = join(callDir, sub);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      const st = statSync(join(dir, name));
      lines.push(`${join(sub, name)} ${st.isDirectory() ? "dir" : `${st.ino} ${st.size} ${st.mtimeMs}`}`);
    }
  }
  return lines.join("\n");
}

// A copy-on-write clone where the file system has one (APFS, btrfs, XFS), a plain copy elsewhere: `cp -c` is macOS-only.
function clone(from: string, to: string): void {
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
}

export interface MakeFixtureOptions {
  reference: string; // the Fireflies export of the call
  id?: string; // the call directory's name by default
  into?: string; // FIXTURES_DIR by default
  language?: string; // of the STT cache keys; the published transcript's by default, else "ru"
  waitMs?: number; // how long to wait for a consistent directory (compression usually takes a minute or two)
  pollMs?: number;
  minAnchors?: number; // 4-word sequences shared with the reference below which it is taken for another call (20)
  log?: (line: string) => void;
}

export interface MadeFixture {
  dir: string;
  manifest: FixtureManifest;
  replay: ReplayInfo;
  offset: { replay: OffsetEstimate; published: OffsetEstimate | null };
  droppedFromCopy: string[];
  bytes: number;
  summary: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function makeFixture(callDir: string, o: MakeFixtureOptions): Promise<MadeFixture> {
  const source = resolve(callDir);
  const id = o.id ?? basename(source);
  const into = resolve(o.into ?? FIXTURES_DIR);
  const final = join(into, id);
  const log = o.log ?? (() => {});
  if (existsSync(final)) throw new Error(`${final} already exists; a fixture is never overwritten`);
  if (resolve(final).startsWith(source + "/") || source.startsWith(resolve(into) + "/")) throw new Error("the fixture and the call must not contain each other");
  const reference = parseFireflies(JSON.parse(readFileSync(o.reference, "utf8"))); // a broken export fails before any copy
  const stage = join(into, `.${id}.partial-${process.pid}`);
  mkdirSync(into, { recursive: true });
  rmSync(stage, { recursive: true, force: true });
  try {
    // 1. a consistent copy of the call
    const deadline = Date.now() + (o.waitMs ?? 30 * 60_000);
    let plan: CopyPlan | null = null;
    for (;;) {
      const before = state(source);
      const p = copyPlan(source);
      if (!("wait" in p)) {
        rmSync(stage, { recursive: true, force: true });
        mkdirSync(join(stage, "call", "stt-cache"), { recursive: true });
        mkdirSync(join(stage, "baseline"));
        mkdirSync(join(stage, "reference"));
        let copied = true;
        try {
          for (const f of p.files) clone(join(source, f), join(stage, "call", f));
          for (const [from, to] of Object.entries(BASELINE_FILES)) if (existsSync(join(source, from))) clone(join(source, from), join(stage, "baseline", to));
        } catch (error) {
          copied = false; // a file swapped away under the copy (a .pcm the service just compressed)
          log(`${id}: ${String(error)}`);
        }
        if (copied && state(source) === before) {
          plan = p;
          break;
        }
        log(`${id}: the directory changed while it was copied; copying again`);
      } else log(`${id}: waiting, ${p.wait}`);
      if (Date.now() > deadline) throw new Error(`${id}: no consistent state to copy within the wait: ${"wait" in p ? p.wait : "the directory kept changing"}`);
      await sleep(o.pollMs ?? 5_000);
    }
    writeFileSync(join(stage, "reference", "fireflies.json"), readFileSync(o.reference));
    for (const f of ["transcript.json", "done.json", "debug.json"]) if (!existsSync(join(stage, "baseline", BASELINE_FILES[f]!))) throw new Error(`${id}: the call has no ${f}; only a published call makes a fixture`);

    // 2. the manifest a replay needs, then the replay that proves the copy
    const published = JSON.parse(readFileSync(join(stage, "baseline", "transcript.json"), "utf8")) as Transcript;
    const debug = JSON.parse(readFileSync(join(stage, "baseline", "debug.published-run.json"), "utf8")) as { callStartMs: number; callEndMs: number };
    const events = readFileSync(join(stage, "call", "events.jsonl"), "utf8").split("\n").filter((l) => l.includes('"name":"call.joined"'));
    const joined = events.length > 0 ? (JSON.parse(events[0]!) as { data: { selfName?: string } }) : null;
    const manifest: FixtureManifest = {
      schema: "gmc2-fixture@1", id, title: published.title, callStartMs: debug.callStartMs, callEndMs: debug.callEndMs,
      language: o.language ?? published.language ?? "ru", selfName: joined?.data.selfName ?? "", pcmFormat: "full", audio: plan.audio,
      reference: { file: "reference/fireflies.json", offsetSec: 0 }, variants: { repaired: "call/events.jsonl" },
      createdFromCommit: "", createdAt: new Date().toISOString().slice(0, 10), source: `calls/${basename(source)}`, sha256: {},
    };
    writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const r = await replay(stage, { events: "repaired", out: null });
    if (!r.ok || r.transcript === null) {
      throw new Error(`${id}: the replay missed the STT cache ${r.info.misses.length} time(s) (${r.info.misses.map((m) => m.key).join(" ")}) ${r.error ?? ""}`);
    }
    const replayDebug = r.debug as { callStartMs?: number; callEndMs?: number } | null;
    if (replayDebug?.callStartMs !== debug.callStartMs || replayDebug?.callEndMs !== debug.callEndMs) {
      log(`${id}: the replay bounds the call at ${replayDebug?.callStartMs}..${replayDebug?.callEndMs}, the published run at ${debug.callStartMs}..${debug.callEndMs}`);
    }

    // 3. the offset between our timeline and the reference's, from the transcript the benchmark scores
    const refWords = turnWords(reference);
    const est = estimateOffset(turnWords(transcriptSentences(r.transcript)), refWords);
    const estPublished = estimateOffset(turnWords(transcriptSentences(published)), refWords);
    if (!Number.isFinite(est.sec) || est.anchors < (o.minAnchors ?? 20)) throw new Error(`${id}: only ${est.anchors} anchors against the reference; is it the same call?`);
    manifest.reference.offsetSec = Math.round(est.sec * 10) / 10; // Fireflies times are whole seconds
    manifest.createdFromCommit = r.info.commit ?? "";
    writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    // 4. the metrics at creation, full (names, lost text) and only here, then the hashes
    const m = scoreFixture(stage, "repaired", { transcript: r.transcript, debug: r.debug, requests: r.info.requests });
    const recordedAt = new Date().toISOString();
    writeFileSync(join(stage, "baseline", "metrics.repaired.json"), `${JSON.stringify({ variant: "repaired", commit: r.info.commit, dirty: r.info.dirty, recordedAt, ...m }, null, 2)}\n`);
    writeFileSync(join(stage, "baseline", "debug.repaired.json"), `${JSON.stringify(r.debug, null, 2)}\n`);
    const written = rewriteManifest(stage);
    renameSync(stage, final);
    const check = verifyFixture(final);
    if (!check.ok) throw new Error(`${final}: does not verify after the move: ${JSON.stringify(check)}`);
    return { dir: final, manifest: written, replay: r.info, offset: { replay: est, published: estPublished }, droppedFromCopy: plan.dropped, bytes: fixtureBytes(final), summary: summary(m) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function parseArgs(argv: string[]): { call: string | null; reference?: string; id?: string; into?: string } {
  const out: { call: string | null; reference?: string; id?: string; into?: string } = { call: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--reference") out.reference = argv[++i];
    else if (a === "--id") out.id = argv[++i];
    else if (a === "--into") out.into = argv[++i];
    else if (out.call === null && !a.startsWith("--")) out.call = a;
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  if (args.call === null || args.reference === undefined) {
    console.error("usage: bun run bench/make-fixture.ts <call-dir> --reference <fireflies.json> [--id <id>] [--into <fixtures-dir>]");
    process.exit(2);
  }
  const f = await makeFixture(args.call, { reference: args.reference, id: args.id, into: args.into, log: (l) => console.log(l) });
  const i = f.replay;
  console.log(`fixture ${f.dir}: ${(f.bytes / 1e6).toFixed(1)} MB, ${Object.keys(f.manifest.sha256).length} files`);
  console.log(`  audio ${Object.entries(f.manifest.audio ?? {}).map(([k, v]) => `${k}:${v}`).join(" ")}${f.droppedFromCopy.length > 0 ? `; left behind ${f.droppedFromCopy.join(" ")}` : ""}`);
  console.log(`  replay at ${i.commit ?? "?"}${i.dirty ? "+dirty" : ""}: ${i.status}, ${i.turns} turns, requests ${i.requests} (hits ${i.hits}, misses ${i.misses.length}) in ${i.ms} ms`);
  console.log(`  offset ${f.manifest.reference.offsetSec} s (replay ${f.offset.replay.sec} s from ${f.offset.replay.anchors} anchors, IQR ${f.offset.replay.iqr.join("..")}; published ${f.offset.published?.sec} s from ${f.offset.published?.anchors})`);
  console.log(f.summary.replace(/^/gmu, "  "));
}
