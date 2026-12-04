import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { recordingIdentity } from "../../src/recorder/recording-id";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb } from "../../src/db";
import { upsertTranscript } from "../../src/db/repository";
import { recorderActivity } from "../../src/install/idle";
import { audioWithoutTranscript } from "../../src/install/uninstall";
import { callSummary, listCalls, type Runtime } from "../../src/recorder/calls";
import { Ingest } from "../../src/recorder/ingest";
import { deletionStore } from "../../src/recorder/removal-store";
import type { Transcript } from "../../src/recorder/pipeline";
import * as removals from "../../src/recorder/remove";
import { removeCall, removeLeftovers, type CallStore } from "../../src/recorder/remove";
import { IN_CALL_FRESH_MS } from "../../src/recorder/finish";
import { RECORDING_WINDOW_MS } from "../../src/recorder/service";
import { Store } from "../../src/store";
import { Outbox, toMeetingTranscript } from "../../src/store/outbox";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-remove-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const NOW = Date.parse("2026-10-01T12:00:00Z");
const event = (name: string, t = NOW - 10_000) => ({ page: "page", name, t, received: t, data: { code: "abc-defg-hij" } });
const transcript: Transcript = {
  schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:page", title: "Weekly sync",
  meetingDate: new Date(NOW - 10_000).toISOString(), duration: 1, meetingLink: "https://meet.google.com/abc-defg-hij",
  participants: [{ name: "Me", email: null }], speakers: [{ id: 0, name: "Me" }], gaps: [],
  turns: [{ index: 0, text: "A meeting", speakerId: 0, speakerName: "Me", startTime: 0, endTime: 1, sentiment: null, stream: "self", via: "self" }],
};

function makeCall(callsDir: string, name: string, files: Record<string, unknown> = {}): string {
  const dir = join(callsDir, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, value] of Object.entries({ "events.jsonl": [event("call.joined"), event("call.ended", NOW - 1000)], ...files })) {
    writeFileSync(join(dir, file), file.endsWith(".jsonl") ? (value as unknown[]).map((line) => JSON.stringify(line)).join("\n") + "\n"
      : typeof value === "string" ? value : JSON.stringify(value));
  }
  return dir;
}

function setup() {
  const callsDir = mkdtempSync(join(root, "calls-"));
  const db = openDb(":memory:");
  migrate(db);
  afterAll(() => db.close());
  const log: string[] = [];
  const ingest = new Ingest({ callsDir, disk: { critical: () => false }, log: (line) => log.push(line) });
  const runtime: Runtime = { current: null, queued: [], selfName: "Me", now: NOW };
  const recording: string[] = [];
  const store = deletionStore(db);
  const deps = { callsDir, runtime: () => runtime, recording: () => recording, ingest, store: (): CallStore | null => store, log: (line: string) => log.push(line), now: () => NOW };
  const published = (name: string, id: string) => {
    const text = JSON.stringify(transcript);
    const hash = createHash("sha256").update(text).digest("hex");
    upsertTranscript(db, toMeetingTranscript(id, transcript, null), new Date(NOW).toISOString());
    return makeCall(callsDir, name, { "done.json": { status: "published" }, "db.json": { id, hash }, "transcript.json": text });
  };
  return { callsDir, db, ingest, runtime, recording, store, deps, log, published };
}

function stageCommit(s: ReturnType<typeof setup>, names: string[], suffix = "abcd"): string {
  const stage = join(s.callsDir, `.delete-commit-${suffix}`);
  mkdirSync(stage);
  const database = { identity: s.store.archive(), rows: names.map((name) => s.store.row(`meet:${name}`)) };
  const members = names.map((name) => {
    const dir = join(s.callsDir, name);
    const identity = recordingIdentity(dir);
    renameSync(dir, join(stage, name));
    return { name, identity };
  });
  writeFileSync(join(stage, "delete.json"), JSON.stringify({ version: 3, members, database, at: NOW }));
  return stage;
}

async function cleaned(callsDir: string): Promise<void> {
  for (let i = 0; i < 100 && readdirSync(callsDir).some((name) => name.startsWith(".deleted-")); i++) await Bun.sleep(5);
  expect(readdirSync(callsDir).filter((name) => name.startsWith(".deleted-"))).toEqual([]);
}

test("a published call is removed by its marker id, with its rows, memory and background directory", async () => {
  const s = setup();
  const dir = s.published("page", "meet:some-other-page-part2");
  s.db.run("INSERT INTO calls (id) VALUES ('meet:page')");
  s.ingest.activityOf("page");
  expect(removeCall(s.deps, "page")).toEqual({ ok: true, removed: ["page"] });
  expect(existsSync(dir)).toBe(false);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:page" }]);
  expect(s.db.query("SELECT * FROM sentences").all()).toEqual([]);
  expect(s.ingest.activity.has("page")).toBe(false);
  expect(listCalls(s.callsDir, 50, s.runtime)).toEqual([]);
  await cleaned(s.callsDir);
  expect(s.log.some((line) => line.includes("deleted page") && line.includes("meet:some-other-page-part2"))).toBe(true);
});

test("retrying, empty and failed calls without a marker id own no database row and need no store", async () => {
  for (const files of [
    { "attempts.json": { nextAt: NOW + 1000 }, "db.json": { pending: true } },
    { "done.json": { status: "empty" } },
    { "done.json": { status: "failed", error: "STT failed" }, "db.json": { error: "not ingested" } },
  ]) {
    const s = setup();
    makeCall(s.callsDir, "page", files);
    s.db.run("INSERT INTO calls (id) VALUES ('meet:page')");
    expect(removeCall({ ...s.deps, store: () => { throw new Error("must not consult the store"); } }, "page")).toEqual({ ok: true, removed: ["page"] });
    expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:page" }]);
    await cleaned(s.callsDir);
  }
});

test("a changed listed start refuses deletion before consulting the store; the matching start deletes", async () => {
  const s = setup();
  const dir = s.published("page", "meet:page");
  const listed = callSummary(s.callsDir, "page", s.runtime)!;
  // Another call at the same id (a rejoin in the same tab), already left again: it starts at another time. Written
  // as a new file, as a rejoin's directory is: a same-size rewrite within the file system's mtime tick (CI) would leave
  // the meetings list's cached reading of the directory as it was.
  writeFileSync(join(dir, "events.next"), `${JSON.stringify(event("call.joined", NOW - 5000))}\n${JSON.stringify(event("call.ended", NOW - 1000))}\n`);
  renameSync(join(dir, "events.next"), join(dir, "events.jsonl"));
  const before = readdirSync(dir).map((file) => [file, readFileSync(join(dir, file), "utf8")]);
  expect(removeCall({ ...s.deps, store: () => { throw new Error("must not consult the store"); } }, "page", listed.startedAt))
    .toEqual({ ok: false, status: 412, error: "the call changed since it was listed" });
  expect(readdirSync(dir).map((file) => [file, readFileSync(join(dir, file), "utf8")])).toEqual(before);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:page" }]);
  expect(removeCall(s.deps, "page", callSummary(s.callsDir, "page", s.runtime)!.startedAt)).toEqual({ ok: true, removed: ["page"] });
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([]);
  await cleaned(s.callsDir);
});

test("a finished base part stays busy while its tab reports being in the meeting, never after a leave or once quiet", async () => {
  const at = (name: string, t: number, data: Record<string, unknown> = { code: "abc-defg-hij" }) => ({ page: "page", name, t, received: t, data });
  const health = (t: number) => at("dom.health", t, { leave: true }); // the relay's minutely "still in the call"
  const stale = NOW - IN_CALL_FRESH_MS - 60_000;
  for (const status of ["empty", "published"]) {
    for (const mode of ["in-call", "quiet", "ended", "stopped", "rejoined", "carried", "renamed", "archived"]) {
      if (status === "empty" && mode === "archived") continue;
      const s = setup();
      const name = mode === "archived" ? "page~1" : "page";
      // A part voice reopened after a leave starts with that leave and the join carried over from the part before. Its
      // tab reported being in the call shortly before that leave: taking the carried join for the tab's own would read
      // the call as never left, and that report as fresh.
      const events = mode === "carried"
        ? [health(NOW - 90_000), at("call.ended", NOW - 60_000), at("call.joined", NOW - 30_000, { code: "abc-defg-hij", carried: true })]
        : [at("call.joined", stale)];
      const late = {
        "in-call": [health(NOW - 30_000)],
        quiet: [health(stale)],
        ended: [health(NOW - 30_000), at("call.ended", NOW - 1000)],
        stopped: [health(NOW - 30_000), at("capture.stopped", NOW - 1000)],
        rejoined: [at("call.ended", NOW - 100_000), at("call.joined", NOW - 500)],
        carried: [],
        // A rename through the meetings page is the service's own event, not the tab's.
        renamed: [at("call.title", NOW - 1000, { title: "Renamed" })],
        archived: [health(NOW - 30_000)],
      }[mode]!;
      const dir = makeCall(s.callsDir, name, { "done.json": { status }, "events.jsonl": events, "late-events.jsonl": late,
        ...(status === "published" && { "db.json": { skipped: true } }) });
      const result = removeCall(s.deps, name);
      const busy = mode === "in-call" || mode === "rejoined";
      expect([status, mode, result.ok ? "deleted" : result.status]).toEqual([status, mode, busy ? 409 : "deleted"]);
      expect(existsSync(dir)).toBe(busy);
      await cleaned(s.callsDir);
    }
  }
});

test("fresh silent batches keep a retrying call busy only until its last join is left", async () => {
  for (const left of [false, true]) {
    const s = setup();
    const dir = makeCall(s.callsDir, "page", {
      "events.jsonl": [event("call.joined"), ...(left ? [event("call.ended", NOW - 1000)] : [])],
      "attempts.json": { nextAt: NOW + 1000 },
    });
    const meta = { page: "page", key: "self-1", kind: "self", seq: 0, sampleRate: 16000, samples: 1, rms: [0], t0: NOW };
    expect(await s.ingest.handlePcm(meta, new Uint8Array(2)).text()).toBe("ok");
    const now = s.ingest.lastHeard("page")!;
    const recording = () => s.ingest.recording(now, RECORDING_WINDOW_MS);
    expect(recording()).toEqual(["page"]);
    expect(callSummary(s.callsDir, "page", s.runtime)?.status).toBe("retrying");
    expect(removeCall({ ...s.deps, now: () => now, recording }, "page")).toMatchObject(left ? { ok: true } : { ok: false, status: 409 });
    expect(existsSync(dir)).toBe(!left);
    await cleaned(s.callsDir);
  }
});

test("current, queued, recording, retrying with batches and ended unfinished calls are refused untouched", () => {
  for (const kind of ["current", "queued", "recording", "retrying", "ended", "joined"]) {
    const s = setup();
    const files = kind === "ended" ? {} : kind === "joined" ? { "events.jsonl": [event("call.joined")] }
      : kind === "retrying" ? { "events.jsonl": [event("call.joined")], "attempts.json": { nextAt: NOW + 1000 } }
      : { "done.json": { status: "published" }, ...(kind === "recording" ? { "events.jsonl": [event("call.joined")] } : {}) };
    const dir = makeCall(s.callsDir, "page", files);
    if (kind === "current") s.runtime.current = "page";
    if (kind === "queued") s.runtime.queued = ["page"];
    if (kind === "recording" || kind === "retrying") s.recording.push("page");
    expect(removeCall(s.deps, "page")).toMatchObject({ ok: false, status: 409 });
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(s.callsDir)).toEqual(["page"]);
  }
});

test("only listed meetings can be removed, and a marker id needs an available database", () => {
  const s = setup();
  makeCall(s.callsDir, "lobby", { "events.jsonl": [], "done.json": { status: "not_joined" } });
  for (const id of ["missing", "lobby", "../escape", ".deleted-page-1"]) {
    expect(removeCall(s.deps, id)).toMatchObject({ ok: false, status: 404 });
  }
  const dir = s.published("page", "meet:page");
  expect(removeCall({ ...s.deps, store: () => null }, "page")).toEqual({ ok: false, status: 503, error: "the database is not available" });
  expect(existsSync(dir)).toBe(true);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:page" }]);
});

test("deletion removes duplicate directories and rows, including copies with no directory", async () => {
  const s = setup();
  s.published("page", "meet:page");
  s.published("copy~1", "meet:copy");
  s.published("other", "meet:other");
  s.db.run("INSERT INTO calls (id) VALUES ('meet:missing-copy')");
  s.db.run("UPDATE calls SET hidden = 1, hidden_reason = 'duplicate', duplicate_of = 'meet:page' WHERE id IN ('meet:copy', 'meet:missing-copy')");
  const dropped: string[] = [];
  const forgotten: string[] = [];
  const result = removeCall({ ...s.deps, ingest: { forget: (name) => forgotten.push(name), drop: (page, at) => { dropped.push(page); expect(at).toBe(NOW); } } }, "page");
  expect(result).toEqual({ ok: true, removed: ["page", "copy~1"] });
  expect(forgotten).toEqual(["page", "copy~1"]);
  expect(dropped).toEqual(["page"]);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:other" }]);
  expect(s.db.query("SELECT call_id FROM sentences").all()).toEqual([{ call_id: "meet:other" }]);
  await cleaned(s.callsDir);
  expect(readdirSync(s.callsDir)).toEqual(["other"]);
});

test("a busy duplicate refuses the whole deletion before anything is renamed", () => {
  for (const kind of ["current", "queued", "recording", "processing"]) {
    const s = setup();
    s.published("page", "meet:page");
    const copy = s.published("copy", "meet:copy");
    s.db.run("UPDATE calls SET hidden = 1, duplicate_of = 'meet:page' WHERE id = 'meet:copy'");
    if (kind === "current") s.runtime.current = "copy";
    if (kind === "queued") s.runtime.queued = ["copy"];
    if (kind === "recording") {
      s.recording.push("copy");
      writeFileSync(join(copy, "events.jsonl"), `${JSON.stringify(event("call.joined"))}\n`);
    }
    if (kind === "processing") rmSync(join(copy, "done.json"));
    expect(removeCall(s.deps, "page")).toMatchObject({ ok: false, status: 409 });
    expect(readdirSync(s.callsDir).sort()).toEqual(["copy", "page"]);
    expect(s.db.query("SELECT id FROM calls").all()).toHaveLength(2);
  }
});

test("an outbox pass already holding the deleted directory as a candidate never recreates it", async () => {
  const s = setup();
  s.published("a-trigger", "meet:trigger");
  s.published("page", "meet:page");
  for (const name of ["a-trigger", "page"]) {
    const path = join(s.callsDir, name, "db.json");
    const db = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...db, late: "recheck" }));
  }
  const ingested: string[] = [];
  let kept: string | null = null;
  const removed: ReturnType<typeof removeCall>[] = [];
  const outbox = new Outbox({
    callsDir: s.callsDir, db: () => s.db, now: () => NOW, log: s.deps.log,
    onIngested: (id) => {
      ingested.push(id);
      kept = id === "meet:trigger" ? "a-trigger" : "page";
      removed.push(removeCall(s.deps, kept === "page" ? "a-trigger" : "page"));
    },
  });
  await outbox.run();
  await outbox.run();
  expect(s.log.filter((line) => line.includes("failed"))).toEqual([]);
  expect(ingested).toHaveLength(1);
  expect(removed).toEqual([{ ok: true, removed: [kept === "page" ? "a-trigger" : "page"] }]);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: ingested[0] }]);
  await cleaned(s.callsDir);
  expect(readdirSync(s.callsDir)).toEqual([kept!]);
});

test("a database failure restores every directory before answering 503 and leaves ingest alone", () => {
  const s = setup();
  for (const name of ["page", "copy"]) s.published(name, `meet:${name}`);
  s.db.run("UPDATE calls SET hidden = 1, duplicate_of = 'meet:page' WHERE id = 'meet:copy'");
  s.ingest.activityOf("page");
  s.store.deleteCalls = () => {
    expect(existsSync(join(s.callsDir, "copy"))).toBe(false);
    expect(existsSync(join(s.callsDir, "page"))).toBe(false);
    throw new Error("SQLITE_BUSY");
  };
  expect(removeCall(s.deps, "page")).toMatchObject({ ok: false, status: 503 });
  expect(readdirSync(s.callsDir).sort()).toEqual(["copy", "page"]);
  expect(s.db.query("SELECT id FROM calls").all()).toHaveLength(2);
  expect(s.ingest.activity.has("page")).toBe(true);
  expect(s.ingest.recordEvent(event("roster")).status).toBe(200);
  expect(existsSync(join(s.callsDir, "page", "late-events.jsonl"))).toBe(true);
  expect(s.log.some((line) => line.includes("SQLITE_BUSY"))).toBe(true);
});

test("startup rolls back the first move of an uncommitted group deletion", async () => {
  const s = setup();
  for (const name of ["page", "rejoin"]) s.published(name, `meet:${name}`);
  const members = ["page", "rejoin"].map(name => ({ name, identity: recordingIdentity(join(s.callsDir, name)) }));
  const stage = join(s.callsDir, ".deleting-abcd");
  mkdirSync(stage);
  writeFileSync(join(stage, "delete.json"), JSON.stringify({ version: 3, members, database: null, at: NOW }));
  renameSync(join(s.callsDir, "page"), join(stage, "page"));
  removals.recoverRemovals(s.callsDir, s.deps.log, s.ingest);
  await cleaned(s.callsDir);
  expect(recordingIdentity(join(s.callsDir, "page"))).toBe(members[0]!.identity);
  expect(existsSync(join(s.callsDir, "rejoin"))).toBe(true);
  expect(s.db.query("SELECT id FROM calls").all()).toHaveLength(2);
  expect(existsSync(stage)).toBe(false);
});

test("startup finishes a committed group deletion after the store opens", async () => {
  const s = setup();
  for (const name of ["page", "rejoin"]) s.published(name, `meet:${name}`);
  stageCommit(s, ["page", "rejoin"]);
  removals.recoverRemovals(s.callsDir, s.deps.log, s.ingest);
  expect(await s.ingest.handleEvent(event("call.joined", NOW - 1)).text()).toBe("ignored: call deleted");
  expect(s.db.query("SELECT id FROM calls").all()).toHaveLength(2);
  removals.finishPendingRemovals(s.callsDir, s.deps.log, s.store);
  removals.finishPendingRemovals(s.callsDir, s.deps.log, s.store);
  await cleaned(s.callsDir);
  expect(readdirSync(s.callsDir)).toEqual([]);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([]);
});

test("the store completes pending deletes before ingest reuses a recording id", async () => {
  const s = setup();
  const { callsDir, db } = s;
  s.published("page", "meet:page");
  const stage = stageCommit(s, ["page"], "crashed");
  makeCall(callsDir, "page", { "done.json": { status: "published" }, "db.json": { pending: true }, "transcript.json": {
    ...transcript, title: "Rejoined meeting", meetingDate: new Date(NOW + 1000).toISOString(),
    turns: [{ ...transcript.turns[0], text: "Rejoined words" }],
  } });
  const store = new Store({ dbPath: ":memory:", callsDir, open: () => db, log: () => {} });
  try {
    store.start();
    await store.outbox.idle();
    expect(store.db()?.query("SELECT title FROM calls WHERE id = 'meet:page'").get()).toEqual({ title: "Rejoined meeting" });
    expect(store.db()?.query("SELECT text FROM sentences WHERE call_id = 'meet:page'").all()).toEqual([{ text: "Rejoined words" }]);
    expect(existsSync(stage)).toBe(false);
    await cleaned(callsDir);
  } finally { await store.stop(); }
});

test("the open outbox waits on a reused id while continuing unrelated work during deletion cleanup", async () => {
  const s = setup();
  s.published("page", "meet:page");
  const store = new Store({ dbPath: ":memory:", callsDir: s.callsDir, open: () => s.db, log: s.deps.log });
  let blocked: string | undefined;
  const deleteRows = s.store.deleteCalls;
  s.store.deleteCalls = (archive, rows) => {
    const stage = readdirSync(s.callsDir).find(name => name.startsWith(".delete-commit-"))!;
    blocked = join(s.callsDir, stage.replace(".delete-commit-", ".deleted-"));
    mkdirSync(blocked);
    writeFileSync(join(blocked, "obstacle"), "synthetic cleanup error");
    return deleteRows(archive, rows);
  };
  try {
    store.start();
    await store.outbox.idle();
    expect(removeCall(s.deps, "page")).toEqual({ ok: true, removed: ["page"] });
    expect(s.db.query("SELECT id FROM calls").all()).toEqual([]);
    const replacement = makeCall(s.callsDir, "page", { "done.json": { status: "published" }, "db.json": { pending: true },
      "transcript.json": { ...transcript, title: "Replacement meeting", meetingDate: new Date(NOW + 1000).toISOString() } });
    makeCall(s.callsDir, "another", { "done.json": { status: "published" }, "db.json": { pending: true },
      "transcript.json": { ...transcript, title: "Unrelated meeting", meetingDate: new Date(NOW + 1_000_000).toISOString() } });
    store.wake();
    await Bun.sleep(30);
    await store.outbox.idle();
    expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:another" }]);
    expect(JSON.parse(readFileSync(join(replacement, "db.json"), "utf8"))).toEqual({ pending: true });

    rmSync(blocked!, { recursive: true, force: true });
    store.wake();
    await Bun.sleep(30);
    await store.outbox.idle();
    expect(s.db.query("SELECT id, title FROM calls WHERE id = 'meet:page'").all()).toEqual([{ id: "meet:page", title: "Replacement meeting" }]);
    await cleaned(s.callsDir);
  } finally { await store.stop(); }
});

test("group deletion checks the last member and its copies before moving any recordings", async () => {
  const s = setup();
  for (const name of ["page", "rejoin", "copy"]) s.published(name, `meet:${name}`);
  s.db.run("UPDATE calls SET hidden = 1, duplicate_of = 'meet:rejoin' WHERE id = 'meet:copy'");
  s.runtime.current = "copy";
  expect(removeCall(s.deps, "page", undefined, ["page", "rejoin"])).toMatchObject({ ok: false, status: 409 });
  expect(readdirSync(s.callsDir).sort()).toEqual(["copy", "page", "rejoin"]);
  expect(s.db.query("SELECT id FROM calls").all()).toHaveLength(3);
  s.runtime.current = null;
  expect(removeCall(s.deps, "page", undefined, ["page", "rejoin"])).toEqual({ ok: true, removed: ["page", "rejoin", "copy"] });
  await cleaned(s.callsDir);
  expect(readdirSync(s.callsDir)).toEqual([]);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([]);
});

test("startup removes only deletion leftovers, which meetings and activity readers already ignore", async () => {
  const s = setup();
  makeCall(s.callsDir, ".deleted-page-1", { "self.pcm": "audio" });
  makeCall(s.callsDir, "page", { "self.pcm": "audio" });
  mkdirSync(join(s.callsDir, ".unrelated"));
  expect(listCalls(s.callsDir, 10, s.runtime).map((call) => call.id)).toEqual(["page"]);
  expect(recorderActivity(s.callsDir, NOW).open).toEqual(["page"]);
  expect(audioWithoutTranscript(s.callsDir)).toEqual(["page"]);
  await removeLeftovers(s.callsDir, s.deps.log);
  expect(readdirSync(s.callsDir).sort()).toEqual([".unrelated", "page"]);
  await removeLeftovers(join(s.callsDir, "absent"), s.deps.log);
});

test("the tombstone acknowledges stale PCM and events without writing, including after a rejoin", async () => {
  const s = setup();
  s.published("page", "meet:page");
  expect(removeCall(s.deps, "page").ok).toBe(true);
  await cleaned(s.callsDir);
  const meta = { page: "page", key: "self-1", kind: "self", seq: 0, sampleRate: 16000, samples: 1, rms: [0.1], t0: NOW - 1 };
  const body = new Uint8Array([1, 1]);
  const stale = [s.ingest.handlePcm(meta, body), s.ingest.handleEvent(event("call.joined", NOW - 1))];
  for (const response of stale) {
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ignored: call deleted");
  }
  expect(readdirSync(s.callsDir)).toEqual([]);
  expect(s.ingest.lastHeard("page")).toBeNull();
  expect(s.ingest.recordEvent(event("call.joined", NOW)).status).toBe(200);
  expect(await s.ingest.handlePcm({ ...meta, t0: NOW }, body).text()).toBe("ok");
  expect(callSummary(s.callsDir, "page", s.runtime)?.status).toBe("recording");
  expect(await s.ingest.handlePcm({ ...meta, seq: 1 }, body).text()).toBe("ignored: call deleted");
  expect(await s.ingest.recordEvent(event("call.ended", NOW - 1)).text()).toBe("ignored: call deleted");
  expect(readFileSync(join(s.callsDir, "page", "self-1.pcm"))).toEqual(Buffer.from(body));
  expect(readFileSync(join(s.callsDir, "page", "events.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  s.ingest.drop("batch-only", NOW);
  expect(await s.ingest.handlePcm({ ...meta, page: "batch-only", t0: NOW, rms: [0] }, new Uint8Array(2)).text()).toBe("ignored: call deleted");
  expect(existsSync(join(s.callsDir, "batch-only"))).toBe(false);
  expect(s.ingest.recording(NOW, RECORDING_WINDOW_MS)).not.toContain("batch-only");
  expect(await s.ingest.handlePcm({ ...meta, page: "batch-only", t0: NOW + 1 }, body).text()).toBe("ok");
  expect(existsSync(join(s.callsDir, "batch-only"))).toBe(true);
});

test("committed deletion replay preserves a replacement archive that reused the row id", async () => {
  const s = setup();
  s.published("page", "meet:page");
  let blocked: string | undefined;
  s.store.deleteCalls = () => {
    const stage = readdirSync(s.callsDir).find((name) => name.startsWith(".delete-commit-"))!;
    blocked = join(s.callsDir, stage.replace(".delete-commit-", ".deleted-"));
    mkdirSync(blocked);
    writeFileSync(join(blocked, "obstacle"), "");
    return [];
  };
  expect(removeCall(s.deps, "page").ok).toBe(true);
  rmSync(blocked!, { recursive: true, force: true });

  const replacement = openDb(":memory:");
  migrate(replacement);
  replacement.run("INSERT INTO calls (id, title) VALUES ('meet:page', 'Different archive')");
  expect(removals.pendingRemovalProblems(s.callsDir, deletionStore(replacement))).toEqual([expect.stringContaining("different archive")]);
  const store = new Store({ dbPath: ":memory:", callsDir: s.callsDir, open: () => replacement, log: s.deps.log });
  try {
    store.start();
    await store.outbox.idle();
    expect(store.db()?.query("SELECT title FROM calls WHERE id = 'meet:page'").get()).toEqual({ title: "Different archive" });
    expect(readdirSync(s.callsDir).some((name) => name.startsWith(".delete-commit-"))).toBe(true);
    expect(store.status()).toMatchObject({ state: "ok", error: expect.stringContaining("archive") });
  } finally { await store.stop(); }
});

test("committed deletion replay preserves a new row under the same id in the original archive", () => {
  const s = setup();
  s.published("page", "meet:page");
  const stage = stageCommit(s, ["page"]);
  const original = s.store.row("meet:page")!;
  s.store.deleteCalls(s.store.archive(), [original]);
  // Even identical transcript content and start do not identify a new row as the old one.
  upsertTranscript(s.db, toMeetingTranscript("meet:page", transcript, null), new Date(NOW).toISOString());
  expect(s.store.row("meet:page")?.token).not.toBe(original.token);
  removals.finishPendingRemovals(s.callsDir, s.deps.log, s.store);
  expect(existsSync(join(stage, "page"))).toBe(true);
  expect(s.store.row("meet:page")).not.toBeNull();
  expect(removals.deletionProblems(s.callsDir)).toEqual([expect.stringContaining("Archive recording meet:page changed")]);
});

test("committed deletion replay verifies the identity of each staged directory", () => {
  const s = setup();
  s.published("page", "meet:page");
  const stage = stageCommit(s, ["page"]);
  // Change the immutable recording data in place so the old directory identity still matches.
  makeCall(stage, "page", { "events.jsonl": [event("call.joined", NOW - 1001)], "kept": "replacement" });
  removals.finishPendingRemovals(s.callsDir, s.deps.log, s.store);
  expect(readFileSync(join(stage, "page", "kept"), "utf8")).toBe("replacement");
  expect(s.store.row("meet:page")).not.toBeNull();
  expect(removals.deletionProblems(s.callsDir)).toEqual([expect.stringContaining("Staged recording page changed")]);
});

test("a missing marker on a published group member defers the entire deletion", () => {
  const s = setup();
  s.published("page", "meet:page");
  const member = s.published("rejoin", "meet:rejoin");
  rmSync(join(member, "db.json"));
  expect(removeCall(s.deps, "page", undefined, ["page", "rejoin"])).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("ownership") });
  expect(readdirSync(s.callsDir).sort()).toEqual(["page", "rejoin"]);
  expect(s.db.query("SELECT id FROM calls ORDER BY id").all()).toEqual([{ id: "meet:page" }, { id: "meet:rejoin" }]);
});

test("a marker refused for an id collision cannot delete the other recording", () => {
  const s = setup();
  s.published("page", "meet:page");
  makeCall(s.callsDir, "rejoin", {
    "done.json": { status: "published" }, "transcript.json": transcript,
    "db.json": { id: "meet:page", error: "meet:page already belongs to page" },
  });
  expect(removeCall(s.deps, "rejoin")).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("ownership") });
  expect(readdirSync(s.callsDir).sort()).toEqual(["page", "rejoin"]);
  expect(s.db.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:page" }]);
});

test("a successful marker still needs to match the recording that owns its archive row", () => {
  const s = setup();
  s.published("page", "meet:page");
  const text = JSON.stringify({ ...transcript, meetingDate: new Date(NOW + 1000).toISOString() });
  const hash = createHash("sha256").update(text).digest("hex");
  makeCall(s.callsDir, "rejoin", { "done.json": { status: "published" }, "transcript.json": text, "db.json": { id: "meet:page", hash } });
  expect(removeCall(s.deps, "rejoin")).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("ownership") });
  expect(readdirSync(s.callsDir).sort()).toEqual(["page", "rejoin"]);
  expect(s.store.row("meet:page")).not.toBeNull();
});

test("an unresolved published duplicate defers deletion before any directory moves", () => {
  const s = setup();
  s.published("page", "meet:page");
  const copy = s.published("copy", "meet:copy");
  rmSync(join(copy, "db.json"));
  s.db.run("UPDATE calls SET hidden = 1, duplicate_of = 'meet:page' WHERE id = 'meet:copy'");
  expect(removeCall(s.deps, "page")).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("copy") });
  expect(readdirSync(s.callsDir).sort()).toEqual(["copy", "page"]);
  expect(s.db.query("SELECT id FROM calls").all()).toHaveLength(2);
});

test("an unfinished rollback reserves its original name until a live retry restores it", async () => {
  const s = setup();
  const stage = join(s.callsDir, ".deleting-abcd");
  mkdirSync(stage);
  writeFileSync(join(stage, "delete.json"), JSON.stringify({ names: ["page"], ids: [], at: NOW }));
  makeCall(stage, "page", { "done.json": { status: "empty" }, "kept": "original" });
  mkdirSync(join(s.callsDir, "page"));
  removals.recoverRemovals(s.callsDir, s.deps.log, s.ingest);
  rmSync(join(s.callsDir, "page"), { recursive: true });
  expect(s.ingest.handleEvent(event("call.joined", NOW + 1000)).status).toBe(503);
  expect(existsSync(join(s.callsDir, "page"))).toBe(false);
  removals.recoverRemovals(s.callsDir, s.deps.log, s.ingest);
  expect(readFileSync(join(s.callsDir, "page", "kept"), "utf8")).toBe("original");
  expect(s.ingest.handleEvent(event("call.joined", NOW + 1000)).status).toBe(200);
  await cleaned(s.callsDir);
});

test("a failed deletion rollback cannot be replayed as a committed archive deletion", () => {
  const s = setup();
  s.published("page", "meet:page");
  const page = join(s.callsDir, "page");
  s.store.deleteCalls = () => {
    const stage = readdirSync(s.callsDir).find((name) => name.startsWith(".delete-commit-"))!;
    const blocked = join(s.callsDir, stage.replace(".delete-commit-", ".deleting-"));
    mkdirSync(blocked);
    writeFileSync(join(blocked, ".obstacle"), "");
    mkdirSync(page);
    throw new Error("SQLITE_BUSY");
  };
  expect(removeCall(s.deps, "page")).toMatchObject({ ok: false, status: 503 });
  removals.finishPendingRemovals(s.callsDir, s.deps.log, deletionStore(s.db));
  expect(s.store.row("meet:page")).not.toBeNull();
  rmSync(page, { recursive: true });
  expect(s.ingest.handleEvent(event("call.joined", NOW + 1000)).status).toBe(503);
  removals.recoverRemovals(s.callsDir, s.deps.log, s.ingest, false);
  expect(existsSync(join(page, "transcript.json"))).toBe(true);
});

test("a malformed deletion stage does not block the archive or unrelated outbox work", async () => {
  const s = setup();
  const stage = join(s.callsDir, ".delete-commit-a-invalid");
  mkdirSync(stage);
  writeFileSync(join(stage, "delete.json"), "{");
  s.published("page", "meet:page");
  const valid = stageCommit(s, ["page"], "b-valid");
  makeCall(s.callsDir, "unrelated", { "done.json": { status: "published" }, "db.json": { pending: true }, "transcript.json": transcript });
  const store = new Store({ dbPath: ":memory:", callsDir: s.callsDir, open: () => s.db, log: s.deps.log });
  try {
    store.start();
    await store.outbox.idle();
    expect(store.status()).toMatchObject({ state: "ok", error: expect.stringContaining(".delete-commit-a-invalid") });
    expect(store.db()?.query("SELECT id FROM calls").all()).toEqual([{ id: "meet:unrelated" }]);
    expect(existsSync(stage)).toBe(true);
    expect(existsSync(valid)).toBe(false);
  } finally { await store.stop(); }
});

test("deletion recovery leaves symlinked operation directories and their targets untouched", () => {
  const s = setup();
  const outside = mkdtempSync(join(root, "outside-"));
  const stage = join(s.callsDir, ".deleting-linked");
  const target = makeCall(outside, "page", { "done.json": { status: "empty" } });
  writeFileSync(join(outside, "delete.json"), JSON.stringify({ names: ["page"], ids: [], at: NOW }));
  symlinkSync(outside, stage);
  removals.recoverRemovals(s.callsDir, s.deps.log, s.ingest);
  expect(existsSync(target)).toBe(true);
  expect(existsSync(stage)).toBe(true);
  expect(existsSync(join(s.callsDir, "page"))).toBe(false);
});

test.each([undefined, 2])("legacy committed journals retain staged recordings and report a problem (version %s)", (version) => {
  const s = setup();
  s.published("page", "meet:page");
  const stage = stageCommit(s, ["page"]);
  const data = version === undefined ? { names: ["page"], ids: ["meet:page"], at: NOW }
    : { version, members: [{ name: "page" }], at: NOW };
  writeFileSync(join(stage, "delete.json"), JSON.stringify(data));
  removals.recoverRemovals(s.callsDir, s.deps.log, s.ingest);
  removals.finishPendingRemovals(s.callsDir, s.deps.log, s.store);
  expect(existsSync(join(stage, "page", "transcript.json"))).toBe(true);
  expect(s.store.row("meet:page")).not.toBeNull();
  expect(removals.deletionProblems(s.callsDir)).toEqual([expect.stringContaining("Unbound legacy deletion journal")]);
});

test("row verification is atomic across all members and permits an already committed deletion", () => {
  const s = setup();
  for (const name of ["page", "rejoin"]) s.published(name, `meet:${name}`);
  const archive = s.store.archive();
  const rows = [s.store.row("meet:page")!, s.store.row("meet:rejoin")!];
  s.db.run("UPDATE calls SET transcript_hash = 'changed' WHERE id = 'meet:rejoin'");
  expect(() => s.store.deleteCalls(archive, rows)).toThrow("changed since deletion was staged");
  expect(s.store.row("meet:page")).toEqual(rows[0]);
  expect(s.store.row("meet:rejoin")).not.toBeNull();
  const current = [s.store.row("meet:page")!, s.store.row("meet:rejoin")!];
  expect(s.store.deleteCalls(archive, current).sort()).toEqual(["meet:page", "meet:rejoin"]);
  expect(s.store.deleteCalls(archive, current)).toEqual([]);
});

test("an outbox candidate whose marker is replaced while yielding is checked again before skipping unchanged bytes", async () => {
  const s = setup();
  for (const name of ["a-trigger", "page"]) s.published(name, `meet:${name}`);
  const [triggerName, replacedName] = readdirSync(s.callsDir) as [string, string];
  const trigger = join(s.callsDir, triggerName, "db.json");
  writeFileSync(trigger, JSON.stringify({ id: `meet:${triggerName}`, pending: true }));
  const ingested: string[] = [];
  const outbox = new Outbox({
    callsDir: s.callsDir, db: () => s.db, now: () => NOW, log: s.deps.log,
    onIngested: (id) => {
      ingested.push(id);
      if (id !== `meet:${triggerName}`) return;
      expect(removeCall(s.deps, replacedName)).toEqual({ ok: true, removed: [replacedName] });
      // A replacement can publish identical bytes. The old successful marker must not hide its new request.
      makeCall(s.callsDir, replacedName, { "done.json": { status: "published" }, "transcript.json": transcript,
        "db.json": { pending: true } });
    },
  });
  await outbox.run();
  expect(ingested).toEqual([`meet:${triggerName}`, `meet:${replacedName}`]);
  expect(s.store.row(`meet:${replacedName}`)).not.toBeNull();
  await cleaned(s.callsDir);
});
