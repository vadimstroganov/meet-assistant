import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ingest, MAX_SAMPLES, inCallReport, isSilent, pcmProblem } from "../../src/recorder/ingest";

// Whole calls through processCall, several per test: a shared CI runner is several times slower than a laptop.
setDefaultTimeout(30_000);

const root = mkdtempSync(join(tmpdir(), "gmc2-ingest-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const logs: string[] = [];
const disk = { full: false, critical(): boolean { return this.full; } };
const ingestIn = (name: string) => {
  const callsDir = join(root, name);
  return { callsDir, ingest: new Ingest({ callsDir, disk, log: (line) => logs.push(line) }) };
};
const meta = (over: Record<string, unknown> = {}) => ({ type: "pcm", page: "page-1", key: "self-1", kind: "self", seq: 0, sampleRate: 16000, t0: 1000, samples: 4, rms: [0.2], ...over });
const pcm = (...values: number[]) => new Uint8Array(new Int16Array(values).buffer);
const silence = (samples: number) => new Uint8Array(samples * 2);
const index = (dir: string, key: string) => readFileSync(join(dir, `${key}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const size = (path: string) => statSync(path).size;
const reply = async (r: Response) => [r.status, await r.text()];

test("ingest creates a fresh recording ID and retains it on same-tab rejoin", async () => {
  const { callsDir, ingest } = ingestIn("recording-id");
  const dir = join(callsDir, "page-1");
  const id = (path: string) => JSON.parse(readFileSync(join(path, "recording-id.json"), "utf8")).id;
  const joinCall = (t: number) => ingest.handleEvent({ page: "page-1", t, name: "call.joined", data: { code: "abc-defg-hij" } });
  expect((await joinCall(1_000)).status).toBe(200);
  const first = id(dir);
  expect(first).toMatch(/^[a-f\d-]{36}$/u);
  expect(ingest.handlePcm(meta(), pcm(1, -1, 2, -2)).status).toBe(200);
  expect(id(dir)).toBe(first);
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  expect((await joinCall(60_000)).status).toBe(200);
  expect(id(dir + "~1")).toBe(first);
  expect(id(dir)).not.toBe(first);
});


test("a batch with sound appends its bytes and one index line with its offset", async () => {
  const { callsDir, ingest } = ingestIn("normal");
  const dir = join(callsDir, "page-1");
  expect(await reply(ingest.handlePcm(meta(), pcm(1, -1, 2, -2)))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 1, t0: 1000.25 }), pcm(3, 3, 3, 3)))).toEqual([200, "ok"]);
  expect([...readFileSync(join(dir, "self-1.pcm"))]).toEqual([...pcm(1, -1, 2, -2), ...pcm(3, 3, 3, 3)]);
  const lines = index(dir, "self-1");
  expect(lines.map((l) => [l.seq, l.offset, "zero" in l])).toEqual([[0, 0, false], [1, 8, false]]);
  expect(lines[0]).toMatchObject({ type: "pcm", page: "page-1", key: "self-1", kind: "self", sampleRate: 16000, t0: 1000, samples: 4, rms: [0.2] });
  expect(typeof lines[0]!.received).toBe("number");
});

test("digital silence is stored as its index line alone, whether the client flagged it or only sent zeros", async () => {
  const { callsDir, ingest } = ingestIn("zero");
  const dir = join(callsDir, "page-1");
  const pcmPath = join(dir, "self-1.pcm");
  expect(await reply(ingest.handlePcm(meta({ seq: 0 }), pcm(5, 5, 5, 5)))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 1, zero: true, rms: [0] }), new Uint8Array(0)))).toEqual([200, "ok"]);
  expect(size(pcmPath)).toBe(8);
  // No flag, all-zero bytes (an old page realm, or rms that rounded away nothing): the server decides by the bytes.
  expect(await reply(ingest.handlePcm(meta({ seq: 2, rms: [0] }), silence(4)))).toEqual([200, "ok"]);
  // The client's own value never decides: a zero body is zero even when it says otherwise.
  expect(await reply(ingest.handlePcm(meta({ seq: 3, zero: false, rms: [0] }), silence(4)))).toEqual([200, "ok"]);
  expect(size(pcmPath)).toBe(8);
  expect(await reply(ingest.handlePcm(meta({ seq: 4 }), pcm(7, 7, 7, 7)))).toEqual([200, "ok"]);
  expect(size(pcmPath)).toBe(16);
  const lines = index(dir, "self-1");
  // A zero line points at the current end of the file and advances nothing; the next batch with sound starts there.
  expect(lines.map((l) => [l.seq, l.zero ?? false, l.offset, l.samples])).toEqual([[0, false, 0, 4], [1, true, 8, 4], [2, true, 8, 4], [3, true, 8, 4], [4, false, 8, 4]]);
  expect(lines[1]!.rms).toEqual([0]);
  expect([...readFileSync(pcmPath).subarray(8)]).toEqual([...pcm(7, 7, 7, 7)]);
});

test("a stream that is silent throughout has an empty PCM file from its first batch", async () => {
  const { callsDir, ingest } = ingestIn("all-zero");
  expect(await reply(ingest.handlePcm(meta({ key: "source-2", kind: "source", zero: true, rms: [0] }), new Uint8Array(0)))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ key: "source-2", kind: "source", seq: 1, rms: [0] }), silence(4)))).toEqual([200, "ok"]);
  expect(size(join(callsDir, "page-1", "source-2.pcm"))).toBe(0);
  expect(index(join(callsDir, "page-1"), "source-2").map((l) => l.zero)).toEqual([true, true]);
});

test("the user's shared audio is a source stream whose index keeps the extension's mark on every batch, silence included", async () => {
  // What the pipeline reads it by (pipeline.ts loadStreams): a batch's own fields, never an event that a part cut from
  // the directory may not have.
  const { callsDir, ingest } = ingestIn("share");
  expect(await reply(ingest.handlePcm(meta({ key: "source-4", kind: "source", share: true }), pcm(1, 2, 3, 4)))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ key: "source-4", kind: "source", share: true, seq: 1, zero: true, rms: [0] }), new Uint8Array(0)))).toEqual([200, "ok"]);
  expect(index(join(callsDir, "page-1"), "source-4").map((l) => [l.kind, l.share, l.zero ?? false])).toEqual([["source", true, false], ["source", true, true]]);
});

test("a batch retried across a service restart is acknowledged as a duplicate, zero batches included", async () => {
  const { callsDir, ingest } = ingestIn("dedup");
  const dir = join(callsDir, "page-1");
  await ingest.handlePcm(meta({ seq: 0 }), pcm(1, 2, 3, 4));
  await ingest.handlePcm(meta({ seq: 1, zero: true, rms: [0] }), new Uint8Array(0));
  const restarted = new Ingest({ callsDir, disk, log: () => {} });
  expect(await reply(restarted.handlePcm(meta({ seq: 0 }), pcm(1, 2, 3, 4)))).toEqual([200, "dup"]);
  expect(await reply(restarted.handlePcm(meta({ seq: 1 }), silence(4)))).toEqual([200, "dup"]);
  expect(size(join(dir, "self-1.pcm"))).toBe(8);
  expect(index(dir, "self-1")).toHaveLength(2);
});

test("a finished call ignores silence and continues as the next part when voice arrives", async () => {
  const { callsDir, ingest } = ingestIn("finished");
  const dir = join(callsDir, "page-1");
  await ingest.handlePcm(meta({ seq: 0 }), pcm(1, 2, 3, 4));
  writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } })}\n`);
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  expect(await reply(ingest.handlePcm(meta({ seq: 1, rms: [0.001] }), pcm(1, 1, 1, 1)))).toEqual([200, "ignored: call finished"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 2, rms: [0], zero: true }), new Uint8Array(0)))).toEqual([200, "ignored: call finished"]);
  expect(index(dir, "self-1")).toHaveLength(1);

  expect(await reply(ingest.handlePcm(meta({ seq: 3, t0: 50_000, rms: [0.3] }), pcm(9, 9, 9, 9)))).toEqual([200, "ok"]);
  expect(readFileSync(join(`${dir}~1`, "done.json"), "utf8")).toContain("published");
  expect(index(`${dir}~1`, "self-1")).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 2, previous: "page-1~1" });
  expect(existsSync(join(dir, "done.json"))).toBe(false);
  expect(index(dir, "self-1").map((l) => [l.seq, l.offset])).toEqual([[3, 0]]);
  // The continuation carries the call's identity, dated at the voice that reopened it.
  expect(JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")[0]!)).toMatchObject({ name: "call.joined", t: 50_000 });
});

test("voice after a call was left, the leave kept aside since its finish included, opens a part that is not over at once", async () => {
  // Found in review 2026-09-29: a leave that came after a call closed for silence was seeded after the join the voice
  // carried, where it stood. After a restart the new part counted as left long ago and was finished at the next sweep
  // with a few seconds in it, and the list showed it as over. The leave now comes first, as a leave that stood does.
  const { callsDir, ingest } = ingestIn("left-late-voice");
  const dir = join(callsDir, "page-1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } })}\n`);
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: 900, callEndMs: 60_000 }));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 70_000, name: "call.ended", data: {} }))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 5, t0: 200_000, rms: [0.3] }), pcm(9, 9, 9, 9)))).toEqual([200, "ok"]);
  const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { name: string; t: number });
  expect(events.map((e) => [e.name, e.t])).toEqual([["call.ended", 70_000], ["call.joined", 200_000]]);
  expect(new Ingest({ callsDir, disk, log: () => {} }).activityOf("page-1")).toMatchObject({ endedAt: null, joined: true });
});

test("the meeting that begins after the user waited alone (an empty part) keeps part 1", async () => {
  const { callsDir, ingest } = ingestIn("waited-alone");
  const dir = join(callsDir, "page-1");
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: { title: "Meet – Weekly sync" } }))).toEqual([200, "ok"]);
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: 900, callEndMs: 60_900 }));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "empty", part: 1, turns: 0 }));
  expect(await reply(ingest.handlePcm(meta({ key: "source-2", kind: "source", seq: 0, t0: 700_000, rms: [0.3] }), pcm(9, 9, 9, 9)))).toEqual([200, "ok"]);
  expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 1, previous: "page-1~1" });
});

test("a finished part's own batch resent, audio from before its end, and its own join resent open no new part", async () => {
  // Found in review 2026-09-27: re-posting a stored seq after done.json created page-1 as part 2 with a copy of the
  // audio, and a resent call.joined a phantom "No speech" part.
  const { callsDir, ingest } = ingestIn("late-for-finished");
  const dir = join(callsDir, "page-1");
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } }))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 2, 3, 4)))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 1, t0: 30_000 }), pcm(5, 6, 7, 8)))).toEqual([200, "ok"]);
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: 900, callEndMs: 40_000 }));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  const before = readdirSync(callsDir).sort();

  // A voiced batch it already holds: a duplicate, whatever its time (its ack was lost).
  expect(await reply(ingest.handlePcm(meta({ seq: 1, t0: 30_000 }), pcm(5, 6, 7, 8)))).toEqual([200, "dup"]);
  // A voiced batch it never got, from before the part's end (a backlog replayed after the finish): dropped, but never
  // silently: the part keeps a line for it in late-audio.jsonl, and the log says its voice is not transcribed.
  expect(existsSync(join(dir, "late-audio.jsonl"))).toBe(false);
  expect(await reply(ingest.handlePcm(meta({ seq: 7, t0: 20_000 }), pcm(9, 9, 9, 9)))).toEqual([200, "ignored: late for a finished part"]);
  expect(logs).toContain("pcm page-1 self-1 #7 ignored: it ends before the finished part's end (late for it, a backlog); its voice is not transcribed (late-audio.jsonl)");
  const late = () => readFileSync(join(dir, "late-audio.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  expect(late()).toEqual([{ key: "self-1", kind: "self", seq: 7, t0: 20_000, samples: 4, sampleRate: 16000, received: expect.any(Number) }]);
  // Resent (its ack was lost), before or after a restart: still one line for it.
  expect(await reply(ingest.handlePcm(meta({ seq: 7, t0: 20_000 }), pcm(9, 9, 9, 9)))).toEqual([200, "ignored: late for a finished part"]);
  const restarted = new Ingest({ callsDir, disk, log: (line) => logs.push(line) });
  expect(await reply(restarted.handlePcm(meta({ seq: 7, t0: 20_000 }), pcm(9, 9, 9, 9)))).toEqual([200, "ignored: late for a finished part"]);
  expect(late().map((l) => l.seq)).toEqual([7]);
  // The part's lobby (before its call started at 900) was never going to be transcribed: nothing is missing.
  expect(await reply(ingest.handlePcm(meta({ seq: 8, t0: 100, key: "source-2", kind: "source" }), pcm(9, 9, 9, 9)))).toEqual([200, "ignored: late for a finished part"]);
  expect(logs).toContain("pcm page-1 source-2 #8 ignored: it ends before the finished part's call started (late for it, its lobby)");
  expect(late().map((l) => l.seq)).toEqual([7]);
  // Its own join sent again (a relay replaced): no part either.
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } }))).toEqual([200, "ignored: joined before the finished part"]);
  expect(readdirSync(callsDir).sort()).toEqual(before);
  expect(index(dir, "self-1").map((l) => l.seq)).toEqual([0, 1]);
  expect(existsSync(join(dir, "part.json"))).toBe(false);

  // Left long after its last words: the pipeline ended the part a minute after them, but audio from before the leave
  // that the tab delivers only now is still late for it, not a next part (found in review 2026-09-29).
  const held = ingestIn("late-before-leave");
  const heldDir = join(held.callsDir, "page-1");
  await held.ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: {} });
  await held.ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 2, 3, 4));
  await held.ingest.handleEvent({ page: "page-1", t: 1_900_000, name: "call.ended", data: {} });
  writeFileSync(join(heldDir, "debug.json"), JSON.stringify({ callStartMs: 900, callEndMs: 61_000 }));
  writeFileSync(join(heldDir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  expect(await reply(held.ingest.handlePcm(meta({ seq: 5, t0: 900_000 }), pcm(2, 2, 2, 2)))).toEqual([200, "ignored: late for a finished part"]);
  expect(existsSync(join(heldDir, "part.json"))).toBe(false);

  // A late batch of a stream the transcript read that voice from another stream for (a duplicate, the mix beside the
  // per-person streams) is not audio it lacks: only the log says it arrived. Found in review 2026-09-29: the page said
  // "this part's audio arrived after the transcript was made" for speech that was in the transcript.
  const covered = ingestIn("late-covered");
  const coveredDir = join(covered.callsDir, "page-1");
  await covered.ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: {} });
  await covered.ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 2, 3, 4));
  writeFileSync(join(coveredDir, "debug.json"), JSON.stringify({ callStartMs: 900, callEndMs: 40_000, coveredStreams: ["mix-1", "source-4"] }));
  writeFileSync(join(coveredDir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  for (const [key, kind] of [["mix-1", "mix"], ["source-4", "source"]]) {
    expect(await reply(covered.ingest.handlePcm(meta({ seq: 5, t0: 20_000, key, kind }), pcm(9, 9, 9, 9)))).toEqual([200, "ignored: late for a finished part"]);
    expect(logs).toContain(`pcm page-1 ${key} #5 ignored: it ends before the finished part's end (late for it), and its transcript read that voice from another stream`);
  }
  expect(existsSync(join(coveredDir, "late-audio.jsonl"))).toBe(false);
  // One the transcript did read, or never had (all of it came late), is noted as before.
  for (const key of ["source-2", "source-9"]) expect(await reply(covered.ingest.handlePcm(meta({ seq: 5, t0: 20_000, key, kind: "source" }), pcm(9, 9, 9, 9)))).toEqual([200, "ignored: late for a finished part"]);
  expect(readFileSync(join(coveredDir, "late-audio.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).key)).toEqual(["source-2", "source-9"]);

  // Without debug.json the part's end is its last leave; voice after it is the next part, as before.
  const other = ingestIn("late-by-leave");
  const otherDir = join(other.callsDir, "page-1");
  await other.ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: {} });
  await other.ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 2, 3, 4));
  await other.ingest.handleEvent({ page: "page-1", t: 10_000, name: "call.ended", data: {} });
  writeFileSync(join(otherDir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  expect(await reply(other.ingest.handlePcm(meta({ seq: 3, t0: 5_000 }), pcm(2, 2, 2, 2)))).toEqual([200, "ignored: late for a finished part"]);
  expect(await reply(other.ingest.handlePcm(meta({ seq: 4, t0: 50_000 }), pcm(3, 3, 3, 3)))).toEqual([200, "ok"]);
  expect(JSON.parse(readFileSync(join(otherDir, "part.json"), "utf8"))).toEqual({ part: 2, previous: "page-1~1" });

  // A later join (Rejoin in the same tab) still reopens.
  const rejoin = ingestIn("rejoin-later");
  const rejoinDir = join(rejoin.callsDir, "page-1");
  await rejoin.ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: {} });
  await rejoin.ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 2, 3, 4));
  writeFileSync(join(rejoinDir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  expect(await reply(rejoin.ingest.handleEvent({ page: "page-1", t: 60_000, name: "call.joined", data: {} }))).toEqual([200, "ok"]);
  expect(existsSync(`${rejoinDir}~1`)).toBe(true);
});

// A caption revision from Meet's channel, as the extension stores it (meet-channels.ts), spoken at `t`.
const captions = (t: number) => ({ page: "page-1", t, name: "meet.captions", data: { items: [{ s: "meet", d: "spaces/s/devices/2", u: 1, v: 1, x: "да", t }] } });

test("captions keep a call open like voice, after a restart too; an event without caption text does not", async () => {
  // Found in the audit 2026-09-29: a same-room colleague presenting (Meet's adaptive audio: no voice in any stream,
  // only captions) had the call finished after ten minutes, and the rest of the talk dropped.
  const { callsDir, ingest } = ingestIn("captions-activity");
  const dir = join(callsDir, "page-1");
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: {} }))).toEqual([200, "ok"]);
  const state = ingest.activity.get("page-1")!;
  state.lastVoice = 0; // no voice for a long time
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 1000, name: "meet.captions", data: { items: [] } }))).toEqual([200, "ok"]);
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 1000, name: "meet.captions_sub", data: { state: "live" } }))).toEqual([200, "ok"]);
  expect(state.lastVoice).toBe(0);
  const before = Date.now();
  expect(await reply(ingest.handleEvent(captions(Date.now())))).toEqual([200, "ok"]);
  expect(state.lastVoice).toBeGreaterThanOrEqual(before);
  // A restarted service reads it back from the events, not only from the batches' voice (here long ago).
  writeFileSync(join(dir, "self-1.jsonl"), `${JSON.stringify({ ...meta(), offset: 0, received: 5 })}\n`);
  expect(new Ingest({ callsDir, disk, log: () => {} }).activityOf("page-1").lastVoice).toBeGreaterThanOrEqual(before);
});

test("the tab's reports of being in the call are kept, after a restart too; a leave or a pause drops them, a join makes one", async () => {
  // The relay reports once a minute while the tab is in a call (names-watch.ts dom.health): `leave` says whether Meet's
  // leave control is on screen. The finisher waits out a longer silence while one is fresh (finish.ts).
  const { callsDir, ingest } = ingestIn("in-call-report");
  const health = (t: number, leave = true) => ({ page: "page-1", t, name: "dom.health", data: { type: "dom.health", t, leave, cc: 1, capTier: 1, tiles: 3 } });
  const event = (name: string, t = Date.now()) => ({ page: "page-1", t, name, data: {} });
  const rebuilt = () => new Ingest({ callsDir, disk, log: () => {} }).activityOf("page-1").inCallAt;
  // The join says the tab is in the call, as of its own time.
  const joined = Date.now() - 20 * 60_000;
  expect(await reply(ingest.handleEvent(event("call.joined", joined)))).toEqual([200, "ok"]);
  const state = ingest.activity.get("page-1")!;
  expect(state.inCallAt).toBe(joined);
  // Held back by the relay through an outage: it counts from when it was made, not from its arrival.
  const old = Date.now() - 10 * 60_000;
  expect(await reply(ingest.handleEvent(health(old)))).toEqual([200, "ok"]);
  expect(state.inCallAt).toBe(old);
  const at = Date.now() - 1_000;
  expect(await reply(ingest.handleEvent(health(at)))).toEqual([200, "ok"]);
  expect(state.inCallAt).toBe(at);
  // Without the leave control (Meet re-rendering it), or older than the last one: nothing newer.
  expect(await reply(ingest.handleEvent(health(Date.now(), false)))).toEqual([200, "ok"]);
  expect(await reply(ingest.handleEvent(health(at - 60_000)))).toEqual([200, "ok"]);
  expect(state.inCallAt).toBe(at);
  // Dated after its arrival (a clock that moved): it counts from its arrival.
  const before = Date.now();
  expect(await reply(ingest.handleEvent(health(before + 3_600_000)))).toEqual([200, "ok"]);
  expect(state.inCallAt!).toBeGreaterThanOrEqual(before);
  expect(state.inCallAt!).toBeLessThanOrEqual(Date.now());
  // A restarted service reads the same from the events.
  expect(rebuilt()).toBe(state.inCallAt!);
  // A leave or a pause drops it, here and after a restart. The rejoin or the resume says the tab is in the call again
  // (a Leave clicked by accident during a break, taken back at once), and so do the tab's reports after it.
  for (const name of ["call.ended", "capture.stopped"]) {
    expect(await reply(ingest.handleEvent(event(name)))).toEqual([200, "ok"]);
    expect([name, state.inCallAt, rebuilt()]).toEqual([name, 0, 0]);
    const rejoined = Date.now();
    expect(await reply(ingest.handleEvent(event("call.joined", rejoined)))).toEqual([200, "ok"]);
    expect([name, state.inCallAt, rebuilt()]).toEqual([name, rejoined, rejoined]);
    await Bun.sleep(2);
    const again = Date.now();
    expect(await reply(ingest.handleEvent(health(again)))).toEqual([200, "ok"]);
    expect([name, state.inCallAt, rebuilt()]).toEqual([name, again, again]);
  }
});

test("the join a part voice reopened carries forward is no report of the tab being in the call, after a restart either", async () => {
  // The finisher holds a call through a break while its tab says it is in the call (finish.ts IN_CALL_SILENT_MS). A part
  // voice reopened carries the call's join forward, dated at that voice and with the old join's arrival (parts.ts
  // carriedJoin): it says only that voice came. Read as a join after a restart, it made the tab one that had just joined.
  const { callsDir, ingest } = ingestIn("carried-in-call");
  const dir = join(callsDir, "page-1");
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ page: "page-1", t: now - 120_000, name: "call.joined", data: { code: "abc-defg-hij" }, received: now - 1_000 })}\n`);
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: now - 120_000, callEndMs: now - 60_000 }));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  expect(await reply(ingest.handlePcm(meta({ seq: 5, t0: now - 2_000, rms: [0.3] }), pcm(9, 9, 9, 9)))).toEqual([200, "ok"]);
  const carried = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")[0]!) as { name: string; t: number; data: Record<string, unknown> };
  expect(carried).toMatchObject({ name: "call.joined", t: now - 2_000, data: { carried: true } });
  expect(inCallReport(carried, now)).toBeNull();
  expect([ingest.activityOf("page-1").inCallAt ?? 0, new Ingest({ callsDir, disk, log: () => {} }).activityOf("page-1").inCallAt]).toEqual([0, 0]);
  // A join the page sent is one, as ever.
  expect(inCallReport({ ...carried, data: { code: "abc-defg-hij" } }, now)).toBe(now - 2_000);
});

test("the time of the page's last batch, silence included, is kept, after a restart too; a laptop's sleep moves it on", async () => {
  // The finisher holds a call its tab says it is in only while the page's audio still comes (finish.ts): a hole with
  // no batch is a laptop asleep to the pipeline (callEnd PAGE_GAP_MS).
  const { callsDir, ingest } = ingestIn("last-batch");
  const rebuilt = () => new Ingest({ callsDir, disk, log: () => {} }).activityOf("page-1").lastBatch;
  const before = Date.now();
  expect(await reply(ingest.handlePcm(meta({ seq: 0 }), pcm(1, 2, 3, 4)))).toEqual([200, "ok"]);
  const state = ingest.activity.get("page-1")!;
  const voiced = state.lastBatch!;
  expect(voiced).toBeGreaterThanOrEqual(before);
  await Bun.sleep(5);
  // Silence is no voice, but it is the page's audio.
  expect(await reply(ingest.handlePcm(meta({ seq: 1, zero: true, rms: [0] }), new Uint8Array(0)))).toEqual([200, "ok"]);
  const last = state.lastBatch!;
  expect(last).toBeGreaterThan(voiced);
  expect(state.lastVoice).toBe(voiced);
  // A batch sent again is nothing new.
  await Bun.sleep(5);
  expect(await reply(ingest.handlePcm(meta({ seq: 1, zero: true, rms: [0] }), new Uint8Array(0)))).toEqual([200, "dup"]);
  expect(state.lastBatch).toBe(last);
  expect(rebuilt()).toBe(last);
  // Asleep for an hour from just after it: the time moves on with the silence, never past now.
  ingest.suspended(last + 1, 3600_000, last + 3660_000);
  expect([state.lastBatch, state.lastVoice]).toEqual([last + 3600_000, voiced + 3600_000]);
});

test("captions spoken after a call closed for silence continue it as the next part; earlier ones, and a call left, are kept aside", async () => {
  // Found in the audit 2026-09-29: captions for a finished call were only kept aside, and when voice reopened it much
  // later, the part started there: every word in between fell before it.
  const setup = (name: string, extra: object[] = []) => {
    const { callsDir, ingest } = ingestIn(name);
    const dir = join(callsDir, "page-1");
    mkdirSync(dir, { recursive: true });
    const events = [{ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } }, ...extra];
    writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: 900, callEndMs: 60_000 }));
    writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
    return { callsDir, ingest, dir };
  };
  const lines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const { callsDir, ingest, dir } = setup("captions-reopen");
  // Spoken before the part's end (sent late): kept aside for a next part, if there is one.
  expect(await reply(ingest.handleEvent(captions(50_000)))).toEqual([200, "ok"]);
  expect(readdirSync(callsDir)).toEqual(["page-1"]);
  expect(lines(join(dir, "late-events.jsonl")).map((e) => e.t)).toEqual([50_000]);
  // Spoken after it: the call goes on as part 2, from a little before those words, with what was kept aside.
  expect(await reply(ingest.handleEvent(captions(120_000)))).toEqual([200, "ok"]);
  expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 2, previous: "page-1~1" });
  expect(lines(join(dir, "events.jsonl")).map((e) => [e.name, e.t])).toEqual([["call.joined", 115_000], ["meet.captions", 50_000], ["meet.captions", 120_000]]);
  expect(existsSync(join(dir, "done.json"))).toBe(false);
  expect(ingest.activity.get("page-1")?.endedAt).toBeNull();

  // Left, even when the leave came after the finish (kept aside), or paused: over, whatever the captions say.
  const cases: [string, object[], object | null][] = [
    ["left", [{ page: "page-1", t: 30_000, name: "call.ended", data: {} }], null],
    ["paused", [{ page: "page-1", t: 30_000, name: "capture.stopped", data: {} }], null],
    ["left-late", [], { page: "page-1", t: 70_000, name: "call.ended", data: {} }],
  ];
  for (const [name, extra, late] of cases) {
    const other = setup(`captions-${name}`, extra);
    if (late !== null) expect(await reply(other.ingest.handleEvent(late))).toEqual([200, "ok"]);
    expect([name, await reply(other.ingest.handleEvent(captions(120_000)))]).toEqual([name, [200, "ok"]]);
    expect([name, readdirSync(other.callsDir)]).toEqual([name, ["page-1"]]);
    expect([name, lines(join(other.dir, "late-events.jsonl")).at(-1)!.t]).toEqual([name, 120_000]);
  }
});

test("a call that speaks again, live, after a finish that failed drops its retry wait; late audio, silence and a leave do not", async () => {
  // Found in the audit 2026-09-29: a live call finished at the wake from a laptop's sleep, whose finish failed (the
  // network not up yet), was listed as "retrying: N STT request(s) failed" for the rest of the call.
  const { callsDir, ingest } = ingestIn("goes-on");
  const attempts = join(callsDir, "page-1", "attempts.json");
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: {} }))).toEqual([200, "ok"]);
  const wait = () => writeFileSync(attempts, JSON.stringify({ n: 1, nextAt: Date.now() + 60_000, error: "Error: 3 STT request(s) failed", stt: true }));
  wait();
  expect(await reply(ingest.handlePcm(meta({ seq: 0, t0: Date.now() - 60_000 }), pcm(1, 2, 3, 4)))).toEqual([200, "ok"]); // a backlog
  expect(await reply(ingest.handlePcm(meta({ seq: 1, t0: Date.now(), rms: [0], zero: true }), new Uint8Array(0)))).toEqual([200, "ok"]);
  expect(existsSync(attempts)).toBe(true);
  expect(await reply(ingest.handlePcm(meta({ seq: 2, t0: Date.now() }), pcm(5, 6, 7, 8)))).toEqual([200, "ok"]);
  expect(existsSync(attempts)).toBe(false);
  expect(logs).toContain("page-1 speaks again after a finish that failed: the call goes on, its retry wait is dropped");
  // Captions spoken now do the same; ones spoken long ago (sent late) do not.
  wait();
  expect(await reply(ingest.handleEvent(captions(Date.now() - 60_000)))).toEqual([200, "ok"]);
  expect(existsSync(attempts)).toBe(true);
  expect(await reply(ingest.handleEvent(captions(Date.now())))).toEqual([200, "ok"]);
  expect(existsSync(attempts)).toBe(false);
  // After a leave that stands, the call is over: its wait stays.
  wait();
  expect(await reply(ingest.handleEvent({ page: "page-1", t: Date.now(), name: "call.ended", data: {} }))).toEqual([200, "ok"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 3, t0: Date.now() }), pcm(5, 6, 7, 8)))).toEqual([200, "ok"]);
  expect(existsSync(attempts)).toBe(true);
});

test("a join to another meeting after the first was finished opens a meeting of its own: none of the first one's people, title or captions", async () => {
  // Found in the audit 2026-09-29 (recording-path#5): Meet moves a tab from one meeting to the next without a page load,
  // so the page id stays. The second meeting was reopened as "(part 2)" of the first, seeded with its roster and device
  // names (in a 1:1 its remote turns became "Speaker 1") and with the title the user gave the first one after it ended.
  const { callsDir, ingest } = ingestIn("other-meeting-after-finish");
  const dir = join(callsDir, "page-1");
  const ok = async (r: Response) => expect(await reply(r)).toEqual([200, "ok"]);
  const event = (t: number, name: string, data: Record<string, unknown> = {}) => ingest.handleEvent({ page: "page-1", t, name, data });
  await ok(event(900, "call.joined", { code: "abc-defg-hij", title: "Weekly sync" }));
  await ok(event(950, "meet.device", { d: "spaces/aaa/devices/1", name: "Anna Test" }));
  await ok(event(1000, "roster", { names: ["Vadim Test", "Anna Test"], devices: { "spaces/aaa/devices/1": "Anna Test" } }));
  await ok(ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 2, 3, 4)));
  await ok(event(40_000, "call.ended", { reason: "url" }));
  writeFileSync(join(dir, "debug.json"), JSON.stringify({ callStartMs: 900, callEndMs: 45_000 }));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  // Kept aside after the finish: the user's title for the first meeting, its device resent, and the second meeting's
  // people and captions subscription, reported before its join was detected.
  await ok(event(50_000, "call.title", { title: "Weekly sync, renamed" }));
  await ok(event(59_000, "meet.device", { d: "spaces/bbb/devices/7", name: "Boris Test" }));
  await ok(event(59_100, "meet.device", { d: "spaces/aaa/devices/1", name: "Anna Test", resent: 1 }));
  await ok(event(59_200, "meet.captions_sub", { state: "live", label: "captions", id: 7, sub: 2 }));
  await ok(event(60_000, "call.joined", { code: "xyz-abcd-efg", title: "Design review" }));
  expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 2, meetingPart: 1, previous: "page-1~1" });
  expect(readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => { const e = JSON.parse(l); return [e.name, e.t]; }))
    .toEqual([["meet.device", 59_000], ["meet.captions_sub", 59_200], ["call.joined", 60_000]]);
  expect(logs).toContain("reopened page-1 as part 2, another meeting joined in the same tab (earlier part kept as page-1~1)");
  // Its own Rejoin after it was finished is its part 2 (the page's part 3).
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 2 }));
  await ok(event(120_000, "call.joined", { code: "xyz-abcd-efg", title: "Design review" }));
  expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 3, meetingPart: 2, previous: "page-1~2" });
});

test("a join to another meeting while the first is open marks the page for a finish, after a restart too; its speech does not undo a failed finish's wait", async () => {
  const { callsDir, ingest } = ingestIn("other-meeting-open");
  const attempts = join(callsDir, "page-1", "attempts.json");
  const event = (t: number, name: string, data: Record<string, unknown> = {}) => ingest.handleEvent({ page: "page-1", t, name, data });
  expect(await reply(event(900, "call.joined", { code: "abc-defg-hij" }))).toEqual([200, "ok"]);
  expect(await reply(event(30_000, "call.joined", { code: "abc-defg-hij", resumed: true }))).toEqual([200, "ok"]); // the same meeting
  expect(ingest.activity.get("page-1")!.otherMeeting ?? null).toBeNull();
  await event(40_000, "call.ended", { reason: "url" });
  const before = Date.now();
  expect(await reply(event(60_000, "call.joined", { code: "xyz-abcd-efg" }))).toEqual([200, "ok"]);
  const marked = ingest.activity.get("page-1")!.otherMeeting!;
  expect([marked >= before, ingest.activity.get("page-1")!.endedAt]).toEqual([true, null]);
  expect(logs).toContain("page-1 joined another meeting (xyz-abcd-efg) in the same tab: the call before it is finished, and this meeting becomes a part of its own");
  expect(new Ingest({ callsDir, disk, log: () => {} }).activityOf("page-1").otherMeeting).toBe(marked);
  // The finish of the first one failed: the second one's speech is no reason to run it again before its time.
  writeFileSync(attempts, JSON.stringify({ n: 1, nextAt: Date.now() + 60_000, error: "Error: 3 STT request(s) failed", stt: true }));
  expect(await reply(ingest.handlePcm(meta({ seq: 0, t0: 61_000 }), pcm(5, 6, 7, 8)))).toEqual([200, "ok"]);
  expect(await reply(ingest.handleEvent(captions(Date.now())))).toEqual([200, "ok"]);
  expect(existsSync(attempts)).toBe(true);
});

test("a stream whose audio was compressed or deleted gets nothing more: silence is ignored, voice starts the next part", async () => {
  const listing = (dir: string) => readdirSync(dir).sort().map((f) => `${f}:${size(join(dir, f))}`);
  const cases: [string, (dir: string) => void][] = [
    // done.json removed by hand to finish a compressed call again
    ["redo", (dir) => { rmSync(join(dir, "done.json")); renameSync(join(dir, "self-1.pcm"), join(dir, "self-1.flac")); writeFileSync(join(dir, "audio-compressed.json"), "{}"); }],
    // no marker at all: a FLAC next to the stream's index
    ["flac", (dir) => { rmSync(join(dir, "done.json")); writeFileSync(join(dir, "self-1.flac"), "fLaC"); }],
    // no marker at all: the .pcm deleted while its index has lines
    ["deleted", (dir) => { rmSync(join(dir, "done.json")); rmSync(join(dir, "self-1.pcm")); }],
  ];
  for (const [name, setup] of cases) {
    const { callsDir, ingest } = ingestIn(`sealed-${name}`);
    const dir = join(callsDir, "page-1");
    await ingest.handlePcm(meta({ seq: 0 }), pcm(1, 2, 3, 4));
    writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
    setup(dir);
    const before = listing(dir);
    expect([name, await reply(ingest.handlePcm(meta({ seq: 1, rms: [0], zero: true }), new Uint8Array(0)))]).toEqual([name, [200, "ignored: call finished"]]);
    expect([name, await reply(ingest.handlePcm(meta({ seq: 2, rms: [0.001] }), pcm(1, 1, 1, 1)))]).toEqual([name, [200, "ignored: call finished"]]);
    expect([name, listing(dir)]).toEqual([name, before]);
    expect([name, await reply(ingest.handlePcm(meta({ seq: 3, t0: 50_000, rms: [0.3] }), pcm(9, 9, 9, 9)))]).toEqual([name, [200, "ok"]]);
    expect([name, listing(`${dir}~1`)]).toEqual([name, before]);
    expect([name, index(dir, "self-1").map((l) => [l.seq, l.offset])]).toEqual([name, [[3, 0]]]);
    expect([name, [...readFileSync(join(dir, "self-1.pcm"))]]).toEqual([name, [...pcm(9, 9, 9, 9)]]);
    expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 2, previous: "page-1~1" });
  }
  expect(logs).toContain("page-1~1 has no done.json (being finished again by hand, or a stream's audio is gone): it is kept as it is and not finished by itself");

  // After a redo by hand, a stream that still has its .pcm gets nothing either; a join starts the next part.
  const { callsDir, ingest } = ingestIn("sealed-pruned");
  const dir = join(callsDir, "page-1");
  await ingest.handlePcm(meta({ key: "source-2", kind: "source" }), pcm(1, 2, 3, 4));
  writeFileSync(join(dir, "audio-pruned.json"), "{}");
  expect(await reply(ingest.handlePcm(meta({ key: "source-2", kind: "source", seq: 1, rms: [0] }), silence(4)))).toEqual([200, "ignored: call finished"]);
  expect(size(join(dir, "source-2.pcm"))).toBe(8);
  expect(index(dir, "source-2")).toHaveLength(1);
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 60_000, name: "call.joined", data: { code: "abc-defg-hij" } }))).toEqual([200, "ok"]);
  expect(existsSync(join(`${dir}~1`, "audio-pruned.json"))).toBe(true);
  expect(readdirSync(dir).sort()).toEqual(["events.jsonl", "part.json", "recording-id.json"]);
});

test("a call's next part (after a night asleep, past the longest part): its batches and events, then it takes the page's place", async () => {
  const { callsDir, ingest } = ingestIn("next-part");
  const dir = join(callsDir, "page-1");
  const ok = async (r: Response) => expect(await reply(r)).toEqual([200, "ok"]);
  const event = (t: number, name: string, data: Record<string, unknown> = {}) => ingest.handleEvent({ page: "page-1", t, name, data });
  await ok(event(900, "call.joined", { code: "abc-defg-hij" }));
  await ok(event(950, "meet.device", { d: "spaces/s/devices/2", name: "Anna Test" }));
  // Before the cut at 2000 and after the next part's start at 9000: self with sound, then silence and sound;
  // source-2 silent after it; mix-3 compressed (a call finished again by hand) with a line after it.
  await ok(ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 1, 1, 1)));
  await ok(ingest.handlePcm(meta({ seq: 1, t0: 9000, zero: true, rms: [0] }), new Uint8Array(0)));
  await ok(ingest.handlePcm(meta({ seq: 2, t0: 9001 }), pcm(2, 2, 2, 2)));
  await ok(ingest.handlePcm(meta({ key: "source-2", kind: "source", seq: 0, t0: 1000, rms: [0] }), silence(4)));
  await ok(ingest.handlePcm(meta({ key: "source-2", kind: "source", seq: 1, t0: 9000, rms: [0] }), silence(4)));
  await ok(ingest.handlePcm(meta({ key: "mix-3", kind: "mix", seq: 0, t0: 1000 }), pcm(3, 3, 3, 3)));
  await ok(ingest.handlePcm(meta({ key: "mix-3", kind: "mix", seq: 1, t0: 9000 }), pcm(4, 4, 4, 4)));
  renameSync(join(dir, "mix-3.pcm"), join(dir, "mix-3.flac"));
  await ok(event(9000, "call.joined", { code: "abc-defg-hij", resumed: true }));
  await ok(event(9500, "roster", { names: ["Vadim Test", "Anna Test"] }));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "empty", part: 1 })); // what record() writes before the swap

  const originalIdentity = readFileSync(join(dir, "recording-id.json"), "utf8");
  const prepared = ingest.prepareNext("page-1", { at: 2000, from: 9000, byJoin: true }, { part: 1, status: "empty" });
  const nextIdentity = readFileSync(join(prepared.dir, "recording-id.json"), "utf8");
  expect(nextIdentity).not.toBe(originalIdentity);
  expect(prepared).toMatchObject({ page: "page-1", dir: join(dir, ".next-part"), part: 1 }); // an empty part keeps its number
  expect(["mix-3", "self-1", "source-2"].map((key) => index(dir, key).length)).toEqual([2, 3, 2]); // untouched
  expect(ingest.continueWith(prepared)).toBe(`${dir}~1`);
  expect(readFileSync(join(`${dir}~1`, "recording-id.json"), "utf8")).toBe(originalIdentity);
  expect(readFileSync(join(dir, "recording-id.json"), "utf8")).toBe(nextIdentity);
  expect(readdirSync(`${dir}~1`)).not.toContain(".next-part");
  expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 1, previous: "page-1~1" });
  expect(readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).name)).toEqual(["meet.device", "call.joined", "roster"]);
  expect(index(dir, "self-1").map((l) => [l.seq, l.t0, l.offset, l.zero ?? false])).toEqual([[1, 9000, 0, true], [2, 9001, 0, false]]);
  expect([...readFileSync(join(dir, "self-1.pcm"))]).toEqual([...pcm(2, 2, 2, 2)]);
  expect([index(dir, "source-2").map((l) => [l.seq, l.offset]), size(join(dir, "source-2.pcm"))]).toEqual([[[1, 0]], 0]);
  expect([index(dir, "mix-3").map((l) => [l.seq, l.offset]), existsSync(join(dir, "mix-3.pcm")), [...readFileSync(join(dir, "mix-3.flac"))]]).toEqual([[[1, 8]], false, [...pcm(3, 3, 3, 3), ...pcm(4, 4, 4, 4)]]);
  // The page goes on in it: a batch it already holds is a duplicate, the next one is appended; its activity is its own.
  expect(await reply(ingest.handlePcm(meta({ seq: 2, t0: 9001 }), pcm(2, 2, 2, 2)))).toEqual([200, "dup"]);
  await ok(ingest.handlePcm(meta({ seq: 3, t0: 9003 }), pcm(5, 5, 5, 5)));
  expect(index(dir, "self-1").map((l) => [l.seq, l.offset])).toEqual([[1, 0], [2, 0], [3, 8]]);
  expect(ingest.activity.get("page-1")).toMatchObject({ endedAt: null, joined: true });
  await ok(event(9600, "call.ended"));
  expect(ingest.activity.get("page-1")!.endedAt).not.toBeNull();
  expect(existsSync(join(`${dir}~1`, "done.json"))).toBe(true);
});

test("a next part longer than the part before takes the stream's file whole, the part before a copy of its own: a call cut again and again copies each byte once", async () => {
  // Found in review 2026-09-29: prepareNext copied all of the next part's audio, synchronously, and past the longest
  // part each 12 h cut copied the whole rest of the call again (quadratic), while every earlier part kept all of it.
  const { callsDir, ingest } = ingestIn("hand-over");
  const dir = join(callsDir, "page-1");
  const ok = async (r: Response) => expect(await reply(r)).toEqual([200, "ok"]);
  const lines = (d: string, key: string) => index(d, key).map((l) => [l.seq, l.t0, l.offset]);
  const inode = (path: string) => statSync(path).ino;
  await ok(ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } }));
  // self-1: one batch before the cut at 2000, three after it; source-5 begins after it; source-2 more before than after.
  await ok(ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 1, 1, 1)));
  for (const seq of [1, 2, 3]) await ok(ingest.handlePcm(meta({ seq, t0: 2000 + seq }), pcm(seq + 1, seq + 1, seq + 1, seq + 1)));
  await ok(ingest.handlePcm(meta({ key: "source-5", kind: "source", seq: 0, t0: 2500 }), pcm(7, 7, 7, 7)));
  for (const seq of [0, 1]) await ok(ingest.handlePcm(meta({ key: "source-2", kind: "source", seq, t0: 1000 + seq }), pcm(8, 8, 8, 8)));
  await ok(ingest.handlePcm(meta({ key: "source-2", kind: "source", seq: 2, t0: 2001 }), pcm(9, 9, 9, 9)));
  const self = inode(join(dir, "self-1.pcm"));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  const prepared = ingest.prepareNext("page-1", { at: 2000, from: 2000, byJoin: false }, { part: 1, status: "published" });
  expect(inode(join(dir, ".next-part", "self-1.pcm"))).toBe(self); // linked, not copied
  expect(readdirSync(join(dir, ".own-part")).sort()).toEqual(["self-1.jsonl", "self-1.pcm", "source-5.jsonl"]);
  expect(ingest.continueWith(prepared)).toBe(`${dir}~1`);

  // The next part: self-1's file itself, its lines keeping their offsets; source-5 moved whole; source-2 copied.
  expect([inode(join(dir, "self-1.pcm")), lines(dir, "self-1")]).toEqual([self, [[1, 2001, 8], [2, 2002, 16], [3, 2003, 24]]]);
  expect(lines(dir, "source-5")).toEqual([[0, 2500, 0]]);
  expect([lines(dir, "source-2"), [...readFileSync(join(dir, "source-2.pcm"))]]).toEqual([[[2, 2001, 0]], [...pcm(9, 9, 9, 9)]]);
  // The part before: a file of its own with its own lines only, no source-5, and source-2 as it was.
  const before = `${dir}~1`;
  expect(inode(join(before, "self-1.pcm"))).not.toBe(self);
  expect([lines(before, "self-1"), [...readFileSync(join(before, "self-1.pcm"))]]).toEqual([[[0, 1000, 0]], [...pcm(1, 1, 1, 1)]]);
  expect(readdirSync(before).filter((f) => f.startsWith("source-5") || f === ".own-part")).toEqual([]);
  expect(lines(before, "source-2")).toEqual([[0, 1000, 0], [1, 1001, 8], [2, 2001, 16]]);
  // The page goes on recording into the file at its end, and the next part reads what it holds.
  await ok(ingest.handlePcm(meta({ seq: 4, t0: 2004 }), pcm(5, 5, 5, 5)));
  expect(lines(dir, "self-1").at(-1)).toEqual([4, 2004, 32]);
  expect([...readFileSync(join(dir, "self-1.pcm")).subarray(8)]).toEqual([...pcm(2, 2, 2, 2), ...pcm(3, 3, 3, 3), ...pcm(4, 4, 4, 4), ...pcm(5, 5, 5, 5)]);

  // Cut again at 2003 (past the longest part): the part in between copies its own two batches, nothing before them.
  await ok(ingest.handlePcm(meta({ seq: 5, t0: 2005 }), pcm(6, 6, 6, 6)));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 2 }));
  ingest.continueWith(ingest.prepareNext("page-1", { at: 2003, from: 2003, byJoin: false }, { part: 2, status: "published" }));
  expect([lines(`${dir}~2`, "self-1"), [...readFileSync(join(`${dir}~2`, "self-1.pcm"))]]).toEqual([[[1, 2001, 0], [2, 2002, 8]], [...pcm(2, 2, 2, 2), ...pcm(3, 3, 3, 3)]]);
  expect([inode(join(dir, "self-1.pcm")), lines(dir, "self-1")]).toEqual([self, [[3, 2003, 24], [4, 2004, 32], [5, 2005, 40]]]);

  // A call kept whole (keep-audio) keeps every byte in each part: the next part gets copies.
  const kept = ingestIn("hand-over-kept");
  const keptDir = join(kept.callsDir, "page-1");
  await kept.ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 1, 1, 1));
  for (const seq of [1, 2]) await kept.ingest.handlePcm(meta({ seq, t0: 2000 + seq }), pcm(2, 2, 2, 2));
  writeFileSync(join(keptDir, "keep-audio"), "");
  writeFileSync(join(keptDir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  kept.ingest.continueWith(kept.ingest.prepareNext("page-1", { at: 2000, from: 2000, byJoin: false }, { part: 1, status: "published" }));
  expect([lines(`${keptDir}~1`, "self-1").length, lines(keptDir, "self-1")]).toEqual([3, [[1, 2001, 0], [2, 2002, 8]]]);
  expect(inode(join(keptDir, "self-1.pcm"))).not.toBe(inode(join(`${keptDir}~1`, "self-1.pcm")));
});

test("a next part a finish cut short left is taken up at the next start, after done.json or after the first move only", async () => {
  // Found in review 2026-09-29: a crash (a power loss, SIGKILL) between done.json and continueWith's two moves left the
  // next part in <page>/.next-part or <page>~n/.next-part, which nothing took up again.
  const cutShort = async (name: string, longer = false): Promise<{ callsDir: string; dir: string; restarted: () => Ingest }> => {
    const { callsDir, ingest } = ingestIn(name);
    const dir = join(callsDir, "page-1");
    await ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } });
    await ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 1, 1, 1));
    await ingest.handleEvent({ page: "page-1", t: 9000, name: "call.joined", data: { code: "abc-defg-hij" } });
    await ingest.handlePcm(meta({ seq: 1, t0: 9001 }), pcm(2, 2, 2, 2));
    if (longer) await ingest.handlePcm(meta({ seq: 2, t0: 9003 }), pcm(3, 3, 3, 3)); // the next part takes the file whole
    ingest.prepareNext("page-1", { at: 2000, from: 9000, byJoin: true }, { part: 1, status: "published" });
    return { callsDir, dir, restarted: () => new Ingest({ callsDir, disk, log: (line) => logs.push(line) }) };
  };
  const nextPart = (dir: string) => [JSON.parse(readFileSync(join(dir, "part.json"), "utf8")), index(dir, "self-1").map((l) => l.seq), [...readFileSync(join(dir, "self-1.pcm"))]];

  // Recorded (done.json), not moved yet: the page goes on in it, as continueWith would have made it.
  const recorded = await cutShort("recover-recorded");
  writeFileSync(join(recorded.dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  const ingest = recorded.restarted();
  ingest.recover();
  expect(readdirSync(recorded.callsDir).sort()).toEqual(["page-1", "page-1~1"]);
  expect(existsSync(join(`${recorded.dir}~1`, "done.json")) && !existsSync(join(`${recorded.dir}~1`, ".next-part"))).toBe(true);
  expect(nextPart(recorded.dir)).toEqual([{ part: 2, previous: "page-1~1" }, [1], [...pcm(2, 2, 2, 2)]]);
  expect(logs).toContain("page-1 goes on as part 2, which a finish cut short left in its .next-part (the part before kept as page-1~1)");
  // ...and records into it: a batch it holds is a duplicate, the next one is appended.
  expect(await reply(ingest.handlePcm(meta({ seq: 1, t0: 9001 }), pcm(2, 2, 2, 2)))).toEqual([200, "dup"]);
  expect(await reply(ingest.handlePcm(meta({ seq: 2, t0: 9003 }), pcm(3, 3, 3, 3)))).toEqual([200, "ok"]);
  expect(index(recorded.dir, "self-1").map((l) => [l.seq, l.offset])).toEqual([[1, 0], [2, 8]]);

  // Moved to page-1~1, the next part not moved out of it: it takes the page's place.
  const moved = await cutShort("recover-moved");
  writeFileSync(join(moved.dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  renameSync(moved.dir, `${moved.dir}~1`);
  moved.restarted().recover();
  expect(readdirSync(moved.callsDir).sort()).toEqual(["page-1", "page-1~1"]);
  expect(existsSync(join(`${moved.dir}~1`, ".next-part"))).toBe(false);
  expect(nextPart(moved.dir)).toEqual([{ part: 2, previous: "page-1~1" }, [1], [...pcm(2, 2, 2, 2)]]);
  expect(logs).toContain("page-1 goes on as part 2, which a finish cut short left in page-1~1/.next-part");

  // Not recorded (no done.json): left for the finish that runs it again, which builds its own.
  const unrecorded = await cutShort("recover-unrecorded");
  unrecorded.restarted().recover();
  expect([readdirSync(unrecorded.callsDir), existsSync(join(unrecorded.dir, ".next-part"))]).toEqual([["page-1"], true]);

  // Two earlier parts left one (an older one that could take no place): the newest goes on, the other stays, and so
  // does one whose page goes on without it.
  const twice = await cutShort("recover-twice");
  writeFileSync(join(twice.dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  renameSync(twice.dir, `${twice.dir}~2`);
  mkdirSync(join(`${twice.dir}~1`, ".next-part"), { recursive: true });
  writeFileSync(join(`${twice.dir}~1`, ".next-part", "part.json"), JSON.stringify({ part: 1, previous: "page-1~1" }));
  twice.restarted().recover();
  expect(nextPart(twice.dir)).toEqual([{ part: 2, previous: "page-1~2" }, [1], [...pcm(2, 2, 2, 2)]]);
  expect(existsSync(join(`${twice.dir}~1`, ".next-part"))).toBe(true);
  expect(logs).toContain("page-1~1 holds a next part a finish cut short left (.next-part), but page-1 goes on without it: it is kept there");

  // The next part took a stream's file whole: the part before gets its own copy of it, whether the crash came before
  // the moves, between them or after them, before that copy took its place.
  for (const moves of [0, 1, 2]) {
    const handed = await cutShort(`recover-handed-${moves}`, true);
    writeFileSync(join(handed.dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
    if (moves >= 1) renameSync(handed.dir, `${handed.dir}~1`);
    if (moves === 2) renameSync(join(`${handed.dir}~1`, ".next-part"), handed.dir);
    expect(statSync(join(`${handed.dir}${moves >= 1 ? "~1" : ""}`, "self-1.pcm")).nlink).toBe(2);
    handed.restarted().recover();
    expect([moves, nextPart(handed.dir), index(handed.dir, "self-1").map((l) => l.offset)]).toEqual([moves, [{ part: 2, previous: "page-1~1" }, [1, 2], [...pcm(1, 1, 1, 1), ...pcm(2, 2, 2, 2), ...pcm(3, 3, 3, 3)]], [8, 16]]);
    expect([statSync(join(handed.dir, "self-1.pcm")).nlink, index(`${handed.dir}~1`, "self-1").map((l) => l.seq), [...readFileSync(join(`${handed.dir}~1`, "self-1.pcm"))]])
      .toEqual([1, [0], [...pcm(1, 1, 1, 1)]]);
    expect(readdirSync(`${handed.dir}~1`)).not.toContain(".own-part");
  }
});

test("a next part of another meeting a finish cut short left keeps its number within that meeting when taken up at the next start", async () => {
  // Another meeting joined in the same tab counts its parts from 1 (parts.ts continuation `meetingPart`, its title's
  // number) while `part` still counts the page's: the part.json written when the next part takes the page's place,
  // whether by the finish or at the next start, keeps both.
  for (const moves of [0, 1]) {
    const { callsDir, ingest } = ingestIn(`recover-other-meeting-${moves}`);
    const dir = join(callsDir, "page-1");
    await ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } });
    await ingest.handlePcm(meta({ seq: 0, t0: 1000 }), pcm(1, 1, 1, 1));
    await ingest.handleEvent({ page: "page-1", t: 9000, name: "call.joined", data: { code: "xyz-abcd-efg" } });
    await ingest.handlePcm(meta({ seq: 1, t0: 9001 }), pcm(2, 2, 2, 2));
    const prepared = ingest.prepareNext("page-1", { at: 2000, from: 9000, byJoin: true, newMeeting: true }, { part: 1, status: "published" });
    expect([prepared.part, prepared.meetingPart]).toEqual([2, 1]);
    writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
    if (moves === 1) renameSync(dir, `${dir}~1`);
    new Ingest({ callsDir, disk, log: (line) => logs.push(line) }).recover();
    expect([moves, JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))]).toEqual([moves, { part: 2, meetingPart: 1, previous: "page-1~1" }]);
  }
});

test("malformed batches get a 400 the page can drop, and nothing is written", async () => {
  const { callsDir, ingest } = ingestIn("invalid");
  const cases: [unknown, Uint8Array, string][] = [
    [null, pcm(1, 2, 3, 4), "bad meta"],
    ["meta", pcm(1, 2, 3, 4), "bad meta"],
    [meta({ page: "Page-1" }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ page: "../x" }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ key: "a/b" }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ kind: "video" }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ seq: 1.5 }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ t0: "now" }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ samples: 0 }), new Uint8Array(0), "bad meta"],
    [meta({ samples: 2.5 }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ samples: "4" }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ samples: MAX_SAMPLES + 1, zero: true }), new Uint8Array(0), "bad meta"],
    [meta({ rms: "0.2" }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ rms: undefined }), pcm(1, 2, 3, 4), "bad meta"],
    [meta({ samples: 5 }), pcm(1, 2, 3, 4), "length mismatch"],
    [meta({ zero: true }), silence(4), "length mismatch"],
    [meta({ zero: true, samples: 4 }), pcm(1, 2, 3, 4), "length mismatch"],
  ];
  for (const [m, body, why] of cases) expect([m, await reply(ingest.handlePcm(m, body))]).toEqual([m, [400, why]]);
  expect(existsSync(callsDir)).toBe(false);
  expect(pcmProblem(meta({ samples: MAX_SAMPLES }), MAX_SAMPLES * 2)).toBeNull();
  expect(pcmProblem(meta({ samples: MAX_SAMPLES, zero: true }), 0)).toBeNull();
});

test("a failed index write leaves the PCM file as it was, so the retry writes both again", async () => {
  const { callsDir, ingest } = ingestIn("rollback");
  const dir = join(callsDir, "page-1");
  await ingest.handlePcm(meta({ key: "self-8", seq: 0 }), pcm(1, 2, 3, 4));
  const indexPath = join(dir, "self-8.jsonl");
  chmodSync(indexPath, 0o444);
  try {
    expect(() => ingest.handlePcm(meta({ key: "self-8", seq: 1 }), pcm(5, 6, 7, 8))).toThrow();
  } finally {
    chmodSync(indexPath, 0o644);
  }
  expect(size(join(dir, "self-8.pcm"))).toBe(8);
  expect(await reply(ingest.handlePcm(meta({ key: "self-8", seq: 1 }), pcm(5, 6, 7, 8)))).toEqual([200, "ok"]);
  expect(size(join(dir, "self-8.pcm"))).toBe(16);
  expect(index(dir, "self-8").map((l) => l.offset)).toEqual([0, 8]);

  // An index that cannot even be read: nothing is written, no orphan bytes.
  mkdirSync(join(dir, "self-9.jsonl"));
  expect(() => ingest.handlePcm(meta({ key: "self-9" }), pcm(1, 2, 3, 4))).toThrow();
  expect(existsSync(join(dir, "self-9.pcm"))).toBe(false);
});

test("with the disk critical, batches and events get 507 before anything is written", async () => {
  const { callsDir, ingest } = ingestIn("critical");
  disk.full = true;
  try {
    expect(await reply(ingest.handlePcm(meta(), pcm(1, 2, 3, 4)))).toEqual([507, "disk_full"]);
    expect(await reply(ingest.handleEvent({ page: "page-1", t: 1, name: "call.joined", data: {} }))).toEqual([507, "disk_full"]);
    expect(await reply(ingest.handlePcm(meta({ samples: 0 }), new Uint8Array(0)))).toEqual([400, "bad meta"]); // malformed stays malformed
    expect(existsSync(callsDir)).toBe(false);
  } finally {
    disk.full = false;
  }
  expect(await reply(ingest.handlePcm(meta(), pcm(1, 2, 3, 4)))).toEqual([200, "ok"]);
});

test("events: malformed ones get 400; a leave marks the page ended", async () => {
  const { callsDir, ingest } = ingestIn("events");
  for (const bad of [null, "x", { page: "page-1", name: "call.ended" }, { page: "P", t: 1, name: "x" }, { page: "page-1", t: 1, name: 5 }]) {
    expect(await reply(ingest.handleEvent(bad))).toEqual([400, "bad event"]);
  }
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 1, name: "call.joined", data: { code: "abc-defg-hij" } }))).toEqual([200, "ok"]);
  expect(ingest.activity.get("page-1")?.endedAt).toBeNull();
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 2, name: "call.ended", data: {} }))).toEqual([200, "ok"]);
  expect(ingest.activity.get("page-1")?.endedAt).toBeNumber();
  expect(readFileSync(join(callsDir, "page-1", "events.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
  // After a restart the state is rebuilt from the files, the page's own time of the leave included.
  const restarted = new Ingest({ callsDir, disk, log: () => {} });
  expect(restarted.activityOf("page-1").endedAt).toBeNumber();
  expect(ingest.activity.get("page-1")?.endedT).toBe(2);
  expect(restarted.activityOf("page-1").endedT).toBe(2);
});

test("what arrived for a page is remembered in memory, and a removed page is forgotten", async () => {
  const { callsDir, ingest } = ingestIn("heard");
  expect(ingest.lastHeard("page-1")).toBeNull();
  const before = Date.now();
  expect(await reply(ingest.handlePcm(meta(), pcm(1, 2, 3, 4)))).toEqual([200, "ok"]);
  expect(ingest.lastHeard("page-1")).toBeGreaterThanOrEqual(before);
  expect(await reply(ingest.handleEvent({ page: "page-2", t: 1, name: "page.loaded", data: {} }))).toEqual([200, "ok"]);
  expect(ingest.lastHeard("page-2")).toBeGreaterThanOrEqual(before);
  // A batch acknowledged but not stored (a finished call's tab still open) and a duplicate are heard from too.
  writeFileSync(join(callsDir, "page-2", "done.json"), JSON.stringify({ status: "not_joined" }));
  const heard = ingest.lastHeard("page-2")!;
  await Bun.sleep(2);
  expect(await reply(ingest.handlePcm(meta({ page: "page-2", rms: [0] }), silence(4)))).toEqual([200, "ignored: call finished"]);
  expect(ingest.lastHeard("page-2")).toBeGreaterThan(heard);
  const stored = ingest.lastHeard("page-1")!;
  await Bun.sleep(2);
  expect(await reply(ingest.handlePcm(meta(), pcm(1, 2, 3, 4)))).toEqual([200, "dup"]);
  expect(ingest.lastHeard("page-1")).toBeGreaterThan(stored);
  ingest.forget("page-1");
  expect([ingest.lastHeard("page-1"), ingest.activity.has("page-1")]).toEqual([null, false]);
  // The removed directory's seq memory goes too: a new page with the same id starts from seq 0 again.
  rmSync(join(callsDir, "page-1"), { recursive: true });
  expect(await reply(ingest.handlePcm(meta(), pcm(1, 2, 3, 4)))).toEqual([200, "ok"]);
});

test("recording(): pages that stored a batch in the window and are not finished; ignored and repeated batches do not count", async () => {
  const { callsDir, ingest } = ingestIn("recording");
  const now = Date.now();
  expect(ingest.recording(now, 60_000)).toEqual([]);
  await ingest.handlePcm(meta({ page: "page-b", zero: true, rms: [0] }), new Uint8Array(0)); // silence is still a call
  await ingest.handlePcm(meta({ page: "page-a" }), pcm(1, 2, 3, 4));
  expect(ingest.recording(Date.now(), 60_000)).toEqual(["page-a", "page-b"]);
  // Past the window (the tab stopped delivering): no longer recording, and forgotten.
  expect(ingest.recording(Date.now() + 60_000, 60_000)).toEqual([]);
  expect(ingest.recording(Date.now(), 60_000)).toEqual([]);
  // A finished call (done.json) that a tab left open keeps sending silence: acknowledged as ignored, not recording.
  writeFileSync(join(callsDir, "page-a", "done.json"), "{}");
  expect(await reply(ingest.handlePcm(meta({ page: "page-a", seq: 1, zero: true, rms: [0] }), new Uint8Array(0)))).toEqual([200, "ignored: call finished"]);
  expect(ingest.recording(Date.now(), 60_000)).toEqual([]);
  // A batch repeated after a restart is a duplicate, not new audio.
  const restarted = new Ingest({ callsDir, disk, log: () => {} });
  expect(await reply(restarted.handlePcm(meta({ page: "page-b", zero: true, rms: [0] }), new Uint8Array(0)))).toEqual([200, "dup"]);
  expect(restarted.recording(Date.now(), 60_000)).toEqual([]);
  // A page stored while its directory is finished later counts until then, and a removed page is forgotten.
  await restarted.handlePcm(meta({ page: "page-b", seq: 1 }), pcm(5, 6, 7, 8));
  expect(restarted.recording(Date.now(), 60_000)).toEqual(["page-b"]);
  restarted.forget("page-b");
  expect(restarted.recording(Date.now(), 60_000)).toEqual([]);
});

test("recording(): a call joined and not left is being recorded while its tab is quiet, up to the cap since it was last heard", async () => {
  const { callsDir, ingest } = ingestIn("recording-joined");
  const CAP = 3 * 3600_000;
  const t = Date.now();
  expect(await reply(ingest.handleEvent({ page: "joined-page", t: 1, name: "call.joined", data: { code: "abc-defg-hij" } }))).toEqual([200, "ok"]);
  await ingest.handlePcm(meta({ page: "joined-page" }), pcm(1, 2, 3, 4));
  // The smoke report: 20 s of audio, no leave, then nothing for two minutes (a stalled worker): still a call.
  expect(ingest.recording(t + 2 * 60_000 + 1, 2 * 60_000, CAP)).toEqual(["joined-page"]);
  expect(ingest.recording(t + 2 * 3600_000, 2 * 60_000, CAP)).toEqual(["joined-page"]);
  // A stale directory holds nothing back for good: three hours since it was last heard from.
  expect(ingest.recording(t + CAP + 1000, 2 * 60_000, CAP)).toEqual([]);
  // Without the cap (the old rule), only the batch window counts.
  expect(ingest.recording(t + 2 * 60_000 + 1, 2 * 60_000)).toEqual([]);
  // Left (call.ended): over, the batch window alone decides.
  expect(await reply(ingest.handleEvent({ page: "joined-page", t: 2, name: "call.ended", data: {} }))).toEqual([200, "ok"]);
  expect(ingest.recording(t + 2 * 60_000 + 1, 2 * 60_000, CAP)).toEqual([]);
  // Joined again in the same tab (no audio yet): recording again.
  expect(await reply(ingest.handleEvent({ page: "joined-page", t: 3, name: "call.joined", data: {} }))).toEqual([200, "ok"]);
  expect(ingest.recording(t + 2 * 60_000 + 1, 2 * 60_000, CAP)).toEqual(["joined-page"]);
  // The finisher took it up (a finish was tried: it judged the call over), or finished it.
  writeFileSync(join(callsDir, "joined-page", "attempts.json"), JSON.stringify({ n: 1, nextAt: t + 60_000 }));
  expect(ingest.recording(t + 2 * 60_000 + 1, 2 * 60_000, CAP)).toEqual([]);
  rmSync(join(callsDir, "joined-page", "attempts.json"));
  writeFileSync(join(callsDir, "joined-page", "done.json"), "{}");
  expect(ingest.recording(t + 2 * 60_000 + 1, 2 * 60_000, CAP)).toEqual([]);
  // A page that never joined (Meet's home page, a lobby) is not a call.
  expect(await reply(ingest.handleEvent({ page: "lobby-page", t: 1, name: "page.loaded", data: {} }))).toEqual([200, "ok"]);
  expect(ingest.recording(t + 2 * 60_000 + 1, 2 * 60_000, CAP)).toEqual([]);
  // After a restart the join is read back from the files once the page's activity is rebuilt (the finisher's sweep).
  mkdirSync(join(callsDir, "restarted-page"), { recursive: true });
  writeFileSync(join(callsDir, "restarted-page", "events.jsonl"), `${JSON.stringify({ page: "restarted-page", t: 1, name: "call.joined", data: {}, received: t })}\n`);
  const restarted = new Ingest({ callsDir, disk, log: () => {} });
  expect(restarted.activityOf("restarted-page").joined).toBe(true);
  expect(restarted.recording(Date.now(), 2 * 60_000, CAP)).toEqual(["restarted-page"]);
});

test("a rename of a published call goes through setTitle and tells the daemon; part.json is written atomically", async () => {
  const told: [string, string][] = [];
  const callsDir = join(root, "retitle");
  const ingest = new Ingest({ callsDir, disk, log: () => {}, onRetitled: (dir, title) => told.push([dir, title]) });
  const dir = join(callsDir, "page-1");
  mkdirSync(dir, { recursive: true });
  const transcript = { schema: "google-meet-catcher/transcript@1", id: "x", title: "Old", meetingDate: "2026-09-20T10:00:00.000Z", duration: 1, meetingLink: null, participants: [], speakers: [{ id: 0, name: "A" }], turns: [{ index: 0, text: "hi", speakerId: 0, speakerName: "A", startTime: 0, endTime: 1, sentiment: null, stream: "self", via: "self" }], gaps: [] };
  writeFileSync(join(dir, "transcript.json"), JSON.stringify(transcript));
  writeFileSync(join(dir, "done.json"), JSON.stringify({ status: "published", part: 1 }));
  writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ page: "page-1", t: 1, name: "call.joined", data: {} })}\n`);
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 5, name: "call.title", data: { title: "  New   title " } }))).toEqual([200, "ok"]);
  expect(told).toEqual([[dir, "New title"]]);
  expect(JSON.parse(readFileSync(join(dir, "transcript.json"), "utf8")).title).toBe("New title");
  // Voice reopens it as part 2, whose part.json is complete and has no temporary file beside it.
  expect(await reply(ingest.handlePcm(meta({ seq: 3 }), pcm(9, 9, 9, 9)))).toEqual([200, "ok"]);
  expect(JSON.parse(readFileSync(join(dir, "part.json"), "utf8"))).toEqual({ part: 2, previous: "page-1~1" });
  expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("silence is recognised by its bytes, one sample is enough to count as sound", () => {
  expect(isSilent(new Uint8Array(64_000))).toBe(true);
  const almost = new Uint8Array(64_000);
  almost[63_999] = 1;
  expect(isSilent(almost)).toBe(false);
  expect(isSilent(new Uint8Array(new ArrayBuffer(100), 10, 50))).toBe(true);
});

test("chat events are stored with the call's events and never echoed to the log per message", async () => {
  const { callsDir, ingest } = ingestIn("chat-quiet");
  const dir = join(callsDir, "page-1");
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 900, name: "call.joined", data: { code: "abc-defg-hij" } }))).toEqual([200, "ok"]);
  const before = logs.length;
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 5_000, name: "meet.chat", data: { items: [{ i: "m1", d: "spaces/s/devices/2", x: "hello", t: null }] } }))).toEqual([200, "ok"]);
  expect(await reply(ingest.handleEvent({ page: "page-1", t: 6_000, name: "chat", data: { k: "a", s: "Anna Test", x: "hello" } }))).toEqual([200, "ok"]);
  expect(logs.slice(before).filter((l) => l.startsWith("evt "))).toEqual([]);
  const names = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { name: string }).name);
  expect(names).toEqual(["call.joined", "meet.chat", "chat"]);
});
