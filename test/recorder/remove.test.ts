import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteCalls, duplicatesOf } from "../../src/core/queries";
import { migrate, openDb } from "../../src/db";
import { recorderActivity } from "../../src/install/idle";
import { audioWithoutTranscript } from "../../src/install/uninstall";
import { callSummary, listCalls, type Runtime } from "../../src/recorder/calls";
import { Ingest } from "../../src/recorder/ingest";
import type { Transcript } from "../../src/recorder/pipeline";
import { removeCall, removeLeftovers, type CallStore } from "../../src/recorder/remove";
import { IN_CALL_FRESH_MS } from "../../src/recorder/finish";
import { RECORDING_WINDOW_MS } from "../../src/recorder/service";
import { Outbox } from "../../src/store/outbox";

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
  const store: CallStore = { duplicatesOf: (id) => duplicatesOf(db, id), deleteCalls: (ids) => deleteCalls(db, ids) };
  const deps = { callsDir, runtime: () => runtime, recording: () => recording, ingest, store: (): CallStore | null => store, log: (line: string) => log.push(line), now: () => NOW };
  const published = (name: string, id: string) => {
    db.run("INSERT INTO calls (id, title) VALUES (?, 'Weekly sync')", [id]);
    db.run("INSERT INTO sentences (call_id, idx, text) VALUES (?, 0, 'A meeting')", [id]);
    return makeCall(callsDir, name, { "done.json": { status: "published" }, "db.json": { id }, "transcript.json": transcript });
  };
  return { callsDir, db, ingest, runtime, recording, store, deps, log, published };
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
      const dir = makeCall(s.callsDir, name, { "done.json": { status }, "events.jsonl": events, "late-events.jsonl": late });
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
    expect(readdirSync(s.callsDir).sort()).toEqual([`.deleted-copy-${NOW}`, `.deleted-page-${NOW}`]);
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

test("a failed second rename restores the first and never deletes database rows", () => {
  const s = setup();
  for (const name of ["page", "copy"]) s.published(name, `meet:${name}`);
  s.db.run("UPDATE calls SET hidden = 1, duplicate_of = 'meet:page' WHERE id = 'meet:copy'");
  writeFileSync(join(s.callsDir, `.deleted-copy-${NOW}`), "earlier deletion");
  expect(removeCall(s.deps, "page")).toMatchObject({ ok: false, status: 500 });
  expect(existsSync(join(s.callsDir, "page"))).toBe(true);
  expect(existsSync(join(s.callsDir, "copy"))).toBe(true);
  expect(s.db.query("SELECT id FROM calls").all()).toHaveLength(2);
  expect(readFileSync(join(s.callsDir, `.deleted-copy-${NOW}`), "utf8")).toBe("earlier deletion");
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
