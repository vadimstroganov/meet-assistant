// The build id on every request to the service (extension/src/build-header.ts): an id a header cannot carry is left
// out instead of making every fetch throw, which the worker would read as the service being down. Then a worker built
// with such an id, on a chrome stub and a fake service: its requests still go through, without the header.
import { afterAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { BUILD_HEADER } from "../../src/recorder/wire-contract";
import { BUILD_ID_MAX, buildHeaders } from "../../extension/src/build-header";

test("a build id a header can carry is sent as it is", () => {
  for (const id of ["2026-09-26T09:00:00.000Z-abc123", "0.9.0 (build 7)", "x".repeat(BUILD_ID_MAX)]) {
    expect(buildHeaders(id)).toEqual({ [BUILD_HEADER]: id });
    expect(new Headers(buildHeaders(id)).get(BUILD_HEADER)).toBe(id);
  }
});

test("an id no header can hold unchanged is left out, and the headers stay valid", () => {
  for (const id of ["bad\nid", "bad\r\nid", "сборка", "日本", "tab\there", " padded", "padded ", "", "x".repeat(BUILD_ID_MAX + 1)]) {
    expect(buildHeaders(id)).toEqual({});
    expect(() => new Headers({ authorization: "Bearer t", ...buildHeaders(id) })).not.toThrow();
  }
  // What the worker did before: the same header throws before anything is sent.
  expect(() => new Headers({ [BUILD_HEADER]: "bad\nid" })).toThrow(TypeError);
});

// ---- a worker built with a bad id -----------------------------------------------------------------------------------

type Listener = (...args: any[]) => unknown;
const on: Record<string, Listener | null> = {};
const requests: { path: string; headers: Record<string, string> }[] = [];
const event = (name: string) => ({ addListener: (fn: Listener) => { on[name] = fn; } });
const store = () => {
  const data: Record<string, unknown> = {};
  return {
    get: async (keys?: string | string[]) => Object.fromEntries((keys === undefined ? Object.keys(data) : [keys].flat()).filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (items: Record<string, unknown>) => void Object.assign(data, items),
    remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete data[k]; },
  };
};
const previous = { chrome: (globalThis as any).chrome, fetch: globalThis.fetch, build: (globalThis as any).__GMC_BUILD__, token: (globalThis as any).__GMC_TOKEN__, origin: (globalThis as any).__GMC_SERVICE_ORIGIN__ };
afterAll(() => {
  (globalThis as any).chrome = previous.chrome;
  globalThis.fetch = previous.fetch;
  Object.assign(globalThis, { __GMC_BUILD__: previous.build, __GMC_TOKEN__: previous.token, __GMC_SERVICE_ORIGIN__: previous.origin });
});

test("a worker built with a line break in its id still reaches the service", async () => {
  Object.assign(globalThis, { __GMC_TOKEN__: "t", __GMC_BUILD__: "bad\nid", __GMC_SERVICE_ORIGIN__: "http://127.0.0.1:1" });
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init.headers).entries()); // throws like fetch would on a bad value
    requests.push({ path: url.pathname, headers });
    if (url.pathname === "/v2/hello") return Response.json({ proof: createHmac("sha256", "t").update(`gmc2:${url.searchParams.get("nonce")}`).digest("hex") });
    if (headers.authorization !== "Bearer t") return new Response("unauthorized", { status: 401 });
    if (url.pathname === "/v2/build") return Response.json({ build: "bad\nid" });
    if (url.pathname === "/v2/status") return Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 } });
    if (url.pathname === "/v2/calls") return Response.json({ calls: [] });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  (globalThis as any).chrome = {
    runtime: { id: "ext", getURL: (p: string) => `chrome-extension://ext/${p}`, onMessage: event("message"), onInstalled: event("installed"), reload: () => undefined, lastError: undefined },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined, setBadgeTextColor: async () => undefined, setTitle: async () => undefined },
    tabs: { onRemoved: event("removed"), query: async () => [], sendMessage: async () => undefined, create: async () => undefined, update: async () => undefined },
    windows: { update: async () => undefined },
    scripting: { executeScript: async () => undefined },
    alarms: { create: () => undefined, onAlarm: event("alarm") },
    storage: { session: store(), local: store() },
    notifications: { onClicked: event("clicked"), create: (_id: string, _o: unknown, done?: () => void) => done?.(), clear: (_id: string, done?: () => void) => done?.() },
  };
  // A fresh copy of the worker module (worker.test.ts loads its own), reading the globals above as it loads.
  const worker = "../../extension/src/worker.ts?bad-build-id";
  await import(worker);
  const reply = await new Promise<any>((resolve) => on.message!({ ui: "service" }, { id: "ext", url: "chrome-extension://ext/popup.html" }, resolve));
  expect(reply).toMatchObject({ ok: true, data: { state: "ok", build: "bad\nid" } });
  const paths = new Set(requests.map((r) => r.path));
  expect(["/v2/hello", "/v2/status"].every((p) => paths.has(p))).toBe(true);
  expect(requests.every((r) => r.headers[BUILD_HEADER] === undefined)).toBe(true);
  expect(requests.filter((r) => r.path !== "/v2/hello").every((r) => r.headers.authorization === "Bearer t")).toBe(true);
});
