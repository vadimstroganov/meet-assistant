// Full-page meetings view: every recorded call with its status, and the selected one: its AI notes above its transcript
// (rename, delete, copy, download, search). The selection lives in the URL hash so the popup can open a specific call
// and reloads keep it.

import {
  aiCheckButton, aiCheckState, ask, avatar, capitalize, checkAiNow, chip, clock, command, dayLabel, defaultLanguageOf, durationLabel, h, icon, languageTag,
  mascot, offset, plural, showVersion, whenLabel, type CallSummary, type Pose, type ServiceReply, type ServiceStatus, type Transcript,
} from "./shared";
import { chatLabel, oneLine, speakerLabel } from "../../src/core/chat";
import { notesRefreshDue, notesText, notesView, shownNotes, withNotes } from "./notes";
import { DEFAULT_LANGUAGE, callLanguage, rejoinLabel, speakerBlocks, START_COMMAND, STATUS_COMMAND, type CallDetail } from "../src/shared";

// What the worker returns for one call; notesState and notes come from daemons that store calls in the database.
type Detail = CallDetail<Transcript>;

let calls: CallSummary[] | null = null;
let offline = false;
let status: ServiceStatus | null = null; // the service's default call language and AI state, when it says
let selected: string | null = null;
let detail: Detail | null = null;
let detailAt = 0;
let detailFor: string | null = null;
let detailRequest = 0;
let callsRequest = 0;
let detailError: "not_found" | "offline" | "failed" | null = null;
let listQuery = "";
let textQuery = "";
let editing = false;
let matchIndex = -1;

const list = document.getElementById("list")!;
const main = document.getElementById("main")!;
const toastEl = document.getElementById("toast")!;
const listSearch = document.getElementById("list-search") as HTMLInputElement;
const versionEl = document.getElementById("version")!;
document.getElementById("list-search-icon")!.append(icon("search"));

// ---- data ---------------------------------------------------------------------------------------------------------

async function loadCalls(): Promise<void> {
  const request = ++callsRequest;
  const reply = await ask<CallSummary[]>({ ui: "calls", limit: 200 });
  if (request !== callsRequest) return;
  offline = !reply.ok && reply.error === "offline";
  if (reply.ok) calls = reply.data;
  else if (calls === null && !offline) calls = [];
}

async function loadStatus(): Promise<void> {
  const reply = await ask<ServiceReply>({ ui: "service" });
  if (reply.ok && reply.data.state === "ok") status = reply.data.status ?? null;
}

async function loadDetail(id: string): Promise<void> {
  const request = ++detailRequest;
  detailFor = id;
  detailAt = Date.now();
  detailError = null;
  const reply = await ask<Detail>({ ui: "call", id });
  if (request !== detailRequest || selected !== id) return;
  detailAt = Date.now();
  if (reply.ok) detail = reply.data;
  else { detail = null; detailError = reply.error === "not_found" ? "not_found" : reply.error === "offline" ? "offline" : "failed"; }
}

// Notes arrive without the call's summary changing: the open call is asked again now and then (notes.ts says when).
const readySeen = new Map<string, number>(); // call -> when this page saw it turn ready
const includesRecording = (c: CallSummary, id: string | null): boolean => id !== null && (c.id === id || c.parts?.includes(id) === true);
const listedSelection = () => calls?.find((c) => includesRecording(c, selected));

function detailDue(now: number): boolean {
  if (detail === null || selected === null || detailFor !== selected) return false;
  const call = listedSelection() ?? detail.summary;
  if (call.status === "processing" && now - detailAt >= 5000) return true;
  return notesRefreshDue({ notesState: detail.notesState, call, readyAt: readySeen.get(call.id), fetchedAt: detailAt, service: status }, now);
}

function selectFromHash(): void {
  const id = decodeURIComponent(location.hash.slice(1)) || null;
  if (id === selected) return;
  selected = id;
  detail = null;
  detailError = null;
  editing = false;
  moreOpen = null;
  textQuery = "";
  matchIndex = -1;
  render();
  if (id !== null) void loadDetail(id).then(render);
}

// ---- list ---------------------------------------------------------------------------------------------------------

// The list names a call's language only when it is not DEFAULT_LANGUAGE (src/recorder/calls.ts), so a transcribed call
// without one was held in DEFAULT_LANGUAGE, whatever the service's default is now. A call not transcribed yet has none
// when nobody chose one: it will be held in the service's default.
const listedLanguage = (c: CallSummary): string | undefined => c.language ?? (c.status === "ready" ? DEFAULT_LANGUAGE : undefined);

function matchesList(c: CallSummary): boolean {
  if (!listQuery) return true;
  const hay = [c.title, c.code ?? "", ...c.participants].join(" ").toLowerCase();
  return hay.includes(listQuery.toLowerCase());
}

function renderList(): void {
  if (calls === null) {
    list.replaceChildren(...[0, 1, 2, 3].map(() => h("div", { class: "item skeleton", "aria-hidden": "true" })));
    return;
  }
  const shown = calls.filter(matchesList);
  if (shown.length === 0) {
    list.replaceChildren(h("p", { class: "list-empty" }, calls.length === 0 ? (offline ? "The list shows up once the service is running." : "No meetings yet.") : "No meetings match your search."));
    return;
  }
  const nodes: Node[] = [];
  let day = "";
  for (const c of shown) {
    const label = dayLabel(c.startedAt);
    if (label !== day) { day = label; nodes.push(h("h2", { class: "group-title" }, label)); }
    const sub = [clock(c.startedAt), durationLabel(c.durationMs), c.parts && plural(c.parts.length, "recording", "recordings")].filter(Boolean).join(" · ");
    nodes.push(h("button", {
      class: "item", type: "button", "aria-current": includesRecording(c, selected) ? "true" : "false", title: c.title,
      onclick: () => { location.hash = encodeURIComponent(c.id); },
    }, h("span", { class: "item-text" }, h("span", { class: "item-title" }, c.title), h("span", { class: "item-sub" }, sub, languageTag(listedLanguage(c), defaultLanguageOf(status)))), chip(c.status)));
  }
  list.replaceChildren(...nodes);
}

// ---- main ---------------------------------------------------------------------------------------------------------

function state(pose: Pose, title: string, body: string | (string | Node)[], extra: (Node | null)[] = [], cls = ""): HTMLElement {
  return h("section", { class: `state ${cls}`.trim() }, mascot(pose, ""), h("h2", {}, title), h("p", {}, ...(typeof body === "string" ? [body] : body)), ...extra);
}

function retryButton(): HTMLElement {
  return h("button", { class: "btn btn-primary", type: "button", onclick: () => void refresh(true) }, icon("retry"), "Check again");
}

const SERVICE_DOWN = "Recording service isn't responding";

// "Today at 4:30 PM · 58 min", "September 21, 2025 at 10:00 AM · 1 hr": the year only for another year's calls.
function metaLine(s: CallSummary, t: Transcript | null): string {
  const dur = t !== null && !s.parts ? durationLabel(t.duration * 60_000) : durationLabel(s.durationMs);
  // Who took part is shown right below as chips; the line carries only when and how long.
  return [capitalize(whenLabel(s.startedAt)), dur, s.parts && plural(s.parts.length, "recording", "recordings")].filter(Boolean).join(" · ");
}

const actionTarget = (s: CallSummary) => ({
  id: s.id, startedAt: s.startedAt,
  ...(s.guard && { guard: s.guard }),
});

// An earlier grouped daemon may still return parts. Its grouped view is read-only.
const canChange = (s: CallSummary): boolean => !s.parts || !!s.guard;

// The language the call was spoken in: its transcript's (one from before languages was in DEFAULT_LANGUAGE), else the
// list's, else the service's default.
const callLang = (s: CallSummary, t: Transcript | null): string =>
  callLanguage(t?.language) ?? callLanguage(listedLanguage(s)) ?? (t !== null ? DEFAULT_LANGUAGE : defaultLanguageOf(status));

function renderHead(s: CallSummary, t: Transcript | null, pose: Pose | null): HTMLElement {
  const titleRow = h("div", { class: "title-row" });
  if (editing) {
    const input = h("input", { class: "title-input", value: s.title, maxlength: "200", "aria-label": "Meeting title" });
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      editing = false;
      const title = input.value.trim();
      if (!save || !title || title === s.title) { render(); return; }
      void ask<CallSummary>({ ui: "rename", ...actionTarget(s), title }).then((reply) => {
        if (reply.ok) {
          if (detail && detail.summary.id === s.id) {
            detail.summary = reply.data;
            if (detail.transcript) detail.transcript.title = reply.data.title;
          }
          if (calls) calls = calls.map((c) => (c.id === s.id ? reply.data : c));
          toast("Meeting renamed");
        } else if (reply.error === "changed") {
          toast("The meeting changed. Check its recordings and try again.");
          void refresh(true);
        } else toast(reply.reason ?? (reply.error === "offline" ? "Couldn't rename: the service isn't responding" : "Couldn't rename the meeting"));
        render();
      });
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
    titleRow.append(input);
    queueMicrotask(() => { input.focus(); input.select(); });
  } else {
    // The pencil follows the title's last word, however many lines it wraps to; ⋯ keeps the heading's far corner.
    titleRow.append(h("h1", { class: "title" }, t?.title ?? s.title,
      canChange(s) ? h("button", { class: "icon-btn title-edit", type: "button", "aria-label": "Rename meeting", title: "Rename", onclick: () => { editing = true; render(); } }, icon("pencil")) : null));
    const more = moreMenu(s);
    if (more !== null) titleRow.append(more);
  }
  return h("header", { class: "head" }, pose && mascot(pose, "head-mascot"), titleRow,
    editing && s.parts ? h("p", { class: "meta" }, "The meeting uses the title of its first recording.") : null,
    h("p", { class: "meta" }, metaLine(s, t), languageTag(t !== null ? callLang(s, t) : listedLanguage(s), defaultLanguageOf(status))));
}

function highlight(text: string, query: string): (Node | string)[] {
  if (!query) return [text];
  const out: (Node | string)[] = [];
  const low = text.toLowerCase(), q = query.toLowerCase();
  let at = 0;
  for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, at)) {
    if (i > at) out.push(text.slice(at, i));
    out.push(h("mark", {}, text.slice(i, i + q.length)));
    at = i + q.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

// The notes shown above the transcript, if any, for copying and downloading.
const notesOf = (d: Detail | null): ReturnType<typeof shownNotes> => (d === null ? null : shownNotes(d.notesState, d.notes));

function plainText(s: CallSummary, t: Transcript): string {
  const lines = [t.title, metaLine(s, t), ""];
  // What reached the service after the transcript was made, as the page shows it: the text never passes it off as silence.
  const late = lateAudio(s);
  if (late.length > 0) lines.push(...late.map((g) => `${offset(g.startTime)} - ${offset(g.endTime)}: ${LATE_TEXT}`), "");
  const notes = notesOf(detail?.summary.id === s.id ? detail : null);
  if (notes !== null) lines.push(notesText(notes), "Transcript");
  const breaks = rejoinBreaks(s);
  const marks = breaks.map(b => ({ at: b.at, line: `${offset(b.at)} · ${rejoinLabel(b.gap)}` }));
  const blocks = speakerBlocks(t.turns, breaks).map(b => ({
    at: b.startTime, line: `${speakerLabel(b.speakerName, b.kind)} (${offset(b.startTime)}): ${oneLine(b.turns.map(x => x.text).join(" "))}`,
  }));
  for (const row of [...marks, ...blocks].sort((a, b) => a.at - b.at)) lines.push(row.line, "");
  return lines.join("\n").trimEnd() + "\n";
}

async function copyText(s: CallSummary, t: Transcript): Promise<void> {
  try {
    await navigator.clipboard.writeText(plainText(s, t));
    toast("Text copied");
  } catch {
    toast("The browser blocked access to the clipboard");
  }
}

async function downloadMarkdown(s: CallSummary, t: Transcript): Promise<void> {
  const reply = await ask<string>({ ui: "markdown", id: s.id });
  if (!reply.ok) { toast(reply.error === "offline" ? "Couldn't download: the service isn't responding" : "Couldn't download the file"); return; }
  const date = new Date(s.startedAt).toISOString().slice(0, 10);
  const safe = t.title.replace(/[\\/:*?"<>|]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 80) || "meeting";
  // The grouping-aware daemon exports the current snapshot, including whether the notes still match the transcript.
  const markdown = s.parts || status?.mergeGapMinutes !== undefined
    ? reply.data : withNotes(reply.data, notesOf(detail?.summary.id === s.id ? detail : null));
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const a = h("a", { href: url, download: `${date} ${safe}.md` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const LATE_TEXT = "this part's audio arrived after the transcript was made and isn't in it";

// The stretches of the open call whose audio reached the service after its transcript was made (newer services only).
const lateAudio = (s: CallSummary): { startTime: number; endTime: number }[] => (detail?.summary.id === s.id ? detail.lateAudio ?? [] : []);
type RejoinBreak = NonNullable<Detail["breaks"]>[number];
const rejoinBreaks = (s: CallSummary): RejoinBreak[] => detail?.summary.id === s.id ? detail.breaks ?? [] : [];

function requestNotesButton(s: CallSummary, label: string): HTMLButtonElement {
  const button = h("button", { class: "inline-link", type: "button" }, label);
  button.addEventListener("click", async () => {
    button.disabled = true;
    const reply = await ask({ ui: "notes", ...actionTarget(s) });
    if (!reply.ok) toast(reply.reason ?? (reply.error === "changed"
      ? "The meeting changed. Check its recordings and try again."
      : reply.error === "offline" ? "The recording service isn't responding." : "Couldn't request notes for this meeting."));
    if (includesRecording(s, selected)) await refresh(true);
    button.disabled = false;
  });
  return button;
}

async function changeGroup(s: CallSummary, button: HTMLButtonElement, action: "merge" | "split", id: string, previousId: string): Promise<void> {
  const before = selected;
  button.disabled = true;
  const reply = await ask<{ id: string }>({ ui: "group", id, action, previousId, guard: s.guard, ...(action === "merge" && { previousGuard: s.mergePreviousGuard }) });
  button.disabled = false;
  if (selected !== before) return;
  if (!reply.ok) {
    toast(reply.reason ?? (reply.error === "offline" ? "The recording service isn't responding." : "Couldn't change this meeting. Check its recordings and try again."));
    await refresh(true);
    return;
  }
  await loadCalls();
  if (selected !== before) return;
  const next = reply.data.id;
  if (selected === next) await refresh(true);
  else {
    history.replaceState(null, "", `#${encodeURIComponent(next)}`);
    selectFromHash();
  }
}

function rejoinRow(s: CallSummary, boundary: RejoinBreak, index: number): HTMLElement {
  const previous = s.parts?.[index];
  const later = s.parts?.[index + 1];
  const split = previous && later && canChange(s) ? h("button", { class: "inline-link", type: "button" }, "Split here") : null;
  if (previous && later && split) split.addEventListener("click", () => void changeGroup(
    s, split, "split", later, previous,
  ));
  return h("li", { class: "rejoin-row", lang: "en" }, h("span", { class: "turn-time" }, offset(boundary.at)), rejoinLabel(boundary.gap), split);
}

function renderTranscript(s: CallSummary, t: Transcript): HTMLElement {
  const people = h("div", { class: "people" }, ...t.participants.map((p) => h("span", { class: "person" }, avatar(p.name), p.name)));
  const actions = h("div", { class: "actions" },
    h("button", { class: "btn btn-primary", type: "button", onclick: () => void copyText(s, t) }, icon("copy"), "Copy text"),
    h("button", { class: "btn btn-outline", type: "button", onclick: () => void downloadMarkdown(s, t) }, icon("download"), "Download .md"));

  const search = h("input", { type: "search", placeholder: "Search transcript", "aria-label": "Search transcript", value: textQuery, autocomplete: "off" });
  const count = h("span", { class: "count", "aria-live": "polite" });
  // The page speaks English; what was said is in the call's language (screen readers, hyphenation, fonts).
  const turns = h("ol", { class: "turns", lang: callLang(s, t) });
  const notes = detail?.summary.id === s.id
    ? notesView(detail.notesState, detail.notes, {
      ai: status?.ai, dbId: s.parts ? undefined : detail.dbId, error: detail.notesError, checkNow,
      requestGroupNotes: s.parts && canChange(s) ? (label) => requestNotesButton(s, label) : undefined,
    }) : null;
  // Where the transcript lacks speech: what the service could not transcribe, and what reached it too late.
  const gaps = [
    ...(t.gaps ?? []).map((g) => ({ startTime: g.startTime, endTime: g.endTime, text: "this part couldn't be transcribed" })),
    ...lateAudio(s).map((g) => ({ startTime: g.startTime, endTime: g.endTime, text: LATE_TEXT })),
  ];
  const breaks = rejoinBreaks(s);

  const fill = () => {
    const q = textQuery.trim();
    let hits = 0;
    const rows = [
      ...breaks.map((b, i) => ({ at: b.at, node: rejoinRow(s, b, i) })),
      ...gaps.map((g) => ({ at: g.startTime, node: gapRow(g) })),
    ];
    // One person speaking on is one block; each piece keeps its own time as a tooltip.
    for (const block of speakerBlocks(t.turns, breaks)) {
      let n = 0;
      const pieces = block.turns.flatMap((turn, i) => {
        const parts = highlight(turn.text, q);
        n += parts.filter((p) => p instanceof HTMLElement).length;
        return [...(i > 0 ? [" "] : []), h("span", { title: offset(turn.startTime) }, ...parts)];
      });
      hits += n;
      const label = chatLabel(block.kind);
      const node = h("li", { class: `turn${label === null ? "" : " is-chat"}${q && n === 0 ? " is-dim" : ""}` },
        avatar(block.speakerName),
        h("div", {},
          h("div", { class: "turn-head" },
            h("span", { class: "turn-name" }, block.speakerName),
            ...(label === null ? [] : [h("span", { class: "turn-kind" }, label)]),
            h("span", { class: "turn-time" }, offset(block.startTime))),
          h("p", { class: "turn-text" }, ...pieces)));
      rows.push({ at: block.startTime, node });
    }
    turns.replaceChildren(...rows.sort((a, b) => a.at - b.at).map(row => row.node));
    count.textContent = q ? (hits === 0 ? "No matches" : plural(hits, "match", "matches")) : "";
    matchIndex = -1;
  };
  search.addEventListener("input", () => { textQuery = search.value; fill(); });
  search.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const marks = [...turns.querySelectorAll("mark")];
    if (marks.length === 0) return;
    matchIndex = (matchIndex + (e.shiftKey ? -1 : 1) + marks.length) % marks.length;
    marks[matchIndex]!.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
  });
  fill();

  return h("div", {},
    h("div", { class: "bar2" }, people, actions),
    hiddenNote(detail?.summary.id === s.id ? detail : null),
    notes,
    h("div", { class: "tools" }, h("h2", {}, "Transcript"), count, h("label", { class: "search" }, icon("search"), search)),
    t.turns.length === 0 && gaps.length === 0 && breaks.length === 0 ? state("sleeping", "The transcript is empty", "No speech was recognized.") : turns);
}

// A call the database hides (a duplicate recording, a test) is left out of the list; opened by its link, it says so.
function hiddenNote(d: Pick<Detail, "hidden" | "dbId" | "summary"> | null): HTMLElement | null {
  if (d === null || !d.hidden) return null;
  const why = d.hidden.duplicateOf ? `a duplicate of ${d.hidden.duplicateOf}` : d.hidden.reason ? `reason: ${d.hidden.reason}` : null;
  return h("p", { class: "hidden-row" }, icon("warning"),
    h("span", {}, `Hidden from the list and from search${why ? ` (${why})` : ""}. To show it again, run `, command(`meet-assistant unhide ${d.dbId ?? d.summary.id}`), "."));
}

function gapRow(gap: { startTime: number; endTime: number; text: string }): HTMLElement {
  return h("li", { class: "gap-row" }, icon("warning"), `${offset(gap.startTime)} - ${offset(gap.endTime)}: ${gap.text}`);
}

function renderMain(): void {
  if (editing && main.querySelector(".title-input")) return; // do not rebuild under the user's cursor
  if (calls === null && offline) {
    main.replaceChildren(inner(state("unplugged", SERVICE_DOWN,
      ["Run ", command(START_COMMAND), " in a terminal and your meetings show up here. To see what's wrong, run ", command(STATUS_COMMAND), "."],
      [retryButton()], "empty-page")));
    return;
  }
  if (calls === null) { main.replaceChildren(inner(skeleton())); return; }
  if (selected === null) {
    main.replaceChildren(inner(calls.length === 0
      ? state("hello", "No meetings yet", "Join a call in Google Meet and recording starts on its own. The transcript shows up here a few minutes after the call ends.", [], "empty-page")
      : state("hello", "Pick a meeting", "Every recorded call is in the list on the left.", [], "empty-page")));
    return;
  }
  const fromList = listedSelection() ?? null;
  // The list is polled; the detail was fetched once. Its summary fields come from the fresher of the two.
  const summary = fromList ?? detail?.summary ?? null;
  if (detailError === "not_found" && fromList === null) {
    main.replaceChildren(inner(state("unplugged", "Meeting not found", "Its recording may have been deleted.", [
      calls.length > 0 ? h("button", { class: "btn btn-primary", type: "button", onclick: () => { location.hash = encodeURIComponent(calls![0]!.id); } }, "Open latest meeting") : null,
    ], "empty-page")));
    return;
  }
  if (summary === null) {
    main.replaceChildren(inner(detailError === "offline" ? state("unplugged", SERVICE_DOWN, "The meeting opens once the service is running.", [retryButton()]) : skeleton()));
    return;
  }
  const t = detail?.transcript ?? null;
  const s = summary;
  let body: HTMLElement;
  let pose: Pose | null = null;
  switch (s.status) {
    case "recording":
      body = state("listening", "Call in progress", "The transcript is ready a few minutes after the call ends.");
      break;
    case "processing":
      body = state("writing", "Preparing the transcript", "This usually takes a few minutes.");
      break;
    case "retrying":
      body = state("unplugged", "The first attempt didn't work",
        s.nextAttemptAt ? `Will retry ${whenLabel(s.nextAttemptAt)}.` : "Will retry a little later.",
        [s.error ? h("p", { class: "err" }, s.error) : null, deletable(s) ? h("p", { class: "aside" }, "Don't need this call? Delete it, and the service stops trying.") : null, deletable(s) ? deleteButton(s) : null]);
      break;
    case "failed":
      body = s.parts && t
        ? state("unplugged", "Some recordings couldn't be transcribed", "The available transcript is below.", [
          s.error ? h("p", { class: "err" }, s.error) : null, deletable(s) ? deleteButton(s) : null,
        ])
        : state("unplugged", "Couldn't prepare the transcript", "The call's audio is saved and won't be deleted automatically.",
          [s.error ? h("p", { class: "err" }, s.error) : null, deletable(s) ? deleteButton(s) : null]);
      break;
    case "empty":
      body = lateAudio(s).length > 0
        ? state("sleeping", "No speech in the transcript", "Some of the call's audio arrived after the transcript was made and isn't in it.")
        : state("sleeping", "No speech in this call", "The recording ran, but nobody said anything.");
      break;
    default:
      if (t === null) body = detailError === "offline" ? state("unplugged", SERVICE_DOWN, "The transcript opens once the service is running.", [retryButton()]) : skeleton(true);
      else { body = renderTranscript(s, t); pose = "ready"; }
  }
  const breaks = rejoinBreaks(s);
  if (s.parts && s.status !== "ready") {
    if (t) body = h("div", {}, body, renderTranscript(s, t));
    else if (breaks.length) body = h("div", {}, body, h("ol", { class: "turns" }, ...breaks.map((b, i) => rejoinRow(s, b, i))));
  }
  // A rebuild must not drop the keyboard's place in the ⋯ menu: it goes to the same control in the new heading (⋯
  // itself, or the open menu's first item).
  const onTrigger = main.querySelector(".more-btn") === document.activeElement;
  const focusedItem = moreItems().find(item => item === document.activeElement)?.textContent;
  main.replaceChildren(inner(renderHead(s, t, pose), body));
  const item = moreOpen === s.id && focusedItem ? moreItems().find(button => button.textContent === focusedItem) : undefined;
  if (onTrigger || (focusedItem && !item)) main.querySelector<HTMLButtonElement>(".more-btn")?.focus();
  else item?.focus();
}

function skeleton(bodyOnly = false): HTMLElement {
  return h("div", { "aria-busy": "true", "aria-label": "Loading" },
    bodyOnly ? null : h("div", { class: "skeleton skeleton-title" }),
    ...[90, 70, 84, 60, 76].map((w) => h("div", { class: "skeleton skeleton-line", style: `width:${w}%` })));
}

const inner = (...children: (Node | null)[]): HTMLElement => h("div", { class: "inner" }, ...children);

// ---- the heading's ⋯ menu -----------------------------------------------------------------------------------------

// What is done to the whole meeting and is rare or cannot be undone sits behind ⋯ at the heading's end, away from the
// title's own pencil (a bin beside it read as "clear the title"). A menu button: Enter, Space or ArrowDown opens it on
// its first item, the arrows move, Escape closes it back onto ⋯, and a press or focus elsewhere closes it. Whether it
// is open lives here, not in the DOM: the heading is rebuilt when the polled data changes, and the menu (with the
// keyboard's place in it) must survive that.
let moreOpen: string | null = null; // the call whose menu is open

// One listener for the page's lifetime, whatever heading is shown: a press outside the menu closes it.
document.addEventListener("pointerdown", (e) => {
  if (moreOpen === null) return;
  const wrap = main.querySelector(".more");
  if (wrap === null || !wrap.contains(e.target as Node)) setMore(null, false);
}, true);

const moreItems = (): HTMLButtonElement[] => [...main.querySelectorAll<HTMLButtonElement>('.more [role="menuitem"]')];

// Opens the menu of `id` (null: closes it) in the heading on screen; `focus`: the first item when opening, ⋯ when closing.
function setMore(id: string | null, focus: boolean): void {
  moreOpen = id;
  const trigger = main.querySelector<HTMLButtonElement>(".more-btn");
  const menu = main.querySelector<HTMLElement>(".more .menu");
  if (trigger === null || menu === null) return;
  menu.hidden = id === null;
  trigger.setAttribute("aria-expanded", String(id !== null));
  if (focus) (id === null ? trigger : moreItems()[0])?.focus();
}

function moreMenu(s: CallSummary): HTMLElement | null {
  const previous = canChange(s) && s.guard && s.mergePreviousGuard ? s.mergePrevious : undefined;
  if (!deletable(s) && !previous) return null;
  const open = moreOpen === s.id;
  const trigger = h("button", {
    class: "icon-btn more-btn", type: "button", "aria-label": "More actions", title: "More",
    "aria-haspopup": "menu", "aria-expanded": String(open), "aria-controls": "more-menu",
  }, icon("dots"));
  const remove = h("button", { class: "menu-item is-danger", type: "button", role: "menuitem", tabindex: "-1" }, icon("trash"), "Delete meeting");
  const merge = previous ? h("button", { class: "menu-item", type: "button", role: "menuitem", tabindex: "-1" }, "Merge with previous meeting") : null;
  if (merge && previous) merge.addEventListener("click", () => {
    setMore(null, true);
    void changeGroup(s, merge, "merge", s.id, previous);
  });
  const menu = h("div", { class: "menu", id: "more-menu", role: "menu", "aria-label": "More actions", hidden: !open }, merge, deletable(s) ? remove : null);
  const wrap = h("div", { class: "more" }, trigger, menu);
  trigger.addEventListener("click", () => setMore(moreOpen === s.id ? null : s.id, true));
  wrap.addEventListener("keydown", (e) => {
    if (moreOpen !== s.id) {
      if (e.key === "ArrowDown" && e.target === trigger) { e.preventDefault(); setMore(s.id, true); }
      return;
    }
    if (e.key === "Escape") { e.preventDefault(); setMore(null, true); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const list = moreItems();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(at + (e.key === "ArrowDown" ? 1 : list.length - 1) + list.length) % list.length]?.focus();
  });
  // Tabbing away closes it; a rebuild of the heading does not (its focus moves to the new menu, renderMain).
  wrap.addEventListener("focusout", (e) => {
    if (wrap.isConnected && moreOpen === s.id && !wrap.contains(e.relatedTarget as Node | null)) setMore(null, false);
  });
  // Back onto ⋯ first: the dialog hands the focus back to where it was when it closes.
  remove.addEventListener("click", () => { setMore(null, true); confirmDelete(s); });
  return wrap;
}

// ---- delete ------------------------------------------------------------------------------------------------------

// A call being recorded or processed is the service's to finish first; every other one can go.
const deletable = (s: CallSummary): boolean => canChange(s) && (s.status === "ready" || s.status === "empty" || s.status === "failed" || s.status === "retrying");

function deleteButton(s: CallSummary): HTMLElement {
  return h("button", { class: "btn btn-outline", type: "button", onclick: () => confirmDelete(s) }, icon("trash"), "Delete meeting");
}

// What deleting removes, as the call's state has it: a call never transcribed has only its recording.
function deleteWhat(s: CallSummary): string {
  if (s.parts) return `All ${s.parts.length} recordings and any transcripts and notes are removed from this computer. This can't be undone.`;
  if (s.status === "ready") return "Its recording, transcript and notes are removed from this computer. This can't be undone.";
  if (s.status === "retrying") return "Its recording is removed from this computer, and the service stops trying to transcribe it. This can't be undone.";
  return "Its recording is removed from this computer. This can't be undone.";
}

function deleteError(error: string): string {
  if (error === "offline") return "The service isn't responding, so nothing was deleted. Start it and try again.";
  if (error === "busy") return "The meeting is still being recorded or processed. Try again once it's done.";
  if (error === "changed") return "This meeting changed while the dialog was open, so nothing was deleted. Check the list and try again.";
  if (error === "unsupported") return "This version of the service can't delete meetings. Update it and try again.";
  return "Couldn't delete the meeting. Try again in a minute.";
}

// After a delete answered "not found": whether the call is really gone. A service from before deleting answers every
// delete so, and the call it still has is not; nor is one the id names that started at another time (another call
// took its place, so this one was moved and kept).
async function goneAfterNotFound(s: CallSummary): Promise<true | string> {
  const check = await ask<Detail>({ ui: "call", id: s.id });
  if (!check.ok) return check.error === "not_found" ? true : check.error; // a re-read that failed proves nothing
  return check.data.summary.startedAt === s.startedAt ? "unsupported" : "changed";
}

async function refreshedMembership(s: CallSummary): Promise<CallSummary | undefined> {
  await refresh(true);
  if (offline) return;
  const ids = s.parts ?? [s.id];
  const updated = ids.map(id => calls?.find(c => includesRecording(c, id))).find(Boolean);
  if (!updated || (updated.id === s.id && updated.startedAt === s.startedAt &&
      updated.guard?.digest === s.guard?.digest && updated.guard?.count === s.guard?.count)) return;
  return updated;
}

function confirmDelete(s: CallSummary, changed = false): void {
  const error = h("p", { class: "err", role: "alert", hidden: !changed }, changed ? "The meeting changed. Review the current recordings." : null);
  const cancel = h("button", { class: "btn btn-outline", type: "button", autofocus: true }, "Cancel");
  const remove = h("button", { class: "btn btn-danger", type: "button" }, icon("trash"), "Delete meeting");
  const dialog = h("dialog", { class: "confirm", "aria-labelledby": "confirm-title", "aria-describedby": "confirm-what" },
    h("h2", { id: "confirm-title" }, "Delete this meeting?"),
    h("p", { class: "confirm-name" }, s.title),
    h("p", { id: "confirm-what" }, deleteWhat(s)),
    error,
    h("div", { class: "confirm-actions" }, cancel, remove));
  let busy = false;
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (e) => { if (busy) e.preventDefault(); }); // Escape waits for the answer
  dialog.addEventListener("close", () => dialog.remove());
  remove.addEventListener("click", () => {
    busy = true;
    cancel.disabled = remove.disabled = true;
    remove.replaceChildren(icon("spinner", "spin"), "Deleting");
    void ask<unknown>({ ui: "delete", ...actionTarget(s) }).then(async (reply) => {
      const outcome = reply.ok ? true : reply.error === "not_found"
        ? (s.guard || s.parts ? "changed" : await goneAfterNotFound(s)) : reply.error;
      busy = false;
      if (outcome === true) {
        dialog.close();
        deleted(s);
        toast("Meeting deleted");
        return;
      }
      error.textContent = (reply.ok ? undefined : reply.reason) ?? deleteError(outcome);
      error.hidden = false;
      cancel.disabled = false;
      remove.disabled = outcome === "changed";
      remove.replaceChildren(icon("trash"), "Delete meeting");
      if (outcome === "changed") {
        const updated = await refreshedMembership(s);
        if (dialog.isConnected && dialog.open && updated && deletable(updated)) {
          dialog.close();
          confirmDelete(updated, true);
        }
      }
    });
  });
  document.body.append(dialog);
  dialog.showModal();
}

// The call is gone: off the list, and the page opens the one after it (or the one before, at the end of the list).
function deleted(s: CallSummary): void {
  const { id } = s;
  const shown = calls?.filter(matchesList) ?? [];
  const at = shown.findIndex((c) => c.id === id);
  if (calls) calls = calls.filter((c) => c.id !== id);
  if (!includesRecording(s, selected)) { render(); return; }
  const rest = shown.filter((c) => c.id !== id);
  const next = rest[Math.min(Math.max(at, 0), rest.length - 1)] ?? null;
  history.replaceState(null, "", next === null ? location.pathname + location.search : `#${encodeURIComponent(next.id)}`);
  selectFromHash();
}

function toast(text: string): void {
  toastEl.replaceChildren(icon("done"), text);
  toastEl.classList.add("show");
  clearTimeout((toast as unknown as { t?: ReturnType<typeof setTimeout> }).t);
  (toast as unknown as { t?: ReturnType<typeof setTimeout> }).t = setTimeout(() => toastEl.classList.remove("show"), 2400);
}

// Paused AI notes, checked again now: the service's answer is shown at once, not at the next poll.
function checkNow(): Node {
  const found = (ai: NonNullable<ServiceStatus["ai"]>) => { if (status !== null) status = { ...status, ai }; };
  return aiCheckButton(aiCheckState(status?.ai), () => void checkAiNow(found, render));
}

// ---- loop ---------------------------------------------------------------------------------------------------------

let lastKey = "";
function render(): void {
  renderList();
  showVersion(versionEl, offline ? null : status, render); // a service gone quiet reports no step any more
  const key = JSON.stringify([selected, detailFor, detail?.summary, detail?.transcript?.turns.length, detail?.notesState, detail?.notesError, detail?.notes, detail?.hidden, detail?.breaks, detail?.lateAudio,
    detailError, listedSelection(), offline, editing, calls === null, status?.language, status?.ai, status?.mergeGapMinutes, status?.meetingGuards]);
  if (key === lastKey) return;
  lastKey = key;
  renderMain();
}

// What of a call's summary, when it changes, means the open transcript view is stale.
const shape = (c: CallSummary | undefined): string => (c === undefined ? "" :
  JSON.stringify([c.id, c.status, c.title, c.turns, c.part, c.parts, c.guard, c.mergePrevious, c.mergePreviousGuard, c.startedAt, c.endedAt, c.nextAttemptAt]));

async function refresh(force = false): Promise<void> {
  const prev = listedSelection();
  const before = shape(prev);
  await Promise.all([loadCalls(), loadStatus()]);
  if (selected === null && calls && calls.length > 0 && !location.hash) {
    history.replaceState(null, "", `#${encodeURIComponent(calls[0]!.id)}`);
    selectFromHash();
    return;
  }
  // Rejoining in the same tab turns the open call into an earlier part (`<id>~n`) and the id into a new part: stay
  // on the call the user was reading.
  const now = listedSelection();
  if (prev?.id === selected && now !== undefined && now.startedAt !== prev.startedAt) {
    const moved = calls!.find((c) => c.id.startsWith(`${prev.id}~`) && c.startedAt === prev.startedAt);
    if (moved) {
      history.replaceState(null, "", `#${encodeURIComponent(moved.id)}`);
      selectFromHash();
      return;
    }
  }
  const after = shape(now);
  if (now?.status === "ready" && prev !== undefined && prev.status !== "ready") {
    readySeen.set(now.id, Date.now());
  }
  // A call that finished processing while it was open gets its transcript without a reload, and its notes after it.
  const stale = (before !== "" && after !== before) || detailError === "offline" || detailDue(Date.now());
  if (selected !== null && (force || stale)) await loadDetail(selected);
  if (force) lastKey = "";
  render();
}

listSearch.addEventListener("input", () => { listQuery = listSearch.value.trim(); renderList(); });
window.addEventListener("hashchange", selectFromHash);

void (async () => {
  render();
  selectFromHash();
  await refresh();
  setInterval(() => void refresh(), 5000);
})();
