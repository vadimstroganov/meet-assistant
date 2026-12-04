import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUDIO_RETENTION_MS, audioFacts, audioVerdict, collectLobbies, dbState, deleteAudio, expireAudio, recordingStart, startRetention, type AudioFacts } from "../../src/recorder/retention";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-retention-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOW = Date.now();
const DAY = 24 * 3600_000;
const MIN = 60_000;
const OLD = NOW - AUDIO_RETENTION_MS - MIN; // started a little over 3 days ago
const YOUNG = NOW - AUDIO_RETENTION_MS + MIN;

const batch = (seq: number, received: number, rms = [0, 0], zero = false) => ({ type: "pcm", page: "p", key: "self-1", kind: "self", seq, sampleRate: 16000, t0: received - 50, samples: 3200, rms, ...(zero ? { zero: true } : {}), offset: 0, received });
// What the pipeline writes (it validates); without a date it does not validate, and its audio is never deleted.
const transcript = (meetingDate: string | null, over: Record<string, unknown> = {}) => ({
  schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:p", title: "t", ...(meetingDate === null ? {} : { meetingDate }), duration: 1, meetingLink: null,
  participants: [{ name: "Vadim Test", email: null }], speakers: [{ id: 0, name: "Vadim Test" }],
  turns: [{ index: 0, text: "Проверка", speakerId: 0, speakerName: "Vadim Test", startTime: 0, endTime: 1, sentiment: null, stream: "self", via: "self" }], gaps: [], ...over,
});

type Files = Record<string, unknown>;
function makeCall(name: string, files: Files, calls = join(root, "calls")): string {
  const dir = join(calls, name);
  mkdirSync(join(dir, "stt-cache"), { recursive: true });
  writeFileSync(join(dir, "stt-cache", "0123.json"), "{}");
  writeFileSync(join(dir, "self-1.pcm"), new Uint8Array(6400));
  writeFileSync(join(dir, "source-2.pcm"), new Uint8Array(3200));
  for (const [file, value] of Object.entries({ "self-1.jsonl": [batch(0, OLD), batch(1, OLD + 200)], ...files })) {
    if (value === undefined) continue;
    const text = typeof value === "string" ? value : file.endsWith(".jsonl") ? (value as unknown[]).map((l) => JSON.stringify(l)).join("\n") + "\n" : JSON.stringify(value);
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

const published = (callStartMs?: number, extra: Record<string, unknown> = {}) => ({
  "done.json": { status: "published", part: 1, turns: 3, sttGaps: 0, published: "/inbox/x.json", ms: 900, ...(callStartMs === undefined ? {} : { callStartMs }), ...extra },
  "transcript.json": transcript(new Date(callStartMs ?? YOUNG).toISOString()),
});

// name -> files -> whether its audio goes
const TABLE: [string, Files, boolean][] = [
  ["published-over-3-days", published(OLD), true],
  ["published-exactly-3-days", published(NOW - AUDIO_RETENTION_MS), true],
  ["published-under-3-days", published(YOUNG), false],
  ["published-with-gaps", published(OLD, { sttGaps: 4 }), true],
  ["published-without-transcript-file", { ...published(OLD), "transcript.json": undefined }, false],
  ["empty-silent", { "done.json": { status: "empty", turns: 0, sttGaps: 0, published: null, callStartMs: OLD } }, true],
  ["empty-all-zero-batches", { "done.json": { status: "empty", callStartMs: OLD }, "self-1.jsonl": [batch(0, OLD, [0, 0], true), batch(1, OLD + 2000, [0, 0], true)] }, true],
  ["empty-voiced", { "done.json": { status: "empty", callStartMs: OLD }, "source-2.jsonl": [batch(0, OLD, [0.001, 0.02])] }, false],
  // A call the pipeline found without audio (Meet's companion mode): the voice of its lobby's preview is not the call's.
  ["empty-no-audio-lobby-voice", { "done.json": { status: "empty", callStartMs: OLD }, "debug.json": { callStartMs: OLD, callEndMs: OLD + MIN, noAudio: true }, "self-1.jsonl": [batch(0, OLD - MIN, [0.001, 0.02])] }, true],
  ["empty-under-3-days", { "done.json": { status: "empty", callStartMs: YOUNG } }, false],
  // Found in review 2026-09-29: an empty part the call went on after holds the next part's audio from its start, of
  // which the next part has a copy; one that heard only the next meeting's lobby holds that lobby and that meeting's
  // audio. Their voice kept them for ever ("empty, but voiced"): only the part's own voice before the next part is.
  ["empty-voiced-in-its-next-part", { "done.json": { status: "empty", callStartMs: OLD }, "debug.json": { callStartMs: OLD, callEnd: { by: "new_meeting", next: { at: OLD, from: OLD - 50, byJoin: true, newMeeting: true } } }, "source-2.jsonl": [batch(0, OLD, [0.001, 0.02])] }, true],
  ["empty-voiced-before-its-next-part", { "done.json": { status: "empty", callStartMs: OLD }, "debug.json": { callStartMs: OLD, callEnd: { by: "page_gap", next: { at: OLD, from: OLD + DAY, byJoin: false } } }, "source-2.jsonl": [batch(0, OLD, [0.001, 0.02])] }, false],
  ["empty-lobby-of-the-next-meeting", { "done.json": { status: "empty", callStartMs: OLD }, "debug.json": { callStartMs: OLD, callEnd: { by: "lobby", next: { at: OLD, from: OLD + DAY, byJoin: true, newMeeting: true } } }, "self-1.jsonl": [batch(0, OLD, [0.1, 0.2])], "source-2.jsonl": [batch(0, OLD + 2 * DAY, [0.001, 0.02])] }, true],
  ["failed-30-days", { "done.json": { status: "failed", error: "x", attempts: 7 }, "debug.json": { callStartMs: NOW - 30 * DAY } }, false],
  ["recording-30-days", { "self-1.jsonl": [batch(0, NOW - 30 * DAY)] }, false],
  ["retrying-30-days", { "attempts.json": { n: 3, nextAt: NOW + DAY, error: "e", stt: true }, "debug.json": { callStartMs: NOW - 30 * DAY } }, false],
  ["torn-done", { "done.json": '{"status":"publi', "transcript.json": transcript(new Date(OLD).toISOString()) }, false],
  ["null-done", { "done.json": "null", "transcript.json": transcript(new Date(OLD).toISOString()) }, false],
  ["unknown-status", { "done.json": { status: "repaired", callStartMs: OLD }, "transcript.json": transcript(null) }, false],
  ["not-joined-leftover", { "done.json": { status: "not_joined", callStartMs: OLD } }, false],
  ["keep-audio", { ...published(OLD), "keep-audio": "" }, false],
  ["already-deleted", { ...published(OLD), "audio-deleted.json": { at: "x", reason: "retention", bytes: 1 } }, false],
  ["page~1", published(OLD), true],
  // Where the start comes from when done.json does not carry it (calls finished before it did).
  ["start-from-debug", { ...published(undefined), "debug.json": { callStartMs: OLD, callEndMs: OLD + DAY / 24 } }, true],
  ["start-from-debug-young", { ...published(undefined), "debug.json": { callStartMs: YOUNG }, "transcript.json": transcript(new Date(OLD).toISOString()) }, false],
  ["start-from-transcript", { "done.json": { status: "published" }, "transcript.json": transcript(new Date(OLD).toISOString()) }, true],
  ["start-unknown", { "done.json": { status: "published" }, "transcript.json": transcript(null), "self-1.jsonl": "" }, false],
  ["done-carries-the-start", { ...published(YOUNG), "debug.json": { callStartMs: OLD } }, false],
  // A transcript that cannot be trusted is no transcript: its audio is the only way to one.
  ["transcript-torn", { ...published(OLD), "transcript.json": '{"schema":"google-meet-catcher/transcript@1","title":"t","tu' }, false],
  ["transcript-foreign", { ...published(OLD), "transcript.json": { ...transcript(new Date(OLD).toISOString()), schema: "something-else@1" } }, false],
  ["transcript-without-turns", { ...published(OLD), "transcript.json": transcript(new Date(OLD).toISOString(), { turns: [] }) }, false],
  ["transcript-without-date", { ...published(OLD), "transcript.json": transcript(null), "source-2.jsonl": [batch(0, OLD)] }, false],
];

test("retention: source audio goes 3 days after the recording started, and only once there is a transcript", () => {
  const calls = join(root, "calls");
  for (const [name, files] of TABLE) makeCall(name, files, calls);
  // done.json's time never counts: a repair rewrote this one just now, another was written a month ago.
  makeCall("done-rewritten-today", { ...published(undefined), "debug.json": { callStartMs: OLD } }, calls);
  const monthOld = makeCall("done-written-a-month-ago", published(YOUNG), calls);
  utimesSync(join(monthOld, "done.json"), new Date(NOW - 30 * DAY), new Date(NOW - 30 * DAY));
  writeFileSync(join(calls, "not-a-directory.pcm"), "x");
  mkdirSync(join(calls, "Not-A-Call"));
  writeFileSync(join(calls, "Not-A-Call", "self-1.pcm"), "x");

  const logs: string[] = [];
  expireAudio(calls, NOW, (l) => logs.push(l));

  const expected = new Map<string, boolean>([...TABLE.map(([name, , gone]) => [name, gone] as [string, boolean]), ["done-rewritten-today", true], ["done-written-a-month-ago", false]]);
  const outcome = new Map([...expected.keys()].map((name) => [name, !existsSync(join(calls, name, "self-1.pcm"))]));
  expect(outcome).toEqual(expected);
  for (const [name, gone] of expected) {
    const dir = join(calls, name);
    const files = readdirSync(dir);
    expect([name, files.includes("self-1.jsonl")]).toEqual([name, true]); // indexes always stay
    if (!gone) {
      expect([name, files.includes("source-2.pcm") && files.includes("stt-cache")]).toEqual([name, true]);
      continue;
    }
    expect([name, files.filter((f) => f.endsWith(".pcm") || f === "stt-cache")]).toEqual([name, []]);
    const marker = JSON.parse(readFileSync(join(dir, "audio-deleted.json"), "utf8"));
    expect(marker).toMatchObject({ reason: name.startsWith("empty") ? "retention (empty call)" : "retention", bytes: 6400 + 3200 + 2 });
  }
  expect(existsSync(join(calls, "Not-A-Call", "self-1.pcm"))).toBe(true);
  expect(logs.filter((l) => l.startsWith("audio of "))).toHaveLength([...expected.values()].filter(Boolean).length);

  // A week later the young ones go too; the rest never does.
  const later: string[] = [];
  expireAudio(calls, NOW + 7 * DAY, (l) => later.push(l));
  expect(later.map((l) => l.split(" ")[2]).sort()).toEqual([
    "done-carries-the-start", "done-written-a-month-ago", "empty-under-3-days", "published-under-3-days", "start-from-debug-young",
  ]);
});

test("retention days come from the config; in the daemon a published call's audio also waits for the database", () => {
  const calls = join(root, "policy");
  const t = transcript(new Date(OLD).toISOString());
  const text = JSON.stringify(t);
  const hash = createHash("sha256").update(text).digest("hex");
  const cases: [string, Files][] = [
    ["ingested", { ...published(OLD), "transcript.json": text, "db.json": { id: "meet:ingested", hash, at: "x" } }],
    ["pending", { ...published(OLD), "transcript.json": text, "db.json": { pending: true } }],
    ["stale", { ...published(OLD), "transcript.json": text, "db.json": { id: "meet:stale", hash: "0".repeat(64), at: "x" } }],
    ["refused", { ...published(OLD), "transcript.json": text, "db.json": { error: "UNIQUE constraint failed", hash, at: "x" } }],
    ["legacy", { ...published(OLD), "transcript.json": text }],
    // Left out of the database on purpose by the owner's migration (a test session): settled, even once renamed.
    ["skipped", { ...published(OLD), "transcript.json": text, "db.json": { skipped: true, hash: "0".repeat(64) } }],
    ["empty", { "done.json": { status: "empty", callStartMs: OLD } }],
  ];
  for (const [name, files] of cases) makeCall(name, files, calls);
  expect(Object.fromEntries(cases.map(([name]) => [name, audioVerdict(audioFacts(join(calls, name)), NOW, { requireDb: true })]))).toEqual({
    ingested: { keep: false, why: "retention", startMs: OLD },
    pending: { keep: true, why: "not in the database yet" },
    stale: { keep: true, why: "not in the database yet" },
    refused: { keep: true, why: "the database refused the transcript" },
    legacy: { keep: true, why: "not in the database yet" },
    skipped: { keep: false, why: "retention", startMs: OLD },
    empty: { keep: false, why: "retention (empty call)", startMs: OLD }, // nothing to ingest
  });
  expect(dbState(join(calls, "ingested"))).toBe("ingested");
  expect(dbState(join(calls, "skipped"))).toBe("skipped");
  expect(dbState(join(calls, "legacy"))).toBe("none");
  // Without a store (a unit test, a tool) the database does not matter.
  expect(audioVerdict(audioFacts(join(calls, "legacy")), NOW).keep).toBe(false);
  // audio_retention_days: 7 keeps a 3-day-old call, 0 lets it go at once.
  expect(audioVerdict(audioFacts(join(calls, "ingested")), NOW, { retentionMs: 7 * DAY })).toEqual({ keep: true, why: "younger than 7 days" });
  expect(audioVerdict(audioFacts(join(calls, "ingested")), OLD + 1, { retentionMs: 0, requireDb: true }).keep).toBe(false);
  expect(audioVerdict(audioFacts(join(calls, "ingested")), NOW, { retentionMs: 3.5 * DAY })).toEqual({ keep: true, why: "younger than 3.5 days" });

  const logs: string[] = [];
  expireAudio(calls, NOW, (l) => logs.push(l), { requireDb: true });
  expect(logs.map((l) => l.split(" ")[2]).sort()).toEqual(["empty", "ingested", "skipped"]);
});

test("the verdict reads the costly facts only when they decide", () => {
  let startReads = 0;
  let voiceReads = 0;
  let validReads = 0;
  let dbReads = 0;
  const facts = (over: Partial<AudioFacts>): AudioFacts => ({
    deleted: false, keepAudio: false, done: { status: "published" }, transcript: true,
    transcriptValid: () => (validReads++, true), db: () => (dbReads++, "ingested"),
    startMs: () => (startReads++, OLD), voiced: () => (voiceReads++, false), ...over,
  });
  expect(audioVerdict(facts({ done: { status: "failed" } }), NOW)).toEqual({ keep: true, why: "failed" });
  expect(audioVerdict(facts({ done: "missing" }), NOW)).toEqual({ keep: true, why: "not finished" });
  expect(audioVerdict(facts({ done: "torn" }), NOW)).toEqual({ keep: true, why: "done.json unreadable" });
  expect(audioVerdict(facts({ keepAudio: true }), NOW).keep).toBe(true);
  expect(startReads).toBe(0);
  expect(audioVerdict(facts({}), NOW)).toEqual({ keep: false, why: "retention", startMs: OLD });
  expect(voiceReads).toBe(0); // published: voice does not matter
  expect(audioVerdict(facts({ done: { status: "empty" }, startMs: () => YOUNG }), NOW)).toEqual({ keep: true, why: "younger than 3 days" });
  expect(voiceReads).toBe(0); // too young anyway
  expect(audioVerdict(facts({ done: { status: "empty" }, voiced: () => true }), NOW)).toEqual({ keep: true, why: "empty, but voiced" });
  expect(audioVerdict(facts({ startMs: () => null }), NOW)).toEqual({ keep: true, why: "start unknown" });
  // The transcript is parsed only for a call old enough to lose its audio; the database asked only when it matters.
  validReads = dbReads = 0;
  expect(audioVerdict(facts({ startMs: () => YOUNG }), NOW, { requireDb: true }).keep).toBe(true);
  expect([validReads, dbReads]).toEqual([0, 0]);
  expect(audioVerdict(facts({ transcriptValid: () => (validReads++, false) }), NOW, { requireDb: true })).toEqual({ keep: true, why: "transcript.json does not validate" });
  expect([validReads, dbReads]).toEqual([1, 0]);
  expect(audioVerdict(facts({}), NOW)).toMatchObject({ keep: false });
  expect(dbReads).toBe(0); // no store: not asked
  expect(audioVerdict(facts({ db: () => (dbReads++, "pending") }), NOW, { requireDb: true })).toEqual({ keep: true, why: "not in the database yet" });
  expect(dbReads).toBe(1);
});

test("pages that never joined a call are removed a day later, unless anything in them could be a real call", () => {
  const calls = join(root, "lobbies");
  const lobby = (name: string, files: Files, age = 2 * DAY): string => {
    const dir = makeCall(name, { "done.json": { status: "not_joined" }, "self-1.jsonl": [batch(0, NOW - age)], ...files }, calls);
    rmSync(join(dir, "stt-cache"), { recursive: true });
    for (const file of readdirSync(dir)) utimesSync(join(dir, file), new Date(NOW - age), new Date(NOW - age));
    utimesSync(dir, new Date(NOW - age), new Date(NOW - age));
    return dir;
  };
  lobby("lobby", {});
  lobby("lobby-part~1", {});
  lobby("fresh", {}, 3600_000);
  lobby("voiced", { "source-2.jsonl": [batch(0, NOW - 2 * DAY, [0.01, 0.2])] });
  lobby("captions", { "events.jsonl": [{ page: "captions", t: 1, name: "cap", data: { a: "Anna Test", t: "hello" } }] });
  lobby("late-captions", { "late-events.jsonl": [{ page: "late-captions", t: 1, name: "meet.captions", data: { items: [] } }] });
  lobby("kept", { "keep-audio": "" });
  lobby("heard", {});
  lobby("published", { "done.json": published(OLD)["done.json"], "transcript.json": transcript(new Date(OLD).toISOString()) });
  lobby("recording", { "done.json": undefined });

  const forgotten: string[] = [];
  const ingest = { lastHeard: (page: string) => (page === "heard" ? NOW - 3600_000 : page === "lobby" ? NOW - 3 * DAY : null), forget: (page: string) => forgotten.push(page) };
  const logs: string[] = [];
  expect(collectLobbies(calls, NOW, (l) => logs.push(l), ingest).sort()).toEqual(["lobby", "lobby-part~1"]);
  expect(readdirSync(calls).sort()).toEqual(["captions", "fresh", "heard", "kept", "late-captions", "published", "recording", "voiced"]);
  expect(forgotten).toEqual(["lobby"]); // an earlier part's page is the live one's: not forgotten for it
  expect(logs.sort()).toEqual(["removed lobby-part~1: the page never joined a call", "removed lobby: the page never joined a call"]);
  expect(collectLobbies(join(root, "no-such-dir"), NOW, () => {})).toEqual([]);
});

test("a cut-short job's work directories go with the audio", () => {
  const dir = makeCall("work", { ...published(OLD), ".work": undefined }, join(root, "work"));
  mkdirSync(join(dir, ".work"));
  writeFileSync(join(dir, ".work", "part.wav"), new Uint8Array(10));
  mkdirSync(join(dir, "decode.work"));
  deleteAudio(dir, "retention", () => {});
  expect(readdirSync(dir).filter((f) => f.endsWith("work"))).toEqual([]);
});

test("the start of a recording: done.json, then debug.json, then the transcript's date, then the first batch received", () => {
  const dir = makeCall("start", { "self-1.jsonl": [batch(0, 5000)], "source-2.jsonl": [batch(0, 4000), batch(1, 1000)] }, join(root, "start"));
  expect(recordingStart(dir, {})).toBe(4000); // first line of each index, not the smallest anywhere
  writeFileSync(join(dir, "transcript.json"), JSON.stringify(transcript(new Date(3000).toISOString())));
  expect(recordingStart(dir, {})).toBe(3000);
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: 2000 }));
  expect(recordingStart(dir, {})).toBe(2000);
  expect(recordingStart(dir, { callStartMs: 1500 })).toBe(1500);
  expect(recordingStart(dir, { callStartMs: null })).toBe(2000);
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: null }));
  expect(recordingStart(dir, {})).toBe(3000);
});

test("a compressed call's FLAC goes with the rest, counted, and so do a cut-short compression's work files and a stranded next part", () => {
  const calls = join(root, "flac");
  const dir = makeCall("compressed", { ...published(OLD), "audio-compressed.json": { at: "x", streams: [{ key: "source-2", pcmBytes: 3200, flacBytes: 900 }] } }, calls);
  rmSync(join(dir, "source-2.pcm"));
  writeFileSync(join(dir, "source-2.flac"), new Uint8Array(900));
  mkdirSync(join(dir, ".flac-work"));
  writeFileSync(join(dir, ".flac-work", "in.wav"), new Uint8Array(100));
  // A next part a finish cut short left that could take no place (ingest.ts recover()): copies of this call's files.
  mkdirSync(join(dir, ".next-part"));
  writeFileSync(join(dir, ".next-part", "source-2.pcm"), new Uint8Array(40));
  // ...and the copy of its own audio a part could not put in place.
  mkdirSync(join(dir, ".own-part"));
  writeFileSync(join(dir, ".own-part", "source-2.pcm"), new Uint8Array(20));
  const logs: string[] = [];
  expireAudio(calls, NOW, (l) => logs.push(l));
  expect(readdirSync(dir).sort()).toEqual(["audio-compressed.json", "audio-deleted.json", "done.json", "self-1.jsonl", "transcript.json"]);
  expect(JSON.parse(readFileSync(join(dir, "audio-deleted.json"), "utf8"))).toMatchObject({ reason: "retention", bytes: 6400 + 900 + 100 + 40 + 20 + 2 });
  expect(logs).toEqual(["audio of compressed deleted (retention, 0 MB)"]);

  // a lobby's audio, deleted as soon as it is finished, in either form
  const lobby = makeCall("lobby", { "done.json": { status: "not_joined" } }, calls);
  writeFileSync(join(lobby, "mix-3.flac"), new Uint8Array(50));
  deleteAudio(lobby, "never joined a call", () => {});
  expect(readdirSync(lobby).filter((f) => /\.(?:pcm|flac)$/u.test(f) || f === "stt-cache")).toEqual([]);
  expect(JSON.parse(readFileSync(join(lobby, "audio-deleted.json"), "utf8")).bytes).toBe(6400 + 3200 + 50 + 2);
});

test("a paused retention (the configuration does not load) deletes nothing and removes no lobby; a number runs it again", async () => {
  // Found in review 2026-09-27: a broken config.json made the daemon fall back to 3 days of audio instead of the 30 set.
  const calls = join(root, "paused-calls");
  const old = makeCall("old-published", published(NOW - 20 * DAY), calls);
  const logs: string[] = [];
  let retention: number | null = null;
  let afterRuns = 0;
  const stop = startRetention({ callsDir: calls, log: (l) => logs.push(l), retention: () => retention, firstRunMs: 1, everyMs: 20, after: () => { afterRuns++; } });
  try {
    await Bun.sleep(70);
    expect(existsSync(join(old, "self-1.pcm"))).toBe(true);
    expect(logs.filter((l) => l.startsWith("retention paused"))).toHaveLength(1); // said once
    expect(afterRuns).toBeGreaterThan(0); // compression (lossless, checked) goes on
    retention = AUDIO_RETENTION_MS;
    for (let i = 0; i < 50 && existsSync(join(old, "self-1.pcm")); i++) await Bun.sleep(10);
    expect(existsSync(join(old, "self-1.pcm"))).toBe(false);
  } finally {
    stop();
  }
});
