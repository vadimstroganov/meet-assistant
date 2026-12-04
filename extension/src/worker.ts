// Service worker: the only realm allowed to reach the loopback service (host permission, no page CORS, no Local
// Network Access prompt). It keeps nothing worth losing - an undelivered batch is answered with ok=false and stays
// with the page realm until a later attempt succeeds.
//
// Before it sends the bearer secret anywhere, the worker makes whatever listens on the port prove it holds the same
// secret (HMAC over a fresh nonce). A process squatting on the port while the service is down learns nothing but the
// build id every request carries (x-ma-build, so the service knows which extension talks to it) and cannot make the
// extension reload.
//
// It also renders the toolbar badge the Meet tabs' relays ask for, and notifies about finished calls, a call recorded
// with a problem, a disk running out and an extension that needs a reload by hand (notify.ts).

import {
  CALL_ID, DEFAULT_LANGUAGE_KEY, EXTENSIONS_PAGE, callLanguage, callTitle, validMembershipGuard, type BadgeControl, type CallSummary, type CaptureProblem,
  type DeliveryReply, type PageEvent, type ServiceStatus, type UiError, type UiReply,
} from "./shared";
import { HEALTH_AFTER_MS, RELOAD_NOTICE, callNotices, diffCalls, diskCheck, healthNotice, isSeen, reloadNotice, type Notice } from "./notify";
import { MANIFEST_GUARD_KEY, RELOAD_GUARD_KEY, manifestMismatch, planManifestReload, planReload, reloadStuck } from "./reload-guard";
import { buildHeaders } from "./build-header";
import { GUARDED_PREFIX, META_HEADER, ROUTES, callPath, guardedRoute, serviceProofInput } from "../../src/recorder/wire-contract";

declare const __GMC_TOKEN__: string;
declare const __GMC_BUILD__: string;
declare const __GMC_SERVICE_ORIGIN__: string;

// Every request names the build, the hello too: a service whose secret no longer matches this build can still tell
// which extension is knocking (an id no header can carry is left out, build-header.ts). The bearer goes only to a
// service that proved it holds the secret.
const build = buildHeaders(__GMC_BUILD__);
const auth = { authorization: `Bearer ${__GMC_TOKEN__}`, ...build };
// A zero batch (exact silence) comes without pcm64 and goes to the service with an empty body.
type Wire = PageEvent | ({ type: "pcm"; pcm64?: string; zero?: true; samples?: unknown } & Record<string, unknown>);

async function hmacHex(message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(__GMC_TOKEN__), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

let verifiedUntil = 0;
async function serviceIsOurs(): Promise<boolean> {
  if (Date.now() < verifiedUntil) return true;
  try {
    const nonce = crypto.randomUUID();
    const response = await fetch(`${__GMC_SERVICE_ORIGIN__}${ROUTES.hello}?nonce=${nonce}`, { headers: build, signal: AbortSignal.timeout(3000) });
    const { proof } = (await response.json()) as { proof?: string };
    if (proof !== (await hmacHex(serviceProofInput(nonce)))) return false;
    verifiedUntil = Date.now() + 60_000;
    return true;
  } catch {
    return false;
  }
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (typeof native === "function") return native(text);
  const binary = atob(text);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function pcmRequest(meta: Record<string, unknown>, body: Uint8Array<ArrayBuffer>): RequestInit {
  return { method: "POST", headers: { ...auth, "content-type": "application/octet-stream", [META_HEADER]: JSON.stringify(meta) }, body };
}

// 507 is the service refusing to write because the disk is full: the tab keeps the data and the popup says why.
async function post(message: Wire): Promise<DeliveryReply> {
  if (!(await serviceIsOurs())) return { ok: false, error: "offline" };
  try {
    const send = (init: RequestInit) => fetch(`${__GMC_SERVICE_ORIGIN__}${message.type === "event" ? ROUTES.event : ROUTES.pcm}`, { ...init, signal: AbortSignal.timeout(10_000) });
    let response: Response;
    if (message.type === "event") {
      response = await send({ method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(message) });
    } else {
      const { pcm64, ...meta } = message;
      const zero = meta.zero === true;
      response = await send(pcmRequest(meta, zero ? new Uint8Array(0) : fromBase64(pcm64 ?? "")));
      // A service older than the extension (a deploy restarts it after the extension is built) refuses an empty
      // body: the same silence once more, in full.
      if (zero && response.status === 400 && typeof meta.samples === "number" && Number.isInteger(meta.samples) && meta.samples > 0 && meta.samples <= 160_000) {
        const { zero: _zero, ...full } = meta;
        response = await send(pcmRequest(full, new Uint8Array(meta.samples * 2)));
      }
    }
    if (response.ok) return { ok: true };
    return { ok: false, error: response.status === 507 ? "disk_full" : "failed" };
  } catch {
    verifiedUntil = 0; // whatever answered next must prove itself again
    return { ok: false, error: "offline" };
  }
}

// chrome.action.* rejects for a closed tab, and sometimes throws right away instead; neither may escape.
function badge(call: () => Promise<unknown>): void {
  try {
    void call().catch(() => undefined);
  } catch {
    // the tab is gone
  }
}

// The tab's top-frame relay decides the badge (it knows the call and its health) and repeats it every 5 s; a badge
// nobody repeated for 15 s is cleared (a closed tab, a relay orphaned by an update). An older message never
// overrides a newer one, so a pause is never undone by a heartbeat still on its way. Chrome wipes a tab's badge when
// the tab loads a new document (a reload, another meeting link) and does not tell the worker, so what is on screen
// is remembered per reporting document: the new page's first report draws the badge again.
const BADGE_TITLE = "Meet Assistant";
const PROBLEM_TITLE: Record<CaptureProblem, string> = {
  no_page: "the call in this tab isn't being recorded; reload the tab",
  no_audio: "no audio from the tab",
  remote_silent: "can't hear the other participants",
  service_down: "the service isn't responding; the call is waiting in the tab",
  disk_full: "the disk is full; the call is waiting in the tab",
};
const isProblem = (value: unknown): value is CaptureProblem => typeof value === "string" && Object.hasOwn(PROBLEM_TITLE, value);
const badgeTimers = new Map<number, ReturnType<typeof setTimeout>>();
const badgeAt = new Map<number, number>();
const badgeShown = new Map<number, string>(); // tab -> state, problem and the document they were drawn for
function setTabBadge(tabId: number, state: BadgeControl["state"], problem: string | null, at: number, doc = ""): void {
  if (at < (badgeAt.get(tabId) ?? 0)) return;
  badgeAt.set(tabId, at);
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
  if (state === "off") {
    clearTabBadge(tabId);
    return;
  }
  const shown = `${state}:${problem ?? ""}:${doc}`;
  if (badgeShown.get(tabId) !== shown) {
    badgeShown.set(tabId, shown);
    const rec = state === "rec";
    badge(() => chrome.action.setBadgeBackgroundColor({ tabId, color: rec ? "#d93025" : "#f9ab00" }));
    badge(() => chrome.action.setBadgeTextColor({ tabId, color: rec ? "#ffffff" : "#202124" }));
    badge(() => chrome.action.setBadgeText({ tabId, text: rec ? "REC" : "!" }));
    const why = isProblem(problem) ? PROBLEM_TITLE[problem] : null;
    badge(() => chrome.action.setTitle({ tabId, title: rec ? `${BADGE_TITLE}: recording this call` : `${BADGE_TITLE}: ${why ?? "something is wrong with the recording"}` }));
  }
  badgeTimers.set(tabId, setTimeout(() => clearTabBadge(tabId), 15_000));
}

function clearTabBadge(tabId: number): void {
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
  badgeShown.delete(tabId); // cleared even if this worker never showed it: a restarted worker forgets, Chrome does not
  badge(() => chrome.action.setBadgeText({ tabId, text: "" }));
  badge(() => chrome.action.setTitle({ tabId, title: BADGE_TITLE }));
}

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
  badgeAt.delete(tabId);
  badgeShown.delete(tabId);
  warnSince.delete(tabId);
});

// A recorded call holds off the development reload below (it would interrupt batches in flight); only the relay's
// heartbeats say so, not delivered audio, which a Meet tab left open after the call keeps sending.
let callSeenAt = 0;
function noteCall(): void {
  if (Date.now() - callSeenAt < 5000) return;
  callSeenAt = Date.now();
  void chrome.storage.session.set({ lastCallAt: callSeenAt }).catch(() => undefined);
}

function onBadge(m: Record<string, unknown>, sender: chrome.runtime.MessageSender): void {
  const tabId = sender.tab?.id;
  if (tabId === undefined || sender.frameId !== 0) return; // only the top frame knows the call
  if (m.state !== "rec" && m.state !== "warn" && m.state !== "off") return;
  const at = typeof m.at === "number" ? m.at : Date.now();
  const problem = typeof m.problem === "string" ? m.problem : null;
  // The page realm's id in the call key is new on every load too, for a Chrome that does not name the document.
  const doc = sender.documentId ?? (typeof m.call === "string" ? m.call : "");
  setTabBadge(tabId, m.state, problem, at, doc);
  if (m.state !== "off") noteCall();
  if (m.state !== "warn") {
    warnSince.delete(tabId);
    return;
  }
  const since = warnSince.get(tabId) ?? at;
  warnSince.set(tabId, since);
  if (at - since > HEALTH_AFTER_MS && typeof m.call === "string") void notifyHealth(m.call, problem, tabId, sender.tab?.windowId);
}

// ---- extension pages (popup, meetings page) ------------------------------------------------------------------------
//
// Only the extension's own pages may read transcripts: a content script runs next to Meet's code, and whatever it can
// ask for, a compromised page could too.

const fromExtensionPage = (sender: chrome.runtime.MessageSender): boolean =>
  sender.id === chrome.runtime.id && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));

const failure = (error: UiError): UiReply => ({ ok: false, error });

async function api(path: string, as: "json" | "text", init: RequestInit = {}): Promise<UiReply> {
  if (!(await serviceIsOurs())) return failure("offline");
  let response: Response;
  try {
    response = await fetch(`${__GMC_SERVICE_ORIGIN__}${path}`, { ...init, headers: { ...auth, ...init.headers }, signal: AbortSignal.timeout(15_000) });
  } catch {
    verifiedUntil = 0; // whatever answered next must prove itself again
    return failure("offline");
  }
  const guarded = path.startsWith(GUARDED_PREFIX);
  if (guarded && response.status === 404) return failure("changed"); // the daemon may have rolled back
  const jsonError = response.headers.get("content-type")?.includes("application/json");
  if (!response.ok && (guarded || jsonError ||
      [ROUTES.callGroup, ROUTES.callNotes].some(route => route === path))) {
    const body = jsonError ? await response.json().catch(() => null) : { error: await response.text().catch(() => "") };
    const error = response.status === 409 ? "busy" : response.status === 412 ? "changed"
      : response.status === 404 ? "not_found" : response.status === 400 ? "bad_request" : "failed";
    return { ok: false, error, ...(typeof body?.error === "string" && body.error && { reason: body.error }) };
  }
  if (response.status === 404) return failure("not_found");
  if (response.status === 400) return failure("bad_request");
  if (response.status === 409) return failure("busy");
  if (response.status === 412) return failure("changed");
  if (!response.ok) return failure("failed");
  try {
    return { ok: true, data: as === "json" ? await response.json() : await response.text() };
  } catch {
    return failure("failed");
  }
}

function isStatus(value: unknown): value is ServiceStatus {
  if (typeof value !== "object" || value === null) return false;
  const disk = (value as { disk?: unknown }).disk as { free?: unknown; state?: unknown } | null | undefined;
  return disk === null || (typeof disk === "object" && typeof disk.free === "number" && typeof disk.state === "string");
}

// The service's own state (disk, API key, finishing, and what newer services add), or null from a service that
// predates /v2/status. Its default call language is kept for the Meet tabs' relays.
async function serviceStatus(): Promise<ServiceStatus | null> {
  const reply = await api(ROUTES.status, "json");
  if (!reply.ok || !isStatus(reply.data)) return null;
  await rememberLanguage(reply.data.language);
  return reply.data;
}

// Grouped reads are opt-in only after the service advertises identity guards.
async function groupedQuery(separator = "?"): Promise<string> {
  return (await serviceStatus())?.meetingGuards === 1 ? `${separator}groups=1` : "";
}

let languageKept: string | null = null;
async function rememberLanguage(value: unknown): Promise<void> {
  const language = callLanguage(value);
  if (language === null || language === languageKept) return;
  try {
    const stored = (await chrome.storage.local.get(DEFAULT_LANGUAGE_KEY)) as Record<string, unknown>;
    if (stored[DEFAULT_LANGUAGE_KEY] !== language) await chrome.storage.local.set({ [DEFAULT_LANGUAGE_KEY]: language });
    languageKept = language;
  } catch {
    // storage unavailable: the relays keep the language they had
  }
}

async function stuckReload(): Promise<boolean> {
  try {
    const stored = (await chrome.storage.local.get(RELOAD_GUARD_KEY)) as Record<string, unknown>;
    return reloadStuck(stored[RELOAD_GUARD_KEY], __GMC_BUILD__);
  } catch {
    return false;
  }
}

async function onUi(m: Record<string, unknown>): Promise<UiReply> {
  if (m.ui === "service") {
    const ok = await serviceIsOurs();
    const [status, stuck] = await Promise.all([ok ? serviceStatus() : null, stuckReload()]);
    return { ok: true, data: { state: ok ? "ok" : "offline", build: __GMC_BUILD__, status, stuckReload: stuck } };
  }
  if (m.ui === "calls") {
    const limit = typeof m.limit === "number" && Number.isFinite(m.limit) ? Math.min(200, Math.max(1, Math.floor(m.limit))) : 50;
    const reply = await api(`${ROUTES.calls}?limit=${limit}${await groupedQuery("&")}`, "json");
    return reply.ok ? { ok: true, data: (reply.data as { calls?: unknown }).calls ?? [] } : reply;
  }
  if (m.ui === "update") return api(ROUTES.updateInstall, "json", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  // Paused AI notes, checked again now (the user signed in): the answer carries the `ai` status the check found.
  if (m.ui === "ai.resume") return api(ROUTES.aiResume, "json", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (typeof m.id !== "string" || !CALL_ID.test(m.id)) return failure("bad_request");
  const path = callPath(m.id);
  if (m.ui === "call") return api(`${path}${await groupedQuery()}`, "json");
  if (m.ui === "markdown") return api(`${path}/markdown${await groupedQuery()}`, "text");
  if (m.startedAt !== undefined && (typeof m.startedAt !== "number" || !Number.isFinite(m.startedAt))) return failure("bad_request");
  if (m.parts !== undefined) return failure("changed");
  if (m.guard !== undefined && !validMembershipGuard(m.guard)) return failure("bad_request");
  const startedAt = typeof m.startedAt === "number" ? Math.round(m.startedAt) : undefined;
  const guard = validMembershipGuard(m.guard) ? m.guard : undefined;
  if (guard) {
    const status = await serviceStatus();
    if (status === null) return failure("offline");
    if (status.meetingGuards !== 1) return failure("changed");
  }
  const confirmation = { startedAt, guard };
  const mutation = (url: string) => guard ? guardedRoute(url) : url;
  const post = (url: string, body: Record<string, unknown>) => api(mutation(url), "json",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (m.ui === "group") {
    if (!guard || (m.action !== "split" && (m.action !== "merge" || !validMembershipGuard(m.previousGuard))) ||
        typeof m.previousId !== "string" || !CALL_ID.test(m.previousId)) return failure("bad_request");
    return post(ROUTES.callGroup, { id: m.id, action: m.action, previousId: m.previousId, previousGuard: m.previousGuard, ...confirmation });
  }
  if (m.ui === "notes") return guard ? post(ROUTES.callNotes, { id: m.id, ...confirmation }) : failure("bad_request");
  if (m.ui === "rename") {
    const title = callTitle(m.title);
    if (title === null) return failure("bad_request");
    return post(`${path}/title`, { title, ...confirmation });
  }
  if (m.ui === "delete") {
    const query = new URLSearchParams();
    if (startedAt !== undefined) query.set("startedAt", String(startedAt));
    if (guard) {
      query.set("count", String(guard.count));
      query.set("digest", guard.digest);
    }
    const url = mutation(path);
    return api(query.size ? `${url}?${query}` : url, "json", { method: "DELETE" });
  }
  return failure("bad_request");
}

chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  if (sender.id !== chrome.runtime.id || typeof message !== "object" || message === null) return false;
  const m = message as Record<string, unknown>;
  if (typeof m.ui === "string") {
    if (!fromExtensionPage(sender)) return false; // a content script gets no answer at all
    void onUi(m).then(reply, () => reply(failure("failed")));
    return true;
  }
  // From a Meet tab's relay: the badge it wants, or the user paused the tab or switched it back on.
  const tabId = sender.tab?.id;
  if (typeof m.control === "string") {
    if (tabId === undefined) return false;
    if (m.control === "badge") onBadge(m, sender);
    else if (m.control === "badge.clear" && sender.frameId === 0) setTabBadge(tabId, "off", null, Date.now()); // a relay from before the badge protocol
    // The popup talks to the top frame only; the tab's other frames follow its choice through here.
    else if (m.control === "frames.record" && typeof m.on === "boolean") void chrome.tabs.sendMessage(tabId, { frames: "record", on: m.on }).catch(() => undefined);
    return false;
  }
  const wire = message as Wire;
  if (wire.type !== "event" && wire.type !== "pcm") return false;
  void post(wire).then(reply, () => reply({ ok: false, error: "failed" } satisfies DeliveryReply));
  return true; // keep the channel open for the async reply
});

// ---- notifications -------------------------------------------------------------------------------------------------

// The same id replaces a notification still on screen. Failures (no permission after an unpacked reload, the system
// refusing) are read off lastError and dropped: the popup still says the same.
function show(notice: Notice): Promise<void> {
  return new Promise((resolve) => {
    try {
      chrome.notifications.create(notice.id, {
        type: "basic", iconUrl: chrome.runtime.getURL("img/icon-128.png"), title: notice.title, message: notice.message,
        silent: true, priority: 0,
      }, () => resolve(void chrome.runtime.lastError));
    } catch {
      resolve();
    }
  });
}

// Finished calls, from the service's list. The first run only primes what is already there. The key is new with
// Meet Assistant's service, whose listing is not the old recorder's: the first poll after the upgrade primes silently
// too, instead of announcing calls it cannot match with what the old key remembered.
const SEEN_CALLS = "seenCalls2";
const OLD_SEEN_CALLS = "seenCalls";
let checkingCalls: Promise<void> | null = null;
function checkCalls(): Promise<void> {
  checkingCalls ??= (async () => {
    const reply = await api(`${ROUTES.calls}?limit=20${await groupedQuery("&")}`, "json");
    const calls = reply.ok ? (reply.data as { calls?: unknown }).calls : undefined;
    if (!Array.isArray(calls)) return;
    const stored = (await chrome.storage.local.get(SEEN_CALLS)) as Record<string, unknown>;
    const before = stored[SEEN_CALLS];
    const { seen, notify } = diffCalls(isSeen(before) ? before : null, calls as CallSummary[], Date.now());
    await chrome.storage.local.set({ [SEEN_CALLS]: seen });
    for (const notice of callNotices(notify)) await show(notice);
  })().catch(() => undefined).finally(() => { checkingCalls = null; });
  return checkingCalls;
}

async function checkDisk(): Promise<void> {
  try {
    const status = await serviceStatus();
    if (status === null) return;
    const { diskWarned } = (await chrome.storage.local.get("diskWarned")) as { diskWarned?: boolean };
    const next = diskCheck(diskWarned === true, status.disk);
    if (next.warned !== (diskWarned === true)) await chrome.storage.local.set({ diskWarned: next.warned });
    if (next.notice !== null) await show(next.notice);
  } catch {
    // storage or the service went away; the next poll tries again
  }
}

// Once per call: a problem the relay has reported for more than 20 s. A click brings the call's tab to the front.
const HEALTH_NOTIFIED_LIMIT = 50;
const warnSince = new Map<number, number>(); // tab -> first "warn" of the current run
const healthPending = new Set<string>();
async function notifyHealth(call: string, problem: string | null, tabId: number, windowId: number | undefined): Promise<void> {
  if (healthPending.has(call)) return;
  healthPending.add(call);
  try {
    const stored = (await chrome.storage.session.get(["healthNotified", "notifiedTabs"])) as { healthNotified?: unknown; notifiedTabs?: unknown };
    const notified = Array.isArray(stored.healthNotified) ? (stored.healthNotified as string[]) : [];
    if (notified.includes(call)) return;
    const notice = healthNotice(call, isProblem(problem) ? problem : null);
    const tabs = typeof stored.notifiedTabs === "object" && stored.notifiedTabs !== null ? (stored.notifiedTabs as Record<string, unknown>) : {};
    const keptTabs = Object.fromEntries(Object.entries(tabs).slice(-HEALTH_NOTIFIED_LIMIT + 1));
    await chrome.storage.session.set({
      healthNotified: [...notified, call].slice(-HEALTH_NOTIFIED_LIMIT),
      notifiedTabs: { ...keptTabs, [notice.id]: { tabId, windowId } },
    });
    await show(notice);
  } catch {
    // session storage unavailable: better no notification than one per heartbeat
  } finally {
    healthPending.delete(call);
  }
}

chrome.notifications?.onClicked.addListener((id) => {
  void (async () => {
    if (id.startsWith("health:")) {
      const { notifiedTabs } = (await chrome.storage.session.get("notifiedTabs")) as { notifiedTabs?: Record<string, { tabId?: number; windowId?: number }> };
      const target = notifiedTabs?.[id];
      if (typeof target?.tabId === "number") await chrome.tabs.update(target.tabId, { active: true });
      if (typeof target?.windowId === "number") await chrome.windows.update(target.windowId, { focused: true });
    } else if (id === RELOAD_NOTICE) {
      await chrome.tabs.create({ url: EXTENSIONS_PAGE });
    } else if (id.startsWith("call:") || id === "calls:more") {
      const call = id.startsWith("call:") ? id.slice(5) : "";
      const hash = CALL_ID.test(call) ? `#${encodeURIComponent(call)}` : "";
      await chrome.tabs.create({ url: chrome.runtime.getURL(`meetings.html${hash}`) });
    }
  })().catch(() => undefined).finally(() => chrome.notifications.clear(id, () => void chrome.runtime.lastError));
});

// When the service runs another build (an update, a rebuild), the extension reloads itself onto it - but never while a
// call is being recorded, because an update interrupts in-flight batches, and at most MAX_RELOADS times per target
// build, spaced out (a worker's check as it starts waits for the alarm after a recent attempt): then it stops and asks
// the user to reload it by hand (reload-guard.ts).
let checkingBuild: Promise<void> | null = null;
function checkBuild(): Promise<void> {
  checkingBuild ??= (async () => {
    if (!(await serviceIsOurs())) return;
    const { lastCallAt } = (await chrome.storage.session.get("lastCallAt")) as { lastCallAt?: number };
    if (typeof lastCallAt === "number" && Date.now() - lastCallAt < 60_000) return;
    const response = await fetch(`${__GMC_SERVICE_ORIGIN__}${ROUTES.build}`, { headers: auth, signal: AbortSignal.timeout(3000) });
    if (!response.ok) return;
    const { build: target } = (await response.json()) as { build?: unknown };
    if (typeof target !== "string" || target === "") return;
    const stored = ((await chrome.storage.local.get(RELOAD_GUARD_KEY)) as Record<string, unknown>)[RELOAD_GUARD_KEY];
    const plan = planReload(stored, __GMC_BUILD__, target, Date.now());
    if (plan.guard === null) {
      if (stored !== undefined) await chrome.storage.local.remove(RELOAD_GUARD_KEY); // landed, or the service went back
      return;
    }
    if (plan.action === "wait") return; // too soon after the previous attempt: the next alarm tries again
    if (JSON.stringify(plan.guard) !== JSON.stringify(stored)) await chrome.storage.local.set({ [RELOAD_GUARD_KEY]: plan.guard });
    if (plan.action === "reload") chrome.runtime.reload(); // counted above: the attempt outlives the reload
    else if (plan.notify) await show(reloadNotice());
  })().catch(() => undefined).finally(() => { checkingBuild = null; }); // service down: nothing to compare against
  return checkingBuild;
}

// A worker running under another manifest than the one built with it (Chrome re-enabled the extension with the old
// manifest cached, while worker.js is already new): it matches the service's build, so checkBuild never reloads it, and
// the extensions page keeps showing the old name and version. One reload per build reads both from disk again; never
// within a minute of a recorded call, like every reload (reload-guard.ts).
let checkingManifest: Promise<void> | null = null;
function checkManifest(): Promise<void> {
  checkingManifest ??= (async () => {
    const manifest = typeof chrome.runtime.getManifest === "function" ? (chrome.runtime.getManifest() as { name?: unknown; version?: unknown }) : null;
    const mismatch = manifestMismatch(manifest, __GMC_BUILD__);
    const stored = ((await chrome.storage.local.get(MANIFEST_GUARD_KEY)) as Record<string, unknown>)[MANIFEST_GUARD_KEY];
    const plan = planManifestReload(stored, __GMC_BUILD__, mismatch, Date.now());
    if (plan.guard === null) {
      if (stored !== undefined) await chrome.storage.local.remove(MANIFEST_GUARD_KEY); // the manifest matches (again)
      return;
    }
    if (plan.action !== "reload") return; // tried once for this build: a manual reload of the extension heals it
    const { lastCallAt } = (await chrome.storage.session.get("lastCallAt")) as { lastCallAt?: number };
    if (typeof lastCallAt === "number" && Date.now() - lastCallAt < 60_000) return;
    await chrome.storage.local.set({ [MANIFEST_GUARD_KEY]: plan.guard });
    chrome.runtime.reload(); // counted above: the attempt outlives the reload
  })().catch(() => undefined).finally(() => { checkingManifest = null; });
  return checkingManifest;
}

// Chrome does not re-inject content scripts into open tabs after an update. The page realm of an open Meet tab
// survives the update, so a fresh relay is enough to resume a call in progress. Only an install or an update of the
// extension leaves open tabs without a live relay: after a Chrome update the restored tabs already run the manifest's,
// and a second one would be refused by the page realm and report the call as not captured.
chrome.runtime.onInstalled.addListener(({ reason }: { reason: string }) => {
  if (reason !== "install" && reason !== "update") return;
  void chrome.storage.local.remove(OLD_SEEN_CALLS).catch(() => undefined); // superseded by SEEN_CALLS
  void chrome.tabs.query({ url: "https://meet.google.com/*" }).then((tabs) => {
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      void chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, world: "ISOLATED", files: ["isolated.js"] }).catch(() => undefined);
    }
  });
});

chrome.alarms.create("build-check", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "build-check") return;
  void checkManifest();
  void checkBuild();
  void checkCalls();
  void checkDisk();
});
void checkManifest();
void checkBuild();
void checkCalls();
void checkDisk();
