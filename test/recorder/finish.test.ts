import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ACCOUNT_WAIT_MS, Finisher, MAX_BACKLOG_HOLD_MS, MAX_LEFT_BACKLOG_HOLD_MS, RETRY_DELAYS_MS, SILENT_MS } from "../../src/recorder/finish";
import { Ingest } from "../../src/recorder/ingest";
import { ENTRY_ENV, FINISH_CHILD_FLAG, FINISH_TIMEOUT_MS, PipelineFailure, defaultChildEntry, outcomeOf, pipelineRunner, startJob, type JobOptions, type RunPipeline } from "../../src/recorder/job";
import { listCalls } from "../../src/recorder/calls";
import { startRecorder } from "../../src/recorder/service";
import { PAGE_GAP_MS, SttIncomplete, latestCallLanguage, processCall, type PipelineResult, type Transcript } from "../../src/recorder/pipeline";
import { audioFacts, audioVerdict } from "../../src/recorder/retention";
import { sttTimeouts } from "../../src/recorder/stt/deepinfra";
import { REQ } from "../../src/recorder/stt/requests";

// Whole calls through processCall, several per test: a shared CI runner is several times slower than a laptop.
setDefaultTimeout(30_000);

const root = mkdtempSync(join(tmpdir(), "gmc2-finish-"));
const SERVICE = join(import.meta.dir, "..", "..", "src", "recorder");
const MAIN = join(import.meta.dir, "..", "..", "src", "cli", "main.ts"); // the product entry: `main.ts __finish-child` is the child
const SR = 16000;
const T0 = Date.parse("2026-09-20T10:00:00.000Z");

afterAll(() => rmSync(root, { recursive: true, force: true }));

// The children's environment: private paths and port in case a child ever reached the service's start, and a dead
// proxy so that nothing a child does can reach DeepInfra (every request here must come from the STT cache).
const env = {
  ...process.env,
  MEET_ASSISTANT_HOME: join(root, "data"), MEET_ASSISTANT_CONFIG_DIR: join(root, "config"), MEET_ASSISTANT_EXTENSION_DIR: join(root, "ext"),
  MEET_ASSISTANT_PORT: "47293", HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "",
};

// ---- a synthetic call, stored through ingest ------------------------------------------------------------------------

// Voiced bursts (a harmonic tone with vibrato) separated by room noise: enough for the VAD to find speech.
function voice(seconds: number, f0: number): Int16Array {
  const out = new Int16Array(seconds * SR);
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 40 - 20;
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const phase = t % 2.5;
    if (phase >= 1.8) {
      out[i] = Math.round(noise());
      continue;
    }
    let s = 0;
    for (let h = 1; h <= 6; h++) s += Math.sin(2 * Math.PI * f0 * h * t * (1 + 0.03 * Math.sin(4 * Math.PI * t))) / h;
    out[i] = Math.round(5000 * Math.sin((Math.PI * phase) / 1.8) * s + noise());
  }
  return out;
}

/** self-1 muted throughout, source-2 speaking, source-3 a duplicate of it, source-4 silent, mix-1 covered by source-2. */
function syntheticCall(callsDir: string, page: string, seconds = 30): string {
  const ingest = new Ingest({ callsDir, disk: { critical: () => false }, log: () => {} });
  const ok = (r: Response) => expect(r.status).toBe(200);
  ok(ingest.handleEvent({ page, t: T0 - 500, name: "call.joined", data: { code: "abc-defg-hij", title: "Meet – Synthetic", selfName: "Vadim Test" } }));
  ok(ingest.handleEvent({ page, t: T0 - 400, name: "roster", data: { names: ["Vadim Test", "Anna Test"] } }));
  const speech = voice(seconds, 140);
  const streams: [string, string, Int16Array][] = [["self-1", "self", new Int16Array(speech.length)], ["source-2", "source", speech], ["source-3", "source", speech], ["source-4", "source", new Int16Array(speech.length)], ["mix-1", "mix", speech]];
  for (const [key, kind, pcm] of streams) {
    for (let i = 0, seq = 0; i < pcm.length; i += 2 * SR, seq++) {
      const part = pcm.subarray(i, i + 2 * SR);
      const rms: number[] = [];
      for (let w = 0; w < part.length; w += 1600) {
        let sum = 0;
        for (let j = w; j < Math.min(part.length, w + 1600); j++) sum += (part[j]! / 32768) ** 2;
        rms.push(Math.round(Math.sqrt(sum / Math.min(1600, part.length - w)) * 1e5) / 1e5);
      }
      ok(ingest.handlePcm({ type: "pcm", page, key, kind, seq, sampleRate: SR, t0: T0 + (i / SR) * 1000, samples: part.length, rms }, new Uint8Array(part.buffer, part.byteOffset, part.byteLength)));
    }
  }
  ok(ingest.handleEvent({ page, t: T0 + seconds * 1000 + 500, name: "call.ended", data: {} }));
  return join(callsDir, page);
}

const stub = async (pcm: Int16Array) => {
  const len = pcm.length / SR;
  const text = " Проверка связи раз два три";
  const words = text.trim().split(" ").map((word, i, all) => ({ start: (len * i) / all.length, end: (len * (i + 1)) / all.length, word: ` ${word}` }));
  return { text, language: "ru", segments: [{ start: 0, end: len, text, avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 1.1 }], words, requestId: "stub" };
};

// ---- the finisher, with the pipeline injected -----------------------------------------------------------------------

const OPTIONS: JobOptions = { apiKey: "key", selfName: "Vadim Test", language: "ru", part: 1, allowGaps: false };

function finisherFor(name: string, run: RunPipeline, apiKey: string | null = "key", timing: { endedGraceMs?: number } = {}) {
  const callsDir = join(root, name, "calls");
  const logs: string[] = [];
  const disk = { full: false, critical(): boolean { return this.full; }, markFull(): void { this.full = true; } };
  const ingest = new Ingest({ callsDir, disk, log: (l) => logs.push(l) });
  const finisher = new Finisher({ callsDir, config: () => ({ apiKey, selfName: "Vadim Test", language: "ru" }), run, ingest, disk, log: (l) => logs.push(l), ...timing });
  return { callsDir, logs, disk, ingest, finisher };
}

function transcriptOf(turns: number): Transcript {
  return {
    schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:page-1", title: "Weekly", meetingDate: new Date(T0).toISOString(), duration: 1, meetingLink: null,
    participants: [{ name: "Vadim Test", email: null }], speakers: [{ id: 0, name: "Vadim Test" }],
    turns: Array.from({ length: turns }, (_, index) => ({ index, text: `t${index}`, speakerId: 0, speakerName: "Vadim Test", startTime: index, endTime: index + 1, sentiment: null, stream: "self", via: "self" })),
    gaps: [],
  };
}
const result = (over: Partial<PipelineResult> = {}): PipelineResult =>
  ({ status: "published", transcript: transcriptOf(2), debug: { callStartMs: T0, callEndMs: T0 + 60_000 }, sttGaps: 0, usedStreams: ["self-1", "source-2"], code: "abc-defg-hij", ...over });

function callDir(callsDir: string, page: string, streams = ["self-1", "source-2", "source-3", "mix-1"]): string {
  const dir = join(callsDir, page);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ page, t: T0, name: "call.joined", data: {}, received: T0 })}\n${JSON.stringify({ page, t: T0 + 60_000, name: "call.ended", data: {}, received: T0 + 60_000 })}\n`);
  for (const key of streams) {
    writeFileSync(join(dir, `${key}.pcm`), new Uint8Array(64_000));
    writeFileSync(join(dir, `${key}.jsonl`), `${JSON.stringify({ key, seq: 0, t0: T0, samples: 32_000, sampleRate: SR, rms: [0], offset: 0, received: T0 })}\n`);
  }
  return dir;
}
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const latestLanguage = (dir: string) => latestCallLanguage(readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
const pcmFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".pcm")).sort();

// One 2 s batch through ingest, received now: a loud tone, or digital silence.
function batch(ingest: Ingest, page: string, key: string, seq: number, voiced: boolean): Response {
  const pcm = new Int16Array(2 * SR);
  if (voiced) for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(8000 * Math.sin(i / 5));
  const kind = key.replace(/-\d+$/u, "");
  return ingest.handlePcm({ page, key, kind, seq, sampleRate: SR, t0: T0 + seq * 2000, samples: pcm.length, rms: Array(20).fill(voiced ? 0.1 : 0) }, new Uint8Array(pcm.buffer));
}

test("published: transcript files in the call directory only, done.json with callStartMs, and the unused streams' audio deleted", async () => {
  const seen: [string, JobOptions][] = [];
  const { callsDir, logs, finisher } = finisherFor("published", async (dir, options) => (seen.push([dir, options]), result()));
  const dir = callDir(callsDir, "page-1");
  await finisher.finish("page-1");
  expect(seen).toEqual([[dir, OPTIONS]]);
  expect(json(join(dir, "debug.json"))).toEqual({ callStartMs: T0, callEndMs: T0 + 60_000 });
  expect(json(join(dir, "transcript.json"))).toEqual(transcriptOf(2));
  expect(readFileSync(join(dir, "transcript.md"), "utf8")).toStartWith("# Weekly\n");
  // Nothing is written outside the call directory: no inbox, no staging directory next to calls/.
  expect(readdirSync(join(root, "published"))).toEqual(["calls"]);
  expect(readdirSync(callsDir)).toEqual(["page-1"]);
  const done = json(join(dir, "done.json"));
  expect(Object.keys(done)).toEqual(["status", "part", "turns", "sttGaps", "published", "ms", "callStartMs"]);
  expect(done).toMatchObject({ status: "published", part: 1, turns: 2, sttGaps: 0, published: null, callStartMs: T0 });
  const files = readdirSync(dir);
  expect(files.filter((f) => f.endsWith(".pcm")).sort()).toEqual(["self-1.pcm", "source-2.pcm"]);
  expect(files.filter((f) => f.endsWith(".jsonl")).sort()).toEqual(["events.jsonl", "mix-1.jsonl", "self-1.jsonl", "source-2.jsonl", "source-3.jsonl"]);
  expect(json(join(dir, "audio-pruned.json"))).toMatchObject({ streams: ["mix-1", "source-3"], bytes: 128_000 });
  expect(logs.some((l) => l.startsWith("finished page-1: published, 2 turns"))).toBe(true);
});

test("compression is asked for after a publish (once pruned) and after an empty call, never for a lobby or a failure", async () => {
  const cases: [string, Partial<PipelineResult> | Error, string[][]][] = [
    ["compress-published", {}, [["self-1.pcm", "source-2.pcm"]]],
    ["compress-empty", { status: "empty", transcript: null }, [["mix-1.pcm", "self-1.pcm", "source-2.pcm", "source-3.pcm"]]],
    ["compress-lobby", { status: "not_joined", transcript: null, usedStreams: [] }, []],
    ["compress-failed", new Error("boom"), []],
  ];
  for (const [name, outcome, expected] of cases) {
    const { callsDir, ingest, logs, disk } = finisherFor(name, async () => result());
    const handed: string[][] = [];
    const finished: string[] = [];
    const finisher = new Finisher({
      callsDir, config: () => ({ apiKey: "key", selfName: "Vadim Test", language: "ru" }), ingest, disk, log: (l) => logs.push(l),
      run: async () => { if (outcome instanceof Error) throw outcome; return result(outcome); },
      compress: (dir) => handed.push(pcmFiles(dir)),
      onFinished: (dir) => {
        expect(json(join(dir, "done.json")).status).toBe(result(outcome instanceof Error ? {} : outcome).status);
        finished.push(dir);
        throw new Error("Synthetic notes callback failure");
      },
    });
    const dir = callDir(callsDir, "page-1");
    if (outcome instanceof Error) writeFileSync(join(dir, "attempts.json"), JSON.stringify({ n: RETRY_DELAYS_MS.length, nextAt: 0 }));
    await finisher.finish("page-1");
    expect([name, handed]).toEqual([name, expected]);
    expect(finished).toEqual(expected.length ? [dir] : []);
    expect(existsSync(join(dir, "done.json"))).toBe(true);
    if (expected.length) expect(logs.some(line => line.includes("Synthetic notes callback failure"))).toBe(true);
  }
});

test("pruning after a call finished again (a repair) deletes an unused stream's FLAC as well as its PCM", async () => {
  const { callsDir, finisher } = finisherFor("prune-flac", async () => result());
  const dir = callDir(callsDir, "page-1");
  // compressed earlier: two streams as FLAC, one left in both forms by a cut-short commit
  for (const key of ["source-3", "mix-1"]) writeFileSync(join(dir, `${key}.flac`), new Uint8Array(1000));
  rmSync(join(dir, "source-3.pcm"));
  writeFileSync(join(dir, "source-2.flac"), new Uint8Array(1000));
  await finisher.finish("page-1");
  expect(readdirSync(dir).filter((f) => /\.(?:pcm|flac)$/u.test(f)).sort()).toEqual(["self-1.pcm", "source-2.flac", "source-2.pcm"]);
  expect(json(join(dir, "audio-pruned.json"))).toMatchObject({ streams: ["mix-1", "source-3"], bytes: 64_000 + 1000 + 1000 });
});

test("a later part records its part number and takes a rename made while it was being finished", async () => {
  const { callsDir, finisher } = finisherFor("part", async (dir) => {
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ page: "page-1", t: T0 + 90_000, name: "call.title", data: { title: "Планёрка" } })}\n`, { flag: "a" });
    return result();
  });
  const dir = callDir(callsDir, "page-1");
  writeFileSync(join(dir, "part.json"), JSON.stringify({ part: 2, previous: "page-1~1" }));
  await finisher.finish("page-1");
  expect(json(join(dir, "transcript.json")).title).toBe("Планёрка");
  expect(readFileSync(join(dir, "transcript.md"), "utf8")).toStartWith("# Планёрка\n");
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published", part: 2, published: null });
});

test("not_joined keeps the audio of a page that may have been a call (voice for more than a few seconds, or captions)", async () => {
  // Found in review 2026-09-27: a join Meet's DOM change hid, with remote capture failing too, gives not_joined; the
  // user's own speech was deleted at once, although the lobby cleanup keeps such directories on purpose.
  const lobbyResult = () => result({ status: "not_joined", transcript: null, usedStreams: [], debug: { callStartMs: Infinity } });
  const voicedIndex = (dir: string, key: string, seconds: number) => {
    const lines = Array.from({ length: seconds / 2 }, (_, seq) => JSON.stringify({ key, seq, t0: T0 + seq * 2000, samples: 32_000, sampleRate: SR, rms: Array(20).fill(0.1), offset: 0, received: T0 + seq * 2000 }));
    writeFileSync(join(dir, `${key}.jsonl`), `${lines.join("\n")}\n`);
  };

  const voiced = finisherFor("not-joined-voiced", async () => lobbyResult());
  const voicedDir = callDir(voiced.callsDir, "page-1");
  voicedIndex(voicedDir, "self-1", 8);
  await voiced.finisher.finish("page-1");
  expect(json(join(voicedDir, "done.json"))).toMatchObject({ status: "not_joined" });
  expect(pcmFiles(voicedDir)).toHaveLength(4);
  expect(existsSync(join(voicedDir, "audio-deleted.json"))).toBe(false);
  expect(voiced.logs).toContain("kept the audio of page-1: no join was seen, but it may have been a call (8 s of voice)");

  const captioned = finisherFor("not-joined-captions", async () => lobbyResult());
  const captionedDir = callDir(captioned.callsDir, "page-1");
  writeFileSync(join(captionedDir, "events.jsonl"), `${JSON.stringify({ page: "page-1", t: T0, name: "cap", data: { s: "Anna", a: "hello" } })}\n`, { flag: "a" });
  await captioned.finisher.finish("page-1");
  expect(pcmFiles(captionedDir)).toHaveLength(4);

  // A word or two in the lobby preview is no call: deleted as before.
  const blip = finisherFor("not-joined-blip", async () => lobbyResult());
  const blipDir = callDir(blip.callsDir, "page-1");
  voicedIndex(blipDir, "self-1", 2);
  await blip.finisher.finish("page-1");
  expect(pcmFiles(blipDir)).toEqual([]);
  expect(json(join(blipDir, "audio-deleted.json"))).toMatchObject({ reason: "never joined a call" });
});

test("empty keeps all audio; not_joined deletes it; a result without its streams prunes nothing", async () => {
  const empty = finisherFor("empty", async () => result({ status: "empty", transcript: null, usedStreams: ["self-1"] }));
  const emptyDir = callDir(empty.callsDir, "page-1");
  await empty.finisher.finish("page-1");
  expect(json(join(emptyDir, "done.json"))).toMatchObject({ status: "empty", turns: 0, published: null, callStartMs: T0 });
  expect(readdirSync(emptyDir).filter((f) => f.endsWith(".pcm"))).toHaveLength(4);
  expect(existsSync(join(emptyDir, "audio-pruned.json"))).toBe(false);

  const lobby = finisherFor("not-joined", async () => result({ status: "not_joined", transcript: null, usedStreams: [], debug: { callStartMs: Infinity } }));
  const lobbyDir = callDir(lobby.callsDir, "page-1");
  await lobby.finisher.finish("page-1");
  expect(json(join(lobbyDir, "done.json"))).toEqual(expect.not.objectContaining({ callStartMs: expect.anything() }));
  expect(readdirSync(lobbyDir).filter((f) => f.endsWith(".pcm"))).toEqual([]);
  expect(json(join(lobbyDir, "audio-deleted.json"))).toMatchObject({ reason: "never joined a call", bytes: 4 * 64_000 });

  const unknown = finisherFor("no-streams", async () => result({ usedStreams: [] }));
  const unknownDir = callDir(unknown.callsDir, "page-1");
  await unknown.finisher.finish("page-1");
  expect(readdirSync(unknownDir).filter((f) => f.endsWith(".pcm"))).toHaveLength(4);
  expect(unknown.logs).toContain("kept all audio of page-1: the pipeline did not say which streams it read");
});

test("failures: a crash, a timeout or STT go through the retry schedule with the messages as before", async () => {
  const cases: [string, unknown, { error: string; stt: boolean; account?: true; refused?: number }][] = [
    ["crash", new Error("pipeline process exited with code 1 without a result"), { error: "Error: pipeline process exited with code 1 without a result", stt: false }],
    ["timeout", new Error("pipeline process timed out after 120 min and was killed"), { error: "Error: pipeline process timed out after 120 min and was killed", stt: false }],
    ["stt", new SttIncomplete(3), { error: "Error: 3 STT request(s) failed", stt: true }],
    ["refused", new SttIncomplete(2, "HTTP 402: balance"), { error: "Error: 2 STT request(s) failed: HTTP 402: balance", stt: true, account: true, refused: 1 }],
    ["child-error", new PipelineFailure("ENOENT: no such file or directory, scandir '/x'"), { error: "ENOENT: no such file or directory, scandir '/x'", stt: false }],
  ];
  for (const [name, error, expected] of cases) {
    const { callsDir, finisher } = finisherFor(`fail-${name}`, async () => {
      throw error;
    });
    const dir = callDir(callsDir, "page-1");
    const before = Date.now();
    await finisher.finish("page-1");
    const attempts = json(join(dir, "attempts.json"));
    expect([name, { ...attempts, nextAt: 0 }]).toEqual([name, { n: 1, nextAt: 0, ...expected }]);
    expect(attempts.nextAt).toBeGreaterThanOrEqual(before + RETRY_DELAYS_MS[0]!);
    expect(existsSync(join(dir, "done.json"))).toBe(false);
  }
});

test("attempt 7 allows gaps; if it fails too, the call is failed for good", async () => {
  const options: JobOptions[] = [];
  const { callsDir, finisher } = finisherFor("attempt-7", async (_dir, o) => {
    options.push(o);
    throw new Error("pipeline process timed out after 120 min and was killed");
  });
  const dir = callDir(callsDir, "page-1");
  writeFileSync(join(dir, "attempts.json"), JSON.stringify({ n: RETRY_DELAYS_MS.length, nextAt: 0, error: "x", stt: false }));
  await finisher.finish("page-1");
  expect(options.map((o) => o.allowGaps)).toEqual([true]);
  expect(json(join(dir, "done.json"))).toEqual({ status: "failed", error: "Error: pipeline process timed out after 120 min and was killed", attempts: 7 });
  // Attempts 1..6 do not.
  const early = finisherFor("attempt-6", async (_dir, o) => (options.push(o), result()));
  const earlyDir = callDir(early.callsDir, "page-1");
  writeFileSync(join(earlyDir, "attempts.json"), JSON.stringify({ n: RETRY_DELAYS_MS.length - 1, nextAt: 0 }));
  await early.finisher.finish("page-1");
  expect(options.at(-1)!.allowGaps).toBe(false);
});

test("a key or balance the provider refuses is never failed for good: it is retried at the last delay and finishes once the account works", async () => {
  const options: JobOptions[] = [];
  let refused = true;
  const { callsDir, finisher } = finisherFor("refused", async (_dir, o) => {
    options.push(o);
    if (refused) throw new SttIncomplete(1, "HTTP 402: balance");
    return result({ sttGaps: 0 });
  });
  const dir = callDir(callsDir, "page-1");
  writeFileSync(join(dir, "attempts.json"), JSON.stringify({ n: RETRY_DELAYS_MS.length, nextAt: 0, error: "x", stt: true }));
  for (const n of [7, 8]) {
    const before = Date.now();
    await finisher.finish("page-1");
    const attempts = json(join(dir, "attempts.json"));
    expect({ ...attempts, nextAt: 0 }).toEqual({ n, nextAt: 0, error: "Error: 1 STT request(s) failed: HTTP 402: balance", stt: true, account: true, refused: n - 6 });
    expect(attempts.nextAt).toBeGreaterThanOrEqual(before + RETRY_DELAYS_MS.at(-1)!);
    expect(existsSync(join(dir, "done.json"))).toBe(false);
  }
  refused = false; // topped up
  await finisher.finish("page-1");
  expect(options.map((o) => o.allowGaps)).toEqual([true, true, true]);
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published", sttGaps: 0 });
});

test("refused attempts do not use up the retry budget: after 8 refusals and a top-up, a first attempt on the normal schedule", async () => {
  // Found in review 2026-09-27: an empty balance overnight pushed n past 6, so the first attempt after the top-up
  // already allowed gaps (a transient 5xx became a permanent hole) and a crash on it failed the call for good.
  const options: JobOptions[] = [];
  let outcome: "refuse" | "crash" | "ok" = "refuse";
  const { callsDir, finisher } = finisherFor("refused-budget", async (_dir, o) => {
    options.push(o);
    if (outcome === "refuse") throw new SttIncomplete(3, "HTTP 402: balance");
    if (outcome === "crash") throw new Error("pipeline process exited with code 1 without a result");
    return result();
  });
  const dir = callDir(callsDir, "page-1");
  for (let i = 1; i <= 8; i++) {
    await finisher.finish("page-1");
    expect(json(join(dir, "attempts.json"))).toMatchObject({ n: i, refused: i, account: true });
  }
  expect(options.every((o) => o.allowGaps === false)).toBe(true);
  outcome = "crash"; // topped up; the first real attempt fails for a reason of its own
  const before = Date.now();
  await finisher.finish("page-1");
  expect(options.at(-1)!.allowGaps).toBe(false);
  const attempts = json(join(dir, "attempts.json"));
  expect(attempts).toMatchObject({ n: 9, refused: 8, stt: false });
  expect(attempts.account).toBeUndefined();
  expect(attempts.nextAt).toBeGreaterThanOrEqual(before + RETRY_DELAYS_MS[0]!); // the first delay, 1 min
  expect(attempts.nextAt).toBeLessThan(before + RETRY_DELAYS_MS[1]!);
  expect(existsSync(join(dir, "done.json"))).toBe(false);
  outcome = "ok";
  await finisher.finish("page-1");
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published" });
});

test("a service unreachable on the last attempts is never finished empty or failed: it waits at the last delay and says so", async () => {
  // Found in review 2026-09-27: on attempt 7 (gaps allowed) every STT request failed, processCall found no turns and
  // the call became done.json `empty` ("nobody said anything"), final and never retried.
  const { callsDir, finisher } = finisherFor("unreachable", async (dir, o) => processCall(dir, {
    ...o,
    transcribe: async () => {
      throw new Error("fetch failed: ECONNREFUSED");
    },
  }));
  const dir = syntheticCall(callsDir, "page-1", 10);
  writeFileSync(join(dir, "attempts.json"), JSON.stringify({ n: RETRY_DELAYS_MS.length, nextAt: 0, error: "x", stt: true }));
  for (const n of [7, 8]) {
    const before = Date.now();
    await finisher.finish("page-1");
    expect(existsSync(join(dir, "done.json"))).toBe(false);
    const attempts = json(join(dir, "attempts.json"));
    expect(attempts).toMatchObject({ n, stt: true, unreachable: true, error: expect.stringMatching(/^transcription service unreachable \(\d+ STT request\(s\) failed\)$/u) });
    expect(attempts.nextAt).toBeGreaterThanOrEqual(before + ACCOUNT_WAIT_MS);
  }
  // The meetings list says so: retrying, the service unreachable.
  const listed = listCalls(callsDir, 10, { current: null, queued: [], selfName: "Vadim Test" });
  expect(listed[0]).toMatchObject({ id: "page-1", status: "retrying", error: expect.stringContaining("transcription service unreachable") });
});

test("voice that arrives while a call closed for silence is finished: nothing is recorded, no attempt counted", async () => {
  const { callsDir, ingest, finisher } = finisherFor("voice-meanwhile", async (dir) => {
    writeFileSync(join(dir, "self-1.jsonl"), `${JSON.stringify({ seq: 1, rms: [0.2], received: Date.now() + 1 })}\n`, { flag: "a" });
    return result();
  });
  const dir = callDir(callsDir, "page-1");
  ingest.activity.set("page-1", { lastVoice: 0, endedAt: null });
  await finisher.finish("page-1");
  expect(readdirSync(dir).filter((f) => ["done.json", "attempts.json", "debug.json", "transcript.json"].includes(f))).toEqual([]);
});

// A caption revision from Meet's channel, spoken now.
const captionsNow = (page: string) => ({ page, t: Date.now(), name: "meet.captions", data: { items: [{ s: "meet", d: "spaces/s/devices/2", u: 1, v: 1, x: "да", t: Date.now() }] } });

test("captions that arrive while a call closed for silence is finished: nothing is recorded, it is finished again", async () => {
  const { callsDir, ingest, logs, finisher } = finisherFor("captions-meanwhile", async () => {
    expect(ingest.handleEvent(captionsNow("page-1")).status).toBe(200);
    return result();
  });
  const dir = callDir(callsDir, "page-1");
  ingest.activity.set("page-1", { lastVoice: 0, endedAt: null });
  await finisher.finish("page-1");
  expect(readdirSync(dir).filter((f) => ["done.json", "attempts.json", "debug.json", "transcript.json"].includes(f))).toEqual([]);
  expect(logs).toContain("captions arrived while finishing page-1; it will be finished again with that included");
});

test("captions keep a call open like voice: a talk that only the captions carry is not finished after ten minutes", async () => {
  // Found in the audit 2026-09-29: with a same-room colleague presenting (no voice in any stream, only captions),
  // part 1 was published ten minutes after the last voice and the rest of the talk was lost.
  // The pipeline runs are counted: a finish taken up at the first sweep would be abandoned by the captions that arrived
  // meanwhile (captionsSince, same millisecond) and leave no done.json either, so only the count proves it was not due.
  let runs = 0;
  const { callsDir, ingest, finisher } = finisherFor("captions-open", async () => (runs++, result()));
  expect(ingest.handleEvent({ page: "page-1", t: T0, name: "call.joined", data: {} }).status).toBe(200);
  ingest.activity.get("page-1")!.lastVoice = Date.now() - 9 * 60_000; // the last voice, nine minutes ago
  expect(ingest.handleEvent(captionsNow("page-1")).status).toBe(200);
  const done = join(callsDir, "page-1", "done.json");
  finisher.sweep(Date.now() + 5 * 60_000);
  await Bun.sleep(20);
  expect([runs, existsSync(done)]).toEqual([0, false]);
  finisher.sweep(Date.now() + SILENT_MS + 1_000); // ten minutes after the last caption
  for (let i = 0; i < 50 && !existsSync(done); i++) await Bun.sleep(10);
  expect([runs, existsSync(done)]).toEqual([1, true]);
});

// The relay's report of the tab's state, sent once a minute while it is in a call (names-watch.ts dom.health), made at
// `t`: `leave` says whether Meet's leave control is on screen.
const health = (page: string, t = Date.now(), leave = true) => ({ page, t, name: "dom.health", data: { type: "dom.health", t, leave, cc: 1, capTier: 1, tiles: 3 } });
// A batch of silence the page sends as it arrives (every live stream sends one every 2 s, muted or not).
let silentSeq = 0;
const silentBatch = (ingest: Ingest, page: string) =>
  expect(ingest.handlePcm({ type: "pcm", page, key: "mix-1", kind: "mix", seq: silentSeq++, sampleRate: SR, t0: Date.now() - 2_000, samples: 2 * SR, rms: Array(20).fill(0), zero: true }, new Uint8Array(0)).status).toBe(200);

test("a break in a workshop stays one call while its tab says it is in the call, up to thirty minutes of silence", async () => {
  // Found 2026-09-29: a coffee break of more than ten minutes, the Meet tab still in the call, closed the call for
  // silence, and the rest of the workshop became "X (part 2)" with notes of its own.
  const runs: string[] = [];
  const { ingest, logs, finisher } = finisherFor("in-call-break", async (dir) => (runs.push(basename(dir)), result()));
  const now = Date.now();
  const pages = ["break", "report-stops", "long-break", "no-report", "no-leave-control", "held-back", "left-rejoined"];
  for (const page of pages) {
    expect(ingest.handleEvent({ page, t: now - 40 * 60_000, name: "call.joined", data: {} }).status).toBe(200);
    silentBatch(ingest, page);
  }
  const reported = (page: string, t = now, leave = true) => expect(ingest.handleEvent(health(page, t, leave)).status).toBe(200);
  reported("break");
  reported("report-stops");
  reported("long-break");
  reported("no-leave-control", now, false); // Meet re-rendering its controls: no sign either way
  reported("held-back", now - 5 * 60_000); // the relay held it back through an outage: it says nothing about now
  // A Leave clicked by accident and taken back at once: the Rejoin says the tab is in the call, as a report would.
  reported("left-rejoined", now - 60_000);
  expect(ingest.handleEvent({ page: "left-rejoined", t: now - 50_000, name: "call.ended", data: { reason: "control_gone" } }).status).toBe(200);
  expect(ingest.handleEvent({ page: "left-rejoined", t: now - 20_000, name: "call.joined", data: {} }).status).toBe(200);
  for (const page of pages) ingest.activity.get(page)!.lastVoice = now - (page === "long-break" ? 30 * 60_000 + 1_000 : 12 * 60_000);
  // A sweep at `at`, the break's tab having reported half a minute before it and sent its last batch two seconds before
  // it (both arrive in real time here, so the later ones are set directly).
  const sweep = async (at: number) => {
    if (at > now) Object.assign(ingest.activity.get("break")!, { inCallAt: at - 30_000, lastBatch: at - 2_000 });
    finisher.sweep(at);
    await Bun.sleep(20);
  };
  // Twelve minutes of silence: finished at once without a fresh report from the tab, kept open with one; thirty
  // minutes are the most a report keeps a call open.
  await sweep(now);
  expect(runs.sort()).toEqual(["held-back", "long-break", "no-leave-control", "no-report"]);
  expect(logs).toContain("break has been silent for 12 min, but its tab is still in the call: it stays open for up to 30 min of silence");
  // A tab closed without a leave reports nothing more: the call is finished once its last report (or the Rejoin) is too
  // old.
  runs.length = 0;
  await sweep(now + 2 * 60_000);
  expect(runs).toEqual([]);
  await sweep(now + 3 * 60_000);
  expect(runs.sort()).toEqual(["left-rejoined", "report-stops"]);
  // The break goes on, the tab reporting once a minute: open up to thirty minutes of silence, finished right after.
  runs.length = 0;
  for (let at = now + 4 * 60_000; at <= now + 18 * 60_000; at += 60_000) await sweep(at);
  expect(runs).toEqual([]);
  await sweep(now + 18 * 60_000 + 1_000); // 30 min and 1 s after the last word
  expect(runs).toEqual(["break"]);
  expect(logs.filter((l) => l.startsWith("break has been silent"))).toHaveLength(1);
});

test("a break is held only while the page's audio still comes: a hole the pipeline would take for a sleep is never held over", async () => {
  // Found in review 2026-09-29: the relay reports from the tab's DOM whether or not the page realm's audio still comes.
  // Held with no batch for over ten minutes, the call's directory had a hole that callEnd reads as the laptop asleep,
  // and what the user said after it (no captions, no join, no voice from the other side) was never transcribed.
  const runs: string[] = [];
  const { ingest, finisher } = finisherFor("in-call-no-audio", async (dir) => (runs.push(basename(dir)), result()));
  const now = Date.now();
  const pages = ["audio-goes-on", "audio-stops"];
  for (const page of pages) {
    expect(ingest.handleEvent({ page, t: now - 40 * 60_000, name: "call.joined", data: {} }).status).toBe(200);
    silentBatch(ingest, page);
    Object.assign(ingest.activity.get(page)!, { lastVoice: now - 12 * 60_000, lastBatch: page === "audio-stops" ? now - 9 * 60_000 : now - 2_000 });
  }
  // Both tabs report once a minute.
  const sweep = async (at: number) => {
    for (const page of pages) ingest.activity.get(page)!.inCallAt = at - 30_000;
    ingest.activity.get("audio-goes-on")!.lastBatch = at - 2_000;
    finisher.sweep(at);
    await Bun.sleep(20);
  };
  await sweep(now);
  await sweep(now + 59_000);
  expect(runs).toEqual([]);
  await sweep(now + 60_000); // ten minutes without a batch
  expect(runs).toEqual(["audio-stops"]);
  expect(PAGE_GAP_MS).toBe(SILENT_MS);
});

test("a Leave during a break waits out its grace: a Rejoin or a resume within it keeps the break one call", async () => {
  // Found in review 2026-09-29: the leave dropped the tab's report, and the next sweep (every 15 s) finished a call held
  // through a break at once: a Leave clicked by accident and taken back 20 s later still split the workshop in two.
  const runs: string[] = [];
  const { ingest, logs, finisher } = finisherFor("in-call-leave", async (dir) => (runs.push(basename(dir)), result()));
  const now = Date.now();
  const pages = ["left", "rejoined", "paused", "resumed"];
  for (const page of pages) {
    expect(ingest.handleEvent({ page, t: now - 40 * 60_000, name: "call.joined", data: {} }).status).toBe(200);
    expect(ingest.handleEvent(health(page, now - 10_000)).status).toBe(200);
    silentBatch(ingest, page);
    ingest.activity.get(page)!.lastVoice = now - 15 * 60_000;
  }
  const sweep = async (at: number) => {
    finisher.sweep(at);
    await Bun.sleep(20);
  };
  await sweep(now);
  expect(runs).toEqual([]);
  // Left or paused, all four: nothing is finished within the grace, however long the silence before it.
  for (const page of pages) {
    const name = page === "left" || page === "rejoined" ? "call.ended" : "capture.stopped";
    expect(ingest.handleEvent({ page, t: Date.now(), name, data: { reason: "user" } }).status).toBe(200);
  }
  const left = ingest.activity.get("left")!.endedAt!;
  await sweep(left + 15_000);
  expect(runs).toEqual([]);
  // Two take it back: the Rejoin, the resume. The other two are finished once their grace is over.
  expect(ingest.handleEvent({ page: "rejoined", t: Date.now(), name: "call.joined", data: {} }).status).toBe(200);
  expect(ingest.handleEvent({ page: "resumed", t: Date.now(), name: "call.joined", data: { resumed: true } }).status).toBe(200);
  await sweep(left + 31_000);
  expect(runs.sort()).toEqual(["left", "paused"]);
  // The break goes on as one call, held as before (and not logged again); with no report after the join, it is finished
  // once the join is too old a sign of the tab being in the call.
  runs.length = 0;
  await sweep(left + 2 * 60_000);
  expect(runs).toEqual([]);
  await sweep(left + 3 * 60_000);
  expect(runs.sort()).toEqual(["rejoined", "resumed"]);
  expect(logs.filter((l) => l.startsWith("rejoined has been silent"))).toHaveLength(1);
});

test("a break the tab left for another meeting: that meeting's reports never hold the call before, which waits only the join's grace", async () => {
  // The break hold (IN_CALL_SILENT_MS) reads the tab's reports of being in a call; after Meet moved the tab on to another
  // meeting (parts.ts meetingChange) they are that meeting's. The call before is over at that join, as at a leave: after
  // its grace, however long the other meeting goes on, and not before it, however long the silence before the join.
  const runs: string[] = [];
  const { ingest, finisher } = finisherFor("in-call-moved-on", async (dir) => (runs.push(basename(dir)), result()));
  const now = Date.now();
  const pages = ["reported", "not-reported"];
  for (const page of pages) {
    expect(ingest.handleEvent({ page, t: now - 40 * 60_000, name: "call.joined", data: { code: "abc-defg-hij" } }).status).toBe(200);
    silentBatch(ingest, page);
    ingest.activity.get(page)!.lastVoice = now - 12 * 60_000;
  }
  // "reported" moved on just now and its tab reports being in that meeting; "not-reported" moved on as well, but its
  // join was held back by the relay (its time says nothing about now) and no report came after it.
  expect(ingest.handleEvent({ page: "reported", t: now, name: "call.joined", data: { code: "xyz-abcd-efg" } }).status).toBe(200);
  expect(ingest.handleEvent(health("reported", now)).status).toBe(200);
  expect(ingest.handleEvent({ page: "not-reported", t: now - 5 * 60_000, name: "call.joined", data: { code: "xyz-abcd-efg" } }).status).toBe(200);
  const moved = ingest.activity.get("reported")!.otherMeeting!;
  expect([typeof moved, ingest.activity.get("not-reported")!.otherMeeting! >= now]).toEqual(["number", true]);
  const sweep = async (at: number) => {
    ingest.activity.get("reported")!.inCallAt = at - 30_000;
    ingest.activity.get("reported")!.lastBatch = at - 2_000;
    finisher.sweep(at);
    await Bun.sleep(20);
  };
  // Within the join's grace neither is finished: the call before's last batches may be in flight.
  await sweep(moved + 15_000);
  expect(runs).toEqual([]);
  // After it both are, the one whose tab reports being in the other meeting too.
  await sweep(moved + 31_000);
  expect(runs.sort()).toEqual(["not-reported", "reported"]);
});

test("a restarted service keeps the tab's report of being in the call: a break under way is not closed at the restart", async () => {
  const callsDir = join(root, "in-call-restart", "calls");
  const dir = join(callsDir, "page-1");
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const line = (e: object, received: number) => `${JSON.stringify({ ...e, received })}\n`;
  writeFileSync(join(dir, "events.jsonl"), line({ page: "page-1", t: now - 40 * 60_000, name: "call.joined", data: {} }, now - 40 * 60_000) + line(health("page-1", now - 20_000), now - 19_000));
  // The last voice twelve minutes ago, silence since.
  writeFileSync(join(dir, "self-1.jsonl"), [12, 11, 1].map((m, seq) => JSON.stringify({ key: "self-1", seq, t0: now - m * 60_000 - 2_000, samples: 32_000, sampleRate: SR, rms: [seq === 0 ? 0.2 : 0], offset: 0, received: now - m * 60_000 })).join("\n"));
  let runs = 0;
  const { finisher } = finisherFor("in-call-restart", async () => (runs++, result()));
  finisher.sweep(now);
  await Bun.sleep(20);
  expect([runs, existsSync(join(dir, "done.json"))]).toEqual([0, false]);
  finisher.sweep(now + 3 * 60_000); // the tab stopped reporting (closed without a leave)
  for (let i = 0; i < 50 && !existsSync(join(dir, "done.json")); i++) await Bun.sleep(10);
  expect(runs).toBe(1);
});

test("a call no stream carried audio in is finished after its leave, or ten minutes after its captions stop, and published from them", async () => {
  // Meet's companion mode in a meeting room: the tab's microphone sent its lobby preview, then nothing; Meet's captions
  // carried the meeting. Before, the pipeline ended such a call before it began and it was finished "empty".
  const logs: string[] = [];
  const callsDir = join(root, "no-audio", "calls");
  const disk = { critical: () => false, markFull: () => {} };
  const ingest = new Ingest({ callsDir, disk, log: (l) => logs.push(l) });
  let sent = 0;
  const run: RunPipeline = (dir, options) => processCall(dir, { ...options, log: (l) => logs.push(l), transcribe: async () => { throw new Error(`sent ${++sent}`); } });
  // The lobby's batches are dated days ago (T0), which ingest takes for a tab's deep backlog: no hold for it here.
  const finisher = new Finisher({ callsDir, config: () => ({ apiKey: "key", selfName: "Vadim Test", language: "ru" }), run, ingest, disk, log: (l) => logs.push(l), backlogQuietMs: 1 });
  const ROOM = "spaces/s/devices/2";
  const said = (u: number, fromMs: number, words: string[]) => words.map((_, k) => ({ s: "meet", d: ROOM, u, v: k + 1, x: words.slice(0, k + 1).join(" "), t: fromMs + k * 1000 + 300 }));
  const meeting = (page: string, left: boolean) => {
    const event = (t: number, name: string, data: Record<string, unknown>) => expect(ingest.handleEvent({ page, t, name, data }).status).toBe(200);
    if (page === "companion") for (let seq = 0; seq < 3; seq++) expect(batch(ingest, page, "self-1", seq, true).status).toBe(200); // the lobby, T0..T0+6 s
    event(T0 + 10_000, "call.joined", { code: "abc-defg-hij", title: "Meet – Room sync", selfName: "Vadim Test" });
    event(T0 + 10_100, "roster", { names: ["Vadim Test", "Room 5A"], self: "spaces/s/devices/1" });
    event(T0 + 10_100, "meet.device", { d: ROOM, name: "Room 5A", state: 1 });
    event(T0 + 30_000, "meet.captions", { items: said(1, T0 + 20_000, ["Коллеги,", "давайте", "начинать."]) });
    if (left) event(T0 + 40_000, "call.ended", { reason: "user" });
  };
  const done = (page: string) => existsSync(join(callsDir, page, "done.json"));
  const sweepUntilDone = async (page: string, at: number) => {
    finisher.sweep(at);
    for (let i = 0; i < 100 && !done(page); i++) await Bun.sleep(10);
  };
  meeting("companion", true);
  meeting("open", false);
  const now = Date.now();
  finisher.sweep(now + 10_000);
  await Bun.sleep(20);
  expect(["companion", "open"].filter(done)).toEqual([]); // within the leave's grace; captions a moment ago
  await sweepUntilDone("companion", now + 31_000);
  expect(["companion", "open"].filter(done)).toEqual(["companion"]); // the leave's grace is over; the other's captions are half a minute old
  finisher.sweep(now + 5 * 60_000);
  await Bun.sleep(20);
  expect(done("open")).toBe(false); // its captions are 5 min old
  await sweepUntilDone("open", now + SILENT_MS + 1_000);
  for (const page of ["companion", "open"]) {
    const dir = join(callsDir, page);
    expect([page, json(join(dir, "done.json"))]).toMatchObject([page, { status: "published", turns: 1, sttGaps: 0 }]);
    expect([page, json(join(dir, "transcript.json")).turns.map((t: { speakerName: string; text: string }) => [t.speakerName, t.text])]).toEqual([page, [["Room 5A", "Коллеги, давайте начинать."]]]);
    expect([page, json(join(dir, "debug.json")).noAudio]).toEqual([page, true]);
  }
  expect(sent).toBe(0);
  // The lobby's preview is no audio of the call: deleted as unused. A call with no stream at all has nothing to prune.
  expect(pcmFiles(join(callsDir, "companion"))).toEqual([]);
  expect(json(join(callsDir, "companion", "audio-pruned.json"))).toMatchObject({ streams: ["self-1"], bytes: 3 * 64_000 });
  expect(existsSync(join(callsDir, "open", "audio-pruned.json"))).toBe(false);
  expect(logs.filter((l) => l.startsWith("kept all audio"))).toEqual([]);
  expect(logs).toContain("deleted the audio of 1 unused stream(s) of companion (0 MB): self-1");
  // The meetings list: both ready, the one left at its leave, the other a minute after its last caption.
  const listed = listCalls(callsDir, 10, { current: null, queued: [], selfName: "Vadim Test" });
  expect(listed.map((c) => [c.id, c.status, c.startedAt, c.endedAt, c.durationMs, c.participants])).toEqual([
    ["companion", "ready", T0 + 10_000, T0 + 40_000, 35_000, ["Vadim Test", "Room 5A"]],
    ["open", "ready", T0 + 10_000, T0 + 22_300 + 60_000, 72_300, ["Vadim Test", "Room 5A"]],
  ]);
});

test("a laptop's sleep is neither silence nor a leave's grace: the calls open over it are finished for what happened after the wake", async () => {
  // Found in the audit 2026-09-29: the first sweep after a sleep of ten minutes or more finished every open call, a
  // live one included (split into parts), and one left just before the lid closed lost the batches still in flight.
  const callsDir = join(root, "suspend", "calls");
  const logs: string[] = [];
  const disk = { critical: () => false, markFull: () => {} };
  const ingest = new Ingest({ callsDir, disk, log: (l) => logs.push(l) });
  const finisher = new Finisher({ callsDir, config: () => ({ apiKey: "key", selfName: "Vadim Test", language: "ru" }), run: async () => result(), ingest, disk, log: (l) => logs.push(l), sweepMs: 15_000 });
  const now = Date.now();
  const wake = now + 2 * 3600_000;
  const done = (page: string) => existsSync(join(callsDir, page, "done.json"));
  for (const page of ["live", "left", "woken"]) callDir(callsDir, page);
  ingest.activity.set("live", { lastVoice: now - 5 * 60_000, endedAt: null, endedT: null }); // silent for 5 min at the lid's close
  ingest.activity.set("left", { lastVoice: now - 60_000, endedAt: now - 10_000, endedT: T0 + 60_000 }); // left 10 s before it
  ingest.activity.set("woken", { lastVoice: now - 60_000, endedAt: null, endedT: null });
  finisher.sweep(now);
  ingest.activity.get("woken")!.lastVoice = wake - 1_000; // a batch that arrived after the wake, before the first sweep
  finisher.sweep(wake);
  await Bun.sleep(20);
  expect(["live", "left", "woken"].filter(done)).toEqual([]);
  expect(logs).toContain("the service was suspended for about 120 min (the laptop slept): the open calls' silence and grace resume from before it");
  expect(ingest.activity.get("live")!.lastVoice).toBe(wake - 5 * 60_000 - 15_000); // the sleep left out, less a sweep period
  expect(ingest.activity.get("woken")!.lastVoice).toBe(wake - 1_000); // set after the wake: as it was
  // From the wake on, time counts again: the rest of the leave's grace runs out first, the live call's silence later.
  let t = wake;
  const sweepUntil = async (until: number) => {
    for (t += 15_000; t <= until; t += 15_000) finisher.sweep(t);
    await Bun.sleep(30);
  };
  await sweepUntil(wake + 30_000);
  expect(["live", "left", "woken"].filter(done)).toEqual(["left"]);
  await sweepUntil(wake + 4 * 60_000);
  expect(["live", "left", "woken"].filter(done)).toEqual(["left"]);
  await sweepUntil(wake + 6 * 60_000);
  expect(["live", "left", "woken"].filter(done)).toEqual(["live", "left"]);
  expect(logs.filter((l) => l.startsWith("the service was suspended"))).toHaveLength(1);
});

test("a laptop's sleep during a break keeps the tab's report of being in the call: the call is not closed at the wake", async () => {
  const callsDir = join(root, "in-call-suspend", "calls");
  const disk = { critical: () => false, markFull: () => {} };
  const ingest = new Ingest({ callsDir, disk, log: () => {} });
  let runs = 0;
  const run: RunPipeline = async () => (runs++, result());
  const finisher = new Finisher({ callsDir, config: () => ({ apiKey: "key", selfName: "Vadim Test", language: "ru" }), run, ingest, disk, log: () => {}, sweepMs: 15_000 });
  const now = Date.now();
  expect(ingest.handleEvent({ page: "page-1", t: now - 40 * 60_000, name: "call.joined", data: {} }).status).toBe(200);
  expect(ingest.handleEvent(health("page-1", now - 30_000)).status).toBe(200);
  silentBatch(ingest, "page-1");
  ingest.activity.get("page-1")!.lastVoice = now - 12 * 60_000; // twelve minutes into a break when the lid closed
  finisher.sweep(now);
  const wake = now + 2 * 3600_000;
  finisher.sweep(wake); // before the tab, asleep too, has reported or sent anything again
  await Bun.sleep(20);
  expect(runs).toBe(0);
  // It never reports again (the call did not survive the sleep): finished once its last report is too old.
  for (let t = wake + 15_000; t <= wake + 105_000; t += 15_000) finisher.sweep(t);
  await Bun.sleep(20);
  expect(runs).toBe(0);
  finisher.sweep(wake + 120_000);
  for (let i = 0; i < 50 && runs === 0; i++) await Bun.sleep(10);
  expect(runs).toBe(1);
});

// 2 s batches of one stream through ingest, from `fromMs` (page time) for `seconds`: speech (voice()) or digital
// silence. Returns the next seq.
function stretch(ingest: Ingest, page: string, key: string, seq: number, fromMs: number, seconds: number, voiced: boolean): number {
  const pcm = voiced ? voice(seconds, key.startsWith("self") ? 140 : 190) : new Int16Array(seconds * SR);
  for (let i = 0; i < pcm.length; i += 2 * SR, seq++) {
    const part = pcm.subarray(i, i + 2 * SR);
    const rms: number[] = [];
    for (let w = 0; w < part.length; w += 1600) {
      let sum = 0;
      for (let j = w; j < w + 1600; j++) sum += (part[j]! / 32768) ** 2;
      rms.push(Math.round(Math.sqrt(sum / 1600) * 1e5) / 1e5);
    }
    const meta = { page, key, kind: key.replace(/-\d+$/u, ""), seq, sampleRate: SR, t0: fromMs + (i / SR) * 1000, samples: part.length, rms };
    expect(ingest.handlePcm(meta, new Uint8Array(part.buffer, part.byteOffset, part.byteLength)).status).toBe(200);
  }
  return seq;
}

test("a call rejoined in the same tab after a night or a weekend asleep: the meeting after the wake is the next part, transcribed", async () => {
  // Found in review 2026-09-29: yesterday's (or Friday's) call left open with the lid closed, the old tab rejoined on
  // waking into the same recurring link. The whole hole was laid out, the part cut at 12 h, and the meeting after the
  // wake never reached the list, the database or search; its audio expired three days later.
  for (const hours of [16, 66]) {
    const { callsDir, ingest, logs, finisher } = finisherFor(`night-${hours}`, (dir, options) => processCall(dir, { ...options, transcribe: stub }));
    const page = "standup";
    const ok = (r: Response) => expect(r.status).toBe(200);
    const wake = T0 + hours * 3600_000;
    ok(ingest.handleEvent({ page, t: T0 - 500, name: "call.joined", data: { code: "abc-defg-hij", title: "Meet – Daily", selfName: "Vadim Test" } }));
    ok(ingest.handleEvent({ page, t: T0 - 400, name: "roster", data: { names: ["Vadim Test", "Anna Test"] } }));
    ok(ingest.handleEvent({ page, t: T0 - 300, name: "call.language", data: { language: "en" } }));
    // Before the sleep Anna speaks for 30 s; on waking Meet drops the call, and the Rejoin 20 s later opens the next
    // meeting in the same directory (the relay states the language in force: none), Boris joins it, the user renames
    // it, Anna speaks for 30 s, then Leave.
    let self = stretch(ingest, page, "self-1", 0, T0, 30, false);
    let anna = stretch(ingest, page, "source-2", 0, T0, 30, true);
    self = stretch(ingest, page, "self-1", self, wake, 20, false);
    anna = stretch(ingest, page, "source-2", anna, wake, 20, false);
    ok(ingest.handleEvent({ page, t: wake + 5_000, name: "call.ended", data: { reason: "control_gone" } }));
    ok(ingest.handleEvent({ page, t: wake + 20_000, name: "call.joined", data: { code: "abc-defg-hij", title: "Meet – Daily", selfName: "Vadim Test" } }));
    ok(ingest.handleEvent({ page, t: wake + 20_000, name: "call.language", data: { language: null } }));
    ok(ingest.handleEvent({ page, t: wake + 25_000, name: "roster", data: { names: ["Vadim Test", "Anna Test", "Boris Test"] } }));
    ok(ingest.handleEvent({ page, t: wake + 40_000, name: "call.title", data: { title: "Monday standup" } }));
    stretch(ingest, page, "self-1", self, wake + 20_000, 36, false);
    stretch(ingest, page, "source-2", anna, wake + 20_000, 30, true);
    ok(ingest.handleEvent({ page, t: wake + 56_000, name: "call.ended", data: { reason: "user" } }));

    await finisher.finish(page);
    const before = join(callsDir, `${page}~1`);
    const after = join(callsDir, page);
    expect([hours, json(join(before, "done.json"))]).toMatchObject([hours, { status: "published", part: 1 }]);
    expect(json(join(before, "debug.json"))).toMatchObject({ callEndMs: T0 + 30_000, callEnd: { by: "page_gap", next: { from: wake + 20_000, byJoin: true } } });
    const first = json(join(before, "transcript.json")) as Transcript;
    expect([first.duration, first.turns.length > 0, first.turns.every((t) => t.endTime <= 31)]).toEqual([1, true, true]);
    // Its own title, language and people: the Rejoin's language, the rename and Boris belong to the meeting after the wake.
    expect([first.title, first.language, first.participants.map((p) => p.name)]).toEqual(["Daily", "en", ["Vadim Test", "Anna Test"]]);
    // The rest of the call went on as part 2: its own events, and the audio from the Rejoin on, bytes and all.
    expect(json(join(after, "part.json"))).toEqual({ part: 2, previous: `${page}~1` });
    expect(existsSync(join(after, "done.json")) || existsSync(join(before, ".next-part"))).toBe(false);
    const events = readFileSync(join(after, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e) => [e.name, e.t])).toEqual([
      ["roster", T0 - 400], ["call.joined", wake + 20_000], ["call.language", wake + 20_000], ["roster", wake + 25_000], ["call.title", wake + 40_000], ["call.ended", wake + 56_000],
    ]);
    const lines = readFileSync(join(after, "source-2.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect([lines.length, lines[0].t0, lines.map((b) => b.offset)]).toEqual([15, wake + 20_000, lines.map((_, k) => k * 64_000)]);
    const old = readFileSync(join(before, "source-2.pcm"));
    const oldLine = readFileSync(join(before, "source-2.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((b) => b.t0 === wake + 20_000);
    expect(readFileSync(join(after, "source-2.pcm")).equals(old.subarray(oldLine.offset, oldLine.offset + 15 * 64_000))).toBe(true);
    expect(logs).toContain(`${page} goes on as part 2 from ${new Date(wake + 20_000).toISOString()} (the part before, ended at ${new Date(T0 + 30_000).toISOString()}, kept as ${page}~1)`);
    // The next sweep finds it left long ago, and it is published on its own: the meeting after the wake.
    expect(ingest.activityOf(page).endedAt).not.toBeNull();
    await finisher.finish(page);
    const second = json(join(after, "transcript.json")) as Transcript;
    expect(json(join(after, "done.json"))).toMatchObject({ status: "published", part: 2 });
    expect([second.id, second.title, second.meetingDate, second.language]).toEqual([`google-meet-catcher:${page}-part2`, "Monday standup", new Date(wake + 20_000).toISOString(), "ru"]);
    expect(second.participants.map((p) => p.name)).toEqual(["Vadim Test", "Anna Test", "Boris Test"]);
    expect([second.duration, second.turns.length > 0, second.turns.every((t) => t.startTime >= 0 && t.endTime <= 37)]).toEqual([1, true, true]);
    expect(listCalls(callsDir, 10, { current: null, queued: [], selfName: "Vadim Test", now: Date.now() }).map((c) => [c.id, c.part, c.status, c.endedAt]))
      .toEqual([[page, 2, "ready", wake + 56_000], [`${page}~1`, 1, "ready", T0 + 30_000]]);
  }
});

test("a meeting after the wake longer than the one before the sleep takes the audio file whole; each part is transcribed from its own", async () => {
  // Found in review 2026-09-29: the next part's audio was copied whole, synchronously, and the part before kept a copy
  // of all of it until retention. Now the smaller side is copied: here the 30 s before the sleep.
  const { callsDir, ingest, finisher } = finisherFor("handed-over", (dir, options) => processCall(dir, { ...options, transcribe: stub }));
  const page = "standup";
  const ok = (r: Response) => expect(r.status).toBe(200);
  const wake = T0 + 16 * 3600_000;
  ok(ingest.handleEvent({ page, t: T0 - 500, name: "call.joined", data: { code: "abc-defg-hij", title: "Meet – Daily", selfName: "Vadim Test" } }));
  let self = stretch(ingest, page, "self-1", 0, T0, 30, false);
  let anna = stretch(ingest, page, "source-2", 0, T0, 30, true);
  self = stretch(ingest, page, "self-1", self, wake, 20, false);
  anna = stretch(ingest, page, "source-2", anna, wake, 20, false);
  ok(ingest.handleEvent({ page, t: wake + 20_000, name: "call.joined", data: { code: "abc-defg-hij", title: "Meet – Daily", selfName: "Vadim Test" } }));
  stretch(ingest, page, "self-1", self, wake + 20_000, 46, false);
  stretch(ingest, page, "source-2", anna, wake + 20_000, 40, true);
  ok(ingest.handleEvent({ page, t: wake + 66_000, name: "call.ended", data: { reason: "user" } }));
  const file = join(callsDir, page, "source-2.pcm");
  const [inode, bytes] = [statSync(file).ino, statSync(file).size];

  await finisher.finish(page);
  const before = join(callsDir, `${page}~1`);
  const after = join(callsDir, page);
  expect(json(join(before, "done.json"))).toMatchObject({ status: "published", part: 1 });
  // The part after the wake has the file itself, its lines where they were; the part before a copy of its own 30 s.
  expect([statSync(join(after, "source-2.pcm")).ino, statSync(join(after, "source-2.pcm")).size, statSync(join(after, "source-2.pcm")).nlink]).toEqual([inode, bytes, 1]);
  const lines = (dir: string) => readFileSync(join(dir, "source-2.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect([lines(after).length, lines(after)[0].offset]).toEqual([20, 15 * 64_000]);
  expect([statSync(join(before, "source-2.pcm")).size, lines(before).every((b) => b.t0 < wake + 20_000)]).toEqual([15 * 64_000, true]);
  expect(readdirSync(before).filter((f) => f.startsWith("."))).toEqual([]);
  const first = json(join(before, "transcript.json")) as Transcript;
  expect([first.turns.length > 0, first.turns.every((t) => t.endTime <= 31)]).toEqual([true, true]);

  await finisher.finish(page);
  const second = json(join(after, "transcript.json")) as Transcript;
  expect(json(join(after, "done.json"))).toMatchObject({ status: "published", part: 2 });
  expect([second.turns.length > 0, second.turns.every((t) => t.startTime >= 0 && t.endTime <= 47)]).toEqual([true, true]);
  const speech = (dir: string) => (json(join(dir, "debug.json")).channels as { channel: string; speechSeconds: number }[]).find((c) => c.channel === "source-2")!.speechSeconds;
  expect([speech(before), speech(after)]).toEqual([29.8, 39.6]); // each part laid out from its own bytes: 30 s, then 40 s
});

test("a call Meet came back to by itself after a night asleep, then left: the part after the wake ends at that leave", async () => {
  // Found in review 2026-09-29: the part after the wake was seeded with its own leave first, before the join it carried,
  // where it stood for nothing: the part counted as not left, was finished only after ten minutes of silence, was
  // listed as recording, and ran on to its last sign.
  const { callsDir, ingest, finisher } = finisherFor("night-came-back", (dir, options) => processCall(dir, { ...options, transcribe: stub }));
  const page = "standup";
  const ok = (r: Response) => expect(r.status).toBe(200);
  const wake = T0 + 16 * 3600_000;
  ok(ingest.handleEvent({ page, t: T0 - 500, name: "call.joined", data: { code: "abc-defg-hij", title: "Meet – Daily", selfName: "Vadim Test" } }));
  ok(ingest.handleEvent({ page, t: T0 - 400, name: "roster", data: { names: ["Vadim Test", "Anna Test"] } }));
  // Anna speaks for 30 s before the sleep and for 30 s after the wake (no Rejoin: Meet kept the call), then Leave.
  const self = stretch(ingest, page, "self-1", 0, T0, 30, false);
  const anna = stretch(ingest, page, "source-2", 0, T0, 30, true);
  stretch(ingest, page, "self-1", self, wake, 30, false);
  stretch(ingest, page, "source-2", anna, wake, 30, true);
  ok(ingest.handleEvent({ page, t: wake + 31_000, name: "call.ended", data: { reason: "user" } }));

  await finisher.finish(page);
  const after = join(callsDir, page);
  expect(json(join(callsDir, `${page}~1`, "debug.json"))).toMatchObject({ callEndMs: T0 + 30_000, callEnd: { by: "page_gap", next: { from: wake, byJoin: false } } });
  expect(readFileSync(join(after, "events.jsonl"), "utf8").trim().split("\n").map((l) => { const e = JSON.parse(l); return [e.name, e.t]; }))
    .toEqual([["call.joined", wake], ["roster", T0 - 400], ["call.ended", wake + 31_000]]);
  // Left: due after the leave's grace, listed as over, and ended at the leave.
  expect(ingest.activityOf(page).endedAt).not.toBeNull();
  expect(listCalls(callsDir, 10, { current: null, queued: [], selfName: "Vadim Test", now: Date.now() }).map((c) => [c.id, c.status]))
    .toEqual([[page, "processing"], [`${page}~1`, "ready"]]);
  await finisher.finish(page);
  expect(json(join(after, "done.json"))).toMatchObject({ status: "published", part: 2 });
  expect(json(join(after, "debug.json"))).toMatchObject({ callStartMs: wake, callEndMs: wake + 30_000, callEnd: { by: "leave" } });
});

test("another meeting joined in the same tab: the one before is finished at that join with its own people, the other goes on as a meeting of its own", async () => {
  // Found in the audit 2026-09-29 (recording-path#5): Meet moves a tab from one meeting to the next without a page load,
  // so the page id stays. The second meeting's join went into the first one's directory: the two were one call under
  // the first one's title and code, with one set of notes, published only after the second one ended.
  let runs = 0;
  let during: (() => void) | null = null;
  const { callsDir, ingest, logs, finisher } = finisherFor("same-tab", async (dir, options) => {
    runs++;
    during?.();
    return processCall(dir, { ...options, transcribe: stub });
  });
  const page = "tab";
  const ok = (r: Response) => expect(r.status).toBe(200);
  const event = (t: number, name: string, data: Record<string, unknown> = {}) => ok(ingest.handleEvent({ page, t, name, data }));
  const B = T0 + 5 * 60_000;
  // Meeting A: the user and Anna, who speaks for 30 s; then Leave.
  event(T0 - 500, "call.joined", { code: "abc-defg-hij", title: "Meet – Weekly sync", selfName: "Vadim Test" });
  event(T0 - 400, "meet.device", { d: "spaces/aaa/devices/1", name: "Anna Test", state: 1 });
  event(T0 - 300, "roster", { names: ["Vadim Test", "Anna Test"], devices: { "spaces/aaa/devices/1": "Anna Test" } });
  let self = stretch(ingest, page, "self-1", 0, T0, 30, false);
  stretch(ingest, page, "source-2", 0, T0, 30, true);
  event(T0 + 32_000, "call.ended", { reason: "control_gone" });
  // Meet moves the tab on to meeting B: Boris is reported before the join is detected (and Anna's report is resent),
  // the relay states the language, and Boris speaks. B goes on: nobody leaves it.
  event(B - 1_000, "meet.device", { d: "spaces/bbb/devices/7", name: "Boris Test", state: 1 });
  event(B - 900, "meet.device", { d: "spaces/aaa/devices/1", name: "Anna Test", state: 1, resent: 1 });
  event(B, "call.joined", { code: "xyz-abcd-efg", title: "Meet – Design review", selfName: "Vadim Test" });
  event(B, "call.language", { language: null });
  event(B + 500, "roster", { names: ["Vadim Test", "Boris Test"], devices: { "spaces/bbb/devices/7": "Boris Test" } });
  self = stretch(ingest, page, "self-1", self, B, 20, false);
  let boris = stretch(ingest, page, "source-3", 0, B, 20, true);

  // After that join A is over although B still speaks (here two minutes on: the synthetic audio arrived days after its
  // time, as a replayed backlog would, which the finisher waits out): it is finished, cut at the join. What B says
  // while A is finished is B's and does not hold A back.
  during = () => { boris = stretch(ingest, page, "source-3", boris, B + 20_000, 4, true); };
  const before = join(callsDir, `${page}~1`);
  await Bun.sleep(5); // a batch received in the finish's first millisecond would count as arrived while it ran
  finisher.sweep(Date.now() + 121_000);
  for (let i = 0; i < 300 && !existsSync(join(before, "done.json")); i++) await Bun.sleep(10);
  expect(runs).toBe(1);
  expect(json(join(before, "done.json"))).toMatchObject({ status: "published", part: 1 });
  expect(json(join(before, "debug.json"))).toMatchObject({ callEndMs: T0 + 37_000, callEnd: { by: "leave", next: { from: B, byJoin: true, newMeeting: true } } });
  const first = json(join(before, "transcript.json")) as Transcript;
  expect([first.title, first.meetingLink, first.duration, first.participants.map((p) => p.name)]).toEqual(["Weekly sync", "https://meet.google.com/abc-defg-hij", 1, ["Vadim Test", "Anna Test"]]);
  expect([first.turns.length > 0, first.turns.every((t) => t.endTime <= 38 && t.speakerName === "Anna Test")]).toEqual([true, true]);
  // B goes on in the page's directory: a meeting of its own (the page's part 2, its own part 1), with its own events
  // only, and its audio from its join on.
  const after = join(callsDir, page);
  expect(json(join(after, "part.json"))).toEqual({ part: 2, meetingPart: 1, previous: `${page}~1` });
  expect(readFileSync(join(after, "events.jsonl"), "utf8").trim().split("\n").map((l) => { const e = JSON.parse(l); return [e.name, e.t]; }))
    .toEqual([["meet.device", B - 1_000], ["call.joined", B], ["call.language", B], ["roster", B + 500]]);
  expect(readFileSync(join(after, "source-3.jsonl"), "utf8").trim().split("\n")).toHaveLength(12);
  expect(existsSync(join(after, "source-2.jsonl"))).toBe(false);
  // Boris's stream, which A did not use, is not kept in A's directory for what he said during A's finish: that is B's.
  // None of its lines were A's, so B took its file whole (ingest.ts handOver) and it left A's directory altogether.
  expect([existsSync(join(before, "source-3.pcm")), existsSync(join(before, "source-3.jsonl")), json(join(before, "audio-pruned.json")).streams])
    .toEqual([false, false, []]);
  expect([statSync(join(after, "source-3.pcm")).nlink, readdirSync(before).filter((f) => f.startsWith("."))]).toEqual([1, []]);
  expect(logs).toContain(`${page} goes on as part 2, another meeting joined in the same tab, from ${new Date(B).toISOString()} (the part before, ended at ${new Date(T0 + 37_000).toISOString()}, kept as ${page}~1)`);
  expect(listCalls(callsDir, 10, { current: null, queued: [], selfName: "Vadim Test", now: Date.now() }).map((c) => [c.id, c.part, c.status, c.title]))
    .toEqual([[page, 2, "recording", "Design review"], [`${page}~1`, 1, "ready", "Weekly sync"]]);
  expect(ingest.activityOf(page)).toMatchObject({ endedAt: null, joined: true, otherMeeting: null });

  // B ends: it is published as itself, not as "Weekly sync (part 2)", and Boris is named (the only other person).
  event(B + 30_000, "call.ended", { reason: "user" });
  during = null;
  await finisher.finish(page);
  const second = json(join(after, "transcript.json")) as Transcript;
  expect(json(join(after, "done.json"))).toMatchObject({ status: "published", part: 2 });
  expect([second.id, second.title, second.meetingLink, second.meetingDate]).toEqual([`google-meet-catcher:${page}-part2`, "Design review", "https://meet.google.com/xyz-abcd-efg", new Date(B).toISOString()]);
  expect(second.participants.map((p) => p.name)).toEqual(["Vadim Test", "Boris Test"]);
  expect([second.turns.length > 0, second.turns.every((t) => t.speakerName === "Boris Test")]).toEqual([true, true]);
});

test("another meeting joined in the same tab once the one before was finished, its lobby heard first: that lobby is no part of the one before", async () => {
  // The microphone's preview in the next meeting's lobby (the room, a word) reopens the finished page before that
  // meeting's join is seen, as the call before it going on. Cut at the join, that stretch was published as "Weekly sync
  // (part 2)" with the first meeting's people, and Meet's report of the next meeting's people, made before the join,
  // stayed with it.
  const { callsDir, ingest, logs, finisher } = finisherFor("same-tab-lobby", (dir, options) => processCall(dir, { ...options, transcribe: stub }));
  const page = "tab";
  const event = (t: number, name: string, data: Record<string, unknown> = {}) => expect(ingest.handleEvent({ page, t, name, data }).status).toBe(200);
  const B = T0 + 5 * 60_000;
  event(T0 - 500, "call.joined", { code: "abc-defg-hij", title: "Meet – Weekly sync", selfName: "Vadim Test" });
  event(T0 - 400, "meet.device", { d: "spaces/aaa/devices/1", name: "Anna Test", state: 1 });
  event(T0 - 300, "roster", { names: ["Vadim Test", "Anna Test"], devices: { "spaces/aaa/devices/1": "Anna Test" } });
  let self = stretch(ingest, page, "self-1", 0, T0, 30, false);
  stretch(ingest, page, "source-2", 0, T0, 30, true);
  event(T0 + 32_000, "call.ended", { reason: "control_gone" });
  await finisher.finish(page);
  expect(json(join(callsDir, page, "done.json"))).toMatchObject({ status: "published", part: 1 });

  self = stretch(ingest, page, "self-1", self, B - 10_000, 10, true); // the lobby
  expect(logs).toContain(`reopened ${page} as part 2 (earlier part kept as ${page}~1)`);
  event(B - 1_000, "meet.device", { d: "spaces/bbb/devices/7", name: "Boris Test", state: 1 });
  event(B, "call.joined", { code: "xyz-abcd-efg", title: "Meet – Design review", selfName: "Vadim Test" });
  event(B, "call.language", { language: null });
  event(B + 500, "roster", { names: ["Vadim Test", "Boris Test"] });
  self = stretch(ingest, page, "self-1", self, B, 20, false);
  stretch(ingest, page, "source-3", 0, B, 20, true);
  await Bun.sleep(5); // a batch received in the finish's first millisecond would count as arrived while it ran
  finisher.sweep(Date.now() + 121_000);
  const lobby = join(callsDir, `${page}~2`);
  for (let i = 0; i < 300 && !existsSync(join(lobby, "done.json")); i++) await Bun.sleep(10);
  // Nothing of a call happened in it: it ends where it starts, and the next meeting keeps its number.
  expect(json(join(lobby, "done.json"))).toMatchObject({ status: "empty", part: 2 });
  // Its audio (the lobby, and the microphone from the next meeting's join until the split, which the next part has a
  // copy of; Boris's stream, none of whose lines were its own, went to the next meeting whole: ingest.ts handOver) is
  // no pipeline miss to keep for ever: it goes with an empty call's retention. Found in review 2026-09-29.
  expect([readdirSync(lobby).filter((f) => f.endsWith(".pcm")).sort(), audioVerdict(audioFacts(lobby), T0 + 400 * 24 * 3600_000)])
    .toEqual([["self-1.pcm"], { keep: false, why: "retention (empty call)", startMs: B - 10_000 }]);
  expect(json(join(callsDir, page, "part.json"))).toEqual({ part: 2, meetingPart: 1, previous: `${page}~2` });
  expect(readFileSync(join(callsDir, page, "events.jsonl"), "utf8").trim().split("\n").map((l) => { const e = JSON.parse(l); return [e.name, e.t]; }))
    .toEqual([["meet.device", B - 1_000], ["call.joined", B], ["call.language", B], ["roster", B + 500]]);
  expect(listCalls(callsDir, 10, { current: null, queued: [], selfName: "Vadim Test", now: Date.now() }).map((c) => [c.id, c.part, c.status, c.title]))
    .toEqual([[page, 2, "recording", "Design review"], [`${page}~1`, 1, "ready", "Weekly sync"]]);
  event(B + 30_000, "call.ended", { reason: "user" });
  await finisher.finish(page);
  const second = json(join(callsDir, page, "transcript.json")) as Transcript;
  expect([second.id, second.title, second.participants.map((p) => p.name)]).toEqual([`google-meet-catcher:${page}-part2`, "Design review", ["Vadim Test", "Boris Test"]]);
});

test("another meeting whose first voice reaches us before its join, once the one before was finished: a meeting of its own all the same", async () => {
  // Found in review 2026-09-29: muted in the next meeting's lobby, its first voiced batch reached the daemon before its
  // join (an outage replayed the tab's audio before its events). The page reopened as the meeting before going on, the
  // join carried dated after the next meeting's own, and no change was seen: that meeting was published as "Weekly sync
  // (part 2)", with the first meeting's people.
  const { callsDir, ingest, logs, finisher } = finisherFor("same-tab-voice-first", (dir, options) => processCall(dir, { ...options, transcribe: stub }));
  const page = "tab";
  const event = (t: number, name: string, data: Record<string, unknown> = {}) => expect(ingest.handleEvent({ page, t, name, data }).status).toBe(200);
  const B = T0 + 5 * 60_000;
  event(T0 - 500, "call.joined", { code: "abc-defg-hij", title: "Meet – Weekly sync", selfName: "Vadim Test" });
  event(T0 - 400, "meet.device", { d: "spaces/aaa/devices/1", name: "Anna Test", state: 1 });
  event(T0 - 300, "roster", { names: ["Vadim Test", "Anna Test"], devices: { "spaces/aaa/devices/1": "Anna Test" } });
  event(T0 - 200, "meet.captions_sub", { state: "live", label: "captions", id: 7, sub: 1 });
  const self = stretch(ingest, page, "self-1", 0, T0, 30, false);
  stretch(ingest, page, "source-2", 0, T0, 30, true);
  event(T0 + 32_000, "call.ended", { reason: "control_gone" });
  await finisher.finish(page);
  expect(json(join(callsDir, page, "done.json"))).toMatchObject({ status: "published", part: 1 });

  // Meeting B, joined muted: Boris speaks from 4 s on. The tab's audio reaches us first, then its events.
  stretch(ingest, page, "self-1", self, B, 30, false); // silence, ignored: the page is finished
  stretch(ingest, page, "source-3", 0, B + 4_000, 20, true);
  expect(logs).toContain(`reopened ${page} as part 2 (earlier part kept as ${page}~1)`);
  event(B - 1_000, "meet.device", { d: "spaces/bbb/devices/7", name: "Boris Test", state: 1 });
  event(B, "call.joined", { code: "xyz-abcd-efg", title: "Meet – Design review", selfName: "Vadim Test" });
  event(B, "call.language", { language: null });
  event(B + 500, "roster", { names: ["Vadim Test", "Boris Test"], devices: { "spaces/bbb/devices/7": "Boris Test" } });
  expect(logs).toContain(`${page} joined another meeting (xyz-abcd-efg) in the same tab: the call before it is finished, and this meeting becomes a part of its own`);
  await Bun.sleep(5); // a batch received in the finish's first millisecond would count as arrived while it ran
  finisher.sweep(Date.now() + 121_000);
  const reopened = join(callsDir, `${page}~2`);
  for (let i = 0; i < 300 && !existsSync(join(reopened, "done.json")); i++) await Bun.sleep(10);
  // Nothing of the part voice reopened was before that join: it is empty, and B goes on alone, keeping its number.
  expect(json(join(reopened, "done.json"))).toMatchObject({ status: "empty", part: 2 });
  expect(json(join(reopened, "debug.json"))).toMatchObject({ reason: "another meeting was joined before it", callEnd: { next: { from: B, byJoin: true, newMeeting: true } } });
  expect(json(join(callsDir, page, "part.json"))).toEqual({ part: 2, meetingPart: 1, previous: `${page}~2` });
  expect(readFileSync(join(callsDir, page, "events.jsonl"), "utf8").trim().split("\n").map((l) => { const e = JSON.parse(l); return [e.name, e.t]; }))
    .toEqual([["meet.device", B - 1_000], ["call.joined", B], ["call.language", B], ["roster", B + 500]]);
  expect(readFileSync(join(callsDir, page, "source-3.jsonl"), "utf8").trim().split("\n")).toHaveLength(10);
  // B is listed as itself, and is not cut again at the next finish.
  expect(listCalls(callsDir, 10, { current: null, queued: [], selfName: "Vadim Test", now: Date.now() }).map((c) => [c.id, c.part, c.status, c.title]))
    .toEqual([[page, 2, "recording", "Design review"], [`${page}~1`, 1, "ready", "Weekly sync"]]);
  event(B + 30_000, "call.ended", { reason: "user" });
  await finisher.finish(page);
  const second = json(join(callsDir, page, "transcript.json")) as Transcript;
  expect(json(join(callsDir, page, "done.json"))).toMatchObject({ status: "published", part: 2 });
  expect([second.id, second.title, second.meetingDate, second.participants.map((p) => p.name)])
    .toEqual([`google-meet-catcher:${page}-part2`, "Design review", new Date(B).toISOString(), ["Vadim Test", "Boris Test"]]);
  expect([second.turns.length > 0, second.turns.every((t) => t.speakerName === "Boris Test")]).toEqual([true, true]);
});

test("a join to another meeting that arrives while the call before it is finished: finished again, cut at that join", async () => {
  let runs = 0;
  const page = "tab";
  const { callsDir, ingest, logs, finisher } = finisherFor("same-tab-meanwhile", async (dir, options) => {
    const result = await processCall(dir, { ...options, transcribe: stub });
    if (++runs === 1) expect(ingest.handleEvent({ page, t: T0 + 60_000, name: "call.joined", data: { code: "xyz-abcd-efg", title: "Meet – Design review" } }).status).toBe(200);
    return result;
  });
  expect(ingest.handleEvent({ page, t: T0 - 500, name: "call.joined", data: { code: "abc-defg-hij", title: "Meet – Weekly sync", selfName: "Vadim Test" } }).status).toBe(200);
  stretch(ingest, page, "source-2", 0, T0, 30, true);
  expect(ingest.handleEvent({ page, t: T0 + 32_000, name: "call.ended", data: {} }).status).toBe(200);
  await Bun.sleep(5); // a batch received in the finish's first millisecond would count as arrived while it ran
  await finisher.finish(page);
  expect(existsSync(join(callsDir, page, "done.json"))).toBe(false);
  expect(logs).toContain(`another meeting was joined in the same tab while ${page} was finished; it will be finished again, that meeting a part of its own`);
  await finisher.finish(page);
  expect(runs).toBe(2);
  expect(json(join(callsDir, `${page}~1`, "transcript.json")).title).toBe("Weekly sync");
  expect(json(join(callsDir, page, "part.json"))).toEqual({ part: 2, meetingPart: 1, previous: `${page}~1` });
  expect(existsSync(join(callsDir, page, "done.json"))).toBe(false);
});

test("voice arriving while a part is finished holds it back only when it is that part's own, not the next part's", async () => {
  // A call that went on after a night asleep and then moved on to another meeting in the same tab: its first part is
  // cut at the sleep, and while it was finished the other meeting spoke on. Each sweep ran the pipeline again, and the
  // part was published only once that meeting fell silent.
  let runs = 0;
  const next = { at: T0 + 5_000, from: T0 + 10_000, byJoin: true };
  const { callsDir, ingest, logs, finisher } = finisherFor("next-part-voice", async () => {
    runs++;
    expect(batch(ingest, "page-1", "source-5", 10, true).status).toBe(200); // at T0 + 20 s: the next part's
    return result({ next });
  });
  callDir(callsDir, "page-1");
  ingest.activity.set("page-1", { lastVoice: 0, endedAt: null });
  await finisher.finish("page-1");
  expect([runs, existsSync(join(callsDir, "page-1~1", "done.json"))]).toEqual([1, true]);
  expect(readFileSync(join(callsDir, "page-1", "source-5.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  // Nor does it keep the part's unused audio: the next part has that voice. Before, the stream stayed in both.
  expect(existsSync(join(callsDir, "page-1~1", "source-5.pcm"))).toBe(false);
  expect(logs.some((l) => l.startsWith("kept the audio"))).toBe(false);
  // The part's own voice still makes it finish again.
  const other = finisherFor("own-part-voice", async () => {
    expect(batch(other.ingest, "page-1", "source-6", 1, true).status).toBe(200); // at T0 + 2 s: this part's
    return result({ next });
  });
  callDir(other.callsDir, "page-1");
  other.ingest.activity.set("page-1", { lastVoice: 0, endedAt: null });
  await other.finisher.finish("page-1");
  expect(existsSync(join(other.callsDir, "page-1", "done.json"))).toBe(false);
  expect(other.logs).toContain("voice arrived while finishing page-1; it will be finished again with that included");
  expect(logs.some((l) => l.startsWith("voice arrived"))).toBe(false);
  // Nor is the next part's voice from before a leave of its own (the other meeting left too, at T0 + 60 s) this part's
  // backlog: it did not hold the part back either.
  const left = finisherFor("next-part-left", async () => {
    await Bun.sleep(2); // not in the finish's first millisecond, which counts as before the pipeline read
    expect(batch(left.ingest, "page-1", "source-5", 10, true).status).toBe(200); // at T0 + 20 s: the next part's
    return result({ next });
  });
  callDir(left.callsDir, "page-1");
  left.ingest.activity.set("page-1", { lastVoice: 0, endedAt: T0 + 60_000, endedT: T0 + 60_000 });
  await left.finisher.finish("page-1");
  expect(existsSync(join(left.callsDir, "page-1~1", "done.json"))).toBe(true);
  expect(left.logs.some((l) => l.startsWith("voice from before the leave"))).toBe(false);
});

test("a finish that cannot make the call's next part, or record this one, leaves the call as it was, to be tried again", async () => {
  for (const variant of ["prepare", "record"]) {
    const next = { at: T0 + 60_000, from: T0 + 20 * 3600_000, byJoin: true };
    const { callsDir, ingest, logs, finisher } = finisherFor(`next-fails-${variant}`, async () => result({ next }));
    const dir = callDir(callsDir, "page-1");
    if (variant === "prepare") ingest.prepareNext = () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };
    else mkdirSync(join(dir, "transcript.json")); // the transcript cannot be written
    await finisher.finish("page-1");
    expect([variant, readdirSync(callsDir), existsSync(join(dir, "done.json")), existsSync(join(dir, ".next-part"))]).toEqual([variant, ["page-1"], false, false]);
    expect(json(join(dir, "attempts.json"))).toMatchObject({ n: 1 });
    expect(logs.some((l) => l.startsWith("finish of page-1 failed (attempt 1), retrying in 1 min"))).toBe(true);
  }
});

test("a next part an attempt cut short left is dropped before the finish: a call found over after all is recorded without one", async () => {
  // A part recorded with a stale .next-part would take it up at the next start (ingest.ts recover()) as a phantom part.
  const { callsDir, logs, finisher } = finisherFor("stale-next", async () => result());
  const dir = callDir(callsDir, "page-1");
  mkdirSync(join(dir, ".next-part"));
  writeFileSync(join(dir, ".next-part", "part.json"), JSON.stringify({ part: 2, previous: "page-1~1" }));
  mkdirSync(join(dir, ".own-part"));
  writeFileSync(join(dir, ".own-part", "source-2.jsonl"), "");
  await finisher.finish("page-1");
  expect([readdirSync(callsDir), json(join(dir, "done.json")).status, existsSync(join(dir, ".next-part")), existsSync(join(dir, ".own-part"))]).toEqual([["page-1"], "published", false, false]);
  expect(logs).toContain("dropped the next part of page-1 an attempt cut short left (.next-part)");
});

test("the recorder takes up a next part a finish cut short left before it listens", async () => {
  const callsDir = join(root, "recover-at-start", "calls");
  const dir = callDir(callsDir, "page-1");
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  mkdirSync(join(dir, ".next-part"));
  writeFileSync(join(dir, ".next-part", "part.json"), JSON.stringify({ part: 2, previous: "page-1~1" }));
  const logs: string[] = [];
  const recorder = startRecorder({
    callsDir, port: 0, secret: null, config: () => ({ apiKey: null, selfName: "Vadim Test", language: "ru" }), log: (l) => logs.push(l),
    run: async () => { throw new Error("not run here"); }, timing: { sweepMs: 3600_000, retentionFirstMs: 3600_000 },
  });
  try {
    expect(readdirSync(callsDir).sort()).toEqual(["page-1", "page-1~1"]);
    expect(json(join(dir, "part.json"))).toEqual({ part: 2, previous: "page-1~1" });
    expect(await recorder.listening).toBeGreaterThan(0);
    expect(logs.findIndex((l) => l.startsWith("page-1 goes on as part 2"))).toBeLessThan(logs.findIndex((l) => l.startsWith("listening on")));
  } finally {
    recorder.stop();
  }
});

test("a finished part whose directory cannot be listed when its audio is pruned stays recorded: no attempt counted on the next part", async () => {
  // Found in review 2026-09-29: the check whether a call without audio had any stream to prune ran outside the prune's
  // own error handling, where nothing may throw once done.json is written.
  const next = { at: T0 + 60_000, from: T0 + 20 * 3600_000, byJoin: true };
  const { callsDir, ingest, logs, finisher } = finisherFor("prune-unlisted", async () => result({ next, noAudio: true, usedStreams: [] }));
  callDir(callsDir, "page-1");
  const moved = ingest.continueWith.bind(ingest);
  ingest.continueWith = (prepared) => {
    const at = moved(prepared);
    chmodSync(at, 0o300); // written to, never listed
    return at;
  };
  try {
    await finisher.finish("page-1");
  } finally {
    chmodSync(join(callsDir, "page-1~1"), 0o700);
  }
  expect(json(join(callsDir, "page-1~1", "done.json"))).toMatchObject({ status: "published" });
  expect(json(join(callsDir, "page-1", "part.json"))).toMatchObject({ part: 2, previous: "page-1~1" });
  expect(["page-1", "page-1~1"].filter((name) => existsSync(join(callsDir, name, "attempts.json")))).toEqual([]);
  expect(logs.find((l) => l.startsWith("could not delete unused audio of page-1:"))).toContain("EACCES");
  expect(logs.some((l) => l.startsWith("finished page-1: published"))).toBe(true);
});

test("a call that came back and was closed again while it was finished is finished again with that voice, none of it pruned", async () => {
  // rejoin: closed by Leave, then Rejoin in the same tab; silence: closed after ten silent minutes, then voice. Either
  // way a new stream speaks while the pipeline runs and the call is closed again (a new endedAt) before it returns.
  for (const variant of ["rejoin", "silence"]) {
    let runs = 0;
    const { callsDir, ingest, logs, finisher } = finisherFor(`back-${variant}`, async () => {
      if (++runs > 1) return result({ usedStreams: ["self-1", "source-2", "source-5"] });
      if (variant === "rejoin") expect(ingest.handleEvent({ page: "page-1", t: Date.now(), name: "call.joined", data: {} }).status).toBe(200);
      expect(batch(ingest, "page-1", "source-5", 0, true).status).toBe(200);
      expect(ingest.handleEvent({ page: "page-1", t: Date.now(), name: "call.ended", data: {} }).status).toBe(200);
      return result();
    });
    const dir = callDir(callsDir, "page-1");
    if (variant === "rejoin") expect(ingest.activityOf("page-1").endedAt).toBe(T0 + 60_000); // as sweep leaves it
    else ingest.activity.set("page-1", { lastVoice: 0, endedAt: null });
    await finisher.finish("page-1");
    expect([variant, readdirSync(dir).filter((f) => ["done.json", "attempts.json", "audio-pruned.json"].includes(f))]).toEqual([variant, []]);
    expect(pcmFiles(dir)).toEqual(["mix-1.pcm", "self-1.pcm", "source-2.pcm", "source-3.pcm", "source-5.pcm"]);
    expect(logs).toContain("voice arrived while finishing page-1; it will be finished again with that included");
    await finisher.finish("page-1"); // the next sweep: nothing changed during this run
    expect(runs).toBe(2);
    expect(json(join(dir, "done.json"))).toMatchObject({ status: "published" });
    expect(pcmFiles(dir)).toEqual(["self-1.pcm", "source-2.pcm", "source-5.pcm"]);
  }
});

test("a language chosen while the call was being finished is not dropped: the call is finished again in it", async () => {
  // Found in review 2026-09-25: English picked on Meet's "you left" screen while the pipeline already ran in Russian
  // was lost, and the list's English tag vanished once the Russian transcript was published.
  const languages: string[] = [];
  const { callsDir, ingest, logs, finisher } = finisherFor("language-while-finishing", async (dir) => {
    const language = latestLanguage(dir) ?? "ru";
    languages.push(language);
    if (languages.length === 1) expect(ingest.handleEvent({ page: "page-1", t: Date.now(), name: "call.language", data: { language: "en" } }).status).toBe(200);
    return result({ debug: { callStartMs: T0, callEndMs: T0 + 60_000, language } });
  });
  const dir = callDir(callsDir, "page-1");
  ingest.activityOf("page-1");
  await finisher.finish("page-1");
  expect(existsSync(join(dir, "done.json"))).toBe(false);
  expect(logs).toContain("the language of page-1 changed to en while it was finished; it will be finished again in it");
  await finisher.finish("page-1"); // the next sweep
  expect(languages).toEqual(["ru", "en"]);
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published" });
});

test("after a Leave that stands, voice from after it arriving while finishing does not hold the call back and its stream is not pruned", async () => {
  const { callsDir, ingest, logs, finisher } = finisherFor("late-voice", async () => {
    // The tab left open (the leave at T0 + 60 s): a speaker the pipeline did not choose, and the mix's silence.
    expect(batch(ingest, "page-1", "source-3", 31, true).status).toBe(200);
    expect(batch(ingest, "page-1", "mix-1", 31, false).status).toBe(200);
    return result();
  });
  const dir = callDir(callsDir, "page-1");
  ingest.activityOf("page-1");
  await finisher.finish("page-1");
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published" });
  expect(pcmFiles(dir)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.pcm"]);
  expect(json(join(dir, "audio-pruned.json"))).toMatchObject({ streams: ["mix-1"], bytes: 64_000 });
  expect(logs).toContain("kept the audio of 1 unused stream(s) of page-1, voice arrived while finishing: source-3");
});

test("voice from before a Leave that stands, arriving while the call is finished (the tab's backlog), is finished again with it", async () => {
  let runs = 0;
  const { callsDir, ingest, logs, finisher } = finisherFor("backlog-while-finishing", async () => {
    // The tab replays its buffer after an outage: a speaker's batch from 2 s into the call (the leave at T0 + 60 s). It
    // comes a few milliseconds into the run: one stored in the millisecond the run started was there before it read.
    if (++runs === 1) {
      await Bun.sleep(5);
      expect(batch(ingest, "page-1", "source-3", 1, true).status).toBe(200);
    }
    return result({ usedStreams: ["self-1", "source-2", "source-3"] });
  });
  const dir = callDir(callsDir, "page-1");
  ingest.activityOf("page-1");
  await finisher.finish("page-1");
  // Before, it was published without that voice, which then stayed on disk untranscribed.
  expect(readdirSync(dir).filter((f) => ["done.json", "attempts.json", "audio-pruned.json"].includes(f))).toEqual([]);
  expect(logs).toContain("voice from before the leave of page-1 arrived while finishing it (the tab's backlog); it will be finished again with that included");
  await finisher.finish("page-1"); // the next sweep, once the backlog is quiet: nothing new arrived during this run
  expect(runs).toBe(2);
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published" });
  expect(pcmFiles(dir)).toEqual(["self-1.pcm", "source-2.pcm", "source-3.pcm"]);
});

test("a keep-audio file keeps every stream of a published call and a lobby's audio", async () => {
  const cases: [string, Partial<PipelineResult>][] = [["keep-published", {}], ["keep-lobby", { status: "not_joined", transcript: null, usedStreams: [] }]];
  for (const [name, over] of cases) {
    const { callsDir, logs, finisher } = finisherFor(name, async () => result(over));
    const dir = callDir(callsDir, "page-1");
    writeFileSync(join(dir, "keep-audio"), "");
    await finisher.finish("page-1");
    expect([name, json(join(dir, "done.json")).status, pcmFiles(dir)]).toEqual([name, over.status ?? "published", ["mix-1.pcm", "self-1.pcm", "source-2.pcm", "source-3.pcm"]]);
    expect(existsSync(join(dir, "audio-pruned.json")) || existsSync(join(dir, "audio-deleted.json"))).toBe(false);
    expect(logs).toContain("kept all audio of page-1: keep-audio");
  }
});

test("a published call asks the store for an ingest (db.json), written atomically before done.json; the daemon is told", async () => {
  const recorded: [string, string][] = [];
  const cases: [string, Partial<PipelineResult>, unknown][] = [
    ["db-published", {}, { pending: true }],
    ["db-empty", { status: "empty", transcript: null }, null],
    ["db-lobby", { status: "not_joined", transcript: null, usedStreams: [] }, null],
  ];
  for (const [name, over, expected] of cases) {
    const { callsDir, ingest, disk, logs } = finisherFor(name, async () => result(over));
    const finisher = new Finisher({
      callsDir, config: () => ({ apiKey: "key", selfName: "Vadim Test", language: "ru" }), run: async () => result(over), ingest, disk, log: (l) => logs.push(l),
      onRecorded: (page, _dir, status) => {
        recorded.push([page, status]);
        throw new Error("a listener that fails changes nothing");
      },
    });
    const dir = callDir(callsDir, "page-1");
    await finisher.finish("page-1");
    expect([name, existsSync(join(dir, "db.json")) ? json(join(dir, "db.json")) : null]).toEqual([name, expected]);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(json(join(dir, "done.json")).status).toBe(over.status ?? "published");
    expect(logs).toContain("after finishing page-1: Error: a listener that fails changes nothing");
  }
  expect(recorded).toEqual([["page-1", "published"], ["page-1", "empty"], ["page-1", "not_joined"]]);

  // A call finished again by hand keeps the database id its db.json already names.
  const again = finisherFor("db-again", async () => result());
  const dir = callDir(again.callsDir, "page-1");
  writeFileSync(join(dir, "db.json"), JSON.stringify({ id: "meet:page-1", hash: "old", at: "x" }));
  await again.finisher.finish("page-1");
  expect(json(join(dir, "db.json"))).toEqual({ id: "meet:page-1", hash: "old", at: "x" });
});

test("the STT provider and model reach the pipeline; a refused key is reported to the daemon", async () => {
  const stt = { provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:9/v1" };
  const seen: JobOptions[] = [];
  const reasons: string[] = [];
  const callsDir = join(root, "stt-settings", "calls");
  const disk = { critical: () => false, markFull: () => {} };
  const ingest = new Ingest({ callsDir, disk, log: () => {} });
  const finisher = new Finisher({
    callsDir, config: () => ({ apiKey: "only-this-one", selfName: "Vadim Test", language: "ru", stt }), ingest, disk, log: () => {},
    run: async (_dir, options) => {
      seen.push(options);
      throw new SttIncomplete(1, "HTTP 401: invalid key");
    },
    onAccountError: (reason) => reasons.push(reason),
  });
  callDir(callsDir, "page-1");
  await finisher.finish("page-1");
  expect(seen).toEqual([{ ...OPTIONS, apiKey: "only-this-one", stt }]);
  expect(reasons).toEqual(["HTTP 401: invalid key"]);
  expect(json(join(callsDir, "page-1", "attempts.json"))).toMatchObject({ n: 1, account: true, stt: true });
});

test("a refused key waits for the key at once: the call is not uploaded again on the 1/5/30 min schedule", async () => {
  const { callsDir, logs, finisher } = finisherFor("refused-first", async () => {
    throw new SttIncomplete(4, "HTTP 401: invalid key");
  });
  const dir = callDir(callsDir, "page-1");
  const before = Date.now();
  await finisher.finish("page-1");
  const attempts = json(join(dir, "attempts.json"));
  expect(attempts).toMatchObject({ n: 1, account: true, stt: true });
  // Not the first retry delay (1 min): the longest wait, which the STT monitor cuts short once the key works.
  expect(attempts.nextAt).toBeGreaterThanOrEqual(before + ACCOUNT_WAIT_MS);
  expect(ACCOUNT_WAIT_MS).toBe(RETRY_DELAYS_MS.at(-1)!);
  expect(logs.join("\n")).toContain("the provider refused the key or the balance; it waits for the key");
  // An outage (no account refusal) keeps the usual schedule.
  const outage = finisherFor("outage-first", async () => {
    throw new SttIncomplete(4);
  });
  const outageDir = callDir(outage.callsDir, "page-1");
  const start = Date.now();
  await outage.finisher.finish("page-1");
  expect(json(join(outageDir, "attempts.json")).nextAt).toBeLessThan(start + RETRY_DELAYS_MS[0]! + 5_000);
});

test("a refusal that comes back for a key changed while the attempt ran marks nothing: the call runs again with the new key", async () => {
  const callsDir = join(root, "key-changed", "calls");
  const disk = { critical: () => false, markFull: () => {} };
  const ingest = new Ingest({ callsDir, disk, log: () => {} });
  const logs: string[] = [];
  const reasons: string[] = [];
  let key = "reject-this-key";
  const used: string[] = [];
  const finisher = new Finisher({
    callsDir, config: () => ({ apiKey: key, selfName: "Vadim Test", language: "ru" }), ingest, disk, log: (l) => logs.push(l),
    run: async (_dir, options) => {
      used.push(options.apiKey);
      if (options.apiKey === "reject-this-key") {
        key = "good-key-2"; // `config set deepinfra_api_key` while this attempt's requests are in flight
        throw new SttIncomplete(1, "HTTP 401: invalid key");
      }
      return result();
    },
    onAccountError: (reason) => reasons.push(reason),
  });
  const dir = callDir(callsDir, "page-1");
  // Attempt 2 was refused earlier; the key change released it (no nextAt) and a retry is running with the old key.
  writeFileSync(join(dir, "attempts.json"), JSON.stringify({ n: 2, error: "Error: 1 STT request(s) failed: HTTP 401: invalid key", stt: true, account: true }));
  await finisher.finish("page-1");
  expect(reasons).toEqual([]);
  // Not counted, not held back: attempts.json is as it was, with nothing to wait for.
  expect(json(join(dir, "attempts.json"))).toEqual({ n: 2, error: "Error: 1 STT request(s) failed: HTTP 401: invalid key", stt: true, account: true });
  expect(logs.join("\n")).toContain("the STT key or provider changed while page-1 was finished");
  // The next sweep finishes it with the new key.
  finisher.sweep();
  for (let i = 0; i < 200 && !existsSync(join(dir, "done.json")); i++) await Bun.sleep(10);
  expect(used).toEqual(["reject-this-key", "good-key-2"]);
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published" });
});

test("a call is not finished while the tab still delivers its audio late (a backlog after an outage)", async () => {
  const { callsDir, ingest, finisher } = finisherFor("backlog", async () => result());
  callDir(callsDir, "page-1"); // left long ago
  // The tab replays what it kept in its own buffer: a batch recorded 40 s into the call (days ago) arrives now.
  expect(batch(ingest, "page-1", "source-2", 20, true).status).toBe(200);
  const now = Date.now();
  expect(ingest.activityOf("page-1").lastBacklog).toBeGreaterThanOrEqual(now - 1000);
  expect(ingest.activityOf("page-1").lastDeepBacklog).toBeGreaterThanOrEqual(now - 1000);
  const idle = () => finisher.status().queued + (finisher.current === null ? 0 : 1) === 0;
  finisher.sweep(now + 20_000);
  expect(idle()).toBe(true);
  finisher.sweep(now + 31_000); // it replays in bursts: a pause of half a minute is not the end of it
  expect(idle()).toBe(true);
  finisher.sweep(now + 121_000);
  for (let i = 0; i < 50 && !existsSync(join(callsDir, "page-1", "done.json")); i++) await Bun.sleep(10);
  expect(existsSync(join(callsDir, "page-1", "done.json"))).toBe(true);

  // A batch from before the leave, a little late (a worker restart): half a minute of quiet is enough.
  const shallow = finisherFor("backlog-shallow", async () => result(), "key", { endedGraceMs: 1_000 });
  callDir(shallow.callsDir, "page-1");
  const pcm = new Int16Array(2 * SR);
  expect(shallow.ingest.handleEvent({ page: "page-1", t: Date.now() - 5_000, name: "call.ended", data: {} }).status).toBe(200);
  expect(shallow.ingest.handlePcm({ page: "page-1", key: "source-2", kind: "source", seq: 40, sampleRate: SR, t0: Date.now() - 25_000, samples: pcm.length, rms: Array(20).fill(0) }, new Uint8Array(pcm.buffer)).status).toBe(200);
  expect(shallow.ingest.activityOf("page-1").lastBacklog).toBeGreaterThan(0);
  expect(shallow.ingest.activityOf("page-1").lastDeepBacklog ?? 0).toBe(0);
  const later = Date.now();
  shallow.finisher.sweep(later + 20_000);
  expect(shallow.finisher.status()).toEqual({ current: null, queued: 0 });
  shallow.finisher.sweep(later + 31_000);
  for (let i = 0; i < 50 && !existsSync(join(shallow.callsDir, "page-1", "done.json")); i++) await Bun.sleep(10);
  expect(existsSync(join(shallow.callsDir, "page-1", "done.json"))).toBe(true);

  // Live audio after the leave (the tab left open keeps sending silence) is not a backlog: it holds nothing back.
  const live = finisherFor("backlog-live", async () => result());
  callDir(live.callsDir, "page-1");
  expect(live.ingest.handleEvent({ page: "page-1", t: Date.now() - 60_000, name: "call.ended", data: {} }).status).toBe(200);
  expect(live.ingest.handlePcm({ page: "page-1", key: "mix-1", kind: "mix", seq: 9, sampleRate: SR, t0: Date.now() - 2000, samples: pcm.length, rms: Array(20).fill(0) }, new Uint8Array(pcm.buffer)).status).toBe(200);
  expect(live.ingest.activityOf("page-1").lastBacklog ?? 0).toBe(0);
  // A restarted service rebuilds the backlog times from the index lines.
  const restarted = new Ingest({ callsDir, disk: { critical: () => false }, log: () => {} });
  expect(restarted.activityOf("page-1").lastBacklog).toBeGreaterThanOrEqual(now - 1000);
  expect(restarted.activityOf("page-1").lastDeepBacklog).toBeGreaterThanOrEqual(now - 1000);
});

test("a backlog never holds a call for ever: after a leave only the call's own audio counts, and the hold is capped", async () => {
  const pcm = new Int16Array(2 * SR);
  const silent = (ingest: Ingest, seq: number, t0: number) =>
    ingest.handlePcm({ page: "page-1", key: "mix-1", kind: "mix", seq, sampleRate: SR, t0, samples: pcm.length, rms: Array(20).fill(0) }, new Uint8Array(pcm.buffer));

  // A stream whose clock lags 20 s keeps sending silence after the leave: late, but after the leave, so no backlog.
  const lagging = finisherFor("backlog-lagging", async () => result());
  callDir(lagging.callsDir, "page-1");
  const left = Date.now() - 5_000;
  expect(lagging.ingest.handleEvent({ page: "page-1", t: left, name: "call.ended", data: {} }).status).toBe(200);
  expect(silent(lagging.ingest, 50, left + 1).status).toBe(200);
  expect(silent(lagging.ingest, 51, Date.now() - 22_000).status).toBe(200); // before the leave: its tail
  const tail = lagging.ingest.activityOf("page-1").lastBacklog ?? 0;
  expect(tail).toBeGreaterThan(0);
  expect(silent(lagging.ingest, 52, left + 2_000).status).toBe(200); // 20 s late, but after the leave
  expect(lagging.ingest.activityOf("page-1").lastBacklog).toBe(tail);

  // No leave, a tab that keeps delivering late: the call is held for MAX_BACKLOG_HOLD_MS from the first sweep that held it.
  const stuck = finisherFor("backlog-capped", async () => result());
  callDir(stuck.callsDir, "page-2");
  const now = Date.now();
  stuck.ingest.activity.set("page-2", { lastVoice: now - SILENT_MS - 1_000, endedAt: null, endedT: null, lastBacklog: now, lastDeepBacklog: now });
  const queued = () => stuck.finisher.status().queued + (stuck.finisher.current === null ? 0 : 1);
  stuck.finisher.sweep(now);
  expect(queued()).toBe(0);
  const later = now + MAX_BACKLOG_HOLD_MS - 2_000;
  stuck.ingest.activity.set("page-2", { lastVoice: now - SILENT_MS - 1_000, endedAt: null, endedT: null, lastBacklog: later, lastDeepBacklog: later });
  stuck.finisher.sweep(later);
  expect(queued()).toBe(0);
  stuck.finisher.sweep(now + MAX_BACKLOG_HOLD_MS); // still arriving late, but the hold is over
  for (let i = 0; i < 50 && !existsSync(join(stuck.callsDir, "page-2", "done.json")); i++) await Bun.sleep(10);
  expect(existsSync(join(stuck.callsDir, "page-2", "done.json"))).toBe(true);
});

test("a left call whose tab keeps replaying its buffer is held for as long as that goes on, up to an hour", async () => {
  // An outage of a few minutes near the end of a group call: the tab holds thousands of messages and replays them at
  // the pace the service acknowledges them. With the leave known only the call's own audio from before it counts, and
  // the tab holds a finite amount of that.
  const { callsDir, ingest, finisher } = finisherFor("backlog-left", async () => result());
  callDir(callsDir, "page-1");
  const now = Date.now();
  const arriving = (at: number) => ingest.activity.set("page-1", { lastVoice: now - 60_000, endedAt: now - 60_000, endedT: T0 + 60_000, lastBacklog: at, lastDeepBacklog: at });
  const queued = () => finisher.status().queued + (finisher.current === null ? 0 : 1);
  arriving(now);
  finisher.sweep(now);
  expect(queued()).toBe(0);
  // Before, the hold ended here and whatever came later was dropped as late for a finished part.
  arriving(now + MAX_BACKLOG_HOLD_MS);
  finisher.sweep(now + MAX_BACKLOG_HOLD_MS);
  expect(queued()).toBe(0);
  arriving(now + MAX_LEFT_BACKLOG_HOLD_MS - 2_000);
  finisher.sweep(now + MAX_LEFT_BACKLOG_HOLD_MS - 2_000);
  expect(queued()).toBe(0);
  finisher.sweep(now + MAX_LEFT_BACKLOG_HOLD_MS); // still arriving, but an hour is the most it waits
  for (let i = 0; i < 50 && !existsSync(join(callsDir, "page-1", "done.json")); i++) await Bun.sleep(10);
  expect(existsSync(join(callsDir, "page-1", "done.json"))).toBe(true);
});

test("no key: the call waits untouched", async () => {
  let runs = 0;
  const { callsDir, logs, finisher } = finisherFor("no-key", async () => (runs++, result()), null);
  const dir = callDir(callsDir, "page-1");
  await finisher.finish("page-1");
  await finisher.finish("page-1");
  expect(runs).toBe(0);
  expect(readdirSync(dir).includes("attempts.json")).toBe(false);
  expect(logs).toEqual(["no speech-to-text key: calls wait until one is configured"]);
});

test("the key is read for every call: one configured while the service runs is used without a restart", async () => {
  const seen: (string | null)[] = [];
  let apiKey: string | null = null;
  const callsDir = join(root, "key-later", "calls");
  const logs: string[] = [];
  const disk = { critical: () => false, markFull: () => {} };
  const ingest = new Ingest({ callsDir, disk, log: (l) => logs.push(l) });
  const finisher = new Finisher({
    callsDir, config: () => ({ apiKey, selfName: "Vadim Test", language: "ru" }), ingest, disk, log: (l) => logs.push(l),
    run: async (_dir, options) => (seen.push(options.apiKey), result()),
  });
  const dir = callDir(callsDir, "page-1");
  await finisher.finish("page-1");
  expect(existsSync(join(dir, "done.json"))).toBe(false);
  apiKey = "set-later";
  await finisher.finish("page-1");
  expect(seen).toEqual(["set-later"]);
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published" });
});

test("a failure that cannot even be recorded does not escape, and the call is not rerun on every sweep", async () => {
  let runs = 0;
  const { callsDir, logs, finisher } = finisherFor("unrecordable", async () => {
    runs++;
    throw new Error("network down");
  });
  const dir = callDir(callsDir, "page-1");
  mkdirSync(join(dir, "attempts.json")); // writing it fails (EISDIR)
  finisher.sweep();
  await Bun.sleep(20);
  expect(runs).toBe(1);
  expect(logs.find((l) => l.includes("could not be recorded"))).toContain("network down");
  finisher.sweep();
  await Bun.sleep(20);
  expect(runs).toBe(1);
  expect(finisher.status()).toEqual({ current: null, queued: 0 });
});

test("sweep queues calls that are over; with the disk critical they wait in the queue", async () => {
  let runs = 0;
  const { callsDir, disk, finisher } = finisherFor("sweep", async () => (runs++, result()));
  callDir(callsDir, "page-1"); // left a minute after T0: long over
  callDir(callsDir, "page-2~1"); // an earlier part is never finished again
  disk.full = true;
  finisher.sweep();
  await Bun.sleep(10);
  expect(runs).toBe(0);
  expect(finisher.status()).toEqual({ current: null, queued: 1 });
  disk.full = false;
  finisher.sweep();
  await Bun.sleep(20);
  expect(runs).toBe(1);
  expect(finisher.status()).toEqual({ current: null, queued: 0 });
  expect(existsSync(join(callsDir, "page-1", "done.json"))).toBe(true);
});

test("a stray file or an unreadable directory in calls/ does not keep the other calls from being finished", async () => {
  const finished: string[] = [];
  const { callsDir, logs, finisher } = finisherFor("stray", async (dir) => (finished.push(basename(dir)), result()));
  callDir(callsDir, "page-1");
  mkdirSync(join(callDir(callsDir, "page-2"), "source-9.jsonl")); // reading this index fails (EISDIR)
  callDir(callsDir, "page-3");
  writeFileSync(join(callsDir, "keep-audio"), ""); // meant for calls/<page>/keep-audio
  finisher.sweep();
  for (let i = 0; i < 100 && finished.length < 2; i++) await Bun.sleep(10);
  expect(finished.sort()).toEqual(["page-1", "page-3"]);
  expect(existsSync(join(callsDir, "page-3", "done.json"))).toBe(true);
  expect(logs.filter((l) => l.startsWith("sweep "))).toEqual([expect.stringContaining("sweep skipped page-2: ")]);
  expect(finisher.status()).toEqual({ current: null, queued: 0 });
});

// ---- the child process ----------------------------------------------------------------------------------------------

test("the child's time limit is above the pipeline's own worst case: 16 of the longest requests, each through its whole timeout ladder in the pass and again in the retry, 8 at a time", () => {
  const ladder = sttTimeouts(REQ.hardMaxS).reduce((sum, ms) => sum + ms, 0);
  expect(FINISH_TIMEOUT_MS).toBeGreaterThan(2 * 2 * ladder);
});

test("a child's end maps to what an in-process run would have given", () => {
  const T = FINISH_TIMEOUT_MS;
  const exit = { exitCode: 0, signalCode: null, timedOut: false };
  expect(outcomeOf({ ...exit, reply: { type: "result", ok: true, result: result() } }, T)).toEqual({ result: result() });
  const stt = outcomeOf({ ...exit, reply: { type: "result", ok: false, error: "Error: 2 STT request(s) failed: HTTP 402", stt: true, failed: 2, reason: "HTTP 402" } }, T);
  expect("error" in stt && stt.error instanceof SttIncomplete && [stt.error.failed, String(stt.error)]).toEqual([2, "Error: 2 STT request(s) failed: HTTP 402"]);
  const other = outcomeOf({ ...exit, reply: { type: "result", ok: false, error: "TypeError: x is not a function", stt: false, failed: 0, reason: null } }, T);
  expect("error" in other && String(other.error)).toBe("TypeError: x is not a function");
  const text = (o: ReturnType<typeof outcomeOf>) => ("error" in o ? String(o.error) : "result");
  expect(text(outcomeOf({ reply: null, exitCode: null, signalCode: "SIGKILL", timedOut: true }, T))).toBe("Error: pipeline process timed out after 120 min and was killed");
  expect(text(outcomeOf({ reply: null, exitCode: 1, signalCode: null, timedOut: false }, T))).toBe("Error: pipeline process exited with code 1 without a result");
  expect(text(outcomeOf({ reply: null, exitCode: null, signalCode: "SIGSEGV", timedOut: false }, T))).toBe("Error: pipeline process was killed by SIGSEGV without a result");
  expect(text(outcomeOf({ reply: null, exitCode: 0, signalCode: null, timedOut: false }, T))).toBe("Error: pipeline process exited with code 0 without a result");
});

// A child whose pipeline is scripted by the name of the directory it is given.
const fixture = join(root, "child.ts");
writeFileSync(fixture, `
import { basename } from "node:path";
import { runFinishChild } from ${JSON.stringify(join(SERVICE, "job.ts"))};
import { SttIncomplete } from ${JSON.stringify(join(SERVICE, "pipeline.ts"))};
runFinishChild(async (dir, options) => {
  options.log?.("fixture: working on " + basename(dir));
  const turns = Array.from({ length: 20_000 }, (_, index) => ({ index, text: "реплика " + index, speakerId: 0, speakerName: "Vadim Test", startTime: index, endTime: index + 1, sentiment: null, stream: "self", via: "self" }));
  switch (basename(dir)) {
    case "big": return { status: "published", transcript: { turns }, debug: { blob: "ж".repeat(10_000_000), options: { apiKey: options.apiKey, part: options.part, allowGaps: options.allowGaps }, argv: process.argv }, sttGaps: 0, usedStreams: ["self-1"], code: null };
    case "crash": process.exit(5);
    case "hang": return new Promise(() => {});
    case "stt": throw new SttIncomplete(3, "HTTP 402: balance");
    case "unreachable": throw new SttIncomplete(5, null, true);
    case "env": return { status: "empty", transcript: null, debug: { https: process.env.HTTPS_PROXY ?? null, noProxy: process.env.no_proxy ?? null, ca: process.env.NODE_EXTRA_CA_CERTS ?? null, cert: process.env.SSL_CERT_FILE ?? null }, sttGaps: 0, usedStreams: [], code: null };
    default: throw new Error("boom in " + basename(dir));
  }
});
`);

const fixtureRunner = (timeoutMs?: number) => pipelineRunner({ log: () => {}, entry: fixture, timeoutMs, env });

test("a large result survives the round trip; the key travels over IPC, not argv", async () => {
  const started = Date.now();
  const r = (await fixtureRunner()(join(root, "big"), { ...OPTIONS, apiKey: "secret-key" })) as PipelineResult & { debug: { blob: string; options: JobOptions; argv: string[] } };
  expect(r.transcript!.turns).toHaveLength(20_000);
  expect(r.transcript!.turns[19_999]!.text).toBe("реплика 19999");
  expect(r.debug.blob.length).toBe(10_000_000);
  expect(createHash("sha256").update(r.debug.blob).digest("hex")).toBe(createHash("sha256").update("ж".repeat(10_000_000)).digest("hex"));
  expect(r.debug.options).toMatchObject({ apiKey: "secret-key", allowGaps: false, part: 1 });
  expect(r.debug.argv.slice(2)).toEqual([FINISH_CHILD_FLAG]);
  expect(r.debug.argv.join(" ")).not.toContain("secret-key");
  expect(Date.now() - started).toBeLessThan(15_000);
});

test("the child gets the configuration's proxies and CA files in its environment (Bun reads the CA ones only at start)", async () => {
  let proxy = "http://proxy.example:3128";
  const run = pipelineRunner({
    log: () => {}, entry: fixture, env,
    childEnv: () => ({ HTTPS_PROXY: proxy, no_proxy: "127.0.0.1,localhost", NODE_EXTRA_CA_CERTS: "/etc/corp-ca.pem", SSL_CERT_FILE: "/etc/certs.pem" }),
  });
  expect((await run(join(root, "env"), OPTIONS)).debug).toEqual({ https: "http://proxy.example:3128", noProxy: "127.0.0.1,localhost", ca: "/etc/corp-ca.pem", cert: "/etc/certs.pem" });
  proxy = "http://other.example:8080"; // read again for the next child
  expect((await run(join(root, "env"), OPTIONS)).debug).toMatchObject({ https: "http://other.example:8080" });
  // An unreachable service is carried over the channel as such.
  const error = await run(join(root, "unreachable"), OPTIONS).catch((e) => e);
  expect(error).toBeInstanceOf(SttIncomplete);
  expect([error.failed, error.unreachable, error.reason]).toEqual([5, true, null]);
});

test("the child's log lines reach the service's log over the channel, its own first", async () => {
  const logs: string[] = [];
  const run = pipelineRunner({ log: (line) => logs.push(line), entry: fixture, env });
  await run(join(root, "logged"), OPTIONS).catch(() => {});
  expect(logs).toHaveLength(2);
  expect(logs[0]).toMatch(/^pipeline process \d+ finishing logged$/u);
  expect(logs[1]).toBe("fixture: working on logged");
});

test("a crash, a hang and an STT failure in the child", async () => {
  await expect(fixtureRunner()(join(root, "crash"), OPTIONS)).rejects.toThrow("pipeline process exited with code 5 without a result");
  const started = Date.now();
  await expect(fixtureRunner(500)(join(root, "hang"), OPTIONS)).rejects.toThrow("pipeline process timed out after 500 ms and was killed");
  expect(Date.now() - started).toBeLessThan(5_000);
  const stt = await fixtureRunner()(join(root, "stt"), OPTIONS).catch((e: unknown) => e);
  expect(stt instanceof SttIncomplete && [stt.failed, String(stt)]).toEqual([3, "Error: 3 STT request(s) failed: HTTP 402: balance"]);
  const other = await fixtureRunner()(join(root, "other"), OPTIONS).catch((e: unknown) => e);
  expect(String(other)).toBe("Error: boom in other");
});

test("a child exits as soon as the service that started it goes away", async () => {
  const child = Bun.spawn([process.execPath, fixture, FINISH_CHILD_FLAG], {
    env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    ipc(message, sub) {
      if ((message as { type?: string }).type === "ready") sub.disconnect();
    },
  });
  const started = Date.now();
  expect(await child.exited).toBe(3);
  expect(Date.now() - started).toBeLessThan(5_000);
  // And one started by hand, without the service's channel, refuses to run.
  const alone = Bun.spawnSync([process.execPath, fixture, FINISH_CHILD_FLAG], { env, stdout: "ignore", stderr: "pipe" });
  expect(alone.exitCode).toBe(2);
});

test("when no process can be started, the call is finished in the service itself", async () => {
  const logs: string[] = [];
  let inProcess = 0;
  const run = pipelineRunner({ log: (l) => logs.push(l), execPath: "/nonexistent/bun", env, inProcess: async () => (inProcess++, result()) });
  expect((await run(join(root, "gc", "page-1"), OPTIONS)).status).toBe("published");
  expect(inProcess).toBe(1);
  expect(logs[0]).toStartWith("could not start the pipeline process (Error: ENOENT");
  expect(logs[0]).toEndWith("finishing page-1 in the service itself");
  expect(() => startJob("/x", OPTIONS, { entry: fixture, execPath: "/nonexistent/bun", timeoutMs: 1000 })).toThrow();
});

test("main.ts __finish-child runs the real pipeline and gives the same result as in the service", async () => {
  const runner = pipelineRunner({ log: () => {}, entry: MAIN, env });
  // A missing directory: the pipeline's own error, verbatim, and the child never started a service.
  const nowhere = join(root, "nowhere", "page-1");
  const missing = await runner(nowhere, OPTIONS).catch((e: unknown) => e);
  expect(missing).toBeInstanceOf(PipelineFailure);
  expect(String(missing)).toBe(String(await processCall(nowhere, OPTIONS).catch((e: unknown) => e)));
  expect(String(missing)).toStartWith("Error: ENOENT");
  expect(existsSync(join(root, "config"))).toBe(false);

  // A synthetic call, first in the service's own process with a stub for STT (which fills the call's STT cache), then
  // through a child with the real provider: every request comes from the cache.
  const dir = syntheticCall(join(root, "real", "calls"), "synth-1");
  const local = await processCall(dir, { ...OPTIONS, transcribe: stub });
  expect(local.status).toBe("published");
  expect(local.usedStreams).toEqual(["self-1", "source-2"]);
  const viaChild = await runner(dir, OPTIONS);
  expect(viaChild).toEqual(local);
}, 60_000);

test("a synthetic call finished end to end through the child: published, pruned, dated", async () => {
  const callsDir = join(root, "e2e", "calls");
  const dir = syntheticCall(callsDir, "synth-2");
  await processCall(dir, { ...OPTIONS, transcribe: stub }); // fills the STT cache only
  const { logs, finisher } = finisherFor("e2e", pipelineRunner({ log: () => {}, entry: MAIN, env }));
  finisher.sweep(Date.now() + 5 * 60_000); // its batches were stored days after they were recorded: past the backlog wait
  for (let i = 0; i < 300 && !existsSync(join(dir, "done.json")); i++) await Bun.sleep(50);
  expect(json(join(dir, "done.json"))).toMatchObject({ status: "published", turns: 1, sttGaps: 0, callStartMs: T0 - 500 });
  expect(json(join(dir, "transcript.json")).turns).toHaveLength(1);
  expect(json(join(dir, "audio-pruned.json")).streams).toEqual(["mix-1", "source-3", "source-4"]);
  expect(readdirSync(dir).filter((f) => f.endsWith(".pcm")).sort()).toEqual(["self-1.pcm", "source-2.pcm"]);
  expect(statSync(join(dir, "self-1.pcm")).size).toBe(0); // muted throughout: zero batches only
  expect(logs.some((l) => l.startsWith("finished synth-2: published, 1 turns"))).toBe(true);
}, 60_000);

test("the pipeline child runs the parent's own bundle (MEET_ASSISTANT_ENTRY from boot.js), else the script, symlinks resolved", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-child-entry-"));
  try {
    const bundle = join(dir, "versions", "0.9.1", "meet-assistant.js");
    mkdirSync(join(dir, "versions", "0.9.1"), { recursive: true });
    writeFileSync(bundle, "");
    const boot = join(dir, "boot.js");
    writeFileSync(boot, "");
    symlinkSync(boot, join(dir, "boot-link.js"));
    // boot.js runs the bundle `current` pointed to at start; `current` may point elsewhere by the time a call ends.
    expect(defaultChildEntry({ [ENTRY_ENV]: bundle }, boot)).toBe(bundle);
    // Without it (a checkout, the bundle run directly), or with a value that is not an existing absolute path: the script.
    expect(defaultChildEntry({}, join(dir, "boot-link.js"))).toBe(realpathSync(boot));
    expect(defaultChildEntry({ [ENTRY_ENV]: "versions/0.9.1/meet-assistant.js" }, boot)).toBe(realpathSync(boot));
    expect(defaultChildEntry({ [ENTRY_ENV]: join(dir, "versions", "0.9.0", "meet-assistant.js") }, boot)).toBe(realpathSync(boot));
    expect(defaultChildEntry({ [ENTRY_ENV]: " " }, join(dir, "missing.js"))).toBe(join(dir, "missing.js"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
