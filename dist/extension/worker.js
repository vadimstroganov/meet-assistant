(() => {
  // src/recorder/wire-contract.ts
  var SERVICE_PROOF_SALT = "gmc2:";
  var serviceProofInput = (nonce) => `${SERVICE_PROOF_SALT}${nonce}`;
  var META_HEADER = "x-gmc-meta";
  var BUILD_HEADER = "x-ma-build";
  var ROUTES = {
    hello: "/v2/hello",
    build: "/v2/build",
    status: "/v2/status",
    calls: "/v2/calls",
    event: "/v2/event",
    pcm: "/v2/pcm",
    updateCheck: "/v2/update/check",
    updateActivate: "/v2/update/activate",
    updateInstall: "/v2/update/install",
    aiResume: "/v2/ai/resume",
    sttRetry: "/v2/stt/retry",
    configReload: "/v2/config/reload",
    storeRetry: "/v2/store/retry",
    callGroup: "/v2/group",
    callNotes: "/v2/notes"
  };
  var GUARDED_PREFIX = "/v2/guarded/";
  var V2_PREFIX = "/v2/";
  var guardedRoute = (path) => GUARDED_PREFIX + path.slice(V2_PREFIX.length);
  var callPath = (id, action) => `${ROUTES.calls}/${encodeURIComponent(id)}${action === undefined ? "" : `/${action}`}`;
  // extension/src/shared.ts
  var START_COMMAND = "meet-assistant start";
  var EXTENSIONS_PAGE = "chrome://extensions";
  var CALL_ID = /^[a-z0-9-]{1,80}(~\d{1,4})?$/;
  var TITLE_MAX = 200;
  function callTitle(value) {
    if (typeof value !== "string")
      return null;
    const title = value.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
    const length = [...title].length;
    return length >= 1 && length <= TITLE_MAX ? title : null;
  }
  var LANGUAGES = [
    { code: "ru", name: "Русский", captions: "ru-RU", script: "Cyrillic" },
    { code: "en", name: "English", captions: "en-US", script: "Latin" }
  ];
  var DEFAULT_LANGUAGE_KEY = "defaultLanguage";
  function callLanguage(value) {
    return LANGUAGES.find((l) => l.code === value)?.code ?? null;
  }
  function validMembershipGuard(value) {
    if (typeof value !== "object" || value === null)
      return false;
    const { count, digest } = value;
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0 && typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest);
  }

  // extension/src/notify.ts
  var TERMINAL = new Set(["ready", "failed", "empty"]);
  var KEEP_CALLS = 300;
  var PER_POLL = 3;
  var EMPTY_WORTH_MS = 120000;
  var HEALTH_AFTER_MS = 20000;
  var DISK_REARM_BYTES = 8000000000;
  var callKey = (c) => `${c.id.replace(/~\d+$/u, "")}#${c.part}`;
  function isSeen(value) {
    if (typeof value !== "object" || value === null)
      return false;
    const v = value;
    return typeof v.primedAt === "number" && typeof v.calls === "object" && v.calls !== null;
  }
  function diffCalls(seen, calls, now) {
    const next = { primedAt: seen?.primedAt ?? now, calls: { ...seen?.calls } };
    const notify = [];
    const covered = new Map;
    for (const before of Object.values(seen?.calls ?? {})) {
      if (!before.covered)
        continue;
      for (const id of before.covered.parts)
        covered.set(id, Math.max(before.covered.through, covered.get(id) ?? 0));
    }
    for (const c of calls) {
      const pagePart = callKey(c);
      const previously = next.calls[pagePart];
      const key = previously && previously.at !== c.startedAt ? `${pagePart}@${c.startedAt}` : pagePart;
      const before = seen?.calls[key];
      const end = c.endedAt ?? c.startedAt;
      const terminal = TERMINAL.has(c.status) && (c.status !== "empty" || (c.durationMs ?? 0) >= EMPTY_WORTH_MS && c.participants.length > 0);
      const wasFinal = before !== undefined && before.at === c.startedAt && (before.final ?? TERMINAL.has(before.status));
      const wasCovered = (covered.get(c.id) ?? -Infinity) >= end;
      const coverage = terminal && c.parts ? { parts: c.parts, through: end } : before?.covered;
      next.calls[key] = { status: c.status, at: c.startedAt, final: terminal || wasFinal || wasCovered, ...coverage && { covered: coverage } };
      if (seen === null || !terminal || wasFinal || wasCovered || before === undefined && end < seen.primedAt)
        continue;
      notify.push(c);
    }
    const recent = Object.entries(next.calls).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP_CALLS);
    return { seen: { primedAt: next.primedAt, calls: Object.fromEntries(recent) }, notify };
  }
  function callNotices(calls) {
    if (calls.length <= PER_POLL)
      return calls.map(callNotice);
    const rest = calls.length - (PER_POLL - 1);
    const title = `${rest} more ${rest === 1 ? "meeting" : "meetings"} processed`;
    return [...calls.slice(0, PER_POLL - 1).map(callNotice), { id: "calls:more", title, message: "Find them in My meetings." }];
  }
  function callNotice(c) {
    const id = `call:${c.id}`;
    const title = `“${c.title}”`;
    const length = duration(c.durationMs);
    const named = [title, length, c.parts && `${c.parts.length} recordings`].filter(Boolean).join(", ");
    if (c.status === "ready")
      return { id, title: "Transcript ready", message: named };
    if (c.status === "failed" && c.parts && c.turns > 0)
      return { id, title: "Some recordings couldn't be transcribed", message: named };
    if (c.status === "failed")
      return { id, title: "Couldn't prepare the transcript", message: `${title}. The audio is saved and won't be deleted automatically.` };
    return { id, title: "No speech found in the call", message: `${named}. If people were talking, their audio didn't reach the recorder.` };
  }
  var PROBLEM = {
    no_page: "This call isn't being recorded: the tab was opened before the extension was turned on. Reload it and rejoin the call.",
    no_audio: "No audio is coming from the Meet tab. Reload the tab and rejoin the call.",
    remote_silent: "Captions are coming in, but the other participants' audio isn't. Reload the Meet tab and rejoin the call.",
    service_down: `The recording service isn't responding, and the tab can hold the call for only a few minutes. Run ${START_COMMAND} in a terminal.`,
    disk_full: "The disk is full, and the tab can hold the call for only a few minutes. Free up space."
  };
  function healthNotice(call, problem) {
    return { id: `health:${call}`, title: "Problem recording the call", message: problem === null ? "Open the Meet tab and the extension to see what's wrong." : PROBLEM[problem] };
  }
  function reloadNotice() {
    return {
      id: RELOAD_NOTICE,
      title: "Reload Meet Assistant",
      message: `Chrome didn't switch to the extension's new version. Open ${EXTENSIONS_PAGE} and reload Meet Assistant.`
    };
  }
  var RELOAD_NOTICE = "extension:reload";
  function diskCheck(warned, disk) {
    if (disk === null)
      return { warned, notice: null };
    if (disk.state !== "ok") {
      if (warned)
        return { warned, notice: null };
      return { warned: true, notice: { id: "disk:low", title: "Low disk space", message: `${gigabytes(disk.free)} GB left. New calls may not be recorded in full.` } };
    }
    return { warned: warned && disk.free <= DISK_REARM_BYTES, notice: null };
  }
  var gigabytes = (bytes) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(bytes / 1e9);
  function duration(ms) {
    if (ms === null || !Number.isFinite(ms) || ms < 0)
      return null;
    const minutes = Math.round(ms / 60000);
    if (minutes < 1)
      return "under 1 min";
    if (minutes < 60)
      return `${minutes} min`;
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
  }

  // extension/src/reload-guard.ts
  var RELOAD_GUARD_KEY = "reloadGuard";
  var MAX_RELOADS = 3;
  var RELOAD_SPACING_MS = 30000;
  function isReloadGuard(value) {
    if (typeof value !== "object" || value === null)
      return false;
    const v = value;
    return typeof v.target === "string" && typeof v.attempts === "number" && Number.isInteger(v.attempts) && v.attempts >= 0 && (v.lastAttemptAt === undefined || typeof v.lastAttemptAt === "number" && Number.isFinite(v.lastAttemptAt));
  }
  function planReload(stored, running, target, now = Date.now()) {
    if (target === running)
      return { action: "none", guard: null, notify: false };
    const guard = isReloadGuard(stored) && stored.target === target ? stored : { target, attempts: 0 };
    const last = guard.lastAttemptAt;
    if (guard.attempts < MAX_RELOADS) {
      if (last !== undefined && now >= last && now - last < RELOAD_SPACING_MS)
        return { action: "wait", guard, notify: false };
      return { action: "reload", guard: { target, attempts: guard.attempts + 1, lastAttemptAt: now }, notify: false };
    }
    return {
      action: "stuck",
      guard: { target, attempts: guard.attempts, ...last !== undefined ? { lastAttemptAt: last } : {}, notified: true },
      notify: guard.notified !== true
    };
  }
  function reloadStuck(stored, running) {
    return isReloadGuard(stored) && stored.target !== running && stored.attempts >= MAX_RELOADS;
  }
  var MANIFEST_GUARD_KEY = "manifestReload";
  var EXTENSION_NAME = "Meet Assistant";
  function manifestVersionOf(build) {
    const match = /^(\d+(?:\.\d+){0,3})(?:-[0-9A-Za-z.]+)?-[0-9a-f]{8}$/.exec(build);
    return match === null ? null : match[1].split(".").map((part) => String(Math.min(65535, Number(part)))).join(".");
  }
  function manifestMismatch(manifest, build) {
    if (manifest === null)
      return null;
    if (typeof manifest.name === "string" && manifest.name !== EXTENSION_NAME)
      return `the manifest is "${manifest.name}"`;
    const wanted = manifestVersionOf(build);
    if (wanted !== null && typeof manifest.version === "string" && manifest.version !== wanted)
      return `the manifest is ${manifest.version}, the worker ${wanted}`;
    return null;
  }
  function planManifestReload(stored, build, mismatch, now = Date.now()) {
    if (mismatch === null)
      return { action: "none", guard: null };
    const guard = isReloadGuard(stored) && stored.target === build ? stored : { target: build, attempts: 0 };
    if (guard.attempts >= 1)
      return { action: "gave_up", guard };
    return { action: "reload", guard: { target: build, attempts: 1, lastAttemptAt: now } };
  }

  // extension/src/build-header.ts
  var BUILD_ID_MAX = 128;
  var HEADER_SAFE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/u;
  function buildHeaders(build) {
    return build.length <= BUILD_ID_MAX && HEADER_SAFE.test(build) ? { [BUILD_HEADER]: build } : {};
  }

  // extension/src/worker.ts
  var build = buildHeaders("__MA_TEMPLATE_BUILD__");
  var auth = { authorization: `Bearer ${"__MA_TEMPLATE_TOKEN__"}`, ...build };
  async function hmacHex(message) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("__MA_TEMPLATE_TOKEN__"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
    return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  var verifiedUntil = 0;
  async function serviceIsOurs() {
    if (Date.now() < verifiedUntil)
      return true;
    try {
      const nonce = crypto.randomUUID();
      const response = await fetch(`${"__MA_TEMPLATE_ORIGIN__"}${ROUTES.hello}?nonce=${nonce}`, { headers: build, signal: AbortSignal.timeout(3000) });
      const { proof } = await response.json();
      if (proof !== await hmacHex(serviceProofInput(nonce)))
        return false;
      verifiedUntil = Date.now() + 60000;
      return true;
    } catch {
      return false;
    }
  }
  function fromBase64(text) {
    const native = Uint8Array.fromBase64;
    if (typeof native === "function")
      return native(text);
    const binary = atob(text);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0;i < binary.length; i++)
      bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function pcmRequest(meta, body) {
    return { method: "POST", headers: { ...auth, "content-type": "application/octet-stream", [META_HEADER]: JSON.stringify(meta) }, body };
  }
  async function post(message) {
    if (!await serviceIsOurs())
      return { ok: false, error: "offline" };
    try {
      const send = (init) => fetch(`${"__MA_TEMPLATE_ORIGIN__"}${message.type === "event" ? ROUTES.event : ROUTES.pcm}`, { ...init, signal: AbortSignal.timeout(1e4) });
      let response;
      if (message.type === "event") {
        response = await send({ method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(message) });
      } else {
        const { pcm64, ...meta } = message;
        const zero = meta.zero === true;
        response = await send(pcmRequest(meta, zero ? new Uint8Array(0) : fromBase64(pcm64 ?? "")));
        if (zero && response.status === 400 && typeof meta.samples === "number" && Number.isInteger(meta.samples) && meta.samples > 0 && meta.samples <= 160000) {
          const { zero: _zero, ...full } = meta;
          response = await send(pcmRequest(full, new Uint8Array(meta.samples * 2)));
        }
      }
      if (response.ok)
        return { ok: true };
      return { ok: false, error: response.status === 507 ? "disk_full" : "failed" };
    } catch {
      verifiedUntil = 0;
      return { ok: false, error: "offline" };
    }
  }
  function badge(call) {
    try {
      call().catch(() => {
        return;
      });
    } catch {}
  }
  var BADGE_TITLE = "Meet Assistant";
  var PROBLEM_TITLE = {
    no_page: "the call in this tab isn't being recorded; reload the tab",
    no_audio: "no audio from the tab",
    remote_silent: "can't hear the other participants",
    service_down: "the service isn't responding; the call is waiting in the tab",
    disk_full: "the disk is full; the call is waiting in the tab"
  };
  var isProblem = (value) => typeof value === "string" && Object.hasOwn(PROBLEM_TITLE, value);
  var badgeTimers = new Map;
  var badgeAt = new Map;
  var badgeShown = new Map;
  function setTabBadge(tabId, state, problem, at, doc = "") {
    if (at < (badgeAt.get(tabId) ?? 0))
      return;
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
    badgeTimers.set(tabId, setTimeout(() => clearTabBadge(tabId), 15000));
  }
  function clearTabBadge(tabId) {
    clearTimeout(badgeTimers.get(tabId));
    badgeTimers.delete(tabId);
    badgeShown.delete(tabId);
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
  var callSeenAt = 0;
  function noteCall() {
    if (Date.now() - callSeenAt < 5000)
      return;
    callSeenAt = Date.now();
    chrome.storage.session.set({ lastCallAt: callSeenAt }).catch(() => {
      return;
    });
  }
  function onBadge(m, sender) {
    const tabId = sender.tab?.id;
    if (tabId === undefined || sender.frameId !== 0)
      return;
    if (m.state !== "rec" && m.state !== "warn" && m.state !== "off")
      return;
    const at = typeof m.at === "number" ? m.at : Date.now();
    const problem = typeof m.problem === "string" ? m.problem : null;
    const doc = sender.documentId ?? (typeof m.call === "string" ? m.call : "");
    setTabBadge(tabId, m.state, problem, at, doc);
    if (m.state !== "off")
      noteCall();
    if (m.state !== "warn") {
      warnSince.delete(tabId);
      return;
    }
    const since = warnSince.get(tabId) ?? at;
    warnSince.set(tabId, since);
    if (at - since > HEALTH_AFTER_MS && typeof m.call === "string")
      notifyHealth(m.call, problem, tabId, sender.tab?.windowId);
  }
  var fromExtensionPage = (sender) => sender.id === chrome.runtime.id && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
  var failure = (error) => ({ ok: false, error });
  async function api(path, as, init = {}) {
    if (!await serviceIsOurs())
      return failure("offline");
    let response;
    try {
      response = await fetch(`${"__MA_TEMPLATE_ORIGIN__"}${path}`, { ...init, headers: { ...auth, ...init.headers }, signal: AbortSignal.timeout(15000) });
    } catch {
      verifiedUntil = 0;
      return failure("offline");
    }
    const guarded = path.startsWith(GUARDED_PREFIX);
    if (guarded && response.status === 404)
      return failure("changed");
    const jsonError = response.headers.get("content-type")?.includes("application/json");
    if (!response.ok && (guarded || jsonError || [ROUTES.callGroup, ROUTES.callNotes].some((route) => route === path))) {
      const body = jsonError ? await response.json().catch(() => null) : { error: await response.text().catch(() => "") };
      const error = response.status === 409 ? "busy" : response.status === 412 ? "changed" : response.status === 404 ? "not_found" : response.status === 400 ? "bad_request" : "failed";
      return { ok: false, error, ...typeof body?.error === "string" && body.error && { reason: body.error } };
    }
    if (response.status === 404)
      return failure("not_found");
    if (response.status === 400)
      return failure("bad_request");
    if (response.status === 409)
      return failure("busy");
    if (response.status === 412)
      return failure("changed");
    if (!response.ok)
      return failure("failed");
    try {
      return { ok: true, data: as === "json" ? await response.json() : await response.text() };
    } catch {
      return failure("failed");
    }
  }
  function isStatus(value) {
    if (typeof value !== "object" || value === null)
      return false;
    const disk = value.disk;
    return disk === null || typeof disk === "object" && typeof disk.free === "number" && typeof disk.state === "string";
  }
  async function serviceStatus() {
    const reply = await api(ROUTES.status, "json");
    if (!reply.ok || !isStatus(reply.data))
      return null;
    await rememberLanguage(reply.data.language);
    return reply.data;
  }
  async function groupedQuery(separator = "?") {
    return (await serviceStatus())?.meetingGuards === 1 ? `${separator}groups=1` : "";
  }
  var languageKept = null;
  async function rememberLanguage(value) {
    const language = callLanguage(value);
    if (language === null || language === languageKept)
      return;
    try {
      const stored = await chrome.storage.local.get(DEFAULT_LANGUAGE_KEY);
      if (stored[DEFAULT_LANGUAGE_KEY] !== language)
        await chrome.storage.local.set({ [DEFAULT_LANGUAGE_KEY]: language });
      languageKept = language;
    } catch {}
  }
  async function stuckReload() {
    try {
      const stored = await chrome.storage.local.get(RELOAD_GUARD_KEY);
      return reloadStuck(stored[RELOAD_GUARD_KEY], "__MA_TEMPLATE_BUILD__");
    } catch {
      return false;
    }
  }
  async function onUi(m) {
    if (m.ui === "service") {
      const ok = await serviceIsOurs();
      const [status, stuck] = await Promise.all([ok ? serviceStatus() : null, stuckReload()]);
      return { ok: true, data: { state: ok ? "ok" : "offline", build: "__MA_TEMPLATE_BUILD__", status, stuckReload: stuck } };
    }
    if (m.ui === "calls") {
      const limit = typeof m.limit === "number" && Number.isFinite(m.limit) ? Math.min(200, Math.max(1, Math.floor(m.limit))) : 50;
      const reply = await api(`${ROUTES.calls}?limit=${limit}${await groupedQuery("&")}`, "json");
      return reply.ok ? { ok: true, data: reply.data.calls ?? [] } : reply;
    }
    if (m.ui === "update")
      return api(ROUTES.updateInstall, "json", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (m.ui === "ai.resume")
      return api(ROUTES.aiResume, "json", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (typeof m.id !== "string" || !CALL_ID.test(m.id))
      return failure("bad_request");
    const path = callPath(m.id);
    if (m.ui === "call")
      return api(`${path}${await groupedQuery()}`, "json");
    if (m.ui === "markdown")
      return api(`${path}/markdown${await groupedQuery()}`, "text");
    if (m.startedAt !== undefined && (typeof m.startedAt !== "number" || !Number.isFinite(m.startedAt)))
      return failure("bad_request");
    if (m.parts !== undefined)
      return failure("changed");
    if (m.guard !== undefined && !validMembershipGuard(m.guard))
      return failure("bad_request");
    const startedAt = typeof m.startedAt === "number" ? Math.round(m.startedAt) : undefined;
    const guard = validMembershipGuard(m.guard) ? m.guard : undefined;
    if (guard) {
      const status = await serviceStatus();
      if (status === null)
        return failure("offline");
      if (status.meetingGuards !== 1)
        return failure("changed");
    }
    const confirmation = { startedAt, guard };
    const mutation = (url) => guard ? guardedRoute(url) : url;
    const post2 = (url, body) => api(mutation(url), "json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (m.ui === "group") {
      if (!guard || m.action !== "split" && (m.action !== "merge" || !validMembershipGuard(m.previousGuard)) || typeof m.previousId !== "string" || !CALL_ID.test(m.previousId))
        return failure("bad_request");
      return post2(ROUTES.callGroup, { id: m.id, action: m.action, previousId: m.previousId, previousGuard: m.previousGuard, ...confirmation });
    }
    if (m.ui === "notes")
      return guard ? post2(ROUTES.callNotes, { id: m.id, ...confirmation }) : failure("bad_request");
    if (m.ui === "rename") {
      const title = callTitle(m.title);
      if (title === null)
        return failure("bad_request");
      return post2(`${path}/title`, { title, ...confirmation });
    }
    if (m.ui === "delete") {
      const query = new URLSearchParams;
      if (startedAt !== undefined)
        query.set("startedAt", String(startedAt));
      if (guard) {
        query.set("count", String(guard.count));
        query.set("digest", guard.digest);
      }
      const url = mutation(path);
      return api(query.size ? `${url}?${query}` : url, "json", { method: "DELETE" });
    }
    return failure("bad_request");
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || typeof message !== "object" || message === null)
      return false;
    const m = message;
    if (typeof m.ui === "string") {
      if (!fromExtensionPage(sender))
        return false;
      onUi(m).then(reply, () => reply(failure("failed")));
      return true;
    }
    const tabId = sender.tab?.id;
    if (typeof m.control === "string") {
      if (tabId === undefined)
        return false;
      if (m.control === "badge")
        onBadge(m, sender);
      else if (m.control === "badge.clear" && sender.frameId === 0)
        setTabBadge(tabId, "off", null, Date.now());
      else if (m.control === "frames.record" && typeof m.on === "boolean")
        chrome.tabs.sendMessage(tabId, { frames: "record", on: m.on }).catch(() => {
          return;
        });
      return false;
    }
    const wire = message;
    if (wire.type !== "event" && wire.type !== "pcm")
      return false;
    post(wire).then(reply, () => reply({ ok: false, error: "failed" }));
    return true;
  });
  function show(notice) {
    return new Promise((resolve) => {
      try {
        chrome.notifications.create(notice.id, {
          type: "basic",
          iconUrl: chrome.runtime.getURL("img/icon-128.png"),
          title: notice.title,
          message: notice.message,
          silent: true,
          priority: 0
        }, () => resolve(void chrome.runtime.lastError));
      } catch {
        resolve();
      }
    });
  }
  var SEEN_CALLS = "seenCalls2";
  var OLD_SEEN_CALLS = "seenCalls";
  var checkingCalls = null;
  function checkCalls() {
    checkingCalls ??= (async () => {
      const reply = await api(`${ROUTES.calls}?limit=20${await groupedQuery("&")}`, "json");
      const calls = reply.ok ? reply.data.calls : undefined;
      if (!Array.isArray(calls))
        return;
      const stored = await chrome.storage.local.get(SEEN_CALLS);
      const before = stored[SEEN_CALLS];
      const { seen, notify } = diffCalls(isSeen(before) ? before : null, calls, Date.now());
      await chrome.storage.local.set({ [SEEN_CALLS]: seen });
      for (const notice of callNotices(notify))
        await show(notice);
    })().catch(() => {
      return;
    }).finally(() => {
      checkingCalls = null;
    });
    return checkingCalls;
  }
  async function checkDisk() {
    try {
      const status = await serviceStatus();
      if (status === null)
        return;
      const { diskWarned } = await chrome.storage.local.get("diskWarned");
      const next = diskCheck(diskWarned === true, status.disk);
      if (next.warned !== (diskWarned === true))
        await chrome.storage.local.set({ diskWarned: next.warned });
      if (next.notice !== null)
        await show(next.notice);
    } catch {}
  }
  var HEALTH_NOTIFIED_LIMIT = 50;
  var warnSince = new Map;
  var healthPending = new Set;
  async function notifyHealth(call, problem, tabId, windowId) {
    if (healthPending.has(call))
      return;
    healthPending.add(call);
    try {
      const stored = await chrome.storage.session.get(["healthNotified", "notifiedTabs"]);
      const notified = Array.isArray(stored.healthNotified) ? stored.healthNotified : [];
      if (notified.includes(call))
        return;
      const notice = healthNotice(call, isProblem(problem) ? problem : null);
      const tabs = typeof stored.notifiedTabs === "object" && stored.notifiedTabs !== null ? stored.notifiedTabs : {};
      const keptTabs = Object.fromEntries(Object.entries(tabs).slice(-HEALTH_NOTIFIED_LIMIT + 1));
      await chrome.storage.session.set({
        healthNotified: [...notified, call].slice(-HEALTH_NOTIFIED_LIMIT),
        notifiedTabs: { ...keptTabs, [notice.id]: { tabId, windowId } }
      });
      await show(notice);
    } catch {} finally {
      healthPending.delete(call);
    }
  }
  chrome.notifications?.onClicked.addListener((id) => {
    (async () => {
      if (id.startsWith("health:")) {
        const { notifiedTabs } = await chrome.storage.session.get("notifiedTabs");
        const target = notifiedTabs?.[id];
        if (typeof target?.tabId === "number")
          await chrome.tabs.update(target.tabId, { active: true });
        if (typeof target?.windowId === "number")
          await chrome.windows.update(target.windowId, { focused: true });
      } else if (id === RELOAD_NOTICE) {
        await chrome.tabs.create({ url: EXTENSIONS_PAGE });
      } else if (id.startsWith("call:") || id === "calls:more") {
        const call = id.startsWith("call:") ? id.slice(5) : "";
        const hash = CALL_ID.test(call) ? `#${encodeURIComponent(call)}` : "";
        await chrome.tabs.create({ url: chrome.runtime.getURL(`meetings.html${hash}`) });
      }
    })().catch(() => {
      return;
    }).finally(() => chrome.notifications.clear(id, () => void chrome.runtime.lastError));
  });
  var checkingBuild = null;
  function checkBuild() {
    checkingBuild ??= (async () => {
      if (!await serviceIsOurs())
        return;
      const { lastCallAt } = await chrome.storage.session.get("lastCallAt");
      if (typeof lastCallAt === "number" && Date.now() - lastCallAt < 60000)
        return;
      const response = await fetch(`${"__MA_TEMPLATE_ORIGIN__"}${ROUTES.build}`, { headers: auth, signal: AbortSignal.timeout(3000) });
      if (!response.ok)
        return;
      const { build: target } = await response.json();
      if (typeof target !== "string" || target === "")
        return;
      const stored = (await chrome.storage.local.get(RELOAD_GUARD_KEY))[RELOAD_GUARD_KEY];
      const plan = planReload(stored, "__MA_TEMPLATE_BUILD__", target, Date.now());
      if (plan.guard === null) {
        if (stored !== undefined)
          await chrome.storage.local.remove(RELOAD_GUARD_KEY);
        return;
      }
      if (plan.action === "wait")
        return;
      if (JSON.stringify(plan.guard) !== JSON.stringify(stored))
        await chrome.storage.local.set({ [RELOAD_GUARD_KEY]: plan.guard });
      if (plan.action === "reload")
        chrome.runtime.reload();
      else if (plan.notify)
        await show(reloadNotice());
    })().catch(() => {
      return;
    }).finally(() => {
      checkingBuild = null;
    });
    return checkingBuild;
  }
  var checkingManifest = null;
  function checkManifest() {
    checkingManifest ??= (async () => {
      const manifest = typeof chrome.runtime.getManifest === "function" ? chrome.runtime.getManifest() : null;
      const mismatch = manifestMismatch(manifest, "__MA_TEMPLATE_BUILD__");
      const stored = (await chrome.storage.local.get(MANIFEST_GUARD_KEY))[MANIFEST_GUARD_KEY];
      const plan = planManifestReload(stored, "__MA_TEMPLATE_BUILD__", mismatch, Date.now());
      if (plan.guard === null) {
        if (stored !== undefined)
          await chrome.storage.local.remove(MANIFEST_GUARD_KEY);
        return;
      }
      if (plan.action !== "reload")
        return;
      const { lastCallAt } = await chrome.storage.session.get("lastCallAt");
      if (typeof lastCallAt === "number" && Date.now() - lastCallAt < 60000)
        return;
      await chrome.storage.local.set({ [MANIFEST_GUARD_KEY]: plan.guard });
      chrome.runtime.reload();
    })().catch(() => {
      return;
    }).finally(() => {
      checkingManifest = null;
    });
    return checkingManifest;
  }
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason !== "install" && reason !== "update")
      return;
    chrome.storage.local.remove(OLD_SEEN_CALLS).catch(() => {
      return;
    });
    chrome.tabs.query({ url: "https://meet.google.com/*" }).then((tabs) => {
      for (const tab of tabs) {
        if (tab.id === undefined)
          continue;
        chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, world: "ISOLATED", files: ["isolated.js"] }).catch(() => {
          return;
        });
      }
    });
  });
  chrome.alarms.create("build-check", { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== "build-check")
      return;
    checkManifest();
    checkBuild();
    checkCalls();
    checkDisk();
  });
  checkManifest();
  checkBuild();
  checkCalls();
  checkDisk();
})();
