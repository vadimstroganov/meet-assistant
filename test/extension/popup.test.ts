// The popup, driven through the real popup.ts in happy-dom: chrome.* answers like a Meet tab's relay and the worker,
// and records what the popup asks the tab. Its language picker, the consent line, the service's own notes (warnings.ts)
// on the call card and under the centred hero, the offline states, and how many recent calls fit under each hero
// within Chrome's 600 px.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const win = new Window({ url: "chrome-extension://test/popup.html" });
const doc = win.document as unknown as Document;
doc.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/u.exec(readFileSync(join(import.meta.dir, "../../extension/ui/popup.html"), "utf8"))![1]!.replace(/<script[\s\S]*?<\/script>/gu, "");
(win as any).close = () => undefined; // the popup closes itself after opening a tab
// Put back after these tests: other files in the same run use Bun's own globals.
const globals = { window: win, document: doc, location: win.location };
const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, (globalThis as any)[k]]));
Object.assign(globalThis, globals);

const minute = 60_000;
const state: Record<string, unknown> = {
  phase: "in_call", code: "abc-defg-hij", title: "Weekly sync", language: "ru", joinedAt: Date.now() - 5 * minute, recording: true,
  recordingSince: Date.now() - 5 * minute, participants: [{ name: "Anna Test", present: true }], autoCapture: true, service: "ok",
  health: { problem: null, since: null, lost: 0 },
};
// What the worker answers to { ui: "service" }: a service with no /v2/status first; tests below change it.
const okStatus = { disk: { free: 180e9, total: 500e9, state: "ok" }, apiKey: true, finishing: { current: null, queued: 0 } };
let service: Record<string, unknown> = { state: "ok", build: "test", status: null };
let recentCalls: unknown[] = [];
let updates = 0; // how often the popup asked the service to update
let updateReply: Record<string, unknown> = { state: "started", step: "checking" };
// What the worker answers to "check AI notes now" (POST /v2/ai/resume); a test holds it to see the popup wait.
let aiResume: () => Promise<unknown> = async () => ({ ok: true, data: { ok: true } });
let aiChecks = 0;
let activeUrl = "https://meet.google.com/abc-defg-hij"; // the tab in front
const asked: Record<string, unknown>[] = [];
const opened: string[] = [];
(globalThis as any).chrome = {
  runtime: {
    id: "test",
    getURL: (p: string) => `/${p}`,
    getPlatformInfo: async () => ({ os: "mac", arch: "arm64", nacl_arch: "arm" }),
    getManifest: () => ({ version: "0.9.4" }),
    sendMessage: async (m: { ui: string }) => {
      if (m.ui === "update") { updates++; return { ok: true, data: updateReply }; }
      if (m.ui === "ai.resume") { aiChecks++; return aiResume(); }
      return m.ui === "service" ? { ok: true, data: structuredClone(service) } : m.ui === "calls" ? { ok: true, data: structuredClone(recentCalls) } : { ok: false, error: "bad_request" };
    },
  },
  tabs: {
    query: async () => [{ id: 7, url: activeUrl }],
    sendMessage: async (_id: number, m: Record<string, unknown>) => {
      asked.push(m);
      if (m.ui === "tab.language") Object.assign(state, { language: m.language, languageChosen: true });
      return structuredClone(state);
    },
    create: async ({ url }: { url: string }) => void opened.push(url),
    reload: async () => undefined,
  },
  storage: { local: { get: async () => ({ autoCapture: true }), set: async () => undefined } },
};

// The popup polls while it is open (the tab every 2 s, the service every 5 s): ten times faster here, and its timers
// are stopped once these tests are done.
const intervals: ReturnType<typeof setInterval>[] = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => {
  const id = realSetInterval(fn, Math.max(50, ms / 10));
  intervals.push(id);
  return id;
}) as typeof setInterval;
afterAll(() => {
  intervals.forEach((id) => clearInterval(id));
  globalThis.setInterval = realSetInterval;
  Object.assign(globalThis, saved);
});

await import("../../extension/ui/popup");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false, ms = 6000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const v = fn(); if (v) return v; }
  throw new Error("timed out");
}
const picker = () => doc.querySelector<HTMLSelectElement>('select[aria-label="Call language"]');

test("in a call the card offers the call's language, Russian first", async () => {
  const select = await until(() => doc.querySelector(".card") && picker());
  expect(select.value).toBe("ru");
  expect([...select.querySelectorAll("option")].map((o) => [o.value, o.textContent, o.getAttribute("lang")])).toEqual([["ru", "Русский", "ru"], ["en", "English", "en"]]);
  expect(select.closest(".state-row")).not.toBeNull();
  // The card around it speaks English.
  expect(doc.querySelector(".card .state-row")?.textContent).toStartWith("Recording");
  expect(doc.querySelector(".card .people > span:last-child")?.textContent).toBe("Anna");
});

test("the popup is branded Meet Assistant and reminds the user to tell participants, whatever the state", () => {
  expect(doc.querySelector(".bar .wordmark")?.textContent).toBe("Meet Assistant");
  expect(doc.querySelector("footer .consent")?.textContent).toBe("Always tell participants when you record.");
});

test("the brand row says which version runs: the extension's while the service does not say, then the service's", async () => {
  const version = () => doc.getElementById("version")!;
  await until(() => version().textContent === "v0.9.4" && !version().hidden);
  service = { state: "ok", build: "test", status: { ...okStatus, version: "0.9.5" } };
  try {
    await until(() => version().textContent === "v0.9.5");
    expect(version().querySelector(".version")?.getAttribute("title")).toBe("Service 0.9.5, extension 0.9.4.");
  } finally {
    service = { state: "ok", build: "test", status: null };
  }
  await until(() => version().textContent === "v0.9.4");
});

test("a newer release: the version becomes an Update button, which asks the service and then shows its progress in place", async () => {
  const version = () => doc.getElementById("version")!;
  const update = (extra: Record<string, unknown>) =>
    ({ state: "ok", build: "test", status: { ...okStatus, version: "0.9.4", update: { current: "0.9.4", available: "0.9.5", state: "available", selfUpdate: true, ...extra } } });
  service = update({});
  try {
    const button = await until(() => version().querySelector<HTMLButtonElement>("button.update-btn:not(.is-quiet)"));
    expect(button.textContent).toBe("Update");
    button.focus();
    button.click();
    await until(() => updates === 1 && version().textContent === "Checking");
    // The same button, now inert: the keyboard's place is kept.
    expect(version().querySelector("button")).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(doc.activeElement).toBe(button);
    service = update({ installing: { step: "waiting", version: "0.9.5", reason: "a call is recorded" } });
    await until(() => version().textContent === "Update ready");
    expect(button.title).toBe("The update to 0.9.5 installs as soon as no call is being recorded or processed (now: a call is recorded).");
  } finally {
    service = { state: "ok", build: "test", status: null };
  }
  await until(() => version().textContent === "v0.9.4");
});

test("a service that can't install by itself says how to update by hand instead of offering a button that never works", async () => {
  const version = () => doc.getElementById("version")!;
  const error = "0.9.5 is ready: no service restarts this daemon, so stop `meet-assistant daemon`, run `meet-assistant update`, then start the daemon again";
  service = { state: "ok", build: "test", status: { ...okStatus, version: "0.9.4", update: { current: "0.9.4", available: "0.9.5", state: "available", selfUpdate: false, error } } };
  const before = updates;
  try {
    await until(() => version().textContent === "Update in a terminal");
    const note = version().querySelector("button")!;
    expect(note.getAttribute("aria-disabled")).toBe("true");
    expect(note.title).toBe(error);
    note.click();
    await Bun.sleep(50);
    expect(updates).toBe(before);
  } finally {
    service = { state: "ok", build: "test", status: null };
  }
});

test("Update after a failed try (a warning, the same verb) shows the new attempt at once, in the same button", async () => {
  const version = () => doc.getElementById("version")!;
  const update = (installing: Record<string, unknown>) =>
    ({ state: "ok", build: "test", status: { ...okStatus, version: "0.9.4", update: { current: "0.9.4", available: "0.9.5", state: "error", selfUpdate: true, installing } } });
  service = update({ step: "failed", version: "0.9.5", error: "selftest failed" });
  const before = updates;
  try {
    const button = await until(() => version().textContent === "Update" && version().querySelector<HTMLButtonElement>("button"));
    expect(button.title).toBe("The last try to update to 0.9.5 failed: selftest failed. Click to try again.");
    button.click();
    await until(() => updates === before + 1 && version().textContent === "Checking");
    expect(version().querySelector("button")).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    // The status still says failed until the service picks the request up: the page keeps showing the attempt.
    await Bun.sleep(150);
    expect(version().textContent).toBe("Checking");
    service = update({ step: "preparing", version: "0.9.5" });
    await until(() => version().textContent === "Preparing 0.9.5");
  } finally {
    service = { state: "ok", build: "test", status: null };
  }
});



test("choosing English tells the tab, and the card shows the tab's answer", async () => {
  const select = picker()!;
  select.value = "en";
  select.dispatchEvent(new win.Event("change") as unknown as Event);
  await until(() => asked.some((m) => m.ui === "tab.language" && m.language === "en"));
  // Re-rendered from the tab's answer, not left as the user set it.
  expect((await until(() => picker() !== select && picker()))!.value).toBe("en");
});

test("a tab whose relay predates languages shows the default", async () => {
  delete state.language;
  delete state.languageChosen;
  expect((await until(() => picker()?.value === "ru" && picker())).value).toBe("ru");
});

test("nothing chosen: the service's default call language, fresher than the relay's copy of it", async () => {
  Object.assign(state, { language: "ru", languageChosen: false });
  service = { state: "ok", build: "test", status: { ...okStatus, language: "en" } };
  expect((await until(() => picker()?.value === "en" && picker())).value).toBe("en");
  // A choice outranks the default.
  Object.assign(state, { language: "ru", languageChosen: true });
  expect((await until(() => picker()?.value === "ru" && picker())).value).toBe("ru");
});

test("a refused speech-to-text key takes the people's place on the call card, in two lines", async () => {
  service = { state: "ok", build: "test", status: { ...okStatus, stt: { provider: "deepinfra", key: "rejected" }, ai: { provider: "claude", state: "paused" } } };
  const note = await until(() => doc.querySelector(".card .card-warn"));
  // Only what matters for this call: the AI pause waits until the call is over.
  expect(note.textContent).toBe("DeepInfra refused the API key: this call waits to be transcribed.");
  expect(doc.querySelector(".card .people")).toBeNull();
});

test("in the lobby the language can be chosen before joining", async () => {
  service = { state: "ok", build: "test", status: okStatus };
  Object.assign(state, { phase: "lobby", joinedAt: null, recordingSince: null, language: "en" });
  const select = await until(() => doc.querySelector(".center") && picker());
  expect(select.value).toBe("en");
});

test("outside a call the note carries the fix; chrome://extensions opens from it", async () => {
  service = { state: "ok", build: "test", status: okStatus, stuckReload: true };
  const warn = await until(() => doc.querySelector(".center .warn.is-info"));
  expect(warn.textContent).toBe("Chrome didn't switch to the extension's new version. Reload Meet Assistant in chrome://extensions.");
  (warn.querySelector("button.inline-link") as HTMLButtonElement).click();
  expect(await until(() => opened[0])).toBe("chrome://extensions");
  // A missing key outranks it, with the command set apart.
  service = { state: "ok", build: "test", status: { ...okStatus, stt: { provider: "deepinfra", key: "missing" } }, stuckReload: true };
  const alert = await until(() => doc.querySelector(".center .warn:not(.is-info)"));
  expect(alert.querySelector("code")?.textContent).toBe("meet-assistant config set deepinfra_api_key <key>");
});

test("a call that is not being captured shows what to fix, not the language", async () => {
  service = { state: "ok", build: "test", status: okStatus };
  Object.assign(state, { phase: "in_call", joinedAt: Date.now(), recordingSince: Date.now(), health: { problem: "no_page", since: Date.now(), lost: 0 } });
  await until(() => doc.querySelector(".card.has-trouble"));
  expect(picker()).toBeNull();
});

test("the service down during a recorded call: start it, or ask it what is wrong", async () => {
  Object.assign(state, { health: { problem: "service_down", since: Date.now(), lost: 0 } });
  const note = await until(() => doc.querySelector(".card.has-trouble .trouble-note")?.textContent?.startsWith("The recording service") && doc.querySelector(".trouble-note"));
  expect(note.textContent).toBe("The recording service isn't responding, and the tab can hold the call for only a few minutes. Run meet-assistant start in a terminal, or meet-assistant status to see what's wrong.");
  expect([...note.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["meet-assistant start", "meet-assistant status"]);
});

test("no service outside a call: how to start it, and on a Mac where it may have been switched off", async () => {
  Object.assign(state, { phase: "idle", code: null, joinedAt: null, recordingSince: null, health: { problem: null, since: null, lost: 0 } });
  service = { state: "offline", build: "test", status: null };
  const hero = await until(() => doc.querySelector(".center h1")?.textContent === "Recording service isn't responding" && doc.querySelector(".center"));
  expect(hero.querySelector("p")?.textContent).toBe("Run meet-assistant start in a terminal, or meet-assistant status to see what's wrong.");
  // Where the Mac may have switched it off, without guessing the name it is listed under there.
  expect(hero.querySelector(".center-hint")?.textContent).toBe("Keeps stopping? It may be switched off in System Settings → General → Login Items.");
  expect((doc.querySelector(".recent") as HTMLElement).hidden).toBe(true);
});

test("a recorded call when the popup finds the service down first: start it, or ask it what is wrong", async () => {
  Object.assign(state, { phase: "in_call", code: "abc-defg-hij", joinedAt: Date.now(), recordingSince: Date.now(), recording: true });
  const note = await until(() => doc.querySelector(".card .card-warn"));
  expect(note.textContent).toBe("The service isn't responding, so the call waits in the tab. Run meet-assistant start, or meet-assistant status to see what's wrong.");
  expect([...note.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["meet-assistant start", "meet-assistant status"]);
  // Paused, nothing waits in the tab: only that the service is down, and the same two commands.
  Object.assign(state, { recording: false, recordingSince: null });
  await until(() => doc.querySelector(".card .card-warn")?.textContent?.startsWith("The recording service"));
  expect(doc.querySelector(".card .card-warn")?.textContent).toBe("The recording service isn't responding. Run meet-assistant start, or meet-assistant status to see what's wrong.");
});

// ---- how many recent calls fit ---------------------------------------------------------------------------------------

const okService = (extra: Record<string, unknown> = {}) => ({ state: "ok", build: "test", status: { ...okStatus, ...extra } });
const LOW_DISK = { disk: { free: 3.2e9, total: 500e9, state: "low" } }; // a short note: two lines
const STT_REJECTED = { stt: { provider: "deepinfra", key: "rejected" } }; // a long one: five lines
// A service message far longer than the popup can hold: cut to its first sentence, the rest on hover.
const LONG_MESSAGE = `Claude Code refused the request because the organization's usage policy blocks the configured model for this account. ${"Ask an administrator to allow the model, or switch AI notes to Codex. ".repeat(4)}Summaries wait in the queue.`;
const AI_LONG = { ai: { provider: "claude", state: "paused", message: LONG_MESSAGE } };
// The same with the time of the next attempt: the longest note there is, six lines.
const AI_LONGEST = { ai: { provider: "claude", state: "paused", message: LONG_MESSAGE, retryAt: Date.now() + 26 * 3_600_000 } };
const rows = () => doc.querySelectorAll(".recent .row:not(.skeleton)").length;

/** The hero once it shows `title` and `note` (null: none), and how many recent calls are listed under it. */
async function fits(title: string, note: string | null): Promise<number> {
  await until(() => doc.querySelector(".center h1")?.textContent === title && (doc.querySelector(".center .warn")?.textContent ?? null)?.slice(0, 20) === note?.slice(0, 20)&& doc.querySelector(".center"));
  await sleep(700); // a refresh of the list after the hero changed
  return rows();
}

test("a note far longer than the popup is cut to fit, with the whole of it on hover", async () => {
  recentCalls = Array.from({ length: 5 }, (_, i) => ({
    id: `call-${i}`, part: 1, title: `Call ${i}`, code: null, startedAt: Date.now() - (i + 1) * 3_600_000, endedAt: Date.now() - i * 3_600_000,
    durationMs: 1_800_000, status: "ready", participants: [], turns: 3,
  }));
  activeUrl = "https://example.com/";
  service = okService(AI_LONG);
  const warn = await until(() => doc.querySelector(".center .warn"));
  expect(LONG_MESSAGE.length).toBeGreaterThan(400);
  expect(warn.textContent).toBe("AI notes are paused. Claude Code refused the request because the organization's usage policy blocks the configured model for this account. Run meet-assistant status for details. Check now");
  expect(warn.getAttribute("title")).toBe(`AI notes are paused. ${LONG_MESSAGE}`);
});

test("a paused AI note offers to check now: the service checks at once, and a login still missing stays on the note", async () => {
  activeUrl = "https://example.com/";
  const paused = { provider: "claude", state: "paused", message: "Claude is not logged in: run `claude` in a terminal and log in" };
  service = { state: "ok", build: "test", status: { ...okStatus, ai: paused } };
  const check = () => doc.querySelector<HTMLButtonElement>(".center .warn button.inline-link");
  const warn = await until(() => doc.querySelector(".center .warn")?.textContent?.includes("not logged in") && doc.querySelector(".center .warn"));
  expect(warn.textContent).toBe("AI notes are paused. Claude is not logged in: run `claude` in a terminal and log in. Check now");
  expect(check()!.textContent).toBe("Check now");
  let answer!: (reply: unknown) => void;
  aiResume = () => new Promise((resolve) => { answer = resolve; });
  check()!.click();
  const waiting = await until(() => check()?.textContent === "Checking…" && check());
  expect(waiting.getAttribute("aria-disabled")).toBe("true");
  answer({ ok: true, data: { ok: true, ai: paused } });
  await until(() => check()?.textContent === "Check again");
  expect(doc.querySelector(".center .warn")!.textContent).toStartWith("AI notes are paused. Claude is not logged in");
  // Logged in: the answer clears the note at once.
  aiResume = async () => ({ ok: true, data: { ok: true, ai: { provider: "claude", state: "ok" } } });
  service = { state: "ok", build: "test", status: okStatus };
  check()!.click();
  await until(() => doc.querySelector(".center") && !doc.querySelector(".center .warn"));
  expect(aiChecks).toBe(2);
  // A note that is not about AI notes has nothing to check.
  service = { state: "ok", build: "test", status: { ...okStatus, store: { state: "error" } } };
  await until(() => doc.querySelector(".center .warn"));
  expect(check()).toBeNull();
});

test("no Meet tab in front: three recent calls, two under a short note, one under a long one", async () => {
  service = okService();
  expect(await fits("Waiting for a call", null)).toBe(3);
  service = okService(LOW_DISK);
  expect(await fits("Waiting for a call", "3.2 GB of disk space left.")).toBe(2);
  service = okService(STT_REJECTED);
  expect(await fits("Waiting for a call", "DeepInfra refused the API key")).toBe(1);
  service = okService(AI_LONGEST);
  expect(await fits("Waiting for a call", "AI notes are paused until")).toBe(1);
}, 20_000);

test("a lobby with the language picker: a row fewer, and none under the longest note", async () => {
  activeUrl = "https://meet.google.com/abc-defg-hij";
  Object.assign(state, { phase: "lobby", joinedAt: null, recordingSince: null, recording: true, health: { problem: null, since: null, lost: 0 } });
  service = okService();
  expect(await fits("Meeting is open", null)).toBe(2);
  service = okService(LOW_DISK);
  expect(await fits("Meeting is open", "3.2 GB of disk space left.")).toBe(1);
  service = okService(STT_REJECTED);
  expect(await fits("Meeting is open", "DeepInfra refused the API key")).toBe(1);
  service = okService(AI_LONG); // five lines
  expect(await fits("Meeting is open", "AI notes are paused.")).toBe(1);
  service = okService(AI_LONGEST);
  expect(await fits("Meeting is open", "AI notes are paused until")).toBe(0);
  expect(doc.querySelector("#all")).not.toBeNull(); // "All meetings" stays
}, 20_000);

test("a lobby that will not record: the button and the picker, and no row under a long note", async () => {
  Object.assign(state, { recording: false });
  service = okService();
  expect(await fits("Meeting is open", null)).toBe(2);
  expect(doc.querySelector(".center .btn-primary")?.textContent).toBe("Record call");
  service = okService(LOW_DISK);
  expect(await fits("Meeting is open", "3.2 GB of disk space left.")).toBe(1);
  service = okService(STT_REJECTED);
  expect(await fits("Meeting is open", "DeepInfra refused the API key")).toBe(0);
}, 20_000);

test("in a call the card takes a row's room: two recent calls", async () => {
  Object.assign(state, { phase: "in_call", joinedAt: Date.now(), recordingSince: Date.now(), recording: true });
  service = okService(STT_REJECTED);
  await until(() => doc.querySelector(".card .card-warn"));
  await sleep(700);
  expect(rows()).toBe(2);
});

test("an update the service refuses after all (it lost its service manager since the last poll) is left to the terminal, until the service moves on", async () => {
  const version = () => doc.getElementById("version")!;
  const update = (extra: Record<string, unknown>) =>
    ({ state: "ok", build: "test", status: { ...okStatus, version: "0.9.4", update: { current: "0.9.4", available: "0.9.5", state: "available", selfUpdate: true, ...extra } } });
  service = update({});
  updateReply = { state: "refused", error: "0.9.5 is ready: stop `meet-assistant daemon`, run `meet-assistant update`, then start it again" };
  try {
    (await until(() => version().querySelector<HTMLButtonElement>("button.update-btn:not(.is-quiet)"))).click();
    await until(() => version().textContent === "Update in a terminal");
    expect(version().querySelector("button")!.title).toBe("0.9.5 is ready: stop `meet-assistant daemon`, run `meet-assistant update`, then start it again");
    // What the service reports next wins over the old refusal.
    service = update({ installing: { step: "preparing", version: "0.9.5" } });
    await until(() => version().textContent === "Preparing 0.9.5");
  } finally {
    service = { state: "ok", build: "test", status: null };
    updateReply = { state: "started", step: "checking" };
  }
});

test("Recent shows one linked row with the total recording count for a meeting with rejoins", async () => {
  const before = { service, activeUrl, recentCalls };
  const startedAt = Date.now() - 3 * minute;
  service = { state: "ok", build: "test", status: okStatus };
  activeUrl = "https://example.test/";
  recentCalls = [{
    id: "group-first", part: 1, title: "Design review", code: "abc-defg-hij", startedAt, endedAt: startedAt + 2 * minute,
    status: "ready", durationMs: minute, participants: [], turns: 2, parts: ["group-first", "group-later"],
  }];
  try {
    const row = await until(() => [...doc.querySelectorAll<HTMLButtonElement>("#recent .row")].find(r => r.textContent?.includes("Design review")));
    expect(doc.querySelectorAll("#recent .row")).toHaveLength(1);
    expect(row.querySelector(".row-sub")?.textContent).toContain("1 min · 2 recordings");
    row.click();
    expect(opened.at(-1)).toBe("/meetings.html#group-first");
  } finally { ({ service, activeUrl, recentCalls } = before); }
});
