import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callId, callMarkdown, callSummary, groupNotesFor, listCalls, notesMarkdown, readCall,
  type HiddenLookup, type NotesInfo, type Runtime } from "../../src/recorder/calls";
import { GROUP_NOTES_FILE, storedGroupNotes, writeGroupNotes } from "../../src/recorder/group-notes";
import { setTitle } from "../../src/recorder/transcript-file";
import { latestCallLanguage, latestCallTitle, partEvents, toMarkdown, type Transcript } from "../../src/recorder/pipeline";
import { createApp } from "../../src/recorder/app";
import { setGroupBoundary } from "../../src/recorder/meeting-action";
import { membershipGuard } from "../../src/recorder/meeting-groups";
import { removeCall } from "../../src/recorder/remove";
import { Ingest } from "../../src/recorder/ingest";
import { callTitle } from "../../extension/src/shared";

const root = mkdtempSync(join(tmpdir(), "gmc2-calls-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const rt = (over: Partial<Runtime> = {}): Runtime => ({ current: null, queued: [], selfName: "Vadim Test", now: 100_000, mergeGapMinutes: 0, ...over });
const ev = (t: number, name: string, data: Record<string, unknown> = {}) => ({ type: "event", page: "p", t, name, data, received: t + 5 });
const joined = (t: number, extra: Record<string, unknown> = {}) =>
  ev(t, "call.joined", { type: "call.joined", t, code: "abc-defg-hij", title: "Weekly sync", selfName: "Vadim Test", ...extra });

function makeCall(calls: string, id: string, files: Record<string, unknown>): string {
  const dir = join(calls, id);
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    const text = name.endsWith(".jsonl") ? (value as unknown[]).map((l) => JSON.stringify(l)).join("\n") + "\n"
      : typeof value === "string" ? value : JSON.stringify(value);
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function transcript(title: string, turns = 2): Transcript {
  return {
    schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:p", title, meetingDate: new Date(8000).toISOString(), duration: 1,
    meetingLink: "https://meet.google.com/abc-defg-hij", participants: [{ name: "Vadim Test", email: null }, { name: "Anna Test", email: null }],
    speakers: [{ id: 0, name: "Vadim Test" }, { id: 1, name: "Anna Test" }],
    turns: Array.from({ length: turns }, (_, index) => ({ index, text: `реплика ${index}`, speakerId: index % 2, speakerName: index % 2 ? "Anna Test" : "Vadim Test", startTime: index, endTime: index + 1, sentiment: null, stream: "self", via: "self" })),
    gaps: [],
  };
}

test("rejoins group before the list limit, preserve empty visits and share one wall-clock transcript", () => {
  const calls = join(root, "grouped");
  const start = 1_000_000;
  const published = (id: string, at: number) => {
    const t = { ...transcript(id), meetingDate: new Date(at).toISOString() };
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 60_000, "call.ended")],
      "done.json": { status: "published" }, "transcript.json": t, "transcript.md": toMarkdown(t) });
  };
  published("first", start);
  makeCall(calls, "empty-visit", { "events.jsonl": [joined(start + 300_000), ev(start + 310_000, "call.ended")],
    "done.json": { status: "empty" } });
  published("inclusive", start + 1_260_000);
  published("separate", start + 2_520_001);

  const runtime = rt({ mergeGapMinutes: 20 });
  expect(listCalls(calls, 2, runtime).map(s => s.id)).toEqual(["separate", "first"]);
  const detail = readCall(calls, "inclusive", runtime)!;
  expect(detail.summary).toMatchObject({ id: "first", title: "first", parts: ["first", "empty-visit", "inclusive"],
    turns: 4, durationMs: 130_000 });
  expect(detail.breaks).toEqual([{ at: 300, gap: 240 }, { at: 1260, gap: 950 }]);
  expect(detail.transcript?.turns.map(t => t.startTime)).toEqual([0, 1, 1260, 1261]);
  expect(callMarkdown(calls, "inclusive", runtime)).toContain("[05:00] Rejoined");
  expect(listCalls(calls, 10, rt()).map(s => s.id)).toEqual(["separate", "inclusive", "empty-visit", "first"]);
});

test("an empty visit does not advance the automatic rejoin window", () => {
  const calls = join(root, "empty-window");
  for (const [id, at, status] of [["first", 1_000, "published"], ["empty-visit", 1_200_000, "empty"],
    ["later", 1_300_000, "published"]] as const) {
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 10_000, "call.ended")],
      "done.json": { status }, ...(status === "published" && { "transcript.json": transcript(id) }) });
  }
  const list = listCalls(calls, 10, rt({ mergeGapMinutes: 20 }));
  expect(list.map(s => s.id)).toEqual(["later", "first"]);
  expect(list[1]?.parts).toEqual(["first", "empty-visit"]);
});

test("hidden recordings and unknown archive visibility cannot enter a group's transcript", () => {
  const calls = join(root, "group-visibility");
  for (const [id, at] of [["first", 10_000], ["second", 50_000], ["third", 90_000]] as const) {
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 30_000, "call.ended")],
      "done.json": { status: "published" }, "transcript.json": transcript(id), "db.json": { id: `meet:${id}` } });
  }
  const runtime = rt({ mergeGapMinutes: 20 });
  const hidden = () => new Map([["meet:second", { reason: "test", duplicateOf: null }]]);
  expect(listCalls(calls, 10, runtime, hidden)[0]?.parts).toEqual(["first", "third"]);
  expect(readCall(calls, "second", runtime, undefined, hidden)?.hidden?.reason).toBe("test");
  expect(listCalls(calls, 10, runtime, () => null).map(s => s.id)).toEqual(["third", "second", "first"]);
});

test("call ids: a page or an earlier part, nothing that could leave the calls directory", () => {
  for (const ok of ["mfk2x9a-4hq1ze", "abc-123~2", "a~9999", "x".repeat(80)]) expect(callId(ok)).toBe(ok);
  for (const bad of ["", "../etc", "a/b", "ABC", "a~", "a~12345", "a~1~2", "x".repeat(81), "a b", ".", "..", "a\u0000", 42, null]) expect(callId(bad)).toBeNull();
});

test("user titles: trimmed, whitespace collapsed, 1..200 characters", () => {
  expect(callTitle("  Планёрка \n команды  ")).toBe("Планёрка команды");
  expect(callTitle("   ")).toBeNull();
  expect(callTitle("я".repeat(200))).toBe("я".repeat(200));
  expect(callTitle("я".repeat(201))).toBeNull();
  expect(callTitle(7)).toBeNull();
});

test("latest call.title wins, by time; malformed ones are ignored", () => {
  expect(latestCallTitle([ev(5, "call.title", { title: "B" }), ev(3, "call.title", { title: "A" }), ev(9, "call.title", { title: " " })])).toBe("B");
  expect(latestCallTitle([ev(5, "roster", { names: [] })])).toBeNull();
});

test("listing: only joined calls, newest first, status from the files and the finishing queue", () => {
  const calls = join(root, "list");
  makeCall(calls, "rec", { "events.jsonl": [ev(900, "page.loaded", { url: "/abc-defg-hij" }), joined(1000), ev(1100, "meet.device", { d: "spaces/s/devices/2", name: "Anna Test", state: 3 }), ev(1200, "roster", { names: ["Vadim Test", "Boris Test"] }), ev(1300, "call.title", { title: "Renamed" }), ev(1250, "call.title", { title: "Older" })] });
  makeCall(calls, "left", { "events.jsonl": [joined(2000), ev(5000, "call.ended", { reason: "control_gone" })] });
  makeCall(calls, "paused", { "events.jsonl": [joined(3000), ev(4000, "capture.stopped", { reason: "user" })] });
  makeCall(calls, "resumed", { "events.jsonl": [joined(3500), ev(4000, "capture.stopped", { reason: "user" }), joined(4500, { resumed: true })] });
  makeCall(calls, "retry", { "events.jsonl": [joined(6000)], "attempts.json": { n: 1, nextAt: 160_000, error: "Error: DeepInfra 402\n    at stack", stt: true } });
  makeCall(calls, "busy", { "events.jsonl": [joined(7000)], "attempts.json": { n: 1, nextAt: 50_000, error: "x" } });
  makeCall(calls, "queued", { "events.jsonl": [joined(7500)] });
  const t = transcript("Weekly sync (renamed)");
  makeCall(calls, "ready", {
    "events.jsonl": [joined(8000), ev(8100, "call.title", { title: "Ignored, the transcript has one" }), ev(9000, "call.ended")],
    "done.json": { status: "published", part: 1, turns: 2, published: join(root, "inbox", "x.json") },
    "transcript.json": t, "transcript.md": toMarkdown(t), "debug.json": { callStartMs: 8000, callEndMs: 70_500 },
  });
  makeCall(calls, "failed", {
    "events.jsonl": [joined(9500), ev(9900, "call.ended")], "late-events.jsonl": [ev(20_000, "call.title", { title: "Named after the fact" })],
    "done.json": { status: "failed", error: "Error: STT down\nmore", attempts: 7 },
  });
  makeCall(calls, "empty", { "events.jsonl": [joined(9700)], "done.json": { status: "empty", part: 1, turns: 0 }, "self-1.jsonl": [{ t0: 9800, samples: 32000, sampleRate: 16000, rms: [] }] });
  makeCall(calls, "lobby", { "events.jsonl": [ev(10_000, "page.loaded", { url: "/abc-defg-hij" })] });
  makeCall(calls, "home", { "events.jsonl": [ev(10_000, "page.loaded", { url: "/" })], "done.json": { status: "not_joined" } });
  makeCall(calls, "Not-A-Call", { "events.jsonl": [joined(11_000)] });

  const list = listCalls(calls, 50, rt({ current: "busy", queued: ["queued"] }));
  expect(list.map((c) => [c.id, c.status])).toEqual([
    ["empty", "empty"], ["failed", "failed"], ["ready", "ready"], ["queued", "processing"], ["busy", "processing"], ["retry", "retrying"],
    ["resumed", "recording"], ["paused", "processing"], ["left", "processing"], ["rec", "recording"],
  ]);
  const by = Object.fromEntries(list.map((c) => [c.id, c]));
  expect(by.rec).toEqual({ id: "rec", part: 1, title: "Renamed", code: "abc-defg-hij", startedAt: 1000, endedAt: null, durationMs: 99_000, status: "recording", participants: ["Boris Test", "Anna Test"], turns: 0 });
  expect(by.left).toMatchObject({ endedAt: 5000, durationMs: 3000 });
  expect(by.paused).toMatchObject({ endedAt: 4000, durationMs: 1000 });
  expect(by.resumed).toMatchObject({ startedAt: 3500, endedAt: null });
  expect(by.retry).toMatchObject({ nextAttemptAt: 160_000, error: "Error: DeepInfra 402" });
  expect(by.busy!.nextAttemptAt).toBeUndefined();
  expect(by.ready).toMatchObject({ title: "Weekly sync (renamed)", participants: ["Vadim Test", "Anna Test"], turns: 2, durationMs: 62_500, endedAt: 9000 });
  expect(by.failed).toMatchObject({ title: "Named after the fact", error: "Error: STT down", endedAt: 9900 });
  expect(by.empty).toMatchObject({ endedAt: 11_800, durationMs: 2100 }); // closed for silence: ends with its last audio

  expect(listCalls(calls, 3, rt()).map((c) => c.id)).toEqual(["empty", "failed", "ready"]);
  expect(callSummary(calls, "lobby", rt())).toBeNull();
  expect(callSummary(calls, "home", rt())).toBeNull();
  expect(callSummary(calls, "missing", rt())).toBeNull();
  expect(callSummary(calls, "../list/rec", rt())).toBeNull();
});

test("latest listed call.language wins, by time; unlisted ones are ignored", () => {
  expect(latestCallLanguage([ev(5, "call.language", { language: "en" }), ev(3, "call.language", { language: "ru" }), ev(9, "call.language", { language: "de" })])).toBe("en");
  expect(latestCallLanguage([ev(5, "call.title", { title: "en" })])).toBeNull();
  // The relay states the choice in force at every join: null for a meeting nobody chose a language for, so a choice
  // made for another meeting in the same tab no longer counts.
  expect(latestCallLanguage([ev(5, "call.language", { language: "en" }), ev(7, "call.language", { language: null }), ev(8, "call.language", { language: "de" })])).toBeNull();
  expect(latestCallLanguage([ev(5, "call.language", { language: null }), ev(7, "call.language", { language: "en" })])).toBe("en");
  expect(latestCallLanguage([ev(5, "call.language", { language: "en" }), ev(7, "call.language", {})])).toBe("en"); // no field: not a statement
});

test("a call in another language than Russian says which, while recorded and once published", () => {
  const calls = join(root, "languages");
  makeCall(calls, "live-en", { "events.jsonl": [joined(1000), ev(1500, "call.language", { language: "en" })] });
  makeCall(calls, "live-back", { "events.jsonl": [joined(1000), ev(1500, "call.language", { language: "en" }), ev(1600, "call.language", { language: "ru" })] });
  makeCall(calls, "done-en", { "events.jsonl": [joined(1000)], "done.json": { status: "published" }, "transcript.json": { ...transcript("English sync"), language: "en" } });
  makeCall(calls, "done-ru", { "events.jsonl": [joined(1000)], "done.json": { status: "published" }, "transcript.json": { ...transcript("Планёрка"), language: "ru" } });
  makeCall(calls, "done-old", { "events.jsonl": [joined(1000)], "done.json": { status: "published" }, "transcript.json": transcript("Before languages") });
  // A choice that reached the service after the call was finished changed nothing that was transcribed.
  makeCall(calls, "late", { "events.jsonl": [joined(1000)], "done.json": { status: "failed", error: "x" }, "late-events.jsonl": [ev(9000, "call.language", { language: "en" })] });
  expect(callSummary(calls, "live-en", rt())!.language).toBe("en");
  expect(callSummary(calls, "done-en", rt())!.language).toBe("en");
  for (const id of ["live-back", "done-ru", "done-old", "late"]) expect("language" in callSummary(calls, id, rt())!).toBe(false);
});

test("title rule without a transcript: Meet's title from the join, else the code", () => {
  const calls = join(root, "titles");
  makeCall(calls, "meet", { "events.jsonl": [joined(1000, { title: "Meet – Design review" })] });
  makeCall(calls, "code", { "events.jsonl": [joined(1000, { title: "" })] });
  expect(callSummary(calls, "meet", rt())!.title).toBe("Design review");
  expect(callSummary(calls, "code", rt())!.title).toBe("abc-defg-hij");
});

test("an earlier part with a transcript but no join event uses the published clock", () => {
  const calls = join(root, "parts");
  const t = transcript("Weekly sync (part 2)", 1);
  makeCall(calls, "page~1", {
    "part.json": { part: 2, previous: "page~0" }, "done.json": { status: "published", part: 2, published: null }, "transcript.json": t,
    "events.jsonl": [ev(500, "page.loaded", { url: "/abc-defg-hij" })],
    "self-1.jsonl": [{ t0: 4000, samples: 32000, sampleRate: 16000 }, { t0: 6000, samples: 16000, sampleRate: 16000 }],
    "source-2.jsonl": [{ t0: 3000, samples: 32000, sampleRate: 16000 }],
  });
  expect(callSummary(calls, "page~1", rt())).toMatchObject({ id: "page~1", part: 2, startedAt: 8000, endedAt: 7000, code: "abc-defg-hij", durationMs: 60_000, status: "ready", turns: 1 });
});

test("an earlier part in which nobody spoke is not listed: the meeting went on in the next one, under its number", () => {
  // Found in the audit 2026-09-29: waiting alone for ten minutes listed an empty "Weekly sync" next to the meeting.
  const calls = join(root, "waited");
  makeCall(calls, "page~1", { "events.jsonl": [joined(1000)], "done.json": { status: "empty", part: 1, turns: 0 }, "debug.json": { callStartMs: 1000, callEndMs: 61_000 } });
  makeCall(calls, "page", { "events.jsonl": [joined(700_000)], "part.json": { part: 1, previous: "page~1" } });
  makeCall(calls, "alone", { "events.jsonl": [joined(1000)], "done.json": { status: "empty", part: 1, turns: 0 } }); // the only part: listed
  expect(listCalls(calls, 10, rt()).map((c) => [c.id, c.part, c.status])).toEqual([["page", 1, "recording"], ["alone", 1, "empty"]]);
  expect(readCall(calls, "page~1", rt())).toBeNull();
});

test("a finished call with no end event ends where the pipeline ended it, not with the silence its tab sent after", () => {
  const calls = join(root, "ended-by-pipeline");
  const index = [{ t0: 1000, samples: 32000, sampleRate: 16000 }, { t0: 600_000, samples: 32000, sampleRate: 16000 }];
  makeCall(calls, "silence", { "events.jsonl": [joined(1000)], "done.json": { status: "empty", part: 1 }, "debug.json": { callStartMs: 1000, callEndMs: 62_000 }, "self-1.jsonl": index });
  makeCall(calls, "older", { "events.jsonl": [joined(1000)], "done.json": { status: "empty", part: 1 }, "self-1.jsonl": index }); // before debug.json said
  expect(callSummary(calls, "silence", rt())).toMatchObject({ endedAt: 62_000, durationMs: 61_000 });
  expect(callSummary(calls, "older", rt())).toMatchObject({ endedAt: 602_000 });
  // Cut before a night asleep (or at the longest part): the leave its events hold after the cut (the tab's on waking,
  // the next part's) is not this part's end. A call that left before any cut still ends at its leave.
  const woke = [joined(1000), ev(60_000_000, "call.ended", { reason: "control_gone" })];
  makeCall(calls, "slept", { "events.jsonl": woke, "done.json": { status: "published", part: 1 }, "debug.json": { callStartMs: 1000, callEndMs: 62_000, callEnd: { by: "page_gap" } }, "self-1.jsonl": index });
  makeCall(calls, "cut", { "events.jsonl": woke, "done.json": { status: "published", part: 1 }, "debug.json": { callStartMs: 1000, callEndMs: 62_000, callEnd: { by: "max_part" } }, "self-1.jsonl": index });
  makeCall(calls, "left", { "events.jsonl": [joined(1000), ev(61_000, "call.ended")], "done.json": { status: "published", part: 1 }, "debug.json": { callStartMs: 1000, callEndMs: 66_000, callEnd: { by: "leave" } } });
  // Ended a minute after its last sign although a leave came later: a call with no audio whose tab reported the leave
  // the next morning (pipeline.ts callEnd), or a leave that arrived while the call was being finished.
  makeCall(calls, "no-audio", { "events.jsonl": woke, "done.json": { status: "published", part: 1 }, "debug.json": { callStartMs: 1000, callEndMs: 62_000, callEnd: { by: "last_activity" }, noAudio: true } });
  expect(["slept", "cut", "left", "no-audio"].map((id) => callSummary(calls, id, rt())?.endedAt)).toEqual([62_000, 62_000, 61_000, 62_000]);
  expect(callSummary(calls, "no-audio", rt())).toMatchObject({ startedAt: 1000, durationMs: 61_000, status: "ready" });
  // Left 20 min into a break nobody came back from (held open while its tab was in the call): the pipeline ended it a
  // minute after its last words, and so does the list, its duration included.
  const late = [joined(1000), ev(1_800_000, "call.ended", { reason: "user" })];
  makeCall(calls, "break", { "events.jsonl": late, "done.json": { status: "empty", part: 1 }, "debug.json": { callStartMs: 1000, callEndMs: 661_000, callEnd: { by: "last_activity" } } });
  expect(callSummary(calls, "break", rt())).toMatchObject({ endedAt: 661_000, durationMs: 660_000 });
});

test("a directory another meeting was joined in shows only the meeting before it until that one is finished", () => {
  // Found in the audit 2026-09-29 (recording-path#5): Meet moves a tab from one meeting to the next without a page load.
  // Until the finisher cuts the directory at that join, the list showed the first meeting as still being recorded,
  // under the second one's title, with everyone's names.
  const calls = join(root, "same-tab");
  makeCall(calls, "tab", {
    "events.jsonl": [
      joined(1000), ev(1500, "roster", { names: ["Vadim Test", "Anna Test"], devices: { "spaces/aaa/devices/1": "Anna Test" } }),
      ev(40_000, "call.ended", { reason: "url" }), ev(59_000, "meet.device", { d: "spaces/bbb/devices/7", name: "Boris Test" }),
      joined(60_000, { code: "xyz-abcd-efg", title: "Design review" }), ev(60_000, "call.language", { language: "en" }),
      ev(61_000, "roster", { names: ["Vadim Test", "Boris Test"] }), ev(62_000, "call.title", { title: "Design review, renamed" }),
    ],
  });
  expect(callSummary(calls, "tab", rt())).toMatchObject({
    title: "Weekly sync", code: "abc-defg-hij", status: "processing", startedAt: 1000, endedAt: 40_000, durationMs: 39_000, participants: ["Anna Test"],
  });
  expect(callSummary(calls, "tab", rt())!.language).toBeUndefined();
  // With no leave of its own before the other meeting's join (lost, or Meet moved on at once), it ended there: it was
  // listed as still being recorded, its duration growing with the other meeting.
  makeCall(calls, "no-leave", { "events.jsonl": [joined(1000), joined(60_000, { code: "xyz-abcd-efg", title: "Design review" })] });
  expect(callSummary(calls, "no-leave", rt())).toMatchObject({ title: "Weekly sync", status: "processing", endedAt: 60_000, durationMs: 59_000 });
});

test("a title given on the meetings page to a directory another meeting was joined in names the meeting it lists", async () => {
  // Dated now, the title fell after the other meeting's join: the list, which shows the meeting before it, did not
  // change, and once the finisher cut the directory there the title went to the other meeting.
  const calls = join(root, "same-tab-rename");
  const disk = { critical: () => false, status: () => null, markFull: () => {} };
  const app = createApp({
    secret: "s3cret", callsDir: calls, port: () => 27556, build: null, config: () => ({ apiKey: "key", selfName: "Vadim Test" }), disk,
    ingest: new Ingest({ callsDir: calls, disk, log: () => {} }), finishing: () => ({ current: null, queued: [] }), log: () => {},
  });
  const rename = (id: string, title: string) => app(new Request(`http://127.0.0.1:27556/v2/calls/${id}/title`, {
    method: "POST", headers: { authorization: "Bearer s3cret", "content-type": "application/json" }, body: JSON.stringify({ title }),
  }));
  const next = { at: 40_000, from: 60_000, byJoin: true, newMeeting: true as const };
  const dir = makeCall(calls, "tab", {
    "events.jsonl": [joined(1000), ev(40_000, "call.ended", { reason: "url" }), joined(60_000, { code: "xyz-abcd-efg", title: "Design review" })],
  });
  expect((await rename("tab", "Weekly sync, renamed")).status).toBe(200);
  expect(callSummary(calls, "tab", rt())!.title).toBe("Weekly sync, renamed");
  // What the finisher reads for the meeting before the join (pipeline.ts partEvents), and not the next meeting.
  const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(latestCallTitle(partEvents(events, next))).toBe("Weekly sync, renamed");
  expect(latestCallTitle(events.filter((e) => e.t >= next.from))).toBeNull();
  // A directory with one meeting is renamed as before, dated now.
  makeCall(calls, "one", { "events.jsonl": [joined(1000)] });
  const before = Date.now();
  expect((await rename("one", "Planning")).status).toBe(200);
  const own = readFileSync(join(calls, "one", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
  expect([own.name, own.data.title, own.t >= before]).toEqual(["call.title", "Planning", true]);
});

test("reading a call: summary plus transcript; markdown only when there is one", () => {
  const calls = join(root, "read");
  const t = transcript("Planning");
  makeCall(calls, "done", { "events.jsonl": [joined(1000)], "done.json": { status: "published" }, "transcript.json": t, "transcript.md": toMarkdown(t) });
  makeCall(calls, "live", { "events.jsonl": [joined(1000)] });
  makeCall(calls, "lobby", { "events.jsonl": [ev(1, "page.loaded", { url: "/abc-defg-hij" })], "transcript.md": "# not a meeting\n" });
  expect(readCall(calls, "done", rt())!.transcript!.title).toBe("Planning");
  expect(readCall(calls, "live", rt())).toMatchObject({ summary: { status: "recording" }, transcript: null });
  expect(readCall(calls, "lobby", rt())).toBeNull();
  expect(callMarkdown(calls, "done", rt())).toStartWith("# Planning\n");
  expect(callMarkdown(calls, "live", rt())).toBeNull();
  expect(callMarkdown(calls, "lobby", rt())).toBeNull();
});

test("renaming a published call rewrites its files atomically and never touches an old inbox copy", () => {
  const calls = join(root, "rename");
  // A call directory from before the inbox was dropped still names its inbox copy in done.json.
  const inbox = join(root, "rename-inbox", "meet-assistant");
  mkdirSync(inbox, { recursive: true });
  const published = join(inbox, "1970-01-01_page.json");
  const t = transcript("Old title");
  writeFileSync(published, JSON.stringify(t));
  makeCall(calls, "page", { "events.jsonl": [joined(1000)], "done.json": { status: "published", published }, "transcript.json": t, "transcript.md": toMarkdown(t) });
  const before = callSummary(calls, "page", rt())!;
  expect(before.title).toBe("Old title");

  expect(setTitle(join(calls, "page"), "Новое имя")).toBe(true);
  expect(JSON.parse(readFileSync(published, "utf8")).title).toBe("Old title");
  expect(readdirSync(join(root, "rename-inbox"))).toEqual(["meet-assistant"]);
  expect(JSON.parse(readFileSync(join(calls, "page", "transcript.json"), "utf8")).title).toBe("Новое имя");
  expect(readFileSync(join(calls, "page", "transcript.md"), "utf8")).toStartWith("# Новое имя\n");
  expect(readdirSync(join(calls, "page")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  expect(callSummary(calls, "page", rt())!.title).toBe("Новое имя"); // the cached summary follows the rename

  // The listener (the daemon's database update) is told; its failure never fails the rename.
  const told: [string, string][] = [];
  expect(setTitle(join(calls, "page"), "Третье имя", (dir, title) => told.push([dir, title]))).toBe(true);
  expect(told).toEqual([[join(calls, "page"), "Третье имя"]]);
  expect(setTitle(join(calls, "page"), "Четвёртое", () => { throw new Error("database is locked"); })).toBe(true);
  expect(JSON.parse(readFileSync(join(calls, "page", "transcript.json"), "utf8")).title).toBe("Четвёртое");

  makeCall(calls, "failed", { "events.jsonl": [joined(1000)], "done.json": { status: "failed", error: "x" } });
  expect(setTitle(join(calls, "failed"), "Nope", () => told.push(["failed", "Nope"]))).toBe(false);
  expect(setTitle(join(calls, "..", "rename"), "Nope")).toBe(false);
  expect(told).toHaveLength(1);
});

test("a published call's detail carries its database id and AI notes; its markdown ends with the notes", () => {
  const calls = join(root, "notes");
  const t = transcript("Planning");
  makeCall(calls, "done", { "events.jsonl": [joined(1000)], "done.json": { status: "published" }, "transcript.json": t, "transcript.md": toMarkdown(t), "db.json": { id: "meet:done", hash: "h", at: "x" } });
  makeCall(calls, "pending", { "events.jsonl": [joined(1000)], "done.json": { status: "published" }, "transcript.json": t, "transcript.md": toMarkdown(t), "db.json": { pending: true } });
  makeCall(calls, "live", { "events.jsonl": [joined(1000)] });
  const notes = {
    overview: "We agreed on the plan.", short_summary: "Plan",
    action_items: [{ owner: "Anna Test", task: "Send the draft", due: "2026-10-01" }, { owner: "", task: "Book a room", due: null }],
    decisions: ["Ship on Friday"], open_questions: [], keywords: ["plan", "release"],
  };
  const asked: (string | null)[] = [];
  const lookup = (dbId: string | null): NotesInfo | null => {
    asked.push(dbId);
    return dbId === null ? { notesState: "pending", notes: null } : { notesState: "ready", notes };
  };
  expect(readCall(calls, "done", rt(), lookup)).toMatchObject({ dbId: "meet:done", notesState: "ready", notes });
  expect(readCall(calls, "pending", rt(), lookup)).toMatchObject({ notesState: "pending", notes: null });
  expect("dbId" in readCall(calls, "pending", rt(), lookup)!).toBe(false);
  const live = readCall(calls, "live", rt(), lookup)!;
  expect(["dbId" in live, "notesState" in live]).toEqual([false, false]); // still recording: no notes to speak of
  expect(asked).toEqual(["meet:done", null, null]);
  // Without a lookup (a daemon without a store) the detail is what it always was.
  expect(Object.keys(readCall(calls, "pending", rt())!)).toEqual(["summary", "transcript"]);

  const markdown = callMarkdown(calls, "done", rt(), lookup)!;
  expect(markdown).toStartWith(toMarkdown(t));
  expect(markdown.slice(toMarkdown(t).length)).toBe(`\n${notesMarkdown(notes)}`);
  expect(notesMarkdown(notes)).toBe([
    "## Notes", "", "We agreed on the plan.", "",
    "### Action items", "", "- **Anna Test**: Send the draft (due 2026-10-01)", "- Book a room", "",
    "### Decisions", "", "- Ship on Friday", "",
    "Keywords: plan, release", "",
  ].join("\n"));
  expect(callMarkdown(calls, "pending", rt(), lookup)).toBe(toMarkdown(t));
});

test("a finished call's detail says which stretches of it arrived too late for its transcript", () => {
  const calls = join(root, "late-audio");
  const start = 1000;
  const late = (key: string, s: number, seconds = 2) => ({ key, kind: key.replace(/-\d+$/u, ""), seq: s, t0: start + s * 1000, samples: seconds * 16_000, sampleRate: 16_000, received: 5 });
  const lines = [
    late("self-1", 600), late("self-1", 602), late("source-2", 600.5), // one stretch, every stream of it replayed
    late("self-1", 900),
    late("self-1", 1199), // up to the call's end, not past it
    late("self-1", -1, 1), // its lobby: before the call
    { key: "self-1", seq: 3 }, // no time: says nothing
  ];
  const debug = { callStartMs: start, callEndMs: start + 1_200_000 };
  const t = transcript("Planning");
  makeCall(calls, "done", { "events.jsonl": [joined(start)], "done.json": { status: "published" }, "transcript.json": t, "transcript.md": toMarkdown(t), "debug.json": debug, "late-audio.jsonl": lines });
  expect(readCall(calls, "done", rt())!.lateAudio).toEqual([{ startTime: 600, endTime: 604 }, { startTime: 900, endTime: 902 }, { startTime: 1199, endTime: 1200 }]);
  // The markdown export ("Copy text", "Download .md") says so too, where the transcript lists its gaps. Found in
  // review 2026-09-29: only the meetings page did.
  const markdown = callMarkdown(calls, "done", rt())!;
  expect(markdown.split("\n").slice(0, 6)).toEqual([
    "# Planning", "", `- Date: ${t.meetingDate}`, "- Participants: Vadim Test, Anna Test", "- Arrived after the transcript was made, not in it: 10:00–10:04, 15:00–15:02, 19:59–20:00", "",
  ]);
  expect(markdown.slice(markdown.indexOf("\n[")).trimEnd()).toBe(toMarkdown(t).slice(toMarkdown(t).indexOf("\n[")).trimEnd());
  // An empty part says it too: nobody may have been silent after all.
  makeCall(calls, "empty", { "events.jsonl": [joined(start)], "done.json": { status: "empty" }, "debug.json": debug, "late-audio.jsonl": [late("source-2", 10)] });
  expect(readCall(calls, "empty", rt())).toMatchObject({ summary: { status: "empty" }, lateAudio: [{ startTime: 10, endTime: 12 }] });
  // Nothing late, or no bounds to place it in: no field at all.
  makeCall(calls, "clean", { "events.jsonl": [joined(start)], "done.json": { status: "published" }, "transcript.json": transcript("Clean"), "debug.json": debug });
  makeCall(calls, "unplaced", { "events.jsonl": [joined(start)], "done.json": { status: "published" }, "transcript.json": transcript("Unplaced"), "late-audio.jsonl": lines });
  for (const id of ["clean", "unplaced"]) expect("lateAudio" in readCall(calls, id, rt())!).toBe(false);
});

test("a call the database hides is left out of the list, and its detail says so; a database that cannot say hides nothing", () => {
  const calls = join(root, "hidden");
  const t = transcript("Planning");
  makeCall(calls, "kept", { "events.jsonl": [joined(1000)], "done.json": { status: "published" }, "transcript.json": t, "db.json": { id: "meet:kept", hash: "h", at: "x" } });
  makeCall(calls, "dupe", { "events.jsonl": [joined(2000)], "done.json": { status: "published" }, "transcript.json": t, "db.json": { id: "meet:dupe", hash: "h", at: "x" } });
  makeCall(calls, "live", { "events.jsonl": [joined(3000)] });
  const hidden: HiddenLookup = () => new Map([["meet:dupe", { reason: "duplicate", duplicateOf: "meet:kept" }]]);
  expect(listCalls(calls, 50, rt(), hidden).map((c) => c.id)).toEqual(["live", "kept"]);
  expect(readCall(calls, "dupe", rt(), undefined, hidden)).toMatchObject({ dbId: "meet:dupe", hidden: { reason: "duplicate", duplicateOf: "meet:kept" } });
  expect("hidden" in readCall(calls, "kept", rt(), undefined, hidden)!).toBe(false);
  // Best effort: no database (null) or one that fails lists every directory, as before.
  expect(listCalls(calls, 50, rt(), () => null).map((c) => c.id)).toEqual(["live", "dupe", "kept"]);
  const broken: HiddenLookup = () => { throw new Error("database is locked"); };
  expect(listCalls(calls, 50, rt(), broken).map((c) => c.id)).toEqual(["live", "dupe", "kept"]);
  expect("hidden" in readCall(calls, "dupe", rt(), undefined, broken)!).toBe(false);
  // A db.json written later (the outbox ingested the call) is seen: the cached reading follows it.
  writeFileSync(join(calls, "live", "db.json"), JSON.stringify({ id: "meet:dupe" }));
  expect(listCalls(calls, 50, rt(), hidden).map((c) => c.id)).toEqual(["kept"]);
});

test.each(["persisted ID", "legacy events", "legacy start", "legacy transcript"])("a replacement member with matching stat keys invalidates the guard (%s)", async (kind) => {
  const calls = join(root, `stable-guard-${kind}`);
  const runtime = () => rt({ mergeGapMinutes: 20 });
  const put = (id: string, start: number, replacement = false) => makeCall(calls, id, kind === "legacy transcript" ? {
    "done.json": { status: "published" },
    "debug.json": { callStartMs: start, callEndMs: start + 10_000 },
    "transcript.json": {
      ...transcript("Meeting"), meetingDate: new Date(start).toISOString(),
      turns: transcript("Meeting").turns.map(turn => ({ ...turn, text: replacement ? "new recording" : "old recording" })),
    },
  } : {
    "events.jsonl": [ev(900_000, "page.loaded"),
      { ...joined(start), received: start + (replacement && kind === "legacy events" ? 6 : 5) },
      ev(start + 10_000, "call.ended")],
    "done.json": { status: "failed" },
    ...(kind === "persisted ID" && id === "later" && { "recording-id.json": {
      id: replacement ? "adaef447-6416-40ce-a8bc-1638f72452a1" : "c8da05a5-bfef-4e8d-a5a2-f1055e73915f",
    } }),
  });
  const start = 1_000_000;
  put("first", start);
  const later = put("later", start + 60_000);
  const fixedTime = new Date("2026-01-01T00:00:00Z");
  const fingerprints = () => [later, ...readdirSync(later).map(file => join(later, file))].map(path => {
    utimesSync(path, fixedTime, fixedTime);
    const { dev, ino, size, mtimeMs } = statSync(path);
    return [dev, ino, size, mtimeMs];
  });
  const before = fingerprints();
  const guard = readCall(calls, "first", runtime())!.summary.guard!;
  const disk = { critical: () => false, status: () => null, markFull: () => {} };
  const removals: string[] = [];
  const app = createApp({
    secret: "guard", callsDir: calls, port: () => 27556, build: null, config: () => ({ apiKey: null, selfName: "" }), disk,
    ingest: new Ingest({ callsDir: calls, disk, log: () => {} }), finishing: runtime, runtime, log: () => {},
    remove: (id) => { removals.push(id); return { ok: true, removed: [id] }; },
  });
  const remove = () => app(new Request(
    `http://127.0.0.1:27556/v2/guarded/calls/first?count=${guard?.count}&digest=${guard?.digest}`,
    { method: "DELETE", headers: { authorization: "Bearer guard" } },
  ));
  expect(guard?.count).toBe(2);
  expect(guard?.digest).toMatch(/^[a-f0-9]{64}$/u);
  // Rewrite the same-size files in place to force the same cache keys on every filesystem.
  put("later", start + (kind === "legacy start" ? 61_000 : 60_000), true);
  expect(fingerprints()).toEqual(before);
  const replacement = readCall(calls, "first", runtime())!.summary.guard!;
  expect(replacement.count).toBe(guard.count);
  expect(replacement.digest).not.toBe(guard.digest);
  const response = await remove();
  expect([response.status, await response.text()]).toEqual([412, expect.stringContaining("changed")]);
  if (kind !== "persisted ID") expect(readdirSync(later)).not.toContain("recording-id.json");
  rmSync(join(calls, "first"), { recursive: true });
  expect((await remove()).status).toBe(412);
  expect(removals).toEqual([]);
});

test("rename refuses a symbolic link to a recording outside the archive", async () => {
  const calls = join(root, "links");
  const outside = makeCall(root, "external", { "events.jsonl": [joined(9000)], "done.json": { status: "failed" } });
  mkdirSync(calls);
  symlinkSync(outside, join(calls, "linked"));
  const disk = { critical: () => false, status: () => null, markFull: () => {} };
  const app = createApp({
    secret: "guard", callsDir: calls, port: () => 27556, build: null, config: () => ({ apiKey: null, selfName: "" }), disk,
    ingest: new Ingest({ callsDir: calls, disk, log: () => {} }), finishing: () => rt(), log: () => {},
  });
  const result = await app(new Request("http://127.0.0.1:27556/v2/calls/linked/title", {
    method: "POST", headers: { authorization: "Bearer guard" }, body: JSON.stringify({ title: "Outside" }),
  }));
  expect(result.status).toBe(404);
  expect(readdirSync(outside)).not.toContain("late-events.jsonl");
});

test("manual merge keeps the recordings after an empty head of the later meeting", () => {
  const calls = join(root, "merge-empty-head");
  for (const [id, at, status] of [["first", 1_000, "published"], ["empty-visit", 7_200_000, "empty"],
    ["later", 7_500_000, "published"]] as const) {
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 60_000, "call.ended")],
      "done.json": { status }, ...(status === "published" && { "transcript.json": transcript(id) }) });
  }
  const runtime = rt({ mergeGapMinutes: 20 });
  expect(listCalls(calls, 10, runtime)[0]?.parts).toEqual(["empty-visit", "later"]);
  expect(setGroupBoundary(calls, "empty-visit", "merge", runtime, undefined, "first")).toMatchObject({ ok: true });
  expect(listCalls(calls, 10, runtime).map(m => m.parts)).toEqual([["first", "empty-visit", "later"]]);
  expect(listCalls(calls, 10, rt()).map(m => m.parts)).toEqual([["first", "empty-visit", "later"]]);
});

test("a lobby batch cannot move a published rejoin ahead of its transcript clock", () => {
  const calls = join(root, "rejoin-clock");
  makeCall(calls, "first", { "events.jsonl": [joined(8_000), ev(68_000, "call.ended")],
    "done.json": { status: "published" }, "transcript.json": transcript("first") });
  makeCall(calls, "second", { "events.jsonl": [ev(200_000, "call.ended")],
    "done.json": { status: "published" }, "transcript.json": { ...transcript("second"), meetingDate: new Date(140_000).toISOString() },
    "self-1.jsonl": [{ t0: 65_000, samples: 16000, sampleRate: 16000 }] });
  const detail = readCall(calls, "second", rt({ mergeGapMinutes: 20 }));
  expect(detail?.summary.parts).toEqual(["first", "second"]);
  expect(detail?.transcript?.turns.map(t => t.startTime)).toEqual([0, 1, 132, 133]);
});

test("earlier empty visits stay out of standalone history", () => {
  const calls = join(root, "empty-history");
  makeCall(calls, "earlier~1", { "events.jsonl": [joined(10_000), ev(11_000, "call.ended")], "done.json": { status: "empty" } });
  expect(listCalls(calls, 10, rt())).toEqual([]);
  const runtime = rt({ mergeGapMinutes: 20 });
  expect(listCalls(calls, 10, runtime)).toEqual([]);
  expect(readCall(calls, "earlier~1", runtime)).toBeNull();
  makeCall(calls, "later", { "events.jsonl": [joined(40_000), ev(41_000, "call.ended")], "done.json": { status: "failed" } });
  expect(listCalls(calls, 10, runtime)[0]?.parts).toEqual(["earlier~1", "later"]);
});

test("legacy clients read individual recordings and grouped reads advertise membership", async () => {
  const calls = join(root, "legacy-reads");
  let gap = 20;
  const runtime = () => rt({ mergeGapMinutes: gap });
  const start = 1_000_000;
  for (const [id, at] of [["first", start], ["later", start + 60_000], ["single", start + 3_600_000]] as const) {
    const t = { ...transcript(id), meetingDate: new Date(at).toISOString() };
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 10_000, "call.ended")],
      "done.json": { status: "published" }, "transcript.json": t, "transcript.md": toMarkdown(t) });
  }
  const disk = { critical: () => false, status: () => null, markFull: () => {} };
  const app = createApp({
    secret: "legacy", callsDir: calls, port: () => 27556, build: null,
    config: () => ({ apiKey: null, selfName: "", mergeGapMinutes: gap }), disk,
    ingest: new Ingest({ callsDir: calls, disk, log: () => {} }), finishing: runtime, log: () => {},
  });
  const send = (path: string) => app(new Request(`http://127.0.0.1:27556${path}`, {
    headers: { authorization: "Bearer legacy" },
  }));
  expect(await (await send("/v2/status")).json()).toMatchObject({ meetingGuards: 1, mergeGapMinutes: 20 });
  const legacy = (await (await send("/v2/calls")).json()).calls;
  expect(legacy.map((call: { id: string }) => call.id)).toEqual(["single", "later", "first"]);
  expect(legacy.every((call: object) => !("guard" in call) && !("parts" in call))).toBe(true);
  expect((await (await send("/v2/calls/later")).json()).summary.id).toBe("later");
  const grouped = (await (await send("/v2/calls?groups=1")).json()).calls;
  expect(grouped.map((call: { id: string }) => call.id)).toEqual(["single", "first"]);
  expect(grouped.map((call: { guard: { count: number } }) => call.guard.count)).toEqual([1, 2]);
  expect((await (await send("/v2/calls/later?groups=1")).json()).summary).toMatchObject({
    id: "first", parts: ["first", "later"], guard: grouped[1].guard,
  });
  expect(await (await send("/v2/calls/later/markdown?groups=1")).text()).toContain("Rejoined after 50 sec");
  expect(await (await send("/v2/calls/later/markdown")).text()).not.toContain("Rejoined");
  gap = 0;
  expect(await (await send("/v2/status")).json()).toMatchObject({ meetingGuards: 1, mergeGapMinutes: 0 });
  expect((await (await send("/v2/calls?groups=1")).json()).calls).toHaveLength(3);
});

test("group routes guard membership, rename the first recording and persist repeatable boundaries", async () => {
  const calls = join(root, "group-actions");
  const start = 1_000_000;
  for (const [id, at] of [["first", start], ["second", start + 120_000]] as const) {
    const t = { ...transcript(id), meetingDate: new Date(at).toISOString() };
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 60_000, "call.ended")],
      "done.json": { status: "published" }, "transcript.json": t, "transcript.md": toMarkdown(t) });
  }
  const disk = { critical: () => false, status: () => null, markFull: () => {} };
  let gap = 20;
  const runtime = () => rt({ mergeGapMinutes: gap });
  const removals: (readonly string[] | undefined)[] = [];
  const app = createApp({
    secret: "group-secret", callsDir: calls, port: () => 27556, build: null, config: () => ({ apiKey: null, selfName: "" }), disk,
    ingest: new Ingest({ callsDir: calls, disk, log: () => {} }), finishing: () => runtime(), runtime, log: () => {},
    remove: (id, _started, parts) => { removals.push(parts); return { ok: true, removed: [...(parts ?? [id])] }; },
  });
  const send = (path: string, method: string, body?: unknown) => app(new Request(`http://127.0.0.1:27556${path}`, {
    method, headers: { authorization: "Bearer group-secret" }, ...(body !== undefined && { body: JSON.stringify(body) }),
  }));
  const members = ["first", "second"];
  const guard = readCall(calls, "first", runtime())!.summary.guard!;
  const confirm = { id: "first", startedAt: start, guard };
  expect(readCall(calls, "second", runtime())?.notesState).toBe("unwritten");
  expect(readdirSync(join(calls, "first"))).not.toContain(GROUP_NOTES_FILE);
  expect((await send("/v2/guarded/notes", "POST", { id: "first", parts: members })).status).toBe(400);
  const legacyNotes = await send("/v2/notes", "POST", confirm);
  expect(legacyNotes.status).toBe(409);
  expect(await legacyNotes.json()).toMatchObject({ code: "meeting_guard_required" });
  const mismatch = { ...confirm, guard: { ...guard, count: 1 } };
  expect((await send("/v2/guarded/notes", "POST", mismatch)).status).toBe(412);
  expect((await send("/v2/guarded/notes", "POST", confirm)).status).toBe(202);
  const state = storedGroupNotes(join(calls, "first"), guard.digest)!;
  expect(state).toMatchObject({ state: "pending", attempts: 0, requestedMembership: guard.digest });
  const grouped = readCall(calls, "first", runtime())!.summary;
  writeGroupNotes(join(calls, "first"), { ...groupNotesFor(calls, grouped, runtime()), state: "failed", attempts: 3, nextAt: 99_999_999 });
  expect((await send("/v2/guarded/notes", "POST", confirm)).status).toBe(202);
  expect(storedGroupNotes(join(calls, "first"), guard.digest)).toMatchObject({ state: "pending", attempts: 0 });

  const notes = { overview: "Both recordings", short_summary: "Both recordings", action_items: [], decisions: [], open_questions: [], keywords: [] };
  const before = groupNotesFor(calls, grouped, runtime());
  writeGroupNotes(join(calls, "first"), { membership: guard.digest, hash: before.hash, revision: "", state: "ready", attempts: 0, notes });
  expect((await send("/v2/guarded/calls/second/title", "POST", { title: "Missing confirmation" })).status).toBe(400);
  expect((await send("/v2/guarded/calls/second/title", "POST", { title: "Stale confirmation", guard: { ...guard, count: 1 } })).status).toBe(412);
  expect((await send("/v2/guarded/calls/missing/title", "POST", { title: "Missing meeting", guard })).status).toBe(412);
  expect((await send("/v2/guarded/calls/first", "DELETE")).status).toBe(400);
  expect((await send("/v2/calls/first/title", "POST", { title: "Wrong route", guard })).status).toBe(409);
  expect((await send(`/v2/calls/first?count=2&digest=${guard.digest}`, "DELETE")).status).toBe(409);
  expect((await send("/v2/guarded/calls/second/title", "POST", { ...confirm, title: "Whole meeting" })).status).toBe(200);
  expect(readCall(calls, "second", runtime())).toMatchObject({ summary: { title: "Whole meeting" }, notesState: "ready", notes });
  expect(callMarkdown(calls, "second", runtime())).toContain("## Notes\n\nBoth recordings");
  expect(readCall(calls, "second", { ...runtime(), perRecording: true })?.notes).toBeUndefined();
  expect(callSummary(calls, "second", runtime())?.title).toBe("second");

  expect((await send(`/v2/guarded/calls/first?count=1&digest=${guard.digest}`, "DELETE")).status).toBe(412);
  expect((await send(`/v2/guarded/calls/first?count=2&digest=${guard.digest}`, "DELETE")).status).toBe(200);
  expect(removals).toEqual([members]);

  const boundary = { action: "split", id: "second", previousId: "first", guard };
  expect((await send("/v2/group", "POST", boundary)).status).toBe(409);
  expect((await send("/v2/guarded/group", "POST", { ...boundary, previousId: "old" })).status).toBe(412);
  expect(await (await send("/v2/guarded/group", "POST", boundary)).json()).toEqual({ ok: true, id: "second" });
  expect((await send("/v2/guarded/group", "POST", boundary)).status).toBe(412);
  expect(readCall(calls, "second", runtime())?.summary.parts).toBeUndefined();
  renameSync(join(calls, "first"), join(calls, "first~1"));
  expect(readCall(calls, "second", runtime())?.summary.mergePrevious).toBe("first~1");
  gap = 0;
  const second = readCall(calls, "second", runtime())!.summary;
  const merge = { ...boundary, action: "merge", previousId: "first~1", guard: membershipGuard([second]), previousGuard: second.mergePreviousGuard };
  expect((await send("/v2/guarded/group", "POST", { ...merge, previousGuard: undefined })).status).toBe(400);
  expect((await send("/v2/guarded/group", "POST", { ...merge, previousGuard: guard })).status).toBe(412);
  expect(await (await send("/v2/guarded/group", "POST", merge)).json()).toEqual({ ok: true, id: "first~1" });
  expect((await send("/v2/guarded/group", "POST", merge)).status).toBe(412);
  expect(readCall(calls, "second", runtime())).toMatchObject({ notesState: "ready", notes });
});

test("guarded delete rejects an empty removal result", async () => {
  const calls = join(root, "empty-removal");
  makeCall(calls, "first", { "events.jsonl": [joined(1000), ev(2000, "call.ended")], "done.json": { status: "failed" } });
  const runtime = () => rt();
  const disk = { critical: () => false, status: () => null, markFull: () => {} };
  const app = createApp({
    secret: "guard", callsDir: calls, port: () => 27556, build: null, config: () => ({ apiKey: null, selfName: "" }), disk,
    ingest: new Ingest({ callsDir: calls, disk, log: () => {} }), finishing: runtime, runtime, log: () => {},
    remove: () => ({ ok: true, removed: [] }),
  });
  const url = "http://127.0.0.1:27556/v2";
  const headers = { authorization: "Bearer guard" };
  const { summary } = await (await app(new Request(`${url}/calls/first?groups=1`, { headers }))).json();
  const query = `count=${summary.guard.count}&digest=${summary.guard.digest}`;
  const response = await app(new Request(`${url}/guarded/calls/first?${query}`, { method: "DELETE", headers }));
  expect([response.status, await response.text()]).toEqual([412, expect.stringContaining("changed")]);
  expect((await app(new Request(`${url}/calls/first`, { method: "DELETE", headers }))).status).toBe(404);
});


test("legacy clients read individual recordings and cannot delete or rename part of a group", async () => {
  const calls = join(root, "legacy-actions");
  const runtime = () => rt({ mergeGapMinutes: 20 });
  const start = 1_000_000;
  for (const [id, at] of [["first", start], ["later", start + 60_000], ["single", start + 3_600_000]] as const) {
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 10_000, "call.ended")], "done.json": { status: "failed" } });
  }
  const disk = { critical: () => false, status: () => null, markFull: () => {} };
  const ingest = new Ingest({ callsDir: calls, disk, log: () => {} });
  const app = createApp({
    secret: "legacy", callsDir: calls, port: () => 27556, build: null, config: () => ({ apiKey: null, selfName: "" }), disk,
    ingest, finishing: runtime, runtime, log: () => {},
    remove: (id, startedAt, parts) => removeCall({
      callsDir: calls, runtime, recording: () => [], ingest, store: () => null, log: () => {},
    }, id, startedAt, parts),
  });
  const send = (path: string, method = "GET", body?: unknown) => app(new Request(`http://127.0.0.1:27556${path}`, {
    method, headers: { authorization: "Bearer legacy" }, ...(body !== undefined && { body: JSON.stringify(body) }),
  }));
  expect((await (await send("/v2/status")).json()).meetingGuards).toBe(1);
  expect((await (await send("/v2/calls")).json()).calls.map((call: { id: string }) => call.id)).toEqual(["single", "later", "first"]);
  expect((await (await send("/v2/calls/later")).json()).summary.id).toBe("later");
  expect((await (await send("/v2/calls/later?groups=1")).json()).summary.parts).toEqual(["first", "later"]);
  const denied = await send(`/v2/calls/first?startedAt=${start}`, "DELETE");
  expect(denied.status).toBe(409);
  expect((await denied.json()).code).toBe("meeting_guard_required");
  const rename = await send("/v2/calls/later/title", "POST", { title: "Unconfirmed" });
  expect(rename.status).toBe(409);
  expect((await rename.json()).code).toBe("meeting_guard_required");
  expect((await send("/v2/calls/single/title", "POST", { title: "Single meeting" })).status).toBe(200);
  expect(readdirSync(calls).sort()).toEqual(["first", "later", "single"]);
  expect((await send("/v2/calls/single", "DELETE")).status).toBe(200);
  expect(readdirSync(calls).filter(name => !name.startsWith(".")).sort()).toEqual(["first", "later"]);
});

test("a confirmed merge preserves both meetings' members and replaces an obsolete boundary", () => {
  const calls = join(root, "merge-members");
  for (const [id, at] of [["a", 1000], ["b", 121_000], ["c", 7_200_000], ["d", 7_320_000]] as const) {
    makeCall(calls, id, { "events.jsonl": [joined(at), ev(at + 60_000, "call.ended")], "done.json": { status: "failed" } });
  }
  const boundary = join(calls, "c", "group-boundary.json");
  const legacy = { action: "merge", previousKey: "b", mergedMembers: ["a", "b", "c", "d"] };
  writeFileSync(boundary, JSON.stringify(legacy));
  const runtime = rt({ mergeGapMinutes: 20 });
  const meetings = listCalls(calls, 10, runtime);
  expect(meetings.map(m => m.parts)).toEqual([["c", "d"], ["a", "b"]]);
  const later = meetings[0]!;
  const earlier = meetings[1]!;
  expect(setGroupBoundary(calls, "c", "merge", runtime, undefined, "b", later.guard,
    { ...earlier.guard!, digest: "0".repeat(64) })).toMatchObject({ ok: false, status: 412 });
  expect(JSON.parse(readFileSync(boundary, "utf8"))).toEqual(legacy);
  expect(setGroupBoundary(calls, "c", "merge", runtime, undefined, "b", later.guard, earlier.guard)).toEqual({ ok: true, id: "a" });
  const merged = readCall(calls, "d", rt())!.summary;
  expect(merged.parts).toEqual(["a", "b", "c", "d"]);
  expect(setGroupBoundary(calls, "c", "split", runtime, undefined, "b", merged.guard)).toEqual({ ok: true, id: "c" });
  expect(listCalls(calls, 10, rt()).map(m => m.parts)).toEqual([["c", "d"], ["a", "b"]]);
});

test("ready notes from older membership files remain readable for the same legacy transcripts", () => {
  const calls = join(root, "legacy-ready-notes");
  const start = 1_000_000;
  const starts = [start, start + 60_000];
  const ids = ["first", "later"];
  const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const t = transcript("Synthetic meeting");
  const transcriptDigest = digest([t.turns.map(turn => [turn.speakerName, turn.text, turn.startTime, turn.endTime, turn.via]), []]);
  const oldKeys = ids.map((id, i) => JSON.stringify([id, 1, starts[i]]));
  const oldMembership = digest(oldKeys);
  const oldHash = digest(oldKeys.map(key => [key, "published", transcriptDigest, null, null]));
  const notes = { overview: "Both recordings", short_summary: "Both recordings", action_items: [], decisions: [], open_questions: [], keywords: [] };
  for (const [i, id] of ids.entries()) {
    makeCall(calls, id, { "events.jsonl": [joined(starts[i]!), ev(starts[i]! + 10_000, "call.ended")],
      "done.json": { status: "published" }, "transcript.json": { ...t, meetingDate: new Date(starts[i]!).toISOString() } });
  }
  const file = `group-notes-${oldMembership}.json`;
  writeFileSync(join(calls, "first", file), JSON.stringify({ membership: oldMembership, hash: oldHash, revision: "",
    state: "ready", attempts: 0, notes }));
  const runtime = rt({ mergeGapMinutes: 20 });
  expect(readCall(calls, "first", runtime)).toMatchObject({ notesState: "ready", notes });
  expect(readdirSync(join(calls, "first")).filter(name => name.startsWith("group-notes"))).toEqual([file]);
});
