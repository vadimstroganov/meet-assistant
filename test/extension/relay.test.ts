// The relay's recording gate and the popup's tab protocol, driven through the real isolated.ts: happy-dom stands in
// for Meet's page, a fake page realm sits on the relay's own MessagePort, and chrome.* is a recorder.
import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { expandZero, framedOutsideMeet, isAllZero, isPageMessage, userCcOffHolds, type PcmBatch, type TabState, type ToPage } from "../../extension/src/shared";
import { inCallReport } from "../../src/recorder/ingest";

(globalThis as any).CSS ??= { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`) };
(globalThis as any).__GMC_LINK_SECRET__ = "test-link-secret";

const win = new Window({ url: "https://meet.google.com/abc-defg-hij" });
const doc = win.document as unknown as Document;
doc.title = "Meet – Weekly sync";
doc.body.innerHTML = `
  <script>AF_initDataCallback({data:["x","vadim@example.com","https://lh3.googleusercontent.com/a/x","Vadim Test"]});</script>
  <div data-participant-id="spaces/1/devices/1"><span class="notranslate">Vadim Test</span></div>
  <div data-participant-id="spaces/1/devices/2"><span class="notranslate">Anna Test</span></div>
  <div role="toolbar"><button aria-label="Покинуть видеовстречу"><i aria-hidden="true">call_end</i></button></div>`;
Object.assign(globalThis, { window: win, document: doc, location: win.location });
// The watcher's timers on the page's window, by period: its minute report (dom.health) is driven by hand.
const pageTimers = new Map<number, () => void>();
const realSetInterval = win.setInterval.bind(win);
(win as any).setInterval = (fn: () => void, ms: number) => (pageTimers.set(ms, fn), realSetInterval(fn, ms));

let hello: MessagePort | null = null;
(win as any).postMessage = (_message: unknown, _origin: string, transfer: MessagePort[]) => { hello ??= transfer[0]!; };

const sent: Record<string, any>[] = [];
let listener: ((m: unknown, sender: { id: string }, reply: (r: unknown) => void) => boolean) | null = null;
const runtime = {
  id: "ext" as string | undefined,
  sendMessage: async (m: Record<string, any>) => { sent.push(m); return { ok: true }; },
  onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
};
// The worker keeps the service's default call language in storage.local; the relay reads it and follows changes.
let storageChanged: ((changes: Record<string, { newValue?: unknown }>, area: string) => void) | null = null;
(globalThis as any).chrome = {
  runtime,
  storage: {
    local: { get: async () => ({ autoCapture: false, defaultLanguage: "ru" }), set: async () => undefined },
    onChanged: { addListener: (fn: typeof storageChanged) => { storageChanged = fn; } },
  },
};

afterAll(() => { runtime.id = undefined; }); // the relay shuts itself down on its next tick

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const v = await fn(); if (v) return v; }
  throw new Error("timed out");
}
const ask = (message: Record<string, unknown>) => new Promise<TabState>((resolve) => listener!(message, { id: "ext" }, (r) => resolve(r as TabState)));
const events = (name: string) => sent.filter((m) => m.type === "event" && m.name === name);
const badges = () => sent.filter((m) => m.control === "badge");
const pcm = (id: number, seq: number, extra: Partial<PcmBatch> = {}) =>
  ({ id, message: { type: "pcm", page: "page-1", key: "self-1", kind: "self", seq, sampleRate: 16000, t0: Date.now(), samples: 2, rms: [0.01], pcm: new Int16Array([1, -1]).buffer, ...extra } });

test("paused by the setting: page messages are acked and dropped, the tab state still follows the call", async () => {
  await import("../../extension/src/isolated");
  const port = await until(() => hello);
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  expect((await ask({ ui: "tab.state" })).language).toBe("ru"); // nothing chosen: the default
  // The page realm outlives the relay across extension updates and hands back the language chosen for its meeting, and
  // that the user switched Meet's CC off in the call it is in.
  port.postMessage({ welcome: "page-1", language: { meeting: "abc-defg-hij", language: "en" }, ccOff: "abc-defg-hij" });
  port.postMessage({ id: 1, message: { type: "event", page: "page-1", t: Date.now(), name: "meet.device", data: { d: "spaces/s1/devices/7", name: "Boris Test", state: 3 } } });
  port.postMessage({ id: 2, message: { type: "event", page: "page-1", t: Date.now(), name: "meet.device", data: { d: "spaces/s1/devices/8", name: "Gone Guest", state: 5 } } });
  await until(() => toPage.some((m) => "ack" in m && m.ack === 2));
  // The page realm is told the decision in force right away, so a relay injected after an extension update keeps it
  // instead of re-reading a setting the user may have changed since (found in review, 2026-09-24).
  expect(toPage[0]).toEqual({ recording: false });
  // Then that it carries exact silence without its bytes.
  expect(toPage[1]).toEqual({ zero: 1 });
  // And the language in force for the meeting on screen, so the page realm asks Meet's captions in it, and the
  // service's default for a meeting nobody chose one for.
  expect(toPage[2]).toEqual({ language: "en", meeting: "abc-defg-hij" });
  expect(toPage[3]).toEqual({ defaultLanguage: "ru" });
  // And asked to repeat what it knows: a relay injected mid-call must learn the live subscriptions, or its CC keeper
  // switches CC on 20 s later.
  expect(toPage[4]).toEqual({ resend: 1 });
  expect((await ask({ ui: "tab.state" })).phase).toBe("lobby");
  // The watcher confirms the join on its 1 s tick once the leave control has been there for 1.5 s.
  const state = await until(async () => { const s = await ask({ ui: "tab.state" }); return s.phase === "in_call" && s; });
  expect(state).toMatchObject({ phase: "in_call", code: "abc-defg-hij", title: "Weekly sync", language: "en", recording: false, recordingSince: null, autoCapture: false, service: "ok" });
  expect(state.health).toEqual({ problem: null, since: null, lost: 0 }); // connected, and a paused call has nothing else to judge
  // Channel devices, plus the tiles on screen (self excluded): Anna is known only from her tile.
  expect(state.participants).toEqual([{ name: "Boris Test", present: true }, { name: "Gone Guest", present: false }, { name: "Anna Test", present: true }]);
  expect(typeof state.joinedAt).toBe("number");
  expect(sent.filter((m) => m.type === "event")).toEqual([]); // not even the relay's own call.joined
  expect(badges()).toEqual([]); // a call that is not recorded shows no badge, and "off" is never sent for nothing
});

test("record: forwarding starts, the service learns the call from now, the page realm resends", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  const before = Date.now();
  const state = await ask({ ui: "tab.record", on: true });
  expect(state.recording).toBe(true);
  expect(state.recordingSince!).toBeGreaterThanOrEqual(before);
  await until(() => toPage.some((m) => "resend" in m) && toPage.some((m) => "recording" in m && m.recording));
  const joined = (await until(() => events("call.joined")[0])).data;
  expect(joined).toMatchObject({ type: "call.joined", code: "abc-defg-hij", resumed: true });
  // The language chosen for this meeting goes with the call from now.
  expect((await until(() => events("call.language")[0])).data).toEqual({ language: "en" });
  expect(joined.t).toBeGreaterThanOrEqual(before);
  await until(() => events("roster").length === 1);
  expect(sent).toContainEqual({ control: "frames.record", on: true });
  // In a call, recording and healthy: the badge says REC, for this call.
  const rec = await until(() => badges().find((m) => m.state === "rec"));
  expect(rec).toMatchObject({ control: "badge", state: "rec", problem: null, call: `page-1:${state.joinedAt}` });
  port.postMessage(pcm(3, 0));
  await until(() => sent.some((m) => m.type === "pcm" && m.pcm64 === "AQD//w=="));
  // A batch that ended before the user pressed record was captured while paused.
  port.postMessage(pcm(4, 1, { t0: before - 5000 }));
  await until(() => toPage.some((m) => "ack" in m && m.ack === 4));
  expect(sent.filter((m) => m.type === "pcm").length).toBe(1);
});

test("a message rendered in the chat panel reaches the service once as a chat event; the next one is new", async () => {
  const before = events("chat").length;
  doc.body.insertAdjacentHTML("beforeend", `
    <div role="region" aria-label="In-call messages" id="chat-panel">
      <div class="msg"><div class="hd"><span class="nm">Anna Test</span><span class="tm">12:01</span></div><div class="bd">https://example.com/mockup</div></div>
    </div>`);
  const first = await until(() => events("chat")[before]);
  expect(first.data).toMatchObject({ type: "chat", s: "Anna Test", x: "https://example.com/mockup", shown: "12:01" });
  expect(first.data.self).toBeUndefined();
  expect(typeof first.data.k).toBe("string");
  await sleep(1200); // two watcher ticks: the same line is not sent again
  expect(events("chat").length).toBe(before + 1);
  doc.getElementById("chat-panel")!.insertAdjacentHTML("beforeend", `<div class="msg"><div class="hd"><span class="nm">You</span><span class="tm">12:02</span></div><div class="bd">on it</div></div>`);
  const second = await until(() => events("chat")[before + 1]);
  expect(second.data).toMatchObject({ s: "You", x: "on it", self: 1 });
  expect(second.data.k).not.toBe(first.data.k);
  doc.getElementById("chat-panel")!.remove();
});

test("the watcher's minute report goes to the service whole while recording: what holds a call open through a break", async () => {
  // The service keeps a call open through a silence of up to 30 min while these say the tab is in it (finish.ts
  // IN_CALL_SILENT_MS), reading each as the worker delivers it (ingest.ts inCallReport); names.test.ts pins the watcher.
  const before = events("dom.health").length;
  pageTimers.get(Math.max(...pageTimers.keys()))!();
  const report = await until(() => events("dom.health")[before]);
  expect(report).toMatchObject({ type: "event", page: "page-1", name: "dom.health", data: { type: "dom.health", leave: true } });
  expect(report.t).toBe(report.data.t);
  expect(inCallReport(report as { name: string; t: number; data: unknown }, Date.now())).toBe(report.t);
});

test("zero batches: exact silence goes to the worker as its length alone, also from an older page realm", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  port.postMessage(pcm(10, 2, { samples: 32_000, rms: new Array(20).fill(0), zero: true, pcm: new ArrayBuffer(0) }));
  port.postMessage(pcm(11, 3, { samples: 4, rms: [0], pcm: new ArrayBuffer(8) })); // a page realm without the compact form
  // Refused, neither delivered nor acknowledged: bytes on a zero batch, and sample counts no batch has.
  port.postMessage(pcm(12, 4, { zero: true, pcm: new ArrayBuffer(4) }));
  port.postMessage(pcm(13, 5, { samples: 160_001, zero: true, pcm: new ArrayBuffer(0) }));
  port.postMessage(pcm(14, 6, { samples: 0, pcm: new ArrayBuffer(0) }));
  port.postMessage(pcm(15, 7, { samples: 1.5, zero: true, pcm: new ArrayBuffer(0) }));
  port.postMessage(pcm(16, 8));
  await until(() => toPage.some((m) => "ack" in m && m.ack === 16));
  const forwarded = sent.filter((m) => m.type === "pcm" && m.seq >= 2);
  expect(forwarded.map((m) => m.seq)).toEqual([2, 3, 8]);
  expect(forwarded[0]).toMatchObject({ zero: true, samples: 32_000 });
  expect(forwarded[1]).toMatchObject({ zero: true, samples: 4 });
  expect("pcm64" in forwarded[0]! || "pcm64" in forwarded[1]! || "pcm" in forwarded[0]!).toBe(false);
  expect(forwarded[2]!.pcm64).toBe("AQD//w==");
  expect(toPage.filter((m) => "ack" in m).map((m) => (m as { ack: number }).ack).sort()).toEqual([10, 11, 16]);
});

test("the user's shared audio reaches the worker with its mark, as audio and as silence", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  port.postMessage(pcm(20, 0, { key: "source-9", kind: "source", share: true }));
  port.postMessage(pcm(21, 1, { key: "source-9", kind: "source", share: true, samples: 4, rms: [0], zero: true, pcm: new ArrayBuffer(0) }));
  await until(() => toPage.some((m) => "ack" in m && m.ack === 21));
  expect(sent.filter((m) => m.type === "pcm" && m.key === "source-9").map(({ kind, seq, share, zero }) => ({ kind, seq, share, zero }))).toEqual([
    { kind: "source", seq: 0, share: true, zero: undefined },
    { kind: "source", seq: 1, share: true, zero: true },
  ]);
});

test("zero helpers: the byte check, the full form, and what the relay accepts", () => {
  expect(isAllZero(new ArrayBuffer(0))).toBe(true);
  expect(isAllZero(new ArrayBuffer(6))).toBe(true);
  expect(isAllZero(new Int16Array([0, 0, 1]).buffer)).toBe(false); // the odd trailing sample counts too
  expect(isAllZero(new Int16Array([0, -1, 0, 0]).buffer)).toBe(false);
  const batch: PcmBatch = { type: "pcm", page: "p", key: "k", kind: "mix", seq: 0, sampleRate: 16000, t0: 1, samples: 3, rms: [0], pcm: new ArrayBuffer(0), zero: true };
  const full = expandZero(batch);
  expect("zero" in full).toBe(false);
  expect(full.pcm.byteLength).toBe(6);
  expect(isPageMessage(full) && isPageMessage(batch)).toBe(true);
  expect(expandZero(full)).toBe(full);
  expect(isPageMessage({ ...batch, pcm: new ArrayBuffer(6) })).toBe(false);
  expect(isPageMessage({ ...full, pcm: new ArrayBuffer(4) })).toBe(false);
  expect(isPageMessage({ ...batch, samples: 160_000 })).toBe(true);
  expect(isPageMessage({ ...batch, samples: 160_001 })).toBe(false);
});

test("title: trimmed, shown in the tab state and sent to the service while recording", async () => {
  expect((await ask({ ui: "tab.title", title: "   " })).title).toBe("Weekly sync");
  expect((await ask({ ui: "tab.title", title: "  Итоги  недели " })).title).toBe("Итоги недели");
  expect((await until(() => events("call.title")[0])).data).toEqual({ title: "Итоги недели" });
});

test("language: a listed choice is shown, sent to the service while recording, and handed to the page realm", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  expect((await ask({ ui: "tab.language", language: "de" })).language).toBe("en");
  expect((await ask({ ui: "tab.language", language: "ru" })).language).toBe("ru");
  expect((await until(() => events("call.language")[1])).data).toEqual({ language: "ru" });
  await until(() => toPage.some((m) => "language" in m));
  expect(toPage.filter((m) => "language" in m)).toEqual([{ language: "ru", meeting: "abc-defg-hij" }]);
  expect((await ask({ ui: "tab.language", language: "ru" })).language).toBe("ru"); // the same again: nothing new
  await sleep(100);
  expect(events("call.language").length).toBe(2);
  expect(toPage.filter((m) => "language" in m).length).toBe(1);
});

test("pause: capture.stopped goes out first, then nothing; the badge goes off", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  const state = await ask({ ui: "tab.record", on: false });
  expect(state).toMatchObject({ recording: false, recordingSince: null });
  expect((await until(() => events("capture.stopped")[0])).data).toEqual({ reason: "user" });
  expect((await until(() => badges().at(-1)))).toMatchObject({ state: "off", problem: null });
  expect(sent.some((m) => m.control === "badge.clear")).toBe(false);
  const count = sent.length;
  port.postMessage({ id: 5, message: { type: "event", page: "page-1", t: Date.now(), name: "reader.started", data: {} } });
  await until(() => toPage.some((m) => "ack" in m && m.ack === 5));
  expect(toPage).toContainEqual({ recording: false });
  expect(sent.slice(count).filter((m) => m.type !== undefined)).toEqual([]);
  // Chosen while paused: shown and handed to the page realm, but the service hears of it only when recording resumes.
  expect((await ask({ ui: "tab.language", language: "en" })).language).toBe("en");
  await until(() => toPage.some((m) => "language" in m));
  expect(toPage.filter((m) => "language" in m)).toEqual([{ language: "en", meeting: "abc-defg-hij" }]);
  expect(sent.slice(count).filter((m) => m.type !== undefined)).toEqual([]);
});

test("a resumed recording and every join state the language in force: another meeting in the tab starts with none", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  const before = events("call.language").length;
  await ask({ ui: "tab.record", on: true });
  // English was chosen while paused: the service hears it with the resumed call.
  expect((await until(() => events("call.language")[before])).data).toEqual({ language: "en" });
  // Meet moves the tab to another meeting: the call ends, and the next join is for a meeting nobody chose a language
  // for. The service is told so, which outranks the choice made for the first meeting.
  win.history.pushState({}, "", "/");
  await until(() => events("call.ended").length > 0);
  // The CC off the page realm handed back ended with its call: the page realm forgets it too.
  expect(await until(() => toPage.find((m) => "ccOff" in m))).toEqual({ ccOff: null });
  win.history.pushState({}, "", "/xyz-abcd-efg");
  const joined = await until(() => events("call.joined").find((e) => e.data.code === "xyz-abcd-efg"));
  const after = await until(() => events("call.language").find((e) => e.t >= joined.t));
  expect(after.data).toEqual({ language: null });
  // The page realm hears it over its MessagePort, which delivers after the worker message above: wait for it.
  expect(await until(() => toPage.find((m) => "meeting" in m && m.meeting === "xyz-abcd-efg"))).toEqual({ language: null, meeting: "xyz-abcd-efg" });
  expect(await ask({ ui: "tab.state" })).toMatchObject({ language: "ru", languageChosen: false });
});

test("a meeting nobody chose a language for follows the service's default as the worker updates it", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  storageChanged!({ autoCapture: { newValue: true } }, "local"); // not ours
  storageChanged!({ defaultLanguage: { newValue: "en" } }, "sync"); // not where the worker keeps it
  storageChanged!({ defaultLanguage: { newValue: "en" } }, "local");
  expect(await until(() => toPage.find((m) => "defaultLanguage" in m))).toEqual({ defaultLanguage: "en" });
  expect(await ask({ ui: "tab.state" })).toMatchObject({ language: "en", languageChosen: false });
  storageChanged!({ defaultLanguage: { newValue: "xx" } }, "local"); // not a call language: the last good one stays
  storageChanged!({ defaultLanguage: { newValue: "en" } }, "local"); // the same again: no news for the page realm
  await sleep(100);
  expect(toPage.filter((m) => "defaultLanguage" in m).length).toBe(1);
  // A choice outranks the default, and says it is one.
  expect(await ask({ ui: "tab.language", language: "ru" })).toMatchObject({ language: "ru", languageChosen: true });
});

test("Meet's CC button goes to the page realm as it is first read and whenever it changes", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  const toolbar = doc.querySelector('[role="toolbar"]')!;
  toolbar.insertAdjacentHTML("afterbegin", `<button aria-label="Включить субтитры"><i aria-hidden="true">closed_caption_off</i></button>`);
  expect(await until(() => toPage.find((m) => "cc" in m))).toEqual({ cc: false });
  const button = toolbar.querySelector("button")!;
  button.setAttribute("aria-label", "Выключить субтитры"); // the user switched CC on
  button.querySelector("i")!.textContent = "closed_caption";
  expect(await until(() => toPage.find((m) => "cc" in m && m.cc))).toEqual({ cc: true });
  expect(toPage.filter((m) => "cc" in m)).toEqual([{ cc: false }, { cc: true }]);
  button.remove();
});

test("the user's own CC off goes to the page realm for the meeting on screen, and their CC on takes it back", async () => {
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  const toolbar = doc.querySelector('[role="toolbar"]')!;
  toolbar.insertAdjacentHTML("afterbegin", `<button aria-label="Выключить субтитры"><i aria-hidden="true">closed_caption</i></button>`);
  const button = toolbar.querySelector("button")!;
  await sleep(50);
  const userPresses = (on: boolean) => {
    const key = new (win as any).KeyboardEvent("keydown", { key: "c", bubbles: true });
    Object.defineProperty(key, "isTrusted", { value: true });
    doc.body.dispatchEvent(key);
    button.setAttribute("aria-label", on ? "Выключить субтитры" : "Включить субтитры"); // Meet switches CC on the key
    button.querySelector("i")!.textContent = on ? "closed_caption" : "closed_caption_off";
  };
  userPresses(false);
  expect(await until(() => toPage.find((m) => "ccOff" in m))).toEqual({ ccOff: "xyz-abcd-efg" });
  userPresses(true);
  await until(() => toPage.filter((m) => "ccOff" in m).length === 2);
  expect(toPage.filter((m) => "ccOff" in m)).toEqual([{ ccOff: "xyz-abcd-efg" }, { ccOff: null }]);
  button.remove();
});

test("captions stalled: someone else talks with Meet's CC on and nothing is captioned, the page realm is told once", async () => {
  const { STALL } = await import("../../extension/src/health");
  Object.assign(STALL, { windowMs: 1500, voicedMs: 200 });
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  await ask({ ui: "tab.record", on: true });
  const toolbar = doc.querySelector('[role="toolbar"]')!;
  toolbar.insertAdjacentHTML("afterbegin", `<button aria-label="Включить субтитры"><i aria-hidden="true">closed_caption_off</i></button>`);
  await until(() => toPage.find((m) => "cc" in m && !m.cc));
  const button = toolbar.querySelector("button")!;
  button.setAttribute("aria-label", "Выключить субтитры"); // the user switches CC on
  button.querySelector("i")!.textContent = "closed_caption";
  await until(() => toPage.find((m) => "cc" in m && m.cc));
  await sleep(50);
  // Someone else talks after CC went on: 200 ms voiced from a remote source, and no caption at all.
  const voiced = new Int16Array(3200).fill(1000);
  port.postMessage({ id: 9001, message: { type: "pcm", page: "page-1", key: "source-7", kind: "source", seq: 0, sampleRate: 16000, t0: Date.now(), samples: 3200, rms: [0.02, 0.02], pcm: voiced.buffer } });
  await until(() => toPage.find((m) => "stalled" in m), 8000); // once the voice is 3 s old (a caption may still be on its way)
  expect(events("captions.stalled").at(-1)?.data).toMatchObject({ cc: true, n: 1 });
  await sleep(2500);
  expect(toPage.filter((m) => "stalled" in m)).toHaveLength(1); // not again within five minutes
  toolbar.querySelector("button")!.remove();
}, 15_000);

test("captions stalled after ours gave way to Meet's and no CC button can be read: the page realm is told too", async () => {
  const { STALL } = await import("../../extension/src/health");
  Object.assign(STALL, { windowMs: 1500, voicedMs: 200, repeatMs: 0 });
  const port = hello!;
  const toPage: ToPage[] = [];
  port.onmessage = (e: MessageEvent<ToPage>) => void toPage.push(e.data);
  const toolbar = doc.querySelector('[role="toolbar"]')!;
  toolbar.insertAdjacentHTML("afterbegin", `<button aria-label="Включить субтитры"><i aria-hidden="true">closed_caption_off</i></button>`);
  await until(() => toPage.find((m) => "cc" in m && !m.cc));
  toolbar.querySelector("button")!.remove(); // Meet moved CC into a menu: the relay reads nothing more
  const sub = (id: number, state: string) =>
    port.postMessage({ id, message: { type: "event", page: "page-1", t: Date.now(), name: "meet.captions_sub", data: { state, label: "captions", id: 60, sub: 90, lang: "ru-RU", via: "own" } } });
  sub(9101, "live");
  sub(9102, "yielded"); // the user switched CC on from the menu: Meet's channel should carry the captions now
  await sleep(50);
  const voiced = new Int16Array(3200).fill(1000);
  port.postMessage({ id: 9103, message: { type: "pcm", page: "page-1", key: "source-8", kind: "source", seq: 0, sampleRate: 16000, t0: Date.now(), samples: 3200, rms: [0.02, 0.02], pcm: voiced.buffer } });
  await until(() => toPage.find((m) => "stalled" in m), 8000);
  expect(events("captions.stalled").at(-1)?.data).toMatchObject({ cc: false });
}, 15_000);

test("the user's own CC off holds for the meeting they switched it off in, and only while they are in it", () => {
  expect(userCcOffHolds("abc-defg-hij", "abc-defg-hij")).toBe(true);
  expect(userCcOffHolds("abc-defg-hij", "xyz-wxyz-xyz")).toBe(false); // another meeting in the tab
  expect(userCcOffHolds("abc-defg-hij", undefined)).toBe(false); // not in a call
  expect(userCcOffHolds(null, "abc-defg-hij")).toBe(false);
});

test("a Meet frame inside another site's page records nothing: only a Meet tab's own frames do", () => {
  expect(framedOutsideMeet(true, ["https://docs.google.com"])).toBe(false); // the top frame is the tab itself
  expect(framedOutsideMeet(false, ["https://meet.google.com"])).toBe(false); // Meet's own frames
  expect(framedOutsideMeet(false, ["https://meet.google.com", "https://meet.google.com"])).toBe(false);
  expect(framedOutsideMeet(false, ["https://docs.google.com"])).toBe(true); // Meet in a Docs side panel
  expect(framedOutsideMeet(false, ["https://meet.google.com", "https://mail.google.com"])).toBe(true);
  expect(framedOutsideMeet(false, undefined)).toBe(false);
});

test("only the extension talks to the relay, and only about tab.*", async () => {
  expect(listener!({ ui: "tab.state" }, { id: "someone-else" }, () => undefined)).toBe(false);
  expect(listener!({ ui: "calls" }, { id: "ext" }, () => undefined)).toBe(false);
});
