// Real-browser check of the extension pages against a private service: the popup and the meetings view talk to the
// worker, the worker to the service, and what the service lists is what is on disk.
//
// Seeds a data directory with a grouped rejoin, calls in several states and a page that never joined a
// call, builds a private copy of the extension and runs `meet-assistant daemon` on it, loads the extension into
// headless, muted Chrome for Testing and drives chrome-extension:// pages over the DevTools protocol. The service
// reports its disk as low (a test threshold), so the popup warns and the worker notifies once. At the end the service
// stops under a paused call. Screenshots land in the work directory. Everything lives in a temporary directory, on
// its own ports (service 47292, DevTools 9336, the fake Meet page 8444); nothing leaves the machine.
//
// Usage (manual, not part of `bun test`; never while you are in a call):
//   bun run test/e2e/ui.e2e.ts
//   MEET_ASSISTANT_TEST_CHROME=<path to the Chrome for Testing binary> bun run test/e2e/ui.e2e.ts
// Without the variable it expects Playwright's Chrome for Testing build under ~/Library/Caches/ms-playwright.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSION_ID } from "../extension/extension-id";

const CHROME =
  process.env.MEET_ASSISTANT_TEST_CHROME ??
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const SERVICE_PORT = 47292;
const DEBUG_PORT = 9336;
const PAGE_PORT = 8444;
const root = join(import.meta.dir, "..", "..");

const work = mkdtempSync(join(tmpdir(), "meet-assistant-ui-e2e-"));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("MEET_ASSISTANT_"))),
  MEET_ASSISTANT_PORT: String(SERVICE_PORT),
  MEET_ASSISTANT_HOME: join(work, "data"),
  MEET_ASSISTANT_CONFIG_DIR: join(work, "config"),
  MEET_ASSISTANT_CONFIG: join(work, "config", "config.json"),
  MEET_ASSISTANT_EXTENSION_DIR: join(work, "extension"),
  MEET_ASSISTANT_DEEPINFRA_API_KEY: "e2e-no-network",
  MEET_ASSISTANT_DISK_LOW_BYTES: String(1e15), // "low" whatever the disk has; "critical" stays at its real threshold
  // The daemon starts its AI worker and updater: no AI or search provider, no updates, and nothing leaves 127.0.0.1.
  MEET_ASSISTANT_LLM_PROVIDER: "none",
  MEET_ASSISTANT_EMBED_PROVIDER: "none",
  MEET_ASSISTANT_AUTO_UPDATE: "false",
  MEET_ASSISTANT_MERGE_GAP_MINUTES: "20",
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost",
};

// ---- seed ----------------------------------------------------------------------------------------------------------

const now = Date.now();
const calls = join(env.MEET_ASSISTANT_HOME, "recordings");
const ev = (page: string, t: number, name: string, data: Record<string, unknown>) => JSON.stringify({ type: "event", page, t, name, data, received: t });
function seed(page: string, events: string[], files: Record<string, unknown> = {}): void {
  const dir = join(calls, page);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), `${events.join("\n")}\n`);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
}
const joined = (page: string, t: number, code: string) => ev(page, t, "call.joined", { type: "call.joined", t, code, title: code, selfName: "Иван" });
const firstId = "mu0ready-aaaaaa";
const rejoinId = "mu0ready-rejoin";
const firstStart = now - 4 * 60_000;
const rejoinStart = now - 2 * 60_000;
const ended = (page: string, t: number) => ev(page, t, "call.ended", { reason: "control_gone" });

const transcript = {
  schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:mu0ready-aaaaaa", title: "Созвон с Олегом",
  meetingDate: new Date(firstStart).toISOString(), duration: 1, meetingLink: "https://meet.google.com/abc-defg-hij",
  participants: [{ name: "Иван", email: null }, { name: "Олег Смирнов", email: null }],
  speakers: [{ id: 0, name: "Иван" }, { id: 1, name: "Олег Смирнов" }],
  turns: [
    { index: 0, text: "Коллеги, начнём с отчёта по продажам.", speakerId: 0, speakerName: "Иван", startTime: 3.2, endTime: 6.1, sentiment: null, stream: "self", via: "self" },
    { index: 1, text: "Выручка выросла на двенадцать процентов.", speakerId: 1, speakerName: "Олег Смирнов", startTime: 7.4, endTime: 10.9, sentiment: null, stream: "source-2", via: "captions" },
  ],
  gaps: [],
};
seed(firstId, [joined(firstId, firstStart, "abc-defg-hij"), ended(firstId, firstStart + 60_000)], {
  "transcript.json": transcript, "transcript.md": "# Созвон с Олегом\n",
  "done.json": { status: "published", part: 1, turns: 2, sttGaps: 0, published: null, ms: 1000 },
});
seed(rejoinId, [joined(rejoinId, rejoinStart, "abc-defg-hij"), ended(rejoinId, rejoinStart + 60_000)], {
  "transcript.json": {
    ...transcript, id: `google-meet-catcher:${rejoinId}`, title: "Повторный вход",
    meetingDate: new Date(rejoinStart).toISOString(),
    turns: [{ ...transcript.turns[1]!, index: 0, text: "Продолжим обсуждение отчёта." }],
  },
  "transcript.md": "# Повторный вход\n",
  "done.json": { status: "published", part: 1, turns: 1, sttGaps: 0, published: null, ms: 1000 },
});
seed("mu0procs-bbbbbb", [joined("mu0procs-bbbbbb", now - 5 * 60_000, "prc-sess-ing"), ev("mu0procs-bbbbbb", now - 2000, "call.ended", { reason: "control_gone" })]);
seed("mu0faild-cccccc", [joined("mu0faild-cccccc", now - 26 * 3600_000, "fai-ledd-ccc")], { "done.json": { status: "failed", error: "Error: boom", attempts: 7 } });
seed("mu0empty-eeeeee", [joined("mu0empty-eeeeee", now - 27 * 3600_000, "emp-tyyy-eee")], { "done.json": { status: "empty", part: 1, turns: 0, sttGaps: 0, published: null, ms: 10 } });
seed("mu0lobby-dddddd", [ev("mu0lobby-dddddd", now - 60_000, "page.loaded", { url: "/landing", top: true })]);

// ---- run -----------------------------------------------------------------------------------------------------------

execFileSync("bun", ["run", join(root, "scripts", "build-extension.ts")], { env, stdio: "ignore" });
const meetPage = Bun.serve({
  hostname: "127.0.0.1", port: PAGE_PORT, tls: certificate(work),
  fetch: () => new Response("<!doctype html><title>Meet</title><p>not a real meeting", { headers: { "content-type": "text/html" } }),
});
const service = spawn("bun", ["run", join(root, "src", "cli", "main.ts"), "daemon"], { env, stdio: "ignore" });
await Bun.sleep(800);
const chrome = spawn(CHROME, [
  `--user-data-dir=${join(work, "profile")}`, "--headless=new", "--mute-audio",
  `--load-extension=${env.MEET_ASSISTANT_EXTENSION_DIR}`, `--disable-extensions-except=${env.MEET_ASSISTANT_EXTENSION_DIR}`,
  `--host-resolver-rules=MAP meet.google.com 127.0.0.1:${PAGE_PORT}`, "--ignore-certificate-errors",
  `--remote-debugging-port=${DEBUG_PORT}`, "--no-first-run", "about:blank",
], { stdio: "ignore" });

let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};

try {
  const extId = await extensionId();
  const base = `chrome-extension://${extId}`;
  // The fixed key (extension/manifest-key.json) gives the same id wherever the extension is loaded from. The build adds
  // it unless extension_key is off; a build that copies the manifest template as it is keeps the path-derived id.
  const built = JSON.parse(readFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "manifest.json"), "utf8")) as { key?: unknown };
  if (built.key !== undefined) expect(extId === EXTENSION_ID, `the extension has its fixed id (got ${extId})`);
  else console.log(`  skip the build added no key (scripts/build-extension.ts does not yet), so the id ${extId} comes from the path`);

  // meetings view: what is listed, in which state
  const meetings = await open(`${base}/meetings.html`, 1280, 820);
  await Bun.sleep(2500);
  const listed = (await meetings.eval(`[...document.querySelectorAll(".item")].map((b) => b.querySelector(".item-title").textContent + " | " + b.querySelector(".chip").textContent)`)) as string[];
  console.log(`  listed: ${JSON.stringify(listed)}`);
  expect(listed.length === 4, `four joined calls are listed, the lobby page is not (got ${listed.length})`);
  expect(listed.some((l) => l === "Созвон с Олегом | Ready"), "the published call is ready, under its transcript title");
  expect(listed.some((l) => l.endsWith("| Processing")), "a call that just ended is processing");
  expect(listed.some((l) => l.endsWith("| Failed")), "a failed call is shown as failed");
  expect(listed.some((l) => l.endsWith("| No speech")), "a call without speech is shown as such");
  await meetings.eval(`location.hash = ${JSON.stringify(firstId)}`);
  const waitForMeeting = async (check: string): Promise<boolean> => {
    for (let i = 0; i < 50; i++, await Bun.sleep(100)) if ((await meetings.eval(check)) === true) return true;
    return false;
  };
  expect(await waitForMeeting(`document.querySelector(".rejoin-row")?.textContent.includes("Rejoined after 1 min") === true`),
    "the grouped transcript marks the rejoin and its one-minute break");
  const turns = await meetings.eval(`document.querySelectorAll(".turn").length`);
  expect(turns === 3, `the grouped transcript shows all three turns (got ${String(turns)})`);
  await meetings.shot(join(work, "meetings-grouped.png"));
  const groupedMarkdown = await meetings.eval(`chrome.runtime.sendMessage({ ui: "markdown", id: ${JSON.stringify(rejoinId)} }).then(reply => reply.data)`);
  expect(typeof groupedMarkdown === "string" && groupedMarkdown.includes("Rejoined after 1 min"), "a member's Markdown export includes the rejoin");
  await meetings.eval(`document.querySelector(".rejoin-row button").click()`);
  expect(await waitForMeeting(`location.hash === "#${rejoinId}" && document.querySelectorAll(".item").length === 5 && !!document.querySelector(".turn")`),
    "Split here lists a separate meeting and opens its transcript");
  await meetings.eval(`document.querySelector('.head [aria-label="More actions"]').click()`);
  expect(await waitForMeeting(`document.activeElement?.textContent === "Merge with previous meeting"`),
    "the split meeting offers Merge with previous meeting");
  await meetings.eval(`Promise.all(document.querySelector(".head").getAnimations().map(animation => animation.finished))`);
  await meetings.shot(join(work, "meetings-merge-menu.png"));
  await meetings.eval(`document.activeElement.click()`);
  expect(await waitForMeeting(`location.hash === "#${firstId}" && document.querySelectorAll(".item").length === 4 && !!document.querySelector(".rejoin-row")`),
    "merging opens the grouped transcript and restores one list entry");

  await meetings.eval(`document.querySelector('.head [aria-label="More actions"]').click();
    [...document.querySelectorAll('.head [role="menuitem"]')].find(item => item.textContent === "Delete meeting").click();`);
  expect(await waitForMeeting(`document.querySelector("dialog.confirm")?.textContent.includes("All 2 recordings") === true`),
    "deletion confirms both recordings");
  await meetings.shot(join(work, "meetings-delete-group.png"));
  await meetings.eval(`document.querySelector("dialog.confirm .btn-outline").click()`);

  // Rename after publishing: the first recording's transcript supplies the group's title.
  const renamed = (await meetings.eval(`(async () => {
    const id = ${JSON.stringify(firstId)};
    const { data: { summary } } = await chrome.runtime.sendMessage({ ui: "call", id });
    return chrome.runtime.sendMessage({ ui: "rename", id, title: "Планёрка продаж", guard: summary.guard });
  })()`)) as { ok: boolean; data?: { title: string } };
  const stored = JSON.parse(readFileSync(join(calls, "mu0ready-aaaaaa", "transcript.json"), "utf8")) as { title: string };
  expect(renamed?.ok === true && renamed.data?.title === "Планёрка продаж" && stored.title === "Планёрка продаж", "renaming a published call rewrites its transcript");
  const bad = (await meetings.eval(`chrome.runtime.sendMessage({ ui: "call", id: "../../etc" })`)) as { ok: boolean; error?: string };
  expect(bad?.ok === false && bad.error === "bad_request", `an id outside the calls directory is refused (${JSON.stringify(bad)})`);

  // popup with no Meet tab in front: waiting hero, the low disk under it, and one recent call fewer to fit 600 px
  const popup = await open(`${base}/popup.html`, 360, 600);
  await Bun.sleep(2000);
  const hero = await popup.eval(`document.querySelector(".center h1")?.textContent`);
  expect(hero === "Waiting for a call", `popup waits for a call (hero "${String(hero)}")`);
  const disk = await popup.eval(`document.querySelector(".center .warn")?.textContent`);
  // What is left, not what the call takes (the number is the real disk's free space; en-US groups thousands).
  expect(/^[\d,.]+ GB of disk space left\. Free up space so calls are recorded in full\.$/u.test(String(disk)), `popup warns that the disk is low (${JSON.stringify(disk)})`);
  const rows = await popup.eval(`document.querySelectorAll(".row").length`);
  expect(rows === 2, `popup lists the two most recent calls next to the warning (got ${String(rows)})`);
  expect(await popup.eval(`document.querySelector(".row-sub")?.textContent.includes("2 recordings")`) === true, "Recent lists the rejoin group once");
  const height = await popup.eval(`document.body.scrollHeight`);
  expect(typeof height === "number" && height <= 600, `the popup fits Chrome's 600 px (got ${String(height)})`);
  await popup.shot(join(work, "popup.png"));

  // a Meet tab's relay answers the popup, drives the badge, and records nothing once stopped
  const meet = await open("https://meet.google.com/abc-defg-hij", 1000, 700);
  await Bun.sleep(3000);
  const inMeet = (expression: string) => popup.eval(`chrome.tabs.query({ url: "https://meet.google.com/*" }).then(([t]) => ${expression})`);
  const state = (await inMeet(`chrome.tabs.sendMessage(t.id, { ui: "tab.state" }, { frameId: 0 })`)) as { phase?: string; recording?: boolean; health?: { problem?: unknown } } | null;
  expect(state !== null && typeof state === "object" && state.recording === true, `the Meet tab reports its state (${JSON.stringify(state)})`);
  expect(state?.health?.problem === null, "the page realm connected: the tab reports no capture problem");
  expect((await inMeet(`chrome.action.getBadgeText({ tabId: t.id })`)) === "", "no badge in the lobby");
  // Joining: the watcher needs Meet's Leave control on screen for 1.5 s.
  await meet.eval(`document.body.insertAdjacentHTML("beforeend", '<div role="toolbar"><button aria-label="Покинуть видеовстречу"><i aria-hidden="true">call_end</i></button></div>')`);
  let badge: unknown = "";
  for (let i = 0; i < 40 && badge !== "REC"; i++, await Bun.sleep(250)) badge = await inMeet(`chrome.action.getBadgeText({ tabId: t.id })`);
  expect(badge === "REC", `REC once in the call (got ${JSON.stringify(badge)})`);
  const stopped = (await inMeet(`chrome.tabs.sendMessage(t.id, { ui: "tab.record", on: false }, { frameId: 0 })`)) as { recording?: boolean } | null;
  expect(stopped?.recording === false, "stopping the recording from the popup is reflected in the tab state");
  for (let i = 0; i < 20 && badge !== ""; i++, await Bun.sleep(250)) badge = await inMeet(`chrome.action.getBadgeText({ tabId: t.id })`);
  expect(badge === "", `no badge once paused (got ${JSON.stringify(badge)})`);

  // Notifications: the first poll only primed the calls already there; the low disk was announced once. The worker
  // polls at start and every 30 s, so give it one alarm to catch up with a service that started late.
  let ids: string[] = [];
  for (let i = 0; i < 40 && !ids.includes("disk:low"); i++, await Bun.sleep(1000)) {
    ids = Object.keys(((await popup.eval(`new Promise((r) => chrome.notifications.getAll(r))`)) as Record<string, unknown> | null) ?? {});
  }
  expect(ids.includes("disk:low"), `the low disk is notified (${JSON.stringify(ids)})`);
  expect(!ids.some((id) => /^call:mu0(ready|faild|empty)/u.test(id)), "calls that were already final are not announced");
  const seen = (await popup.eval(`chrome.storage.local.get("seenCalls2").then((s) => s.seenCalls2)`)) as { calls?: Record<string, unknown> } | undefined;
  expect(seen?.calls?.["mu0ready-aaaaaa#1"] !== undefined, "the first poll recorded the calls it found");
  // The worker keeps the service's default call language for the Meet tabs' relays; nothing chose one in this tab.
  const language = await popup.eval(`chrome.storage.local.get("defaultLanguage").then((s) => s.defaultLanguage)`);
  expect(language === "ru", `the service's default call language is kept (${JSON.stringify(language)})`);
  const tabLanguage = (await inMeet(`chrome.tabs.sendMessage(t.id, { ui: "tab.state" }, { frameId: 0 })`)) as { language?: string; languageChosen?: boolean } | null;
  expect(tabLanguage?.language === "ru" && tabLanguage.languageChosen === false, `the tab follows it (${JSON.stringify(tabLanguage && { language: tabLanguage.language, chosen: tabLanguage.languageChosen })})`);
  // Nothing to reload: the extension runs the service's build.
  const guard = await popup.eval(`chrome.storage.local.get("reloadGuard").then((s) => s.reloadGuard ?? null)`);
  expect(guard === null, `no reload attempts are pending (${JSON.stringify(guard)})`);
  const consent = await popup.eval(`document.querySelector("footer .consent")?.textContent`);
  expect(consent === "Always tell participants when you record.", `the popup reminds the user about consent (${JSON.stringify(consent)})`);

  // The popup over the paused call (the Meet tab in front): its card, the low disk in the people's place. Then the
  // service stops. A paused call drops what the page captures, so nothing waits in the tab and the card must not say
  // it does (found in review, 2026-09-24).
  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/activate/${meet.id}`);
  // The state row also holds the language picker: only its own text is the state.
  const cardNote = () => popup.eval(`[(() => { const row = document.querySelector(".card .state-row"); return row ? [...row.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join("").trim() : null; })(), document.querySelector(".card .card-warn")?.textContent ?? null]`) as Promise<[string | null, string | null] | null>;
  let card = await cardNote();
  for (let i = 0; i < 40 && card?.[0] !== "Recording paused"; i++, await Bun.sleep(250)) card = await cardNote();
  expect(card?.[0] === "Recording paused", `the popup shows the paused call (${JSON.stringify(card)})`);
  expect(/^[\d,.]+ GB of disk space left\. Free up space so this call is recorded in full\.$/u.test(card?.[1] ?? ""), `the card says what is left on the disk (${JSON.stringify(card?.[1])})`);
  service.kill();
  for (let i = 0; i < 120 && !(card?.[1] ?? "").startsWith("The recording service"); i++, await Bun.sleep(250)) card = await cardNote();
  expect(card?.[1] === "The recording service isn't responding. Run meet-assistant start, or meet-assistant status to see what's wrong.", `a paused call with the service gone: only that the service is down (${JSON.stringify(card?.[1])})`);
} catch (error) {
  expect(false, `run failed: ${String(error)}`);
} finally {
  chrome.kill();
  service.kill();
  meetPage.stop(true);
}
console.log(`  screenshots in ${work}`);
process.exit(failures === 0 ? 0 : 1);

// ---- helpers -------------------------------------------------------------------------------------------------------

function certificate(dir: string): { cert: string; key: string } {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=meet.google.com",
    "-addext", "subjectAltName=DNS:meet.google.com", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  return { cert: readFileSync(join(dir, "cert.pem"), "utf8"), key: readFileSync(join(dir, "key.pem"), "utf8") };
}

interface Target { id: string; type: string; url: string; webSocketDebuggerUrl: string }
async function targets(): Promise<Target[]> {
  return (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()) as Target[];
}

async function extensionId(): Promise<string> {
  for (let i = 0; i < 60; i++) {
    try {
      // Chrome's own component extensions run service workers too; ours is the one named worker.js.
      const worker = (await targets()).find((t) => t.type === "service_worker" && /^chrome-extension:\/\/[a-p]{32}\/worker\.js$/u.test(t.url));
      if (worker) return new URL(worker.url).host;
    } catch {
      // Chrome still starting
    }
    await Bun.sleep(250);
  }
  throw new Error("extension service worker never appeared");
}

async function open(url: string, width: number, height: number) {
  const created = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${url}`, { method: "PUT" })).json()) as Target;
  const ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((resolve) => (ws.onopen = resolve));
  let next = 1;
  const call = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve) => {
    const id = next++;
    const onMessage = (e: MessageEvent) => {
      const m = JSON.parse(String(e.data)) as { id?: number; result?: Record<string, unknown> };
      if (m.id !== id) return;
      ws.removeEventListener("message", onMessage);
      resolve(m.result ?? {});
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
  return {
    id: created.id,
    async eval(expression: string): Promise<unknown> {
      const r = (await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      return r.exceptionDetails ? `exception: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}` : r.result?.value;
    },
    async shot(path: string): Promise<void> {
      const r = (await call("Page.captureScreenshot", { format: "png" })) as { data?: string };
      if (r.data) writeFileSync(path, Buffer.from(r.data, "base64"));
    },
  };
}
