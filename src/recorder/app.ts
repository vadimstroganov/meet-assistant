// The service's loopback HTTP API. Only the extension's worker (and the product's own CLI) talks to it: /v2/hello proves
// the service holds the shared secret, everything else needs that secret as a bearer. Every request must name the
// loopback origin in its Host header (`127.0.0.1:<port>` or `localhost:<port>`), so a web page that rebinds a name of
// its own to 127.0.0.1 is refused before anything else.
//
//   GET  /v2/hello?nonce=     proof for the worker (no bearer; its x-ma-build is noted as seen, not verified)
//   GET  /v2/build            the running daemon's extension build id, fixed at its start (build-answer.ts: what the
//                             extension directory holds until it holds that build, and for a legacy worker)
//   GET  /v2/status           ServiceStatus: disk, key present, what is being finished, plus the daemon's parts
//   GET  /v2/calls?limit=     the meetings list; /v2/calls/:id(/markdown), POST /v2/calls/:id/title (calls.ts)
//   DELETE /v2/calls/:id     remove a finished call and its copies (remove.ts); startedAt guards the listed identity
//   POST /v2/event, /v2/pcm   ingest (ingest.ts): 400 malformed, 507 `disk_full` when nothing can be stored now
//   anything else             a route a daemon part registered (DaemonContext.addRoute), bearer-protected, else 404

import { callTitle, type ServiceStatus, type ServiceStatusExtras } from "../../extension/src/shared";
import { serviceProof } from "./secret";
import { BUILD_HEADER, CALL_ROUTE, META_HEADER, NONCE_PATTERN, ROUTES } from "./wire-contract";
import type { BuildAnswer } from "./build-answer";
import { callId, callMarkdown, callSummary, listCalls, readCall, titleTime, type HiddenLookup, type NotesLookup, type Runtime } from "./calls";
import type { DiskInfo } from "./disk";
import type { ExtensionTracker } from "./extension-tracker";
import { isDiskFull, type Log } from "./files";
import type { Ingest } from "./ingest";
import type { RemoveOutcome } from "./remove";

const CALLS_LIMIT = 50;
const CALLS_MAX = 200;

/** An extra route (bearer-protected, loopback only) registered by a daemon part: POST /v2/ai/resume and the like. */
export type RouteHandler = (req: Request, url: URL) => Response | Promise<Response>;

/** What the daemon's parts add to the server: routes keyed `"POST /v2/ai/resume"`, and parts of /v2/status. */
export interface AppExtensions {
  routes: ReadonlyMap<string, RouteHandler>;
  statusParts: ReadonlyArray<() => Partial<ServiceStatusExtras>>;
}

export interface AppDeps {
  /** The shared secret, or null when there is none yet (created only by install/repair): then the service proves
   *  nothing and accepts no bearer, so an extension cannot deliver until `meet-assistant install --repair`. */
  secret: string | null;
  callsDir: string;
  /** The port the server listens on (null while it is not bound): every request's Host must name it. */
  port: () => number | null;
  /** The running daemon's own build id, or null. GET /v2/build answers it, unless `buildAnswer` says otherwise. */
  build: string | null;
  /** What GET /v2/build answers each worker (build-answer.ts); without it, `build` as it is (null: `{}`). */
  buildAnswer?: BuildAnswer;
  /** Read on every request, so a key or name set while the service runs applies at once. */
  config: () => { apiKey: string | null; selfName: string };
  ingest: Pick<Ingest, "handlePcm" | "handleEvent" | "recordEvent">;
  disk: { status(): DiskInfo | null; markFull(): void };
  finishing: () => { current: string | null; queued: readonly string[] };
  log: Log;
  /** The daemon's own optional parts of /v2/status (version, language, stt), read on every request. */
  statusExtras?: () => ServiceStatusExtras;
  /** Routes and status parts registered by the daemon's parts (store, AI worker, updater). */
  extensions?: AppExtensions;
  /** Which extension build and origin the requests come from. */
  tracker?: ExtensionTracker;
  /** The AI notes of a call in the database, for GET /v2/calls/:id and its markdown. */
  notes?: NotesLookup;
  /** The calls the database hides: left out of GET /v2/calls, marked in GET /v2/calls/:id. */
  hidden?: HiddenLookup;
  /** The pages being recorded right now (the recorder's activity), for /v2/status `recording`. */
  recording?: () => string[];
  /** Deletes a meeting and its copies; absent when this app has no deletion service. */
  remove?: (id: string, startedAt?: number) => RemoveOutcome;
}

/** Whether the request names this server's loopback origin: `127.0.0.1:<port>` or `localhost:<port>`. */
export function loopbackHost(request: Request, url: URL, port: number | null): boolean {
  if (port === null) return false;
  const host = (request.headers.get("host") ?? url.host).trim().toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export function createApp(o: AppDeps): (request: Request) => Promise<Response> {
  const runtime = (): Runtime => ({ ...o.finishing(), selfName: o.config().selfName });
  const failingParts = new Set<number>();

  // The daemon's parts in the order they were added (a later one wins on the same field), then the recorder's own.
  function status(): ServiceStatus {
    const extras: Record<string, unknown> = {};
    const merge = (part: () => Partial<ServiceStatusExtras> | undefined, index: number): void => {
      try {
        Object.assign(extras, part() ?? {});
        failingParts.delete(index);
      } catch (error) {
        if (!failingParts.has(index)) o.log(`status part ${index} failed: ${String(error)}`);
        failingParts.add(index);
      }
    };
    if (o.statusExtras) merge(o.statusExtras, -1);
    o.extensions?.statusParts.forEach((part, index) => merge(part, index));
    const { current, queued } = o.finishing();
    return {
      ...(extras as ServiceStatusExtras),
      // the recorder's own fields last: no extra may replace them
      ...(o.recording ? { recording: o.recording() } : {}),
      disk: o.disk.status(),
      apiKey: (o.config().apiKey ?? "") !== "",
      finishing: { current, queued: queued.length },
    };
  }

  async function callRoute(request: Request, rawId: string, action: string): Promise<Response> {
    let id: string | null = null;
    try {
      id = callId(decodeURIComponent(rawId));
    } catch {
      // a malformed escape is a bad id like any other
    }
    if (id === null) return new Response("bad id", { status: 400 });
    const notFound = new Response("not found", { status: 404 });
    if (request.method === "DELETE" && action === "" && o.remove) {
      const rawStart = new URL(request.url).searchParams.get("startedAt");
      const startedAt = rawStart === null ? undefined : Number(rawStart);
      if (rawStart !== null && (rawStart.trim() === "" || !Number.isFinite(startedAt) || !Number.isInteger(startedAt))) {
        return new Response("bad startedAt", { status: 400 });
      }
      const result = o.remove(id, startedAt);
      return result.ok ? Response.json({ removed: result.removed }) : new Response(result.error, { status: result.status });
    }
    if (request.method === "GET" && action === "") {
      const call = readCall(o.callsDir, id, runtime(), o.notes, o.hidden);
      return call === null ? notFound : Response.json(call);
    }
    if (request.method === "GET" && action === "markdown") {
      const markdown = callMarkdown(o.callsDir, id, runtime(), o.notes);
      return markdown === null ? notFound : new Response(markdown, { headers: { "content-type": "text/markdown; charset=utf-8" } });
    }
    if (request.method === "POST" && action === "title") {
      const body = (await request.json().catch(() => null)) as { title?: unknown } | null;
      const title = callTitle(body?.title);
      if (title === null) return new Response("bad title", { status: 400 });
      if (callSummary(o.callsDir, id, runtime()) === null) return notFound;
      // The same path as the extension's events: a published call is renamed in place (transcript-file.ts setTitle),
      // one still being recorded or finished takes the title into its transcript, and a finished unpublished one keeps
      // it with its late events. Dated for the meeting the list shows (calls.ts titleTime).
      const recorded = o.ingest.recordEvent({ page: id, t: titleTime(o.callsDir, id, Date.now()), name: "call.title", data: { title } });
      if (!recorded.ok) return recorded;
      return Response.json(callSummary(o.callsDir, id, runtime()));
    }
    return notFound;
  }

  return async (request) => {
    const url = new URL(request.url);
    try {
      if (!loopbackHost(request, url, o.port())) return new Response("bad host", { status: 403 });
      // Proves to the extension that this is its service before it sends the bearer.
      if (request.method === "GET" && url.pathname === ROUTES.hello) {
        const nonce = url.searchParams.get("nonce") ?? "";
        if (!NONCE_PATTERN.test(nonce)) return new Response("bad nonce", { status: 400 });
        o.tracker?.hello(request);
        if (o.secret === null) return new Response("no secret: run meet-assistant install --repair", { status: 503 });
        return Response.json({ proof: serviceProof(o.secret, nonce) });
      }
      if (o.secret === null || request.headers.get("authorization") !== `Bearer ${o.secret}`) return new Response("unauthorized", { status: 401 });
      o.tracker?.note(request, url.pathname === ROUTES.pcm);
      if (request.method === "GET" && url.pathname === ROUTES.build) {
        const legacy = (request.headers.get(BUILD_HEADER) ?? "").trim() === ""; // a worker from before x-ma-build
        const build = o.buildAnswer ? o.buildAnswer.answer(legacy) : o.build;
        return Response.json(build === null ? {} : { build });
      }
      if (request.method === "GET" && url.pathname === ROUTES.status) return Response.json(status());
      if (request.method === "GET" && url.pathname === ROUTES.calls) {
        const limit = Math.floor(Number(url.searchParams.get("limit") ?? CALLS_LIMIT));
        const clamped = Number.isFinite(limit) ? Math.min(CALLS_MAX, Math.max(1, limit)) : CALLS_LIMIT;
        return Response.json({ calls: listCalls(o.callsDir, clamped, runtime(), o.hidden) });
      }
      const call = CALL_ROUTE.exec(url.pathname);
      if (call !== null) return await callRoute(request, call[1]!, call[2] ?? "");
      if (request.method === "POST" && url.pathname === ROUTES.event) return o.ingest.handleEvent(await request.json().catch(() => null));
      if (request.method === "POST" && url.pathname === ROUTES.pcm) {
        let meta: unknown = null;
        try {
          meta = JSON.parse(request.headers.get(META_HEADER) ?? "null");
        } catch {
          // malformed meta: answered as such below
        }
        return o.ingest.handlePcm(meta, new Uint8Array(await request.arrayBuffer()));
      }
      const extra = o.extensions?.routes.get(`${request.method} ${url.pathname}`);
      if (extra !== undefined) return await extra(request, url);
      return new Response("not found", { status: 404 });
    } catch (error) {
      // The page keeps what could not be stored and sends it again once there is space; the disk state logs it once.
      if (isDiskFull(error)) {
        o.disk.markFull();
        return new Response("disk_full", { status: 507 });
      }
      o.log(`error ${url.pathname} ${String(error)}`);
      return new Response("error", { status: 500 });
    }
  };
}
