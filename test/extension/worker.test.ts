// The service worker (extension/src/worker.ts) on a recording chrome stub and a fake service behind fetch: the toolbar
// badge, the relay it injects into open Meet tabs after an update, the build id on every request, the default call
// language it keeps for the relays, the first notification poll, and the reload guard (its spacing on a clock the test
// moves forward: `skew`).
import { afterAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { BUILD_HEADER } from "../../src/recorder/wire-contract";

type Listener = (...args: any[]) => unknown;
const on: Record<"message" | "installed" | "removed" | "alarm" | "clicked", Listener | null> = { message: null, installed: null, removed: null, alarm: null, clicked: null };
const drawn: { tabId: number; text: string }[] = [];
const titled: { tabId: number; title: string }[] = [];
const injected: number[] = [];
const local: Record<string, unknown> = {};
const session: Record<string, unknown> = {};
const notices: { id: string; title: string; message: string }[] = [];
const opened: string[] = [];
let queried = 0;
let reloads = 0;
// What chrome.runtime.getManifest() answers: the manifest Chrome runs the extension under.
let manifest: { name: string; version: string } = { name: "Meet Assistant", version: "0.9.0" };
// The worker's clock runs `skew` ms ahead of the real one; the helpers below keep time on performance.now().
let skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;

// The service: down until a test starts it; proves the secret "t" like the real one; a bearer for everything else.
const service = { up: false, build: "b", language: "ru" as string | undefined, calls: [] as unknown[], deleteStatus: 200, guarded: true, writeStatus: 200, writeError: "" };
const deleted: string[] = []; // the calls the worker asked the service to delete
const starts: (string | null)[] = []; // the start each delete named
const deleteQueries: URLSearchParams[] = [];
const meetingWrites: { route: string; body: unknown }[] = [];
const requests: { path: string; search: string; headers: Record<string, string> }[] = [];
// What the worker has asked of the stub and not had answered yet (fetch, storage), and when it last asked.
let busy = 0;
let lastCall = 0;
function tracked<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    busy++;
    lastCall = performance.now();
    try {
      return await fn(...args);
    } finally {
      busy--;
      lastCall = performance.now();
    }
  };
}
async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  requests.push({ path: url.pathname, search: url.search, headers });
  if (!service.up) throw new TypeError("connection refused");
  if (url.pathname === "/v2/hello") {
    return Response.json({ proof: createHmac("sha256", "t").update(`gmc2:${url.searchParams.get("nonce")}`).digest("hex") });
  }
  if (headers.authorization !== "Bearer t") return new Response("unauthorized", { status: 401 });
  if (url.pathname === "/v2/build") return Response.json({ build: service.build });
  if (url.pathname === "/v2/status") return Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, language: service.language, ...(service.guarded && { meetingGuards: 1 }) });
  if (url.pathname === "/v2/calls") return Response.json({ calls: service.calls });
  if (!service.guarded && url.pathname.startsWith("/v2/guarded/")) return new Response("not found", { status: 404 });
  const path = url.pathname.replace("/v2/guarded/", "/v2/");
  if (init.method === "POST" && (path === "/v2/group" || path === "/v2/notes" || path.endsWith("/title"))) {
    meetingWrites.push({ route: url.pathname, body: JSON.parse(String(init.body)) });
    if (service.writeStatus !== 200) return Response.json({ error: service.writeError }, { status: service.writeStatus });
    return Response.json({ id: "page~1" });
  }
  if (init.method === "POST" && url.pathname === "/v2/ai/resume") return Response.json({ ok: true, ai: { provider: "claude", state: "paused", message: "Claude is not logged in" } });
  if (init.method === "DELETE" && path.startsWith("/v2/calls/")) {
    const id = decodeURIComponent(path.slice("/v2/calls/".length));
    starts.push(url.searchParams.get("startedAt"));
    deleteQueries.push(url.searchParams);
    if (service.deleteStatus !== 200) return new Response("refused", { status: service.deleteStatus });
    deleted.push(id);
    return Response.json({ removed: [id] });
  }
  if (path === "/v2/calls/page/markdown") return new Response("# Design review\n");
  if (path === "/v2/calls/page") return Response.json({ summary: { id: "page" }, transcript: null });
  return new Response("not found", { status: 404 });
}

const previous = { chrome: (globalThis as any).chrome, fetch: globalThis.fetch };
Object.assign(globalThis, { __GMC_TOKEN__: "t", __GMC_BUILD__: "b", __GMC_SERVICE_ORIGIN__: "http://127.0.0.1:1" });
const event = (name: keyof typeof on) => ({ addListener: (fn: Listener) => { on[name] = fn; } });
const area = (data: Record<string, unknown>) => ({
  get: tracked(async (keys?: string | string[]) =>
    Object.fromEntries((keys === undefined ? Object.keys(data) : [keys].flat()).filter((k) => k in data).map((k) => [k, structuredClone(data[k])]))),
  set: tracked(async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items))),
  remove: tracked(async (keys: string | string[]) => { for (const k of [keys].flat()) delete data[k]; }),
});
(globalThis as any).chrome = {
  runtime: {
    id: "ext", getURL: (p: string) => `chrome-extension://ext/${p}`, onMessage: event("message"), onInstalled: event("installed"),
    reload: () => void reloads++, sendMessage: async () => undefined, lastError: undefined, getManifest: () => manifest,
  },
  action: {
    setBadgeText: async ({ tabId, text }: { tabId: number; text: string }) => void drawn.push({ tabId, text }),
    setBadgeBackgroundColor: async () => undefined, setBadgeTextColor: async () => undefined,
    setTitle: async ({ tabId, title }: { tabId: number; title: string }) => void titled.push({ tabId, title }),
  },
  tabs: {
    onRemoved: event("removed"), query: async () => { queried++; return [{ id: 7 }, { id: 8 }]; }, sendMessage: async () => undefined,
    create: async ({ url }: { url: string }) => void opened.push(url), update: async () => undefined,
  },
  windows: { update: async () => undefined },
  scripting: { executeScript: async ({ target }: { target: { tabId: number } }) => void injected.push(target.tabId) },
  alarms: { create: () => undefined, onAlarm: event("alarm") },
  storage: { session: area(session), local: area(local) },
  notifications: {
    onClicked: event("clicked"),
    create: (id: string, o: { title: string; message: string }, done?: () => void) => { notices.push({ id, title: o.title, message: o.message }); done?.(); },
    clear: (_id: string, done?: () => void) => done?.(),
  },
};
globalThis.fetch = tracked(fakeFetch) as typeof fetch;
local.seenCalls = { primedAt: 1, calls: {} }; // what the old recorder's worker kept
await import("../../extension/src/worker"); // its first checks run as it loads, against a service that is down

afterAll(() => {
  for (const tabId of [7, 8, 9]) on.removed?.(tabId); // stops the badges' 15 s timers
  (globalThis as any).chrome = previous.chrome;
  globalThis.fetch = previous.fetch;
  Date.now = realNow;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false, ms = 3000): Promise<T> {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(10)) { const v = fn(); if (v) return v; }
  throw new Error("timed out");
}
/** One tick of the worker's 30 s alarm, and its checks run to the end: nothing asked of the stub for a while. */
async function tick(): Promise<void> {
  const before = requests.length;
  on.alarm!({ name: "build-check" });
  await until(() => requests.length > before);
  for (let quiet = 0; quiet < 5; await sleep(10)) quiet = busy === 0 && performance.now() - lastCall > 30 ? quiet + 1 : 0;
}
const ask = (message: Record<string, unknown>, page = "popup.html") => new Promise<any>((resolve) => {
  on.message!(message, { id: "ext", url: `chrome-extension://ext/${page}` }, resolve);
});

const texts = (tabId: number) => drawn.filter((d) => d.tabId === tabId).map((d) => d.text);
function report(tabId: number, state: "rec" | "warn" | "off", at: number, call: string, documentId?: string): void {
  const sender = { id: "ext", tab: { id: tabId, windowId: 1 }, frameId: 0, ...(documentId !== undefined ? { documentId } : {}) };
  on.message!({ control: "badge", state, problem: null, call, at }, sender, () => undefined);
}

test("the badge is drawn once per document, and again after a reload that wiped it", () => {
  const t = Date.now();
  report(7, "rec", t, "page-1:100", "doc-1");
  report(7, "rec", t + 5000, "page-1:100", "doc-1"); // a heartbeat changes nothing on screen
  expect(texts(7)).toEqual(["REC"]);
  // The user reloads the tab: Chrome clears its badge and does not say so; the new page is in the call again well
  // within the 15 s the worker still remembers REC for (found in review, 2026-09-24: no REC for the whole call).
  report(7, "rec", t + 9000, "page-2:9000", "doc-2");
  report(7, "rec", t + 14_000, "page-2:9000", "doc-2");
  expect(texts(7)).toEqual(["REC", "REC"]);
  report(7, "off", t + 20_000, "page-2:9000", "doc-2");
  expect(texts(7)).toEqual(["REC", "REC", ""]);
  // A Chrome that does not name the document: the page realm's id in the call key tells the new page apart.
  report(9, "rec", t, "page-3:100");
  report(9, "rec", t + 5000, "page-3:100");
  report(9, "rec", t + 9000, "page-4:9000");
  expect(texts(9)).toEqual(["REC", "REC"]);
  // The toolbar tooltip names the product and says what the badge means; a cleared badge leaves the name alone.
  const titles = (tabId: number) => titled.filter((d) => d.tabId === tabId).map((d) => d.title);
  expect(titles(7)).toEqual(["Meet Assistant: recording this call", "Meet Assistant: recording this call", "Meet Assistant"]);
});

test("open Meet tabs get a relay after an install or update of the extension, not after a Chrome update", async () => {
  // Chrome restarted after updating itself: the restored tabs already run the manifest's relay.
  on.installed!({ reason: "chrome_update" });
  on.installed!({ reason: "shared_module_update" });
  await sleep(20);
  expect(queried).toBe(0);
  expect(injected).toEqual([]);
  expect(local.seenCalls).toBeDefined();
  on.installed!({ reason: "update", previousVersion: "0.1" });
  on.installed!({ reason: "install" });
  await until(() => injected.length >= 4);
  expect(injected).toEqual([7, 8, 7, 8]);
  // The old recorder's notification memory goes with the update: its successor starts from a silent first poll.
  expect(local.seenCalls).toBeUndefined();
});

test("every request names the build; only a service that proved the secret gets the bearer", async () => {
  expect(requests.length).toBeGreaterThan(0); // the checks at load, against no service
  delete session.lastCallAt; // the badge test's REC held off the build check
  service.up = true;
  service.calls = [{ id: "mu0old", part: 1, title: "Old call", code: null, startedAt: 1, endedAt: 2, durationMs: 1, status: "ready", participants: ["Anna"], turns: 3 }];
  await tick();
  // The first proof takes a moment (the worker's first HMAC key): wait for every check to have asked.
  const paths = () => new Set(requests.map((r) => r.path));
  await until(() => ["/v2/hello", "/v2/build", "/v2/calls", "/v2/status"].every((path) => paths().has(path)) && local.seenCalls2 !== undefined);
  await tick();
  expect(requests.every((r) => r.headers[BUILD_HEADER] === "b")).toBe(true);
  expect(requests.filter((r) => r.path === "/v2/hello").every((r) => r.headers.authorization === undefined)).toBe(true);
  expect(requests.filter((r) => r.path !== "/v2/hello").every((r) => r.headers.authorization === "Bearer t")).toBe(true);
  // The first poll under the new key only primed: a call that was already final is not announced.
  expect(notices).toEqual([]);
  expect(Object.keys((local.seenCalls2 as { calls: Record<string, unknown> }).calls)).toEqual(["mu0old#1"]);
});

test("the service's default call language is kept for the relays, and follows a change", async () => {
  expect(await until(() => local.defaultLanguage)).toBe("ru");
  service.language = "en";
  await tick();
  expect(await until(() => local.defaultLanguage === "en" && local.defaultLanguage)).toBe("en");
  service.language = "de"; // not a call language: the last good one stays
  await tick();
  expect(local.defaultLanguage).toBe("en");
});

test("reloads towards the service's build stop after three, spaced out, with one notification and a note for the popup", async () => {
  service.build = "b2";
  await tick();
  expect(await until(() => reloads === 1 && reloads)).toBe(1);
  expect(local.reloadGuard).toEqual({ target: "b2", attempts: 1, lastAttemptAt: expect.any(Number) });
  const first = (local.reloadGuard as { lastAttemptAt: number }).lastAttemptAt;
  expect(Math.abs(first - Date.now())).toBeLessThan(5000);
  // The next check comes too soon after it (a reloaded worker checks as it starts): no second reload yet.
  await tick();
  expect(reloads).toBe(1);
  for (let i = 2; i <= 3; i++) {
    skew += 31_000; // the next alarm, half a minute on
    await tick();
    expect(await until(() => reloads === i && reloads)).toBe(i);
    expect(local.reloadGuard).toMatchObject({ target: "b2", attempts: i });
  }
  expect((local.reloadGuard as { lastAttemptAt: number }).lastAttemptAt - first).toBeGreaterThanOrEqual(60_000); // three chances over a minute
  // A worker still on the old build after the third reload: that one did not land either, and the popup says so.
  expect((await ask({ ui: "service" })).data.stuckReload).toBe(true);
  expect(notices).toEqual([]);
  await tick();
  await tick();
  expect(reloads).toBe(3);
  expect(notices.map((n) => n.id)).toEqual(["extension:reload"]);
  expect(local.reloadGuard).toMatchObject({ target: "b2", attempts: 3, notified: true });
  const reply = await ask({ ui: "service" });
  expect(reply).toMatchObject({ ok: true, data: { state: "ok", build: "b", stuckReload: true } });
  // The notification opens the extensions page, where the reload button is.
  on.clicked!("extension:reload");
  expect(await until(() => opened[0])).toBe("chrome://extensions");
  // A call in progress holds off any reload, even towards a newer build.
  service.build = "b3";
  session.lastCallAt = Date.now();
  await tick();
  expect(reloads).toBe(3);
  delete session.lastCallAt;
  await tick();
  expect(await until(() => reloads === 4 && reloads)).toBe(4);
  expect(local.reloadGuard).toMatchObject({ target: "b3", attempts: 1 });
  // The service goes back to this build: nothing is left to reach, and nothing is kept.
  service.build = "b";
  await tick();
  await until(() => !("reloadGuard" in local));
  expect((await ask({ ui: "service" })).data.stuckReload).toBe(false);
  expect(reloads).toBe(4);
});

test("a worker running under the old recorder's cached manifest reloads once to load its own, never in a loop", async () => {
  const before = reloads;
  // The migration rehearsal's mixed state: this build's worker.js, Chrome still on "Meet Catcher" 0.1.0. The build
  // matches the service's, so the build check alone never reloads it.
  manifest = { name: "Meet Catcher", version: "0.1.0" };
  session.lastCallAt = Date.now(); // not while a call is being recorded
  await tick();
  expect(reloads).toBe(before);
  delete session.lastCallAt;
  await tick();
  expect(await until(() => reloads === before + 1 && reloads)).toBe(before + 1);
  expect(local.manifestReload).toEqual({ target: "b", attempts: 1, lastAttemptAt: expect.any(Number) });
  // Chrome kept the old manifest through that reload: no second one, and the build guard is not touched.
  skew += 31_000;
  await tick();
  await tick();
  expect(reloads).toBe(before + 1);
  expect("reloadGuard" in local).toBe(false);
  // Reloaded by hand in chrome://extensions: the manifest matches, the attempt is forgotten.
  manifest = { name: "Meet Assistant", version: "0.9.0" };
  await tick();
  await until(() => !("manifestReload" in local));
  expect(reloads).toBe(before + 1);
});

test("a page's delete goes to the service as DELETE on the call; a call it will not delete now is busy", async () => {
  service.up = true;
  expect(await ask({ ui: "delete", id: "mu0old", startedAt: 1700000000123 })).toEqual({ ok: true, data: { removed: ["mu0old"] } });
  expect(deleted).toEqual(["mu0old"]);
  expect(starts).toEqual(["1700000000123"]);
  service.deleteStatus = 409;
  try {
    expect(await ask({ ui: "delete", id: "mu0new" })).toEqual({ ok: false, error: "busy" });
    // The id names another call than the page showed: nothing deleted.
    service.deleteStatus = 412;
    expect(await ask({ ui: "delete", id: "mu0new", startedAt: 5 })).toEqual({ ok: false, error: "changed" });
  } finally {
    service.deleteStatus = 200;
  }
  // Only a call id ever becomes a path.
  expect(await ask({ ui: "delete", id: "../v2/status" })).toEqual({ ok: false, error: "bad_request" });
  expect(deleted).toEqual(["mu0old"]);
});

test("a page's \"check AI notes now\" goes to the service as POST /v2/ai/resume, with its answer", async () => {
  service.up = true;
  const before = requests.length;
  expect(await ask({ ui: "ai.resume" })).toEqual({ ok: true, data: { ok: true, ai: { provider: "claude", state: "paused", message: "Claude is not logged in" } } });
  const sent = requests.slice(before).filter((r) => r.path === "/v2/ai/resume");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.headers.authorization).toBe("Bearer t");
});

test("the worker validates and forwards group actions with fixed-size identity guards", async () => {
  const up = service.up;
  service.up = true;
  const before = meetingWrites.length;
  const first = "page~1", later = "other-page", startedAt = 1234;
  const guard = { count: 2, digest: "a".repeat(64) };
  try {
    expect(await ask({ ui: "group", id: later, previousId: "../page", guard, action: "merge" }, "meetings.html")).toEqual({ ok: false, error: "bad_request" });
    expect(await ask({ ui: "notes", id: first, guard: { ...guard, digest: "short" } }, "meetings.html")).toEqual({ ok: false, error: "bad_request" });
    expect((await ask({ ui: "group", id: later, previousId: first, guard, action: "split" }, "meetings.html")).ok).toBe(true);
    expect((await ask({ ui: "notes", id: first, startedAt, guard }, "meetings.html")).ok).toBe(true);
    expect((await ask({ ui: "rename", id: first, startedAt, guard, title: "Design review" }, "meetings.html")).ok).toBe(true);
    expect(meetingWrites.slice(before)).toEqual([
      { route: "/v2/guarded/group", body: { id: later, previousId: first, guard, action: "split" } },
      { route: "/v2/guarded/notes", body: { id: first, startedAt, guard } },
      { route: "/v2/guarded/calls/page~1/title", body: { title: "Design review", startedAt, guard } },
    ]);
    expect((await ask({ ui: "delete", id: first, startedAt, guard }, "meetings.html")).ok).toBe(true);
    expect(Object.fromEntries(deleteQueries.at(-1)!)).toEqual({ startedAt: "1234", count: "2", digest: guard.digest });
  } finally { service.up = up; }
});

test("a rollback never retries a guarded write on a legacy route", async () => {
  const up = service.up;
  service.up = true;
  service.guarded = false;
  const before = deleted.length;
  const guard = { count: 2, digest: "a".repeat(64) };
  try {
    expect(await ask({ ui: "delete", id: "page~1", guard }, "meetings.html")).toEqual({ ok: false, error: "changed" });
    expect(deleted).toHaveLength(before);
    expect((await ask({ ui: "delete", id: "page~1" }, "meetings.html")).ok).toBe(true);
  } finally { service.up = up; service.guarded = true; }
});

test("grouped reads opt in only while the service advertises membership guards", async () => {
  const before = { ...service };
  service.up = true;
  try {
    for (const guarded of [true, false]) {
      service.guarded = guarded;
      const at = requests.length;
      for (const ui of ["calls", "call", "markdown"]) expect((await ask({ ui, id: "page" })).ok).toBe(true);
      await tick();
      const reads = requests.slice(at).filter(r => r.path.startsWith("/v2/calls"));
      expect(reads.length).toBeGreaterThanOrEqual(4);
      expect(reads.every(r => new URLSearchParams(r.search).get("groups") === (guarded ? "1" : null))).toBe(true);
    }
  } finally { Object.assign(service, before); }
});

test("guarded refusals preserve membership changes and service reasons without retrying", async () => {
  const before = { ...service };
  service.up = service.guarded = true;
  const guard = { count: 2, digest: "a".repeat(64) };
  try {
    for (const [status, error] of [[412, "changed"], [404, "changed"], [409, "busy"]] as const) {
      service.writeStatus = status;
      service.writeError = "The meeting changed.";
      const at = meetingWrites.length;
      const reply = await ask({ ui: "notes", id: "page", guard });
      expect(reply).toEqual({ ok: false, error, ...(status !== 404 && { reason: service.writeError }) });
      expect(meetingWrites.slice(at)).toEqual([{ route: "/v2/guarded/notes", body: { id: "page", guard } }]);
    }
  } finally { Object.assign(service, before); }
});
