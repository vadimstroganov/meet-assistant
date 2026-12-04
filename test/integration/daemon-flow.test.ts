// One call end to end through an in-process daemon (docs/design-v2.md §10): the extension's handshake and bearer, a
// join, synthetic PCM batches over HTTP, the leave; the finisher runs the real pipeline in its child process against a
// fake OpenAI-compatible STT server; transcript.json and done.json, then the store's outbox writes the calls row and
// db.json. A restart ingests nothing again, a database that is locked while the call is renamed catches up once it is
// free, and a rejoin in the same tab becomes part 2 (`<page>` again, the first part kept as `<page>~1` with its row).
// Everything lives in a tmp root; nothing leaves 127.0.0.1.
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeTranscribe, speechLike } from "../../bench/synthetic";
import type { CallDetail, ServiceStatus } from "../../extension/src/shared";
import { buildTools } from "../../src/mcp";
import { startDaemon, type Daemon } from "../../src/daemon/main";
import { serviceProof } from "../../src/recorder/secret";
import { BUILD_HEADER, META_HEADER } from "../../src/recorder/wire-contract";
import { REPO_ROOT } from "../helpers";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-flow-"));
const SR = 16_000;
const SECRET = "flow-secret-0123456789";
const PAGE = "flow-page-1";
const CODE = "abc-defg-hij";
const NONCE = "0123456789abcdef0123";

// The fake provider: WAV in (the child is told MEET_ASSISTANT_STT_FORMAT=wav), verbose_json with segments and words out.
const requests: { model: string; auth: string | null; language: string; seconds: number }[] = [];
const transcribe = fakeTranscribe();
const stt = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/v1/audio/transcriptions") return new Response("not found", { status: 404 });
    const form = await request.formData();
    const wav = new Uint8Array(await (form.get("file") as Blob).arrayBuffer());
    const pcm = new Int16Array(wav.buffer.slice(44));
    requests.push({ model: String(form.get("model")), auth: request.headers.get("authorization"), language: String(form.get("language")), seconds: pcm.length / SR });
    const { requestId: _id, ...body } = await transcribe(pcm);
    return Response.json({ ...body, task: "transcribe", duration: pcm.length / SR });
  },
});

afterAll(async () => {
  await stt.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const env = {
  PATH: process.env.PATH ?? "",
  HOME: join(root, "home"),
  MEET_ASSISTANT_HOME: join(root, "data"),
  MEET_ASSISTANT_CONFIG_DIR: join(root, "config"),
  MEET_ASSISTANT_EXTENSION_DIR: join(root, "extension"),
  MEET_ASSISTANT_STT_FORMAT: "wav",
  // Nothing may reach a real provider: only the fake server on 127.0.0.1 is reachable.
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};
mkdirSync(env.MEET_ASSISTANT_CONFIG_DIR, { recursive: true });
writeFileSync(join(env.MEET_ASSISTANT_CONFIG_DIR, "secret"), `${SECRET}\n`);
writeFileSync(join(env.MEET_ASSISTANT_CONFIG_DIR, "config.json"), JSON.stringify({
  stt_provider: "openai", stt_base_url: `http://127.0.0.1:${stt.port}/v1`, stt_model: "whisper-test", stt_api_key: "fake-stt-key",
  deepinfra_api_key: "must-not-be-sent", llm_provider: "none", embed_provider: "none", auto_update: false, self_name: "Probe Self", language: "ru",
}));
mkdirSync(env.MEET_ASSISTANT_EXTENSION_DIR, { recursive: true });
writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: "flow-build" }));

const callsDir = join(env.MEET_ASSISTANT_HOME, "recordings");
const dir = join(callsDir, PAGE);
const logs: string[] = [];

function start(): Promise<Daemon> {
  return startDaemon({
    env, home: env.HOME, port: 0, log: (l) => logs.push(l), childEntry: join(REPO_ROOT, "src", "cli", "main.ts"),
    timing: { sweepMs: 100, endedGraceMs: 300, backlogQuietMs: 300 },
    store: { outboxEveryMs: 150, openRetryMs: [50], outboxBackoffMs: [100], busyTimeoutMs: 50 },
  });
}

async function until<T>(what: string, check: () => T | null | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const readJson = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

function rms(part: Int16Array): number[] {
  const out: number[] = [];
  for (let w = 0; w < part.length; w += 1600) {
    let s = 0;
    const end = Math.min(part.length, w + 1600);
    for (let j = w; j < end; j++) s += (part[j]! / 32768) ** 2;
    out.push(Math.round(Math.sqrt(s / (end - w)) * 1e5) / 1e5);
  }
  return out;
}

test("a call from the extension to the calls row, idempotent across a restart, and caught up after a locked database", async () => {
  let daemon = await start();
  const base = `http://127.0.0.1:${daemon.ctx.recorder.port()}`;
  const worker = { authorization: `Bearer ${SECRET}`, origin: "chrome-extension://flowextensionid", [BUILD_HEADER]: "flow-build" };

  // The handshake: the daemon proves the secret before the worker sends it.
  expect(await (await fetch(`${base}/v2/hello?nonce=${NONCE}`)).json()).toEqual({ proof: serviceProof(SECRET, NONCE) });
  expect(await (await fetch(`${base}/v2/build`, { headers: worker })).json()).toEqual({ build: "flow-build" });

  // The call: a join, the roster, 30 s of audio from the user and one remote participant, the leave.
  const T = Date.now() - 45_000;
  const seconds = 30;
  const event = async (url: string, t: number, name: string, data: Record<string, unknown>) => {
    const r = await fetch(`${url}/v2/event`, { method: "POST", headers: { ...worker, "content-type": "application/json" }, body: JSON.stringify({ type: "event", page: PAGE, t, name, data }) });
    expect([name, r.status]).toEqual([name, 200]);
  };
  // `seq0`: a rejoin in the same tab keeps counting its streams' batches.
  const call = async (url: string, start: number, seq0: number) => {
    await event(url, start - 200, "call.joined", { code: CODE, title: "Meet – Flow sync", selfName: "Probe Self" });
    await event(url, start - 100, "roster", { names: ["Probe Self", "Anna Test"] });
    await event(url, start - 100, "meet.device", { d: "spaces/s/devices/2", name: "Anna Test", state: 1 });
    const remote = new Int16Array(seconds * SR);
    remote.set(speechLike(6), 3 * SR);
    remote.set(speechLike(5, 170), 18 * SR);
    const self = new Int16Array(seconds * SR);
    self.set(speechLike(3, 110, 9000), 11 * SR);
    for (const [key, kind, pcm] of [["self-1", "self", self], ["source-2", "source", remote]] as const) {
      for (let i = 0, seq = seq0; i < pcm.length; i += 2 * SR, seq++) {
        const part = pcm.slice(i, i + 2 * SR);
        const meta = { type: "pcm", page: PAGE, key, kind, seq, sampleRate: SR, t0: start + (i / SR) * 1000, samples: part.length, rms: rms(part) };
        const r = await fetch(`${url}/v2/pcm`, { method: "POST", headers: { ...worker, "content-type": "application/octet-stream", [META_HEADER]: JSON.stringify(meta) }, body: new Uint8Array(part.buffer) });
        expect(await r.text()).toBe("ok");
      }
    }
    await event(url, start + 12_000, "meet.chat", { items: [{ i: `m-${seq0}`, d: "spaces/s/devices/2", x: "https://example.com/plan", t: null }] });
    await event(url, start + seconds * 1000 + 200, "call.ended", {});
  };
  await event(base, T - 500, "page.loaded", { url: `/${CODE}`, top: true });
  await call(base, T, 0);

  // Finished by the child (the fake STT, only the openai key), then ingested by the store's outbox.
  const done = await until("done.json", () => readJson(join(dir, "done.json")));
  expect(done).toMatchObject({ status: "published", part: 1, sttGaps: 0, published: null });
  const dbFile = await until("db.json with an id", () => readJson(join(dir, "db.json"))?.id !== undefined && readJson(join(dir, "db.json")));
  const hash = createHash("sha256").update(readFileSync(join(dir, "transcript.json"))).digest("hex");
  expect(dbFile).toEqual({ id: `meet:${PAGE}`, hash, at: expect.any(String) });
  expect(requests.length).toBeGreaterThan(0);
  expect(new Set(requests.map((r) => `${r.model} ${r.auth} ${r.language}`))).toEqual(new Set(["whisper-test Bearer fake-stt-key ru"]));

  const db = daemon.ctx.store.db()!;
  const debug = readJson(join(dir, "debug.json"));
  const row = db.query("SELECT id, title, source, duration, meeting_code, meeting_link, language, hidden, transcript_hash FROM calls").all() as Record<string, unknown>[];
  expect(row).toEqual([{
    id: `meet:${PAGE}`, title: "Flow sync", source: "recorder", duration: Math.round(((debug.callEndMs - debug.callStartMs) / 60_000) * 100) / 100,
    meeting_code: CODE, meeting_link: `https://meet.google.com/${CODE}`, language: "ru", hidden: 0, transcript_hash: expect.any(String),
  }]);
  expect(row[0]!.duration as number).toBeGreaterThan(0.4);
  expect(row[0]!.duration as number).toBeLessThan(1);
  const turns = readJson(join(dir, "transcript.json")).turns.length;
  expect(turns).toBeGreaterThan(0);
  expect((db.query("SELECT count(*) AS n FROM sentences WHERE call_id = ?").get(`meet:${PAGE}`) as { n: number }).n).toBe(turns);
  const chatRows = db.query("SELECT speaker_name, text, kind FROM sentences WHERE call_id = ? AND kind IS NOT NULL").all(`meet:${PAGE}`);
  expect(chatRows).toEqual([{ speaker_name: "Anna Test", text: "https://example.com/plan", kind: "chat" }]);
  expect(readFileSync(join(dir, "transcript.md"), "utf8")).toContain("] Anna Test (chat): https://example.com/plan");
  expect((await buildTools(db).get_transcript({ call_id: `meet:${PAGE}` })).content[0].text).toContain("Anna Test (chat): https://example.com/plan");

  // What the meetings page reads: the directory id, the database id, and no notes (llm_provider none).
  const detail = (await (await fetch(`${base}/v2/calls/${PAGE}`, { headers: worker })).json()) as CallDetail;
  expect(detail).toMatchObject({ summary: { id: PAGE, status: "ready", code: CODE }, dbId: `meet:${PAGE}`, notesState: "off", notes: null });
  const status = (await (await fetch(`${base}/v2/status`, { headers: worker })).json()) as ServiceStatus;
  expect(status).toMatchObject({ store: { state: "ok" }, stt: { provider: "openai", key: "ok" }, extension: { build: "flow-build", current: true } });

  // A restart: nothing is finished or ingested again.
  await daemon.stop();
  const requestsBefore = requests.length;
  daemon = await start();
  const again: string[] = [];
  daemon.ctx.store.onIngested((id) => again.push(id));
  await until("the store", () => daemon.ctx.store.state().state === "ok");
  await Bun.sleep(500); // a few sweeps and outbox passes
  expect(again).toEqual([]);
  expect(readJson(join(dir, "db.json"))).toEqual(dbFile);
  expect(requests.length).toBe(requestsBefore);
  expect((daemon.ctx.store.db()!.query("SELECT count(*) AS n FROM calls").get() as { n: number }).n).toBe(1);

  // The database is locked by another process while the call is renamed: the rename lands in transcript.json at once,
  // the database fails (transiently), and the outbox catches up once the lock is gone.
  const base2 = `http://127.0.0.1:${daemon.ctx.recorder.port()}`;
  const locker = new Database(join(env.MEET_ASSISTANT_HOME, "calls.db"));
  locker.exec("BEGIN EXCLUSIVE");
  const renamed = await fetch(`${base2}/v2/calls/${PAGE}/title`, { method: "POST", headers: { ...worker, "content-type": "application/json" }, body: JSON.stringify({ title: "Renamed while locked" }) });
  expect(renamed.status).toBe(200);
  expect(readJson(join(dir, "transcript.json")).title).toBe("Renamed while locked");
  await until("a failed ingest", () => logs.some((l) => l.startsWith(`ingest of ${PAGE} failed (attempt 1)`)));
  expect(readJson(join(dir, "db.json"))).toEqual(dbFile); // not ingested yet
  locker.exec("COMMIT");
  locker.close();
  await until("the re-ingest", () => again.length > 0);
  expect(again).toEqual([`meet:${PAGE}`]);
  expect(daemon.ctx.store.db()!.query("SELECT title FROM calls WHERE id = ?").get(`meet:${PAGE}`)).toEqual({ title: "Renamed while locked" });
  const after = readJson(join(dir, "db.json"));
  expect(after.id).toBe(`meet:${PAGE}`);
  expect(after.hash).toBe(createHash("sha256").update(readFileSync(join(dir, "transcript.json"))).digest("hex"));
  expect(after.hash).not.toBe(dbFile.hash);

  // A rejoin in the same tab: the first part moves to `<page>~1` with its db.json (its row stays meet:<page>), and the
  // second is finished and ingested as meet:<page>-part2.
  const T2 = Date.now() - 35_000;
  await call(base2, T2, 100);
  const part2 = await until("part 2's db.json", () => readJson(join(dir, "db.json"))?.id !== undefined && readJson(join(dir, "db.json")));
  expect(part2).toEqual({ id: `meet:${PAGE}-part2`, hash: createHash("sha256").update(readFileSync(join(dir, "transcript.json"))).digest("hex"), at: expect.any(String) });
  expect(readJson(join(dir, "part.json"))).toEqual({ part: 2, previous: `${PAGE}~1` });
  expect(readJson(join(dir, "done.json"))).toMatchObject({ status: "published", part: 2 });
  expect(readJson(join(`${dir}~1`, "db.json"))).toEqual(after); // not ingested again
  const rows = daemon.ctx.store.db()!.query("SELECT id, title, meeting_code, hidden FROM calls ORDER BY id").all();
  expect(rows).toEqual([
    { id: `meet:${PAGE}`, title: "Renamed while locked", meeting_code: CODE, hidden: 0 },
    // The user's rename carries over to the part that continues the page; one after the other: not a duplicate.
    { id: `meet:${PAGE}-part2`, title: "Renamed while locked", meeting_code: CODE, hidden: 0 },
  ]);
  expect(again).toEqual([`meet:${PAGE}`, `meet:${PAGE}-part2`]);
  // The meetings page keeps directory ids: the first part is `<page>~1` now, each with its own database id.
  const first = (await (await fetch(`${base2}/v2/calls/${encodeURIComponent(`${PAGE}~1`)}`, { headers: worker })).json()) as CallDetail;
  expect(first).toMatchObject({ summary: { id: `${PAGE}~1` }, dbId: `meet:${PAGE}` });
  expect(await (await fetch(`${base2}/v2/calls/${PAGE}`, { headers: worker })).json()).toMatchObject({ summary: { id: PAGE }, dbId: `meet:${PAGE}-part2` });
  // Deleting the earlier part uses its marker id, leaves part 2 intact, and never feeds it back into the outbox.
  const deleted = await fetch(`${base2}/v2/calls/${encodeURIComponent(`${PAGE}~1`)}`, { method: "DELETE", headers: worker });
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ removed: [`${PAGE}~1`] });
  expect(existsSync(`${dir}~1`)).toBe(false);
  expect(daemon.ctx.store.db()!.query("SELECT id FROM calls ORDER BY id").all()).toEqual([{ id: `meet:${PAGE}-part2` }]);
  const listed = await (await fetch(`${base2}/v2/calls`, { headers: worker })).json() as { calls: { id: string }[] };
  expect(listed.calls.map((call) => call.id)).toEqual([PAGE]);
  await Bun.sleep(500);
  expect(daemon.ctx.store.db()!.query("SELECT id FROM calls ORDER BY id").all()).toEqual([{ id: `meet:${PAGE}-part2` }]);
  await daemon.stop();
  expect(existsSync(join(env.MEET_ASSISTANT_HOME, "state", "daemon.json"))).toBe(true);
}, 30_000);
