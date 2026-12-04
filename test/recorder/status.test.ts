import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceStatus } from "../../extension/src/shared";
import { createApp, loopbackHost, type AppDeps, type RouteHandler } from "../../src/recorder/app";
import { createBuildAnswer } from "../../src/recorder/build-answer";
import { Disk } from "../../src/recorder/disk";
import { ExtensionTracker, FLUSH_EVERY_MS } from "../../src/recorder/extension-tracker";
import { Ingest } from "../../src/recorder/ingest";
import { deletionProblems, recoverRemovals } from "../../src/recorder/remove";
import { serviceProof } from "../../src/recorder/secret";
import { BUILD_HEADER } from "../../src/recorder/wire-contract";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-status-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PORT = 27555;
const BASE = `http://127.0.0.1:${PORT}`;

function app(over: Partial<AppDeps> = {}, free = 3e9) {
  const callsDir = join(root, "calls");
  const disk = new Disk({ path: callsDir, low: 5e9, critical: 1e9, log: () => {}, statfs: () => ({ bavail: free / 4096, bsize: 4096, blocks: 494e9 / 4096 }) });
  return createApp({
    secret: "s3cret", callsDir, port: () => PORT, build: null, config: () => ({ apiKey: "key", selfName: "Me" }), disk,
    ingest: new Ingest({ callsDir, disk, log: () => {} }), finishing: () => ({ current: "page-2", queued: ["page-3", "page-4"] }), log: () => {}, ...over,
  });
}
const get = (handler: ReturnType<typeof app>, path: string, bearer: string | null = "s3cret", headers: Record<string, string> = {}) =>
  handler(new Request(`${BASE}${path}`, { headers: { ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), ...headers } }));

test("DELETE /v2/calls/:id requires the bearer and maps the synchronous removal outcome", async () => {
  const ids: string[] = [];
  const handler = app({ remove: (id) => { ids.push(id); return { ok: true, removed: [id, "copy"] }; } });
  const request = (bearer = true, path = "/v2/calls/page%7E1") => new Request(`${BASE}${path}`, {
    method: "DELETE", headers: bearer ? { authorization: "Bearer s3cret" } : {},
  });
  expect((await handler(request(false))).status).toBe(401);
  expect(ids).toEqual([]);
  const success = await handler(request());
  expect(success.status).toBe(200);
  expect(await success.json()).toEqual({ removed: ["page~1", "copy"] });
  expect(ids).toEqual(["page~1"]);
  expect((await app()(request())).status).toBe(404);
  expect((await handler(request(true, "/v2/calls/page/title"))).status).toBe(404);
  expect((await handler(request(true, "/v2/calls/bad%2Fid"))).status).toBe(400);
  for (const status of [404, 409, 412, 500, 503] as const) {
    const response = await app({ remove: () => ({ ok: false, status, error: `failure ${status}` }) })(request());
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(`failure ${status}`);
  }
});

test("DELETE validates the optional startedAt before invoking removal and passes the listed start", async () => {
  const calls: [string, number | undefined][] = [];
  const handler = app({ remove: (id, startedAt) => { calls.push([id, startedAt]); return { ok: true, removed: [id] }; } });
  const request = (query: string) => new Request(`${BASE}/v2/calls/page${query}`, { method: "DELETE", headers: { authorization: "Bearer s3cret" } });
  for (const value of ["", " ", "bad", "NaN", "Infinity", "1.5", "1e999"]) {
    const reply = await handler(request(`?startedAt=${encodeURIComponent(value)}`));
    expect(reply.status).toBe(400);
    expect(await reply.text()).toBe("bad startedAt");
  }
  expect(calls).toEqual([]);
  expect((await handler(request("?startedAt=1790855990000"))).status).toBe(200);
  expect((await handler(request(""))).status).toBe(200);
  expect(calls).toEqual([["page", 1790855990000], ["page", undefined]]);
});

test("GET /v2/status: disk, whether a key is configured, and what is being finished", async () => {
  const r = await get(app(), "/v2/status");
  expect(r.status).toBe(200);
  const status = (await r.json()) as ServiceStatus;
  expect(status).toEqual({ meetingGuards: 1, mergeGapMinutes: 20, disk: { free: 3e9, total: 494e9, state: "low" }, apiKey: true, finishing: { current: "page-2", queued: 2 } });
});

test("GET /v2/status needs the bearer, like everything but /v2/hello", async () => {
  expect((await get(app(), "/v2/status", null)).status).toBe(401);
  expect((await get(app(), "/v2/status", "wrong")).status).toBe(401);
  const hello = await get(app(), "/v2/hello?nonce=0123456789abcdef", null);
  expect(await hello.json()).toEqual({ proof: serviceProof("s3cret", "0123456789abcdef") });
});

test("status exposes a failed deletion recovery and clears it after a successful retry", async () => {
  const callsDir = join(root, "deletion-status");
  const stage = join(callsDir, ".deleting-blocked");
  mkdirSync(stage, { recursive: true });
  const journal = join(stage, "delete.json");
  writeFileSync(journal, "{");
  const ingest = new Ingest({ callsDir, disk: { critical: () => false }, log: () => {} });
  const handler = app({ callsDir, ingest, statusExtras: () => ({ deletionProblems: deletionProblems(callsDir) }) });
  recoverRemovals(callsDir, () => {}, ingest);
  expect((await (await get(handler, "/v2/status")).json()).deletionProblems)
    .toEqual([expect.stringContaining("Invalid deletion journal")]);
  rmSync(journal);
  recoverRemovals(callsDir, () => {}, ingest, false);
  expect((await (await get(handler, "/v2/status")).json()).deletionProblems).toEqual([]);
});

test("every route, hello included, answers only a request that names the loopback origin with this port", async () => {
  const handler = app();
  for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `LOCALHOST:${PORT}`]) {
    expect([host, (await get(handler, "/v2/status", "s3cret", { host })).status]).toEqual([host, 200]);
  }
  for (const host of ["evil.example:27555", `127.0.0.1:${PORT + 1}`, "127.0.0.1", `[::1]:${PORT}`, `meet.google.com:${PORT}`]) {
    const r = await get(handler, "/v2/status", "s3cret", { host });
    expect([host, r.status, await r.text()]).toEqual([host, 403, "bad host"]);
    expect([host, (await get(handler, "/v2/hello?nonce=0123456789abcdef", null, { host })).status]).toEqual([host, 403]);
  }
  // Without a Host header (a Request built in process) the URL's host is what counts; an unbound server refuses all.
  expect(loopbackHost(new Request(`${BASE}/v2/status`), new URL(`${BASE}/v2/status`), PORT)).toBe(true);
  expect(loopbackHost(new Request(`${BASE}/v2/status`), new URL(`${BASE}/v2/status`), null)).toBe(false);
  expect((await get(app({ port: () => null }), "/v2/status")).status).toBe(403);
});

test("no key, nothing being finished, a volume that cannot be measured", async () => {
  const callsDir = join(root, "calls");
  const disk = new Disk({ path: callsDir, low: 5e9, critical: 1e9, log: () => {}, statfs: () => { throw new Error("EIO"); } });
  const r = await get(app({ config: () => ({ apiKey: null, selfName: "" }), disk, finishing: () => ({ current: null, queued: [] }) }), "/v2/status");
  expect(await r.json()).toEqual({ meetingGuards: 1, mergeGapMinutes: 20, disk: null, apiKey: false, finishing: { current: null, queued: 0 } });
  const blank = await get(app({ config: () => ({ apiKey: "", selfName: "" }) }), "/v2/status");
  expect(((await blank.json()) as ServiceStatus).apiKey).toBe(false);
});

test("the optional status parts come from statusExtras, read on every request, and never replace the base fields", async () => {
  let language = "ru";
  const handler = app({
    statusExtras: () => ({
      version: "0.9.0", language, stt: { provider: "deepinfra", key: "ok" as const },
      store: { state: "starting" as const }, disk: "must not win" as never,
    }),
  });
  const first = (await (await get(handler, "/v2/status")).json()) as ServiceStatus;
  expect(first).toMatchObject({ version: "0.9.0", language: "ru", stt: { provider: "deepinfra", key: "ok" }, store: { state: "starting" }, apiKey: true });
  expect(first.disk).toEqual({ free: 3e9, total: 494e9, state: "low" });
  language = "en";
  expect(((await (await get(handler, "/v2/status")).json()) as ServiceStatus).language).toBe("en");
});

test("the daemon's parts: status parts merged in order (later wins, a failing one skipped), extra routes behind the bearer", async () => {
  const logs: string[] = [];
  const routes = new Map<string, RouteHandler>([
    ["POST /v2/ai/resume", async (req, url) => Response.json({ resumed: true, method: req.method, path: url.pathname })],
    ["GET /v2/status", () => new Response("must not win")],
  ]);
  const statusParts = [
    () => ({ store: { state: "ok" as const }, ai: { provider: "claude", state: "ok" as const } }),
    () => { throw new Error("broken part"); },
    () => ({ ai: { provider: "codex", state: "paused" as const }, apiKey: "must not win" as never }),
  ];
  const handler = app({ extensions: { routes, statusParts }, statusExtras: () => ({ version: "0.9.0", store: { state: "starting" as const } }), log: (l) => logs.push(l) });
  const status = (await (await get(handler, "/v2/status")).json()) as ServiceStatus;
  expect(status).toMatchObject({ version: "0.9.0", store: { state: "ok" }, ai: { provider: "codex", state: "paused" }, apiKey: true, finishing: { current: "page-2", queued: 2 } });
  await get(handler, "/v2/status");
  expect(logs.filter((l) => l.includes("broken part"))).toHaveLength(1); // logged once, not on every request

  const post = (path: string, bearer: string | null) => handler(new Request(`${BASE}${path}`, { method: "POST", headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` } }));
  expect(await (await post("/v2/ai/resume", "s3cret")).json()).toEqual({ resumed: true, method: "POST", path: "/v2/ai/resume" });
  expect((await post("/v2/ai/resume", null)).status).toBe(401);
  expect((await get(handler, "/v2/ai/resume")).status).toBe(404); // registered for POST only
  expect((await post("/v2/update/check", "s3cret")).status).toBe(404);
});

test("without a secret the service proves nothing and takes no bearer", async () => {
  const handler = app({ secret: null });
  expect((await get(handler, "/v2/hello?nonce=0123456789abcdef", null)).status).toBe(503);
  expect((await get(handler, "/v2/status", "")).status).toBe(401);
  expect((await get(handler, "/v2/status", "null")).status).toBe(401);
});

test("the meetings routes answer as before; /v2/build is what the daemon was started with", async () => {
  const handler = app();
  expect(await (await get(handler, "/v2/calls")).json()).toEqual({ calls: [] });
  expect((await get(handler, "/v2/calls/Bad-Id")).status).toBe(400);
  expect((await get(handler, "/v2/calls/missing")).status).toBe(404);
  expect(await (await get(handler, "/v2/build")).json()).toEqual({});
  expect(await (await get(app({ build: "0.9.0-abcd1234" }), "/v2/build")).json()).toEqual({ build: "0.9.0-abcd1234" });
  expect((await get(handler, "/v2/nothing")).status).toBe(404);
});

test("the extension tracker: build and origin from authorized requests, flushed at most once a minute, a second origin warned about", async () => {
  let now = 1_000_000;
  const file = join(root, "state", "extension.json");
  const tracker = new ExtensionTracker({ file, build: "b-2", log: () => {}, now: () => now });
  const handler = app({ tracker });
  const worker = (origin: string, build: string) => ({ origin: `chrome-extension://${origin}`, [BUILD_HEADER]: build });
  const pcm = (headers: Record<string, string>) => handler(new Request(`${BASE}/v2/pcm`, { method: "POST", headers: { authorization: "Bearer s3cret", ...headers, "x-gmc-meta": "{}" }, body: new Uint8Array(0) }));

  expect(tracker.status()).toBeUndefined();
  await get(handler, "/v2/status", "wrong", worker("aaa", "b-1")); // unauthorized: not counted
  await get(handler, "/v2/status"); // no worker headers (the CLI): not counted
  expect(tracker.status()).toBeUndefined();
  expect(existsSync(file)).toBe(false);

  await pcm(worker("aaa", "b-1"));
  expect(tracker.status()).toEqual({ build: "b-1", current: false, lastSeen: now, origin: "chrome-extension://aaa", origins: 1 });
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ build: "b-1", origin: "chrome-extension://aaa", lastSeen: now, current: false });

  now += 1000;
  await pcm(worker("aaa", "b-2")); // the worker reloaded into the daemon's build: written at once (the CLI waits for it)
  expect(tracker.status()).toMatchObject({ build: "b-2", current: true, lastSeen: now });
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ build: "b-2", current: true, lastSeen: now });
  const written = now;
  now += 1000;
  await pcm(worker("aaa", "b-2")); // nothing new but the time: not written again within the minute
  expect(JSON.parse(readFileSync(file, "utf8")).lastSeen).toBe(written);
  now += FLUSH_EVERY_MS;
  tracker.flush(false); // the recorder's sweep
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ build: "b-2", current: true, lastSeen: written + 1000 });

  await pcm(worker("bbb", "b-2"));
  expect(tracker.status()).toMatchObject({ origins: 2, warning: expect.stringContaining("2 extensions sent audio") });
  now += 11 * 60_000; // the first origin fell silent
  await pcm(worker("bbb", "b-2"));
  expect(tracker.status()).toMatchObject({ origins: 1 });
  expect(tracker.status()!.warning).toBeUndefined();
  // A request never fails because of tracking: an unwritable state file is only logged.
  const logs: string[] = [];
  const broken = new ExtensionTracker({ file: join(root, "state", "extension.json", "cannot-be-here.json"), build: null, log: (l) => logs.push(l) });
  const r = await app({ tracker: broken })(new Request(`${BASE}/v2/status`, { headers: { authorization: "Bearer s3cret", ...worker("ccc", "b-3") } }));
  expect(r.status).toBe(200);
  expect(logs).toHaveLength(1);
});

test("the extension tracker: a hello never writes extension.json by itself; the first bearer request writes the verified state at once", async () => {
  // Found in the migration rehearsal 2026-09-26: the first write came from the worker's hello, {build: null, current:
  // false, unverified}, and the minute's throttle then held the verified state back for 60-90 s; later hellos wrote
  // current:true next to a stale "unverified" of the very same build.
  let now = 3_000_000;
  const file = join(root, "state-order", "extension.json");
  const tracker = new ExtensionTracker({ file, build: "0.9.0-c0993560", log: () => {}, now: () => now });
  const handler = app({ tracker });
  const worker = { origin: "chrome-extension://aaa", [BUILD_HEADER]: "0.9.0-c0993560" };
  for (let i = 0; i < 3; i++) await get(handler, "/v2/hello?nonce=0123456789abcdef", null, worker);
  expect(existsSync(file)).toBe(false);
  now += 5;
  await get(handler, "/v2/calls", "s3cret", worker);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ build: "0.9.0-c0993560", origin: "chrome-extension://aaa", lastSeen: now, current: true, origins: [] });
  // The worker's hellos from then on change nothing in the file either, however often it is written.
  now += 30_000;
  await get(handler, "/v2/hello?nonce=0123456789abcdef", null, worker);
  now += FLUSH_EVERY_MS;
  tracker.flush(false);
  const later = JSON.parse(readFileSync(file, "utf8"));
  expect(later).toMatchObject({ build: "0.9.0-c0993560", current: true });
  expect(later.unverified).toBeUndefined();
  // An extension that only ever knocks (another secret) is written by the sweep, as before.
  const lone = new ExtensionTracker({ file: join(root, "state-lone", "extension.json"), build: "b-own", log: () => {}, now: () => now });
  await get(app({ tracker: lone }), "/v2/hello?nonce=0123456789abcdef", null, { origin: "chrome-extension://zzz", [BUILD_HEADER]: "b-other" });
  lone.flush(false);
  expect(JSON.parse(readFileSync(join(root, "state-lone", "extension.json"), "utf8"))).toMatchObject({ build: null, current: false, unverified: { build: "b-other" } });
});

test("/v2/build: the directory's build until it holds the daemon's own; a legacy worker is never told a build its files are not", async () => {
  // Found in the migration rehearsal 2026-09-26: with old Meet Catcher files in extension_dir while the new daemon ran,
  // the old worker (no x-ma-build, no reload guard) reloaded into those files 34 times in 1.7 s and Chrome terminated
  // the extension; and the recorder answered the new build 15-50 ms before reconcile had written it.
  const dir = join(root, "build-answer");
  mkdirSync(dir, { recursive: true });
  const holds = (build: string | null) => writeFileSync(join(dir, "build.json"), JSON.stringify(build === null ? {} : { build }));
  const logs: string[] = [];
  const buildAnswer = createBuildAnswer({ pinned: "0.9.0-new", extensionDir: dir, log: (l) => logs.push(l) });
  const handler = app({ build: "0.9.0-new", buildAnswer });
  const ask = async (headers: Record<string, string>) => (await (await get(handler, "/v2/build", "s3cret", headers)).json()) as { build?: string };
  const newWorker = { origin: "chrome-extension://aaa", [BUILD_HEADER]: "0.8.0-old" };
  const legacy = { origin: "chrome-extension://aaa" };

  // Before reconcile filled the directory: what it holds, so nothing reloads into the old files.
  holds("0.8.0-old");
  expect(await ask(newWorker)).toEqual({ build: "0.8.0-old" });
  expect(await ask(legacy)).toEqual({ build: "0.8.0-old" });
  expect(buildAnswer.confirmed()).toBe(false);
  // Filled: the pinned build, for good, to every worker (the old one reloads into the new files once).
  holds("0.9.0-new");
  expect(await ask(newWorker)).toEqual({ build: "0.9.0-new" });
  expect(await ask(legacy)).toEqual({ build: "0.9.0-new" });
  expect(buildAnswer.confirmed()).toBe(true);
  // A newer build written into the directory while this daemon runs is the next daemon's: a new worker is not told it.
  holds("0.9.1-next");
  expect(await ask({ ...newWorker, [BUILD_HEADER]: "0.9.0-new" })).toEqual({ build: "0.9.0-new" });
  // Old Meet Catcher files restored while it runs: the legacy worker is told the build its files are, and stays.
  holds("gmc-2026");
  expect(await ask(legacy)).toEqual({ build: "gmc-2026" });
  expect(await ask(legacy)).toEqual({ build: "gmc-2026" });
  expect(await ask({ ...newWorker, [BUILD_HEADER]: "0.9.0-new" })).toEqual({ build: "0.9.0-new" });
  expect(logs.filter((l) => l.includes("without x-ma-build") && l.includes("gmc-2026"))).toHaveLength(1); // logged once
  holds(null);
  expect(await ask(legacy)).toEqual({}); // no build to name: nothing a worker reloads on
  // No secret, or no directory: as before.
  expect(createBuildAnswer({ pinned: null, extensionDir: dir, log: () => {} }).answer(true)).toBeNull();
  expect(createBuildAnswer({ pinned: "x", extensionDir: null, log: () => {} }).answer(true)).toBe("x");
});

test("the extension tracker: a build heard only on the unauthenticated hello is seen, unverified, never current", async () => {
  let now = 2_000_000;
  const file = join(root, "state-hello", "extension.json");
  const tracker = new ExtensionTracker({ file, build: "b-own", log: () => {}, now: () => now });
  const handler = app({ tracker });
  const worker = (build: string) => ({ origin: "chrome-extension://aaa", [BUILD_HEADER]: build });
  const hello = (headers: Record<string, string>) => get(handler, "/v2/hello?nonce=0123456789abcdef", null, headers);

  await hello({}); // the CLI's own hello: nothing to note
  expect(tracker.status()).toBeUndefined();
  // Any local process can send any header here: even the daemon's own build is not "connected" or "current".
  await hello(worker("b-own"));
  expect(tracker.status()).toEqual({ unverified: { build: "b-own", origin: "chrome-extension://aaa", lastSeen: now } });
  expect(tracker.seen()).toBeNull();
  tracker.flush(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ build: null, current: false, unverified: { build: "b-own" } });

  // The worker proves the service and sends the bearer: connected, current, and the hello is no longer news.
  now += 10;
  await get(handler, "/v2/build", "s3cret", worker("b-own"));
  expect(tracker.status()).toEqual({ build: "b-own", current: true, lastSeen: now, origin: "chrome-extension://aaa" });
  // Its next hellos (every half minute) are the verified build's own: never reported as unverified again.
  now += 10;
  await hello(worker("b-own"));
  expect(tracker.status()!.unverified).toBeUndefined();

  // Later an extension built for another secret knocks and never gets further: the verified one stays as it was.
  now += 10;
  await hello(worker("b-stale"));
  expect(tracker.status()).toMatchObject({ build: "b-own", current: true, unverified: { build: "b-stale", lastSeen: now } });
  now += 10;
  await get(handler, "/v2/status", "s3cret", worker("b-own"));
  expect(tracker.status()!.unverified).toBeUndefined();
});
