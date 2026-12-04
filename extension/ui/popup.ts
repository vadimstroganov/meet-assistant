// Toolbar popup: the call in the active tab (record / stop / rename / its language), the last few meetings, the
// auto-capture switch.
// The call comes from the tab's relay, the meetings from the service through the worker; both are polled while the
// popup is open, which is only ever a few seconds or minutes. When the call is not really being captured (the relay's
// health), the disk runs out, or the service needs the user (a key, AI notes, an update; warnings.ts), the popup says
// so and what to do.

import {
  aiCheckButton, aiCheckState, ask, askTab, autoCapture, avatar, capitalize, checkAiNow, chip, clock, command, durationLabel, h, icon, mascot, meetingsUrl,
  plural, showVersion, timer, whenLabel,
  type CallSummary, type CaptureProblem, type Pose, type ServiceReply, type ServiceStatus, type TabState,
} from "./shared";
import { noteRows, noteText, serviceNote, type Note } from "./warnings";
import { DEFAULT_LANGUAGE, LANGUAGES, START_COMMAND, STATUS_COMMAND, callLanguage } from "../src/shared";

interface Tab { id: number; state: TabState | null }

let tab: Tab | null = null;
let service: "ok" | "offline" | "unknown" = "unknown";
let status: ServiceStatus | null = null;
let stuckReload = false; // the worker gave up reloading itself onto the service's build
let mac = false; // where the service can be switched off in Login Items
let calls: CallSummary[] | null = null;
let auto = true;
let editing = false;
let heroKey = "";
let busy = false;

const heroSlot = document.getElementById("hero")!;
const recent = document.getElementById("recent")!;
const autoSwitch = document.getElementById("auto") as HTMLInputElement;
const versionEl = document.getElementById("version")!;

// ---- data ---------------------------------------------------------------------------------------------------------

async function loadTab(): Promise<void> {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id === undefined || !active.url?.startsWith("https://meet.google.com/")) {
    tab = null;
    return;
  }
  tab = { id: active.id, state: await askTab<TabState>(active.id, { ui: "tab.state" }) };
}

async function loadService(): Promise<void> {
  const reply = await ask<ServiceReply>({ ui: "service" });
  service = reply.ok && reply.data.state === "ok" ? "ok" : "offline";
  status = reply.ok ? reply.data.status ?? null : null;
  stuckReload = reply.ok && reply.data.stuckReload === true;
}

async function loadPlatform(): Promise<void> {
  try {
    mac = (await chrome.runtime.getPlatformInfo()).os === "mac";
  } catch {
    mac = false; // no platform info (a preview, a test): the generic advice only
  }
}

async function loadCalls(): Promise<void> {
  const reply = await ask<CallSummary[]>({ ui: "calls", limit: 5 });
  if (reply.ok) calls = reply.data;
  else if (calls === null && reply.error !== "offline") calls = [];
}

// ---- hero ---------------------------------------------------------------------------------------------------------

type Center = {
  pose: Pose; title: string; body: (string | Node)[]; hint?: (string | Node)[]; action?: { label: string; icon: string; run: () => void }; language?: boolean;
};

const reloadTab = (id: number) => ({ label: "Reload tab", icon: "retry", run: () => void chrome.tabs.reload(id).then(() => window.close()) });
const problemOf = (st: TabState | null | undefined): CaptureProblem | null => st?.health?.problem ?? null;

// The service's own note (disk, keys, AI notes, updates, a reload by hand), when it answers.
function note(inCall: boolean): Note | null {
  return service === "ok" ? serviceNote({ status, stuckReload, inCall, now: Date.now() }) : null;
}

// The call's language as the picker shows it: the tab's choice, else the service's default (fresher than the relay's
// copy of it). A relay from before languages says neither.
function shownLanguage(st: TabState): string {
  const fallback = callLanguage(status?.language);
  if (st.languageChosen === false && fallback !== null) return fallback;
  return callLanguage(st.language) ?? fallback ?? DEFAULT_LANGUAGE;
}

function centerModel(): Center {
  if (service === "offline" && tab?.state?.phase !== "in_call") {
    return {
      pose: "unplugged", title: "Recording service isn't responding",
      body: ["Run ", command(START_COMMAND), " in a terminal, or ", command(STATUS_COMMAND), " to see what's wrong."],
      // A user may have switched the service off in Login Items, where macOS lists it under a name the popup cannot
      // know (the program's, or its signer's); the status command above can tell (launchctl) and says so.
      hint: mac ? ["Keeps stopping? It may be switched off in System Settings → General → Login Items."] : undefined,
      action: { label: "Check again", icon: "retry", run: () => void refresh() },
    };
  }
  if (tab !== null && tab.state === null) {
    return {
      pose: "unplugged", title: "Reload this tab",
      body: ["This Meet tab was opened with an older version of the extension, so its call isn't being recorded."],
      action: reloadTab(tab.id),
    };
  }
  // The relay is there but the page realm is not: the tab was open before the extension was installed.
  if (tab !== null && problemOf(tab.state) === "no_page") {
    return {
      pose: "unplugged", title: "Reload this tab",
      body: ["This Meet tab was opened before the extension was turned on, so its call won't be recorded."],
      action: reloadTab(tab.id),
    };
  }
  if (tab?.state?.phase === "lobby") {
    // What this tab will do was fixed when it opened (or by a pause); the switch below applies to tabs opened later.
    return tab.state.recording
      ? { pose: "hello", title: "Meeting is open", body: ["Recording starts as soon as you join the call."], language: true }
      : { pose: "sleeping", title: "Meeting is open", body: ["This tab won't record until you turn recording on."],
          action: { label: "Record call", icon: "record", run: () => void setRecording(true) }, language: true };
  }
  return {
    pose: auto ? "hello" : "sleeping", title: auto ? "Waiting for a call" : "Auto-record is off",
    body: [auto ? "Join a call in Google Meet and recording starts on its own." : "In a call, click “Record call”."],
  };
}

const WAVE = `<svg viewBox="0 0 190 16" fill="none" aria-hidden="true"><path d="M3 10c18-7 30 5 48 1s28-9 46-3 30 7 48 2 26-7 42-3" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`;

function renderCenter(m: Center, note: Note | null): HTMLElement {
  const wave = h("span", { class: "wave" });
  wave.innerHTML = WAVE; // static markup, no data
  return h("div", { class: ["center", m.language === true && "has-lang", note !== null && "has-warn"].filter(Boolean).join(" ") },
    mascot(m.pose, "center-mascot"),
    wave,
    h("h1", {}, m.title),
    h("p", {}, ...m.body),
    m.hint !== undefined && h("p", { class: "center-hint" }, ...m.hint),
    m.action && h("button", { class: "btn btn-primary", type: "button", onclick: m.action.run }, icon(m.action.icon), m.action.label),
    m.language === true && tab?.state && languagePicker(tab.state),
    note !== null && warning(note, "center-warn"),
  );
}

// A note's words; a command is set apart, and chrome://extensions is a link (pages cannot navigate there themselves).
function noteParts(note: Note): (string | Node)[] {
  return note.parts.map((part) => {
    if (typeof part === "string") return part;
    if ("code" in part) return command(part.code);
    return h("button", { class: "inline-link", type: "button", onclick: () => void chrome.tabs.create({ url: part.extensions }).then(() => window.close()) }, part.extensions);
  });
}

// What the note offers after its words: AI notes checked again now, the service's answer shown at once.
function noteAction(note: Note): (string | Node)[] {
  if (note.action !== "ai.resume") return [];
  const found = (ai: NonNullable<ServiceStatus["ai"]>) => { if (status !== null) status = { ...status, ai }; };
  return [" ", aiCheckButton(aiCheckState(status?.ai), () => void checkAiNow(found, render))];
}

function warning(note: Note, extra = ""): HTMLElement {
  return h("div", { class: ["warn", note.tone === "info" && "is-info", extra].filter(Boolean).join(" "), role: "status", title: note.full },
    icon(note.tone === "info" ? "info" : "warning"), h("span", {}, ...noteParts(note), ...noteAction(note)));
}

// What the card says when the call is recorded with a problem: the state line and what to do. The mascot looks worried
// for every problem, "Only hearing you" too: the call is not being recorded as it should be.
interface Trouble { state: string; text: (string | Node)[] }
function trouble(problem: CaptureProblem, since: number | null): Trouble {
  switch (problem) {
    case "no_page":
      return { state: "Can't hear the call", text: ["This call isn't being recorded: the tab was opened before the extension was turned on. Reload it and rejoin the call."] };
    case "no_audio":
      return {
        state: "Can't hear the call",
        text: [`No audio from the tab${since !== null ? ` since ${clock(since)}` : ""}. If others are talking, reload the Meet tab and rejoin the call.`],
      };
    case "remote_silent":
      return { state: "Only hearing you", text: ["Captions are coming in, but the other participants' audio isn't. Reload the Meet tab and rejoin the call."] };
    case "disk_full":
      return { state: "Call is waiting in the tab", text: ["The disk is full, and the tab can hold the call for only a few minutes. Free up space and recording continues."] };
    case "service_down":
      return {
        state: "Call is waiting in the tab",
        text: ["The recording service isn't responding, and the tab can hold the call for only a few minutes. Run ", command(START_COMMAND), " in a terminal, or ", command(STATUS_COMMAND), " to see what's wrong."],
      };
  }
}

function titleOf(st: TabState): string {
  return st.title ?? st.code ?? "Untitled call";
}

function peopleLine(st: TabState): HTMLElement {
  const present = st.participants.filter((p) => p.present).map((p) => p.name);
  const first = (n: string) => n.split(/\s+/u)[0]!;
  let text: string;
  if (present.length === 0) text = "Just you so far";
  else if (present.length <= 2) text = present.map(first).join(" and ");
  else text = `${first(present[0]!)}, ${first(present[1]!)}, and ${present.length - 2} more`;
  return h("div", { class: "people" }, present.length > 0 && h("span", { class: "stack" }, ...present.slice(0, 3).map(avatar)), h("span", {}, text));
}

function renderCard(st: TabState): HTMLElement {
  const live = st.recording;
  const titleRow = h("div", { class: "card-title-row" });
  if (editing) {
    const input = h("input", { class: "title-input", value: titleOf(st), maxlength: "200", "aria-label": "Call title" });
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      editing = false;
      const title = input.value.trim();
      if (save && title && title !== titleOf(st) && tab) {
        void askTab<TabState>(tab.id, { ui: "tab.title", title }).then((next) => {
          if (tab && next) tab.state = next;
          render(true);
        });
      } else render(true);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
    titleRow.append(input);
    queueMicrotask(() => { input.focus(); input.select(); });
  } else {
    titleRow.append(
      h("h1", { class: "card-title" }, titleOf(st)),
      h("button", { class: "icon-btn", type: "button", "aria-label": "Rename call", title: "Rename", onclick: () => { editing = true; render(true); } }, icon("pencil")),
    );
  }

  // Without the page realm nothing is recorded, paused or not; the other problems only matter while recording. A card
  // with a problem trades the timer and the people for what went wrong and what to do: Chrome caps a popup at 600 px.
  const problem = problemOf(st);
  const issue = problem === "no_page" || (live && problem !== null) ? trouble(problem, st.health?.since ?? null) : null;
  const since = st.recordingSince ?? st.joinedAt ?? Date.now();
  const state = issue !== null
    ? [h("div", { class: "state-row is-trouble" }, icon("warning"), issue.state), h("p", { class: "trouble-note" }, ...issue.text)]
    : live
      ? [h("div", { class: "state-row" }, h("span", { class: "live-dot", "aria-hidden": "true" }), "Recording", languagePicker(st)),
         h("div", { class: "timer", id: "timer", dataset: { since: String(since) }, "aria-label": "Recording time" }, timer(Date.now() - since))]
      // Short enough to share its row with the language picker: a wrapped row would push the popup past 600 px. The
      // note below says why.
      : [h("div", { class: "state-row" }, icon("moon"), st.autoCapture ? "Recording paused" : "Not recording", languagePicker(st)),
         h("p", { class: "card-note" }, st.autoCapture ? "Nothing new is saved until you resume." : "Auto-record is off, but you can record this call.")];

  // Otherwise one short note takes the people's place, the most useful first: the service as the popup sees it (the
  // relay waits 10 s before calling it a problem), then what was already lost, then the service's own note (the disk,
  // the speech-to-text key). Only a recorded call waits in the tab: a paused one drops what the page captures, so its
  // note names the service and nothing else.
  const own = note(true);
  const text: (string | Node)[] | null = issue !== null
    ? null
    : service === "offline"
      ? live
        ? ["The service isn't responding, so the call waits in the tab. Run ", command(START_COMMAND), ", or ", command(STATUS_COMMAND), " to see what's wrong."]
        : ["The recording service isn't responding. Run ", command(START_COMMAND), ", or ", command(STATUS_COMMAND), " to see what's wrong."]
      : st.service === "failing"
        ? [live ? "The call is waiting in the tab: the service isn't accepting recordings yet." : "The service isn't accepting recordings yet."]
        : live && (st.health?.lost ?? 0) > 0
          ? ["Part of the call was lost: the service didn't respond for too long."]
          : own !== null ? noteParts(own) : null; // on a call card only alerts (warnings.ts)

  const action = problem === "no_page" && tab !== null
    ? h("button", { class: "btn btn-primary", type: "button", onclick: reloadTab(tab.id).run }, icon("retry"), "Reload tab")
    : live
      ? h("button", { class: "btn btn-outline", type: "button", onclick: () => void setRecording(false), disabled: busy }, icon("stop"), "Stop recording")
      : h("button", { class: "btn btn-primary", type: "button", onclick: () => void setRecording(true), disabled: busy }, icon("record"), st.autoCapture ? "Resume recording" : "Record call");

  return h("div", { class: `card ${issue !== null ? "has-trouble" : live ? "is-live" : "is-paused"}` },
    mascot(issue !== null ? "unplugged" : live ? "listening" : "sleeping", "card-mascot"),
    titleRow, ...state,
    issue === null && (text !== null ? h("div", { class: "card-warn", role: "status" }, icon("warning"), h("span", {}, ...text)) : peopleLine(st)),
    action);
}

// The language the call is spoken in: Whisper transcribes the call in it, and Meet's captions (which name the speakers)
// are asked for in it. A quiet pill; the list opens as a small card (customizable select, popup.css).
function languagePicker(st: TabState): HTMLElement {
  const button = h("button", { type: "button" }, icon("translate"), document.createElement("selectedcontent"), icon("caret", "caret"));
  const select = h("select", { class: "lang", "aria-label": "Call language", title: "Call language" }, button,
    ...LANGUAGES.map((l) => h("option", { value: l.code, lang: l.code }, l.name)));
  select.value = shownLanguage(st);
  select.addEventListener("change", () => void setLanguage(select.value));
  return select;
}

function picking(): boolean {
  try {
    return document.querySelector(".lang:open") !== null;
  } catch {
    return false; // no `:open` (a browser without customizable select): a refresh may close its list, one click lost
  }
}

async function setLanguage(language: string): Promise<void> {
  if (tab === null) return;
  const next = await askTab<TabState>(tab.id, { ui: "tab.language", language });
  if (tab && next) tab.state = next;
  render(true);
}

async function setRecording(on: boolean): Promise<void> {
  if (tab === null || busy) return;
  busy = true;
  render(true);
  const next = await askTab<TabState>(tab.id, { ui: "tab.record", on });
  busy = false;
  if (next) tab.state = next;
  render(true);
  setTimeout(() => void loadCalls().then(renderRecent), 1500);
}

// Everything the hero shows, so a change re-renders it and nothing else does (a re-render restarts the mascot's entrance).
function heroKeyOf(): string {
  const st = tab?.state;
  if (st?.phase === "in_call") {
    const problem = problemOf(st);
    return JSON.stringify(["card", st.recording, st.title, shownLanguage(st), st.code, st.autoCapture, st.service, service, busy, editing,
      st.participants.filter((p) => p.present).map((p) => p.name), problem, problem === "no_audio" ? st.health?.since : null,
      (st.health?.lost ?? 0) > 0, noteText(note(true))]);
  }
  const m = centerModel();
  const words = (parts: (string | Node)[] | undefined) => parts?.map((b) => (typeof b === "string" ? b : b.textContent));
  return JSON.stringify(["center", m.pose, m.title, words(m.body), words(m.hint),
    m.language === true && tab?.state && shownLanguage(tab.state), noteText(note(false))]);
}

function renderHero(force = false): void {
  const key = heroKeyOf();
  if (!force && key === heroKey) return;
  // Leave a title being edited or a language list held open alone: the periodic refresh must not pull them from under
  // the user.
  if (!force && (editing || picking())) return;
  heroKey = key;
  const st = tab?.state;
  heroSlot.replaceChildren(st?.phase === "in_call" ? renderCard(st) : renderCenter(centerModel(), note(false)));
}

// ---- recent -------------------------------------------------------------------------------------------------------

function openMeetings(id?: string): void {
  void chrome.tabs.create({ url: meetingsUrl(id) }).then(() => window.close());
}

function renderRecent(): void {
  // Without the service there is nothing to list, and the hero already says why.
  (recent.parentElement as HTMLElement).hidden = service === "offline";
  if (calls === null) {
    recent.replaceChildren(...[0, 1, 2].map(() => h("li", {}, h("div", { class: "row skeleton skeleton-row", "aria-hidden": "true" }))));
    return;
  }
  if (calls.length === 0) {
    recent.replaceChildren(h("li", { class: "recent-empty" }, service === "offline" ? "Meetings show up here once the service is running." : "Recorded meetings show up here."));
    return;
  }
  // Chrome caps a popup at 600 px: a call card, a hero with a button or the language picker, or a warning is taller,
  // so one row fewer (a long warning two or three), and a hero with both keeps only one.
  const inCall = tab?.state?.phase === "in_call";
  const m = centerModel();
  const long = noteRows(note(false));
  const tall = inCall ? 1 : Number(m.action !== undefined || m.language === true) + long;
  // A long note under a button (and the picker, or a longer text), or the longest under the picker, leaves room for no
  // row at all ("All meetings" stays).
  const crowded = !inCall && ((m.action !== undefined && long >= 2) || tall >= 4);
  const rows = crowded ? 0 : Math.max(1, 3 - tall);
  recent.replaceChildren(...calls.slice(0, rows).map((c) => {
    const sub = [capitalize(whenLabel(c.startedAt)), durationLabel(c.durationMs), c.parts && plural(c.parts.length, "recording", "recordings")].filter(Boolean).join(" · ");
    return h("li", {},
      h("button", { class: "row", type: "button", onclick: () => openMeetings(c.id), title: c.title },
        h("span", { class: "row-text" }, h("span", { class: "row-title" }, c.title), h("span", { class: "row-sub" }, sub)),
        chip(c.status)));
  }));
}

// ---- loop ---------------------------------------------------------------------------------------------------------

function render(force = false): void {
  renderHero(force);
  renderRecent();
  showVersion(versionEl, status, () => render());
}

async function refresh(): Promise<void> {
  await Promise.all([loadTab(), loadService(), loadCalls()]);
  render();
}

function tick(): void {
  const el = document.getElementById("timer");
  if (el?.dataset.since) el.textContent = timer(Date.now() - Number(el.dataset.since));
}

document.getElementById("all")!.addEventListener("click", () => openMeetings());
document.querySelector(".tip-btn")!.append(icon("info"));
autoSwitch.addEventListener("change", () => {
  auto = autoSwitch.checked;
  void chrome.storage.local.set({ autoCapture: auto });
  render(true);
});

void (async () => {
  auto = await autoCapture();
  autoSwitch.checked = auto;
  render(true);
  await Promise.all([refresh(), loadPlatform()]);
  render();
  setInterval(tick, 1000);
  setInterval(() => void loadTab().then(() => renderHero()), 2000);
  setInterval(() => void Promise.all([loadService(), loadCalls()]).then(() => render()), 5000);
})();
