// The meetings page, driven through the real meetings.ts in happy-dom with the worker's answers faked: the mark of a
// call held in another language than the service's default, the transcript's `lang`, the when-line, a call's AI notes
// above its transcript in every state, in the copied text and in the downloaded markdown, and notes that arrive while
// the call is open (on a clock the tests move forward: `skew`).
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const win = new Window({ url: "chrome-extension://test/meetings.html" });
const doc = win.document as unknown as Document;
doc.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/u.exec(readFileSync(join(import.meta.dir, "../../extension/ui/meetings.html"), "utf8"))![1]!.replace(/<script[\s\S]*?<\/script>/gu, "");
// Put back after these tests: other files in the same run use Bun's own globals.
const globals = {
  window: win, document: doc, location: win.location, history: win.history, matchMedia: win.matchMedia.bind(win),
  HTMLElement: win.HTMLElement, HTMLInputElement: win.HTMLInputElement, Node: win.Node,
};
const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, (globalThis as any)[k]]));
Object.assign(globalThis, globals);

const now = Date.now();
// The page's clock runs `skew` ms ahead of the real one; `until` below keeps time on performance.now().
let skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;
const summary = (id: string, title: string, extra: Record<string, unknown> = {}) =>
  ({ id, part: 1, title, code: "abc-defg-hij", startedAt: now - 3_600_000, endedAt: now - 1_800_000, durationMs: 1_800_000, status: "ready", participants: ["Anna Test"], turns: 1, ...extra });
const oldStart = new Date(new Date(now).getFullYear() - 1, 2, 14, 10, 0).getTime();
const calls = [
  // The service names a call's language only when it is not Russian (the wire's implicit default), whatever its own
  // default is: the page reads a call without one as Russian.
  summary("english-call", "Partner sync", { language: "en" }), summary("russian-call", "Планёрка"), summary("notes-call", "Итоги недели"),
  summary("pending-call", "Pending"), summary("updating-call", "Updating"), summary("off-call", "Off"), summary("failed-call", "Failed"),
  summary("old-call", "Old call", { startedAt: oldStart, endedAt: oldStart + 1_800_000 }),
  // Still being transcribed when the page opens it; it ended a minute ago.
  summary("late-call", "Late call", { status: "processing", endedAt: now - 60_000, turns: 0 }),
  // Deleted by the tests below: one transcribed, one the service keeps retrying.
  summary("doomed-call", "Doomed call", { startedAt: now - 7_200_000, endedAt: now - 7_000_000 }),
  summary("live-call", "Live call", { status: "recording", startedAt: now - 9_500_000, endedAt: null, turns: 0 }),
  summary("retry-call", "Retry call", { status: "retrying", turns: 0, startedAt: now - 9_000_000, endedAt: now - 8_800_000, nextAttemptAt: now + 600_000, error: "HTTP 402: Payment Required" }),
  summary("chat-call", "Design sync", { participants: ["Anna Test", "Boris Test"], turns: 4 }),
];
const transcript = (id: string, language: string, title: string) => ({
  schema: "google-meet-catcher/transcript@1", id: `google-meet-catcher:${id}`, title, meetingDate: new Date(now - 3_600_000).toISOString(),
  duration: 30, meetingLink: null, language, participants: [{ name: "Anna Test", email: null }], speakers: [{ id: 0, name: "Anna Test" }],
  turns: [{ index: 0, text: language === "en" ? "Let us start." : "Начнём.", speakerId: 0, speakerName: "Anna Test", startTime: 1, endTime: 2 }], gaps: [],
});
const chatTranscript = (title: string) => ({
  ...transcript("chat-call", "en", title),
  speakers: [{ id: 0, name: "Anna Test" }, { id: 1, name: "Boris Test" }],
  turns: [
    { index: 0, text: "Look at the mockup.", speakerId: 0, speakerName: "Anna Test", startTime: 1, endTime: 2, stream: "remote", via: "captions" },
    { index: 1, text: "https://example.com/mockup", speakerId: 0, speakerName: "Anna Test", startTime: 5, endTime: 5, stream: "chat", via: "chat" },
    { index: 2, text: "Second column.", speakerId: 0, speakerName: "Anna Test", startTime: 8, endTime: 9, stream: "remote", via: "captions" },
    { index: 3, text: "only for you\nand this line", speakerId: 1, speakerName: "Boris Test", startTime: 12, endTime: 12, stream: "chat", via: "chat_private" },
  ],
});
const notes = {
  overview: "- **Продажи**: выручка выросла на 12%.\n- **Бюджет**: больше денег на рекламу.",
  short_summary: "Выручка выросла, бюджет на октябрь увеличили.",
  action_items: [{ owner: "Anna Test", task: "Обновить отчёт", due: `${new Date(now).getFullYear()}-12-01` }, { owner: "unassigned", task: "Созвониться с регионами", due: null }],
  decisions: ["Увеличить бюджет."],
  open_questions: ["Почему отстаёт Портленд?"],
  keywords: ["продажи"],
};
const extra: Record<string, Record<string, unknown>> = {
  "notes-call": { dbId: "meet:notes-call", notesState: "ready", notes },
  "pending-call": { dbId: "meet:pending-call", notesState: "pending", notes: null },
  "updating-call": { dbId: "meet:updating-call", notesState: "updating", notes },
  "off-call": { dbId: "meet:off-call", notesState: "off", notes: null },
  "failed-call": { dbId: "meet:failed-call", notesState: "failed", notes: null },
};
// A call the database hides: the service leaves it out of the list, and its detail says so.
const offList = [summary("hidden-call", "Hidden call")];
extra["hidden-call"] = { dbId: "meet:hidden-call", notesState: "ready", notes, hidden: { reason: "duplicate", duplicateOf: "meet:notes-call" } };
// Calls whose audio partly reached the service after they were transcribed (a tab's backlog after a long outage).
offList.push(summary("backlog-call", "Backlog call"), summary("backlog-empty", "Backlog empty", { status: "empty", turns: 0 }));
extra["backlog-call"] = { lateAudio: [{ startTime: 600, endTime: 725 }] };
extra["backlog-empty"] = { lateAudio: [{ startTime: 10, endTime: 12 }] };
const fetched: Record<string, number> = {}; // how often the page asked for each call's details
let status: Record<string, unknown> = { disk: null, apiKey: true, finishing: { current: null, queued: 0 }, language: "ru" };
// What the service answers to a delete: done (the call leaves the list), or the error given here.
let deleteError: string | null = null;
let offlineCalls = false; // the service stops answering
const deletes: { id: string; startedAt?: number; guard?: { count: number; digest: string } }[] = [];
const groupRequests: unknown[] = [];
const notesRequests: unknown[] = [];
const renames: unknown[] = [];
let changeBoundary: ((action: string) => string) | undefined;
let staleAction: string | null = null;
let onStaleAction: (() => void) | undefined;
function membershipChanged(action: string): boolean {
  if (staleAction !== action) return false;
  staleAction = null;
  onStaleAction?.();
  return true;
}
// What the service answers to "check AI notes now" (POST /v2/ai/resume); the test holds it to see the page wait.
let aiResume: () => Promise<unknown> = async () => ({ ok: true, data: { ok: true } });
let aiChecks = 0;
const markdown = "# Итоги недели\n\n- Date: 2026-09-26T09:00:00.000Z\n\n[00:01] Anna Test: Начнём.\n";
(globalThis as any).chrome = {
  runtime: {
    id: "test",
    getURL: (p: string) => `/${p}`,
    getManifest: () => ({ version: "0.9.4" }),
    sendMessage: async (m: { ui: string; id?: string; guard?: { count: number; digest: string }; action?: string; title?: string }) => {
      if (m.ui === "service") return { ok: true, data: { state: "ok", build: "test", status: structuredClone(status) } };
      if (m.ui === "calls") return offlineCalls ? { ok: false, error: "offline" } : { ok: true, data: structuredClone(calls) }; // fresh objects, as from JSON
      if (m.ui === "call") {
        const s = calls.find((c) => c.id === m.id || (c as { parts?: string[] }).parts?.includes(m.id ?? "")) ?? offList.find((c) => c.id === m.id)!;
        if (!s) return { ok: false, error: "not_found" };
        fetched[s.id] = (fetched[s.id] ?? 0) + 1;
        const t = s.id === "chat-call" ? chatTranscript(s.title) : s.status === "ready" ? transcript(s.id, s.id === "english-call" ? "en" : "ru", s.title) : null;
        return { ok: true, data: { summary: structuredClone(s), transcript: t, ...structuredClone(extra[s.id]) } };
      }
      if (m.ui === "markdown") return { ok: true, data: markdown };
      if (m.ui === "group" && changeBoundary) {
        groupRequests.push(m);
        if (membershipChanged(m.ui)) return { ok: false, error: "changed" };
        return { ok: true, data: { id: changeBoundary(m.action!) } };
      }
      if (m.ui === "notes") {
        notesRequests.push(m);
        if (membershipChanged(m.ui)) return { ok: false, error: "changed" };
        Object.assign(extra[m.id!], { notesState: "pending" });
        return { ok: true, data: { ok: true } };
      }
      if (m.ui === "rename") {
        renames.push(m);
        if (membershipChanged(m.ui)) return { ok: false, error: "changed" };
        const call = calls.find((c) => c.id === m.id)!;
        Object.assign(call, { title: m.title });
        const stored = extra[call.id]?.transcript;
        if (typeof stored === "object" && stored !== null) Object.assign(stored, { title: m.title });
        return { ok: true, data: structuredClone(call) };
      }
      if (m.ui === "ai.resume") { aiChecks++; return aiResume(); }
      if (m.ui === "delete") {
        deletes.push({ id: m.id!, startedAt: (m as { startedAt?: number }).startedAt, ...(m.guard && { guard: m.guard }) });
        if (deleteError !== null) return { ok: false, error: deleteError };
        calls.splice(calls.findIndex((c) => c.id === m.id), 1);
        return { ok: true, data: { removed: [m.id] } };
      }
      return { ok: false, error: "bad_request" };
    },
  },
};

// Copy and download end in the browser's clipboard and a blob link: both are caught here.
let copied = "";
Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText: async (text: string) => { copied = text; } }, configurable: true });
const blobs: Blob[] = [];
const realCreateObjectURL = URL.createObjectURL;
URL.createObjectURL = ((blob: Blob) => { blobs.push(blob); return "blob:test"; }) as typeof URL.createObjectURL;
(win.HTMLAnchorElement.prototype as any).click = () => undefined; // no navigation to the blob

// The page refreshes every 5 s: ten times faster here, and its timers are stopped once these tests are done.
const intervals: ReturnType<typeof setInterval>[] = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => {
  const id = realSetInterval(fn, Math.max(50, ms / 10));
  intervals.push(id);
  return id;
}) as typeof setInterval;
afterAll(() => {
  Date.now = realNow;
  intervals.forEach((id) => clearInterval(id));
  globalThis.setInterval = realSetInterval;
  URL.createObjectURL = realCreateObjectURL;
  delete (globalThis.navigator as any).clipboard;
  Object.assign(globalThis, saved);
});

await import("../../extension/ui/meetings");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | null | false, ms = 6000): Promise<T> {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(20)) { const v = fn(); if (v) return v; }
  throw new Error("timed out");
}
const item = (title: string) => [...doc.querySelectorAll(".item")].find((el) => el.querySelector(".item-title")?.textContent === title);
// Deleting starts from the heading's ⋯ menu.
function deleteFromMenu(): void {
  doc.querySelector<HTMLButtonElement>('.head [aria-label="More actions"]')!.click();
  [...doc.querySelectorAll<HTMLButtonElement>('.head [role="menuitem"]')].find((b) => b.textContent === "Delete meeting")!.click();
}
async function open(id: string, title: string): Promise<Element> {
  location.hash = id;
  win.dispatchEvent(new win.Event("hashchange"));
  return until(() => doc.querySelector(".head .title")?.textContent === title && doc.querySelector(".turns") && doc.querySelector("#main"));
}

test("the list marks the English call and leaves the Russian one as it was", async () => {
  const english = await until(() => item("Partner sync"));
  expect(english.querySelector(".lang-tag")?.textContent).toBe("English");
  expect(english.querySelector(".lang-tag")?.getAttribute("lang")).toBe("en");
  expect(item("Планёрка")!.querySelector(".lang-tag")).toBeNull();
});

test("the open English call says so under its title, and its transcript is marked English", async () => {
  const main = await open("english-call", "Partner sync");
  expect(main.querySelector(".head .meta .lang-tag")?.textContent).toBe("English");
  expect(main.querySelector(".turns")?.getAttribute("lang")).toBe("en");
});

test("notes above the transcript: summary, topics, who does what by when, decisions, open questions", async () => {
  const main = await open("notes-call", "Итоги недели");
  const section = await until(() => main.querySelector("section.notes"));
  expect(section.nextElementSibling?.classList.contains("tools")).toBe(true); // above the transcript
  expect(main.querySelector(".turns")?.getAttribute("lang")).toBe("ru");
  expect(section.querySelector("h2")?.textContent).toBe("Notes");
  expect(section.querySelector(".notes-summary")?.textContent).toBe("Выручка выросла, бюджет на октябрь увеличили.");
  // The page speaks English; the notes' own words are marked in their language.
  expect(section.getAttribute("lang")).toBeNull();
  expect(section.querySelector(".notes-summary")?.getAttribute("lang")).toBe("ru");
  expect([...section.querySelectorAll(".notes-topics li")].map((li) => [li.querySelector("strong")?.textContent, li.textContent])).toEqual([
    ["Продажи", "Продажи: выручка выросла на 12%."], ["Бюджет", "Бюджет: больше денег на рекламу."],
  ]);
  const tasks = [...section.querySelectorAll(".task")].map((li) => [li.querySelector(".task-owner")?.textContent, li.querySelector(".task-text")?.textContent, li.querySelector(".task-due")?.textContent ?? null]);
  expect(tasks).toEqual([["Anna Test", "Обновить отчёт", "December 1"], ["Unassigned", "Созвониться с регионами", null]]);
  expect([...section.querySelectorAll(".notes-block h3")].map((h) => h.textContent)).toEqual(["Action items", "Decisions", "Open questions"]);
  expect(section.querySelector(".notes-decisions li")?.textContent).toBe("Увеличить бюджет.");
  expect(section.querySelector(".notes-questions li")?.textContent).toBe("Почему отстаёт Портленд?");
});

test("the copied text and the downloaded file carry the notes before the transcript", async () => {
  const buttons = [...doc.querySelectorAll(".actions button")] as HTMLButtonElement[];
  buttons.find((b) => b.textContent === "Copy text")!.click();
  await until(() => copied);
  expect(copied).toStartWith("Итоги недели\n");
  expect(copied).toContain("\n\nSummary\nВыручка выросла, бюджет на октябрь увеличили.\n\nOverview\n- Продажи: выручка выросла на 12%.\n");
  expect(copied).toContain("\nAction items\n- Anna Test: Обновить отчёт (due December 1)\n- Unassigned: Созвониться с регионами\n");
  expect(copied).toContain("\nTranscript\nAnna Test (00:01): Начнём.\n");
  buttons.find((b) => b.textContent === "Download .md")!.click();
  const file = await (await until(() => blobs[0])).text();
  expect(file).toStartWith("# Итоги недели\n\n- Date: 2026-09-26T09:00:00.000Z\n\n## Summary\n\nВыручка выросла");
  expect(file).toContain("## Action items\n\n- [ ] **Anna Test**: Обновить отчёт (due ");
  expect(file).toEndWith("## Transcript\n\n[00:01] Anna Test: Начнём.\n");
});

test("notes being written, updated, turned off, or given up on", async () => {
  let main = await open("pending-call", "Pending");
  expect((await until(() => main.querySelector(".notes-state.is-pending")))!.textContent).toBe("Notes are being preparedThey show up here a few minutes after the transcript.");
  expect(main.querySelector("section.notes")).toBeNull();
  main = await open("updating-call", "Updating");
  const updating = await until(() => main.querySelector("section.notes"));
  expect(updating.querySelector(".notes-head .chip")?.textContent).toBe("Updating");
  expect(updating.querySelector(".notes-summary")).not.toBeNull(); // the previous notes meanwhile
  main = await open("off-call", "Off");
  expect((await until(() => main.querySelector(".notes-state.is-off")))!.textContent).toBe("AI notes are offRun meet-assistant status to see how to turn them on.");
  main = await open("failed-call", "Failed");
  const failed = await until(() => main.querySelector(".notes-state.is-failed"));
  expect(failed.querySelector("h2")?.textContent).toBe("Couldn't write notes for this call");
  expect(failed.querySelector("code")?.textContent).toBe("meet-assistant summarize meet:failed-call");
  // Nothing about notes from a service that does not store calls in a database.
  main = await open("russian-call", "Планёрка");
  expect(main.querySelector("section.notes, .notes-state")).toBeNull();
});

test("notes waiting on a paused AI say why", async () => {
  status = { ...status, ai: { provider: "claude", state: "paused", message: "Claude Code isn't signed in" } };
  const main = await open("pending-call", "Pending");
  const text = await until(() => main.querySelector(".notes-state.is-pending p")?.textContent?.startsWith("AI notes are paused") && main.querySelector(".notes-state p")!.textContent);
  expect(text).toBe("AI notes are paused: Claude Code isn't signed in.");
  // The user signed in: the service checks at once instead of at its next pass.
  const check = () => main.querySelector<HTMLButtonElement>(".notes-state.is-pending button.inline-link");
  expect(check()?.textContent).toBe("Check now");
  let answer!: (reply: unknown) => void;
  aiResume = () => new Promise((resolve) => { answer = resolve; });
  check()!.click();
  const waiting = await until(() => check()?.textContent === "Checking…" && check());
  expect(waiting.getAttribute("aria-disabled")).toBe("true");
  // Still signed out: the service's words stay, and the button offers another try.
  answer({ ok: true, data: { ok: true, ai: { provider: "claude", state: "paused", message: "Claude Code isn't signed in" } } });
  await until(() => check()?.textContent === "Check again");
  expect(aiChecks).toBe(1);
  // Signed in: the answer clears the pause, and the notes are on their way.
  aiResume = async () => ({ ok: true, data: { ok: true, ai: { provider: "claude", state: "ok" } } });
  status = { ...status, ai: { provider: "claude", state: "ok" } };
  check()!.click();
  expect(await until(() => main.querySelector(".notes-state.is-pending p")?.textContent?.startsWith("They show up") && main.querySelector(".notes-state.is-pending"))).toBeDefined();
  expect(check()).toBeNull();
  expect(aiChecks).toBe(2);
});

test("a hidden call, opened by its link, says it is hidden and how to show it again", async () => {
  const main = await open("hidden-call", "Hidden call");
  const note = await until(() => main.querySelector(".hidden-row"));
  expect(note.textContent).toBe("Hidden from the list and from search (a duplicate of meet:notes-call). To show it again, run meet-assistant unhide meet:hidden-call.");
  expect(note.querySelector("code")?.textContent).toBe("meet-assistant unhide meet:hidden-call");
  expect(item("Hidden call")).toBeUndefined();
  // A call that is not hidden carries no such note.
  const other = await open("notes-call", "Итоги недели");
  await until(() => other.querySelector("section.notes"));
  expect(other.querySelector(".hidden-row")).toBeNull();
});

test("what reached the service after the transcript was made is marked where it belongs, never shown as silence", async () => {
  const main = await open("backlog-call", "Backlog call");
  const rows = await until(() => main.querySelectorAll(".turns > li").length === 2 && [...main.querySelectorAll(".turns > li")]);
  expect(rows[0]!.classList.contains("turn")).toBe(true); // the turn at 00:01 first, then the stretch at 10:00
  expect(rows[1]!.textContent).toBe("10:00 - 12:05: this part's audio arrived after the transcript was made and isn't in it");
  // So does the copied text.
  copied = "";
  ([...doc.querySelectorAll(".actions button")] as HTMLButtonElement[]).find((b) => b.textContent === "Copy text")!.click();
  await until(() => copied);
  expect(copied).toContain("\n10:00 - 12:05: this part's audio arrived after the transcript was made and isn't in it\n");
  // A call that is not affected has no such row.
  const other = await open("russian-call", "Планёрка");
  expect(other.querySelector(".gap-row")).toBeNull();
  // An empty call whose audio came late does not claim that nobody spoke.
  location.hash = "backlog-empty";
  win.dispatchEvent(new win.Event("hashchange"));
  const empty = await until(() => doc.querySelector(".head .title")?.textContent === "Backlog empty" && doc.querySelector(".state"));
  expect(empty.querySelector("h2")?.textContent).toBe("No speech in the transcript");
  expect(empty.textContent).toContain("Some of the call's audio arrived after the transcript was made and isn't in it.");
});

test("an old call's date carries its year", async () => {
  const main = await open("old-call", "Old call");
  expect(main.querySelector(".head .meta")?.textContent).toMatch(new RegExp(`^March 14, ${new Date(now).getFullYear() - 1} at 10:00\\sAM · 30 min$`, "u"));
});

test("with English as the service's default, the Russian call is the one marked", async () => {
  status = { ...status, language: "en" };
  await until(() => item("Планёрка")?.querySelector(".lang-tag"));
  expect(item("Планёрка")!.querySelector(".lang-tag")?.textContent).toBe("Русский");
  expect(item("Partner sync")!.querySelector(".lang-tag")).toBeNull();
});

// ---- notes that arrive while the call is open ----------------------------------------------------------------------

const withStore = () => { status = { ...status, store: { state: "ok" }, ai: { provider: "claude", state: "ok" } }; };
/** A few of the page's refreshes (every 500 ms here). */
const refreshes = () => sleep(1200);

test("a call that finishes while it is open gets its notes without leaving it", async () => {
  withStore();
  location.hash = "late-call";
  win.dispatchEvent(new win.Event("hashchange"));
  const main = await until(() => doc.querySelector(".state h2")?.textContent === "Preparing the transcript" && doc.querySelector("#main"));
  // The transcript is published: the list says ready before the service has stored the call, so no notes state yet.
  calls.find((c) => c.id === "late-call")!.status = "ready";
  await until(() => main.querySelector(".turns"));
  expect(main.querySelector("section.notes, .notes-state")).toBeNull();
  // The service stores it and queues its notes; the page asks again once NOTES_POLL_MS (15 s) have passed.
  extra["late-call"] = { dbId: "meet:late-call", notesState: "pending", notes: null };
  const asked = fetched["late-call"]!;
  await refreshes();
  expect(fetched["late-call"]).toBe(asked);
  skew += 16_000;
  await until(() => main.querySelector(".notes-state.is-pending"));
  extra["late-call"] = { dbId: "meet:late-call", notesState: "ready", notes };
  skew += 16_000;
  const section = await until(() => main.querySelector("section.notes"));
  expect(section.querySelector(".notes-summary")?.textContent).toBe("Выручка выросла, бюджет на октябрь увеличили.");
  expect(main.querySelector(".notes-state")).toBeNull();
  expect(location.hash).toBe("#late-call"); // the same call, never reselected
  // Notes in hand: nothing more to ask.
  const done = fetched["late-call"]!;
  skew += 60_000;
  await refreshes();
  expect(fetched["late-call"]).toBe(done);
}, 20_000);

test("failed notes: after `meet-assistant summarize` in a terminal the page notices on its own", async () => {
  const main = await open("failed-call", "Failed");
  await until(() => main.querySelector(".notes-state.is-failed"));
  extra["failed-call"] = { dbId: "meet:failed-call", notesState: "pending", notes: null };
  skew += 16_000; // failed notes are asked about once a minute, not every 15 s
  await refreshes();
  expect(main.querySelector(".notes-state.is-failed")).not.toBeNull();
  skew += 50_000;
  await until(() => main.querySelector(".notes-state.is-pending"));
}, 20_000);

test("a call without notes is not asked about again long after it ended, nor by a service without notes", async () => {
  let main = await open("old-call", "Old call");
  const asked = fetched["old-call"]!;
  skew += 16_000;
  await refreshes();
  expect(fetched["old-call"]).toBe(asked);
  expect(main.querySelector("section.notes, .notes-state")).toBeNull();
  // A call that ended minutes ago, from a service that reports neither a store nor AI notes.
  status = { disk: null, apiKey: true, finishing: { current: null, queued: 0 }, language: "ru" };
  calls.push(summary("fresh-call", "Fresh call", { endedAt: Date.now() - 60_000 }));
  main = await open("fresh-call", "Fresh call");
  const first = fetched["fresh-call"]!;
  skew += 16_000;
  await refreshes();
  expect(fetched["fresh-call"]).toBe(first);
}, 20_000);

test("a meeting is deleted after the user confirms it, and the page moves on to the next one", async () => {
  const main = await open("doomed-call", "Doomed call");
  deleteFromMenu();
  const dialog = await until(() => doc.querySelector<HTMLDialogElement>("dialog.confirm"));
  expect(dialog.querySelector("h2")?.textContent).toBe("Delete this meeting?");
  expect(dialog.querySelector(".confirm-name")?.textContent).toBe("Doomed call");
  expect(dialog.querySelector("#confirm-what")?.textContent).toBe("Its recording, transcript and notes are removed from this computer. This can't be undone.");
  // Cancel leaves everything as it was.
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click();
  await until(() => !doc.querySelector("dialog.confirm"));
  expect(deletes).toEqual([]);

  deleteFromMenu();
  (await until(() => doc.querySelector<HTMLButtonElement>("dialog.confirm .btn-danger"))).click();
  await until(() => !doc.querySelector("dialog.confirm") && item("Doomed call") === undefined);
  // The start the page showed goes along: the service deletes nothing if the id has become another call since.
  expect(deletes).toEqual([{ id: "doomed-call", startedAt: now - 7_200_000 }]);
  expect(doc.getElementById("toast")?.textContent).toBe("Meeting deleted");
  // The call listed after the deleted one opens in its place.
  await until(() => location.hash === "#live-call" && doc.querySelector(".head .title")?.textContent === "Live call");
});

test("a call the service keeps retrying offers to delete it, and a refusal keeps the dialog open with the reason", async () => {
  location.hash = "retry-call";
  win.dispatchEvent(new win.Event("hashchange"));
  const button = await until(() => [...doc.querySelectorAll<HTMLButtonElement>(".state .btn")].find((b) => b.textContent === "Delete meeting"));
  expect(doc.querySelector(".state .aside")?.textContent).toBe("Don't need this call? Delete it, and the service stops trying.");
  deleteError = "busy";
  try {
    button.click();
    const dialog = await until(() => doc.querySelector<HTMLDialogElement>("dialog.confirm"));
    expect(dialog.querySelector("#confirm-what")?.textContent).toBe("Its recording is removed from this computer, and the service stops trying to transcribe it. This can't be undone.");
    dialog.querySelector<HTMLButtonElement>(".btn-danger")!.click();
    const error = await until(() => { const e = dialog.querySelector<HTMLElement>(".err"); return e && !e.hidden && e; });
    expect(error.textContent).toBe("The meeting is still being recorded or processed. Try again once it's done.");
    expect(dialog.open).toBe(true);
    expect(item("Retry call")).toBeDefined();
    dialog.querySelector<HTMLButtonElement>(".btn-outline")!.click();
    await until(() => !doc.querySelector("dialog.confirm"));
  } finally {
    deleteError = null;
  }
});

test("a call still being recorded has no ⋯ menu to delete it from", async () => {
  location.hash = "live-call";
  win.dispatchEvent(new win.Event("hashchange"));
  await until(() => doc.querySelector(".head .title")?.textContent === "Live call");
  expect(doc.querySelector('.head [aria-label="More actions"]')).toBeNull(); // nothing to offer: no ⋯ at all
  expect(doc.querySelector('.head [aria-label="Rename meeting"]')).not.toBeNull();
});

test("the brand row says which version runs", async () => {
  status = { ...status, version: "0.9.5" };
  await until(() => doc.getElementById("version")?.textContent === "v0.9.5");
});

test("a service that answers 'not found' for a call it still has (one from before deleting) is not taken for done", async () => {
  location.hash = "retry-call";
  win.dispatchEvent(new win.Event("hashchange"));
  await until(() => doc.querySelector(".head .title")?.textContent === "Retry call");
  deleteError = "not_found";
  try {
    deleteFromMenu();
    const dialog = await until(() => doc.querySelector<HTMLDialogElement>("dialog.confirm"));
    dialog.querySelector<HTMLButtonElement>(".btn-danger")!.click();
    const error = await until(() => { const e = dialog.querySelector<HTMLElement>(".err"); return e && !e.hidden && e; });
    expect(error.textContent).toBe("This version of the service can't delete meetings. Update it and try again.");
    expect(item("Retry call")).toBeDefined();
    dialog.querySelector<HTMLButtonElement>(".btn-outline")!.click();
    await until(() => !doc.querySelector("dialog.confirm"));
  } finally {
    deleteError = null;
  }
});

test("a delete the service refuses because the id now names another call keeps the dialog open and says so", async () => {
  location.hash = "retry-call";
  win.dispatchEvent(new win.Event("hashchange"));
  await until(() => doc.querySelector(".head .title")?.textContent === "Retry call");
  deleteError = "changed";
  try {
    deleteFromMenu();
    const dialog = await until(() => doc.querySelector<HTMLDialogElement>("dialog.confirm"));
    dialog.querySelector<HTMLButtonElement>(".btn-danger")!.click();
    const error = await until(() => { const e = dialog.querySelector<HTMLElement>(".err"); return e && !e.hidden && e; });
    expect(error.textContent).toBe("This meeting changed while the dialog was open, so nothing was deleted. Check the list and try again.");
    expect(item("Retry call")).toBeDefined();
    dialog.querySelector<HTMLButtonElement>(".btn-outline")!.click();
    await until(() => !doc.querySelector("dialog.confirm"));
  } finally {
    deleteError = null;
  }
});

test("while the service is down the brand row shows the extension's own version, not a step it can no longer report", async () => {
  status = { ...status, version: "0.9.5", update: { current: "0.9.5", state: "available", available: "0.9.6", selfUpdate: true, installing: { step: "activating", version: "0.9.6" } } };
  await until(() => doc.getElementById("version")?.textContent === "Restarting");
  offlineCalls = true;
  try {
    await until(() => doc.getElementById("version")?.textContent === "v0.9.4");
  } finally {
    offlineCalls = false;
    status = { disk: null, apiKey: true, finishing: { current: null, queued: 0 }, language: "ru" };
  }
});

test("the heading's ⋯ menu: the pencil stays with the title, the menu opens on its item, Escape and a click elsewhere close it", async () => {
  const main = await open("notes-call", "Итоги недели");
  // The pencil sits in the title itself, after its last word; ⋯ is a separate control at the heading's end.
  expect(main.querySelector('.head .title [aria-label="Rename meeting"]')).not.toBeNull();
  expect(main.querySelector(".head .title")?.textContent).toBe("Итоги недели");
  const trigger = main.querySelector<HTMLButtonElement>('.head [aria-label="More actions"]')!;
  const menu = main.querySelector<HTMLElement>('.head [role="menu"]')!;
  expect([trigger.getAttribute("aria-haspopup"), trigger.getAttribute("aria-expanded"), menu.hidden]).toEqual(["menu", "false", true]);
  trigger.click();
  expect([trigger.getAttribute("aria-expanded"), menu.hidden]).toEqual(["true", false]);
  expect(doc.activeElement?.textContent).toBe("Delete meeting");
  menu.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
  expect([trigger.getAttribute("aria-expanded"), menu.hidden]).toEqual(["false", true]);
  expect(doc.activeElement).toBe(trigger);
  // ArrowDown on ⋯ opens it too; a press anywhere else closes it without deleting anything.
  trigger.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as unknown as Event);
  expect(menu.hidden).toBe(false);
  doc.body.dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event);
  expect(menu.hidden).toBe(true);
  expect(doc.querySelector("dialog.confirm")).toBeNull();
});

test("the heading rebuilt by a poll while ⋯ is open keeps the menu open with the keyboard in it, and leaks no listener", async () => {
  const main = await open("notes-call", "Итоги недели");
  const before = main.querySelector<HTMLButtonElement>('.head [aria-label="More actions"]')!;
  before.click();
  expect(doc.activeElement?.textContent).toBe("Delete meeting");
  const saved = status;
  status = { ...status, language: "en" }; // what the page shows changes: the next poll rebuilds the heading
  try {
    const after = await until(() => { const t = doc.querySelector<HTMLButtonElement>('.head [aria-label="More actions"]'); return t !== before && t; });
    const menu = doc.querySelector<HTMLElement>('.head [role="menu"]')!;
    expect([after.getAttribute("aria-expanded"), menu.hidden]).toEqual(["true", false]);
    expect(doc.activeElement).toBe(menu.querySelector('[role="menuitem"]'));
    // The keyboard back on ⋯ with the menu still open: a rebuild keeps it on ⋯, not on the item.
    after.focus();
    status = { ...status, language: "ru" };
    const again = await until(() => { const t = doc.querySelector<HTMLButtonElement>('.head [aria-label="More actions"]'); return t !== after && t; });
    expect(doc.activeElement).toBe(again);
    expect(doc.querySelector<HTMLElement>('.head [role="menu"]')!.hidden).toBe(false);
    // The one page-wide listener closes the menu on screen; nothing is left listening for the detached ones.
    doc.body.dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event);
    expect([again.getAttribute("aria-expanded"), doc.querySelector<HTMLElement>('.head [role="menu"]')!.hidden]).toEqual(["false", true]);
    expect(menu.isConnected).toBe(false);
  } finally {
    status = saved;
  }
});

test("a chat message is a row of its own with a badge; the copied text labels it", async () => {
  const main = await open("chat-call", "Design sync");
  const rows = await until(() => main.querySelectorAll(".turns > li").length === 4 && [...main.querySelectorAll(".turns > li")]);
  expect(rows.map((li) => [li.querySelector(".turn-name")?.textContent, li.querySelector(".turn-kind")?.textContent ?? null, li.querySelector(".turn-text")?.textContent, li.classList.contains("is-chat")])).toEqual([
    ["Anna Test", null, "Look at the mockup.", false],
    ["Anna Test", "chat", "https://example.com/mockup", true],
    ["Anna Test", null, "Second column.", false],
    ["Boris Test", "private chat", "only for you\nand this line", true], // shown on two lines (white-space: pre-line)
  ]);
  ([...doc.querySelectorAll(".actions button")] as HTMLButtonElement[]).find((b) => b.textContent === "Copy text")!.click();
  await until(() => copied.includes("Design sync"));
  expect(copied).toContain("Anna Test (00:01): Look at the mockup.\n\nAnna Test (chat) (00:05): https://example.com/mockup\n\nAnna Test (00:08): Second column.\n\nBoris Test (private chat) (00:12): only for you / and this line\n");
});

function groupFixture(suffix = "") {
  const startedAt = now - 7_200_000;
  const first = summary("group-first" + suffix, "Design review" + suffix, { startedAt, endedAt: startedAt + 2_000, durationMs: 2_000, turns: 1 });
  const later = summary("group-later" + suffix, "Design review rejoin" + suffix, { startedAt: startedAt + 20_000, endedAt: startedAt + 42_000, durationMs: 22_000 });
  const parts = [first.id, later.id];
  const guard = { count: 2, digest: "a".repeat(64) };
  const firstGuard = { count: 1, digest: "b".repeat(64) };
  const laterGuard = { count: 1, digest: "c".repeat(64) };
  const grouped = { ...first, endedAt: later.endedAt, durationMs: 24_000, turns: 2, parts, guard };
  const oldStatus = status;
  status = { ...status, meetingGuards: 1 };
  const t = transcript(first.id, "en", first.title);
  t.turns.push({ ...t.turns[0]!, index: 1, startTime: 21, endTime: 22, text: "After the rejoin." });
  const fields = { transcript: t, breaks: [{ at: 20, gap: 18 }], notesState: "unwritten" };
  calls.push(grouped);
  extra[first.id] = fields;
  return { first, later, grouped, fields, parts, guard, firstGuard, laterGuard, cleanup: () => {
    status = oldStatus;
    for (const call of [first, later, grouped]) {
      const index = calls.findIndex((c) => c === call);
      if (index >= 0) calls.splice(index, 1);
    }
    delete extra[first.id];
  } };
}

test("a member link shows the group's transcript and the rejoin separates even nearby speech by the same person", async () => {
  const g = groupFixture();
  try {
    const main = await open(g.later.id, g.first.title);
    const rows = [...main.querySelectorAll(".turns > li")];
    expect(rows.map(row => row.className)).toEqual(["turn", "rejoin-row", "turn"]);
    expect(rows[1]?.textContent).toContain("Rejoined after 18 sec");
    const listed = await until(() => item(g.first.title));
    expect(listed.getAttribute("aria-current")).toBe("true");
    expect(item(g.first.title)?.textContent).toContain("2 recordings");
    expect(item(g.later.title)).toBeUndefined();
    ([...main.querySelectorAll(".actions button")] as HTMLButtonElement[]).find(b => b.textContent === "Copy text")!.click();
    await until(() => copied.includes("After the rejoin."));
    expect(copied).toContain("Anna Test (00:01): Let us start.\n\n00:20 · Rejoined after 18 sec\n\nAnna Test (00:21): After the rejoin.");
  } finally { g.cleanup(); }
});

test("split and merge send the boundary and open the meeting containing the rejoin", async () => {
  const g = groupFixture();
  changeBoundary = (action) => {
    if (action === "split") {
      calls.splice(calls.indexOf(g.grouped), 1, g.first, Object.assign(g.later, { mergePrevious: g.first.id, guard: g.laterGuard, mergePreviousGuard: g.firstGuard }));
      delete extra[g.first.id];
      return g.later.id;
    }
    calls.splice(calls.indexOf(g.first), 2, g.grouped);
    extra[g.first.id] = g.fields;
    return g.first.id;
  };
  try {
    const main = await open(g.first.id, g.first.title);
    main.querySelector<HTMLButtonElement>(".rejoin-row button")!.click();
    await until(() => main.querySelector(".title")?.textContent === g.later.title);
    expect(location.hash).toBe("#group-later");
    expect(groupRequests.at(-1)).toEqual({ ui: "group", action: "split", id: g.later.id, previousId: g.first.id, guard: g.guard });
    main.querySelector<HTMLButtonElement>('.head [aria-label="More actions"]')!.click();
    expect(doc.activeElement?.textContent).toBe("Merge with previous meeting");
    (doc.activeElement as HTMLButtonElement).click();
    await until(() => main.querySelector(".rejoin-row"));
    expect(location.hash).toBe("#group-first");
    expect(groupRequests.at(-1)).toEqual({ ui: "group", action: "merge", id: g.later.id, previousId: g.first.id, guard: g.laterGuard, previousGuard: g.firstGuard });
    expect(item(g.later.title)).toBeUndefined();
  } finally { changeBoundary = undefined; g.cleanup(); }
});

test.each([["unwritten", "Write notes"], ["failed", "Try again"]])("%s group notes can be requested for the confirmed members", async (notesState, label) => {
  const g = groupFixture();
  extra[g.first.id] = { ...g.fields, notesState };
  try {
    await open("english-call", "Partner sync");
    const main = await open(g.first.id, g.first.title);
    const button = [...main.querySelectorAll<HTMLButtonElement>(".notes-state button")].find(b => b.textContent === label)!;
    button.click();
    await until(() => main.querySelector(".notes-state.is-pending"));
    expect(notesRequests.at(-1)).toEqual({ ui: "notes", id: g.first.id, startedAt: g.first.startedAt, guard: g.guard });
  } finally { g.cleanup(); }
});

test("rename and delete carry the displayed group membership", async () => {
  const g = groupFixture();
  try {
    const main = await open(g.first.id, g.first.title);
    main.querySelector<HTMLButtonElement>('[aria-label="Rename meeting"]')!.click();
    const input = main.querySelector<HTMLInputElement>(".title-input")!;
    input.value = "Renamed review";
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }) as unknown as Event);
    await until(() => main.querySelector(".title")?.textContent === "Renamed review");
    expect(renames.at(-1)).toEqual({ ui: "rename", id: g.first.id, title: "Renamed review", startedAt: g.first.startedAt, guard: g.guard });
    deleteFromMenu();
    const dialog = doc.querySelector<HTMLDialogElement>("dialog.confirm")!;
    expect(dialog.textContent).toContain("All 2 recordings");
    dialog.querySelector<HTMLButtonElement>(".btn-danger")!.click();
    await until(() => !doc.querySelector("dialog.confirm"));
    expect(deletes.at(-1)).toEqual({ id: g.first.id, startedAt: g.first.startedAt, guard: g.guard });
  } finally { g.cleanup(); }
});

test("a group download uses the daemon's current notes snapshot", async () => {
  const g = groupFixture();
  extra[g.first.id] = { ...g.fields, notesState: "ready", notes };
  const count = blobs.length;
  try {
    await open("english-call", "Partner sync");
    const main = await open(g.first.id, g.first.title);
    expect(main.querySelector(".notes-summary")?.textContent).toBe(notes.short_summary);
    [...main.querySelectorAll<HTMLButtonElement>(".actions button")].find(b => b.textContent === "Download .md")!.click();
    await until(() => blobs.length > count);
    // The exported snapshot can omit notes after a rejoin the page has not seen yet.
    expect(await blobs.at(-1)!.text()).toBe(markdown);
  } finally { g.cleanup(); }
});

test.each(["not_found", "changed"])("stale delete (%s) replaces the confirmation with the surviving members and their count", async (refusal) => {
  const g = groupFixture("-stale");
  const survivor = { ...g.later, parts: [g.later.id, "group-third"],
    guard: { count: 2, digest: "b".repeat(64) } };
  Object.assign(g.grouped, { parts: [...g.parts, "group-third"], guard: { count: 3, digest: "a".repeat(64) } });
  const oldStatus = status;
  status = { ...status, meetingGuards: 1 };
  try {
    await open("english-call", "Partner sync");
    await open(g.first.id, g.first.title);
    deleteFromMenu();
    const dialog = doc.querySelector<HTMLDialogElement>("dialog.confirm")!;
    expect(dialog.textContent).toContain("All 3 recordings");
    calls.splice(calls.indexOf(g.grouped), 1, survivor);
    // Previous tests leave toast text in the DOM after it fades.
    doc.getElementById("toast")!.textContent = "";
    deleteError = refusal;
    const sent = deletes.length;
    dialog.querySelector<HTMLButtonElement>(".btn-danger")!.click();
    await until(() => doc.querySelector("dialog.confirm")?.textContent?.includes("All 2 recordings"));
    expect(doc.querySelector("dialog.confirm")?.textContent).toContain(survivor.title);
    expect(doc.getElementById("toast")?.textContent).not.toBe("Meeting deleted");
    expect(doc.querySelector<HTMLButtonElement>("dialog.confirm .btn-danger")?.disabled).toBe(false);
    expect(deletes).toHaveLength(sent + 1); // Refreshing never confirms the new membership on its own.
    deleteError = null;
    doc.querySelector<HTMLButtonElement>("dialog.confirm .btn-danger")!.click();
    await until(() => !doc.querySelector("dialog.confirm"));
    expect(deletes.at(-1)).toEqual({ id: survivor.id, startedAt: survivor.startedAt, guard: survivor.guard });
  } finally {
    doc.querySelector<HTMLDialogElement>("dialog.confirm")?.close();
    deleteError = null;
    status = oldStatus;
    if (calls.includes(survivor)) calls.splice(calls.indexOf(survivor), 1);
    g.cleanup();
  }
});

test("group rename describes the first recording as the source of the meeting title", async () => {
  const g = groupFixture("-rename");
  try {
    const main = await open(g.first.id, g.first.title);
    main.querySelector<HTMLButtonElement>('[aria-label="Rename meeting"]')!.click();
    expect(main.querySelector(".head")?.textContent).toContain("The meeting uses the title of its first recording.");
  } finally {
    doc.querySelector<HTMLInputElement>(".title-input")?.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape" }) as unknown as Event);
    g.cleanup();
  }
});

test("historical group notes show the effective off reason instead of a write action", async () => {
  const g = groupFixture("-off");
  status = { ...status, ai: { provider: "auto", state: "off", message: "Neither Claude Code nor Codex is installed." } };
  try {
    await open("english-call", "Partner sync");
    const main = await open(g.first.id, g.first.title);
    const reason = await until(() => [...main.querySelectorAll(".notes-state p")].find(p => p.textContent?.includes("Neither Claude Code nor Codex")));
    expect(reason.textContent).toBe("Neither Claude Code nor Codex is installed.");
    expect(main.querySelector(".notes-state button")).toBeNull();
  } finally { g.cleanup(); }
});

test("a grouped preview without identity guards offers only read actions", async () => {
  const g = groupFixture("-preview");
  Object.assign(g.grouped, { guard: undefined });
  delete status.meetingGuards;
  try {
    await open("english-call", "Partner sync");
    const main = await open(g.first.id, g.first.title);
    expect(Boolean(main.querySelector('[aria-label="Rename meeting"]'))).toBe(false);
    expect(Boolean(main.querySelector('[aria-label="More actions"]'))).toBe(false);
    expect(Boolean(main.querySelector(".rejoin-row button"))).toBe(false);
    expect(Boolean(main.querySelector(".notes-state button"))).toBe(false);
  } finally { g.cleanup(); }
});

test.each(["rename", "notes", "group"])("%s refreshes changed membership before the user tries again", async (action) => {
  const g = groupFixture(`-${action}-changed`);
  const nextGuard = { count: 3, digest: "d".repeat(64) };
  const sent = action === "rename" ? renames : action === "notes" ? notesRequests : groupRequests;
  const before = sent.length;
  staleAction = action;
  onStaleAction = () => Object.assign(g.grouped, { parts: [...g.parts, "group-third"], guard: nextGuard });
  changeBoundary = () => g.first.id;
  try {
    await open("english-call", "Partner sync");
    const main = await open(g.first.id, g.first.title);
    const click = () => {
      if (action === "rename") {
        main.querySelector<HTMLButtonElement>('[aria-label="Rename meeting"]')!.click();
        const input = main.querySelector<HTMLInputElement>(".title-input")!;
        input.value = "Confirmed review";
        input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }) as unknown as Event);
      } else if (action === "notes") main.querySelector<HTMLButtonElement>(".notes-state button")!.click();
      else main.querySelector<HTMLButtonElement>(".rejoin-row button")!.click();
    };
    click();
    await until(() => main.querySelector(".head .meta")?.textContent?.includes("3 recordings"));
    expect(sent).toHaveLength(before + 1);
    expect((sent.at(-1) as { guard: unknown }).guard).toEqual(g.guard);
    click();
    await until(() => sent.length === before + 2);
    expect((sent.at(-1) as { guard: unknown }).guard).toEqual(nextGuard);
    if (action === "rename") await until(() => main.querySelector(".title")?.textContent === "Confirmed review");
    if (action === "notes") await until(() => main.querySelector(".notes-state.is-pending"));
  } finally { staleAction = null; onStaleAction = undefined; changeBoundary = undefined; g.cleanup(); }
});
