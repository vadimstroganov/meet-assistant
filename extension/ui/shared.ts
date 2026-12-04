// What the popup and the meetings page share: the contract types, talking to the worker (service data) and to a Meet
// tab's relay (the call in that tab), US English formatting, avatars, icons and the mascot poses.

import iconCheck from "@phosphor-icons/core/assets/bold/check-circle-bold.svg" with { type: "text" };
import iconSpinner from "@phosphor-icons/core/assets/bold/circle-notch-bold.svg" with { type: "text" };
import iconWarning from "@phosphor-icons/core/assets/bold/warning-circle-bold.svg" with { type: "text" };
import iconClock from "@phosphor-icons/core/assets/bold/clock-bold.svg" with { type: "text" };
import iconMoon from "@phosphor-icons/core/assets/bold/moon-bold.svg" with { type: "text" };
import iconRecord from "@phosphor-icons/core/assets/fill/record-fill.svg" with { type: "text" };
import iconStop from "@phosphor-icons/core/assets/fill/stop-fill.svg" with { type: "text" };
import iconPencil from "@phosphor-icons/core/assets/bold/pencil-simple-bold.svg" with { type: "text" };
import iconInfo from "@phosphor-icons/core/assets/bold/info-bold.svg" with { type: "text" };
import iconCopy from "@phosphor-icons/core/assets/bold/copy-bold.svg" with { type: "text" };
import iconDownload from "@phosphor-icons/core/assets/bold/download-simple-bold.svg" with { type: "text" };
import iconSearch from "@phosphor-icons/core/assets/bold/magnifying-glass-bold.svg" with { type: "text" };
import iconRetry from "@phosphor-icons/core/assets/bold/arrow-clockwise-bold.svg" with { type: "text" };
import iconClose from "@phosphor-icons/core/assets/bold/x-bold.svg" with { type: "text" };
import iconDone from "@phosphor-icons/core/assets/bold/check-bold.svg" with { type: "text" };
import iconExternal from "@phosphor-icons/core/assets/bold/arrow-square-out-bold.svg" with { type: "text" };
import iconTranslate from "@phosphor-icons/core/assets/bold/translate-bold.svg" with { type: "text" };
import iconCaret from "@phosphor-icons/core/assets/bold/caret-down-bold.svg" with { type: "text" };
import iconTrash from "@phosphor-icons/core/assets/bold/trash-bold.svg" with { type: "text" };
import iconDots from "@phosphor-icons/core/assets/bold/dots-three-bold.svg" with { type: "text" };
import { DEFAULT_LANGUAGE, LANGUAGES, callLanguage, type AiStatus, type ServiceStatus, type UiError, type UpdateInstallReply } from "../src/shared";

// ---- contract (see the service and relay) --------------------------------------------------------------------------

export type CallStatus = "recording" | "processing" | "retrying" | "ready" | "failed" | "empty";

export interface CallSummary {
  id: string;
  part: number;
  title: string;
  code: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: CallStatus;
  participants: string[];
  turns: number;
  language?: string; // only when not the default
  nextAttemptAt?: number;
  error?: string;
}

export interface Turn { index: number; text: string; speakerId: number; speakerName: string; startTime: number; endTime: number; via?: string }
export interface Transcript {
  title: string;
  language?: string; // from before languages: none
  meetingDate: string;
  duration: number;
  meetingLink: string | null;
  participants: { name: string; email: string | null }[];
  speakers: { id: number; name: string }[];
  turns: Turn[];
  gaps?: { channel: string; startTime: number; endTime: number; reason: string }[];
}

export interface TabState {
  phase: "idle" | "lobby" | "in_call";
  code: string | null;
  title: string | null;
  language?: string; // a relay from before languages sends none
  languageChosen?: boolean; // false: `language` is only the default as the relay knew it; absent from older relays
  joinedAt: number | null;
  recording: boolean;
  recordingSince: number | null;
  participants: { name: string; present: boolean }[];
  autoCapture: boolean;
  service: "ok" | "failing";
  health: CaptureHealth; // the relay ships in the same build; read defensively all the same
}

// Most severe first: no_page (the tab predates the extension), no_audio, disk_full, service_down (batches wait in
// the tab), remote_silent (others' captions arrive, their audio does not).
export type CaptureProblem = "no_page" | "no_audio" | "disk_full" | "service_down" | "remote_silent";
export interface CaptureHealth {
  problem: CaptureProblem | null;
  since: number | null;
  lost: number;
}

// The worker's answer to { ui: "service" }; `status` is null when the service is down or predates /v2/status, and its
// optional fields (ServiceStatusExtras) are absent from older services. `stuckReload`: the worker gave up reloading
// itself onto the service's build (an older worker does not say).
export type { AiStatus, CallNotes, NotesState, ServiceStatus } from "../src/shared";
export interface ServiceReply { state: "ok" | "offline"; build: string; status?: ServiceStatus | null; stuckReload?: boolean }

export type Reply<T> = { ok: true; data: T } | { ok: false; error: UiError };

// ---- messaging -----------------------------------------------------------------------------------------------------

export async function ask<T>(message: Record<string, unknown>): Promise<Reply<T>> {
  try {
    const reply = (await chrome.runtime.sendMessage(message)) as Reply<T> | undefined;
    return reply ?? { ok: false, error: "failed" };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/** The relay of a Meet tab answers from its top frame only; null when no relay listens (tab predates the extension). */
export async function askTab<T>(tabId: number, message: Record<string, unknown>): Promise<T | null> {
  try {
    return ((await chrome.tabs.sendMessage(tabId, message, { frameId: 0 })) as T | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function autoCapture(): Promise<boolean> {
  const stored = (await chrome.storage.local.get("autoCapture")) as { autoCapture?: boolean };
  return stored.autoCapture !== false;
}

export const meetingsUrl = (id?: string): string => chrome.runtime.getURL(`meetings.html${id ? `#${encodeURIComponent(id)}` : ""}`);

// ---- version ------------------------------------------------------------------------------------------------------

/** The extension's own version (its manifest's), or null where there is none. */
export function extensionVersion(): string | null {
  try {
    const version = (chrome.runtime.getManifest() as { version?: unknown }).version;
    return typeof version === "string" && version !== "" ? version : null;
  } catch {
    return null;
  }
}

/**
 * The version the popup and the meetings page show, so a user can tell an update arrived: the running service's (what
 * an update replaces; the extension reloads itself onto it), else the extension's own while the service does not say.
 * The tooltip names both while they differ, and a newer release the service knows of.
 */
export function versionLabel(service: ServiceStatus | null | undefined, extension: string | null): { text: string; title: string } | null {
  const running = service?.version ?? null;
  const shown = running ?? extension;
  if (shown === null) return null;
  const parts = [running !== null && extension !== null && running !== extension ? `Service ${running}, extension ${extension}.` : `Meet Assistant ${shown}.`];
  const next = service?.update?.state === "available" ? service.update.available : undefined;
  if (next !== undefined && next !== shown) parts.push(`Version ${next} is available.`);
  return { text: `v${shown}`, title: parts.join(" ") };
}

/**
 * What the brand row says about an update instead of the bare version: `offer` is the button (a newer release is out,
 * or the last try `failed`: the same "Update", with a warning), `progress` a quiet label while one is on its way in, `note` a quiet label for an update
 * that has to be done in a terminal. Null: nothing to say, the version shows. `requestedAt`: when this page asked for
 * one, which reads as "checking" until the service reports a step. Only a service that says it can install a release
 * itself (`selfUpdate`) gets the button; the release it installs is the newest it may take without a terminal, which
 * the progress labels name.
 */
export type UpdateControl =
  | { kind: "offer"; label: string; title: string; failed?: true }
  | { kind: "progress"; label: string; detail?: string; title: string; icon: "spinner" | "clock" }
  | { kind: "note"; label: string; title: string };

export const UPDATE_REQUEST_MS = 60_000;

export function updateControl(service: ServiceStatus | null | undefined, requestedAt: number | null, now: number): UpdateControl | null {
  const update = service?.update;
  if (update === undefined) return null;
  // Asked for (a Retry included), before the service reports anything new: checking, for a minute at most.
  if (requestedAt !== null && now - requestedAt < UPDATE_REQUEST_MS) {
    return { kind: "progress", icon: "spinner", label: "Checking", title: "Looking for the newest version of Meet Assistant." };
  }
  const step = update.installing;
  const next = step?.version;
  const to = next ? ` to ${next}` : "";
  switch (step?.step) {
    case "checking":
      return { kind: "progress", icon: "spinner", label: "Checking", title: "Looking for the newest version of Meet Assistant." };
    case "preparing":
      return { kind: "progress", icon: "spinner", label: "Preparing", ...(next ? { detail: ` ${next}` } : {}), title: `Downloading the update${to} and testing it on a copy of your meetings. Recording isn't affected.` };
    case "waiting":
      return {
        kind: "progress", icon: "clock", label: "Update ready",
        title: `The update${to} installs as soon as no call is being recorded or processed${step.reason ? ` (now: ${step.reason})` : ""}.`,
      };
    case "activating":
      return { kind: "progress", icon: "spinner", label: "Restarting", title: `Switching${to}. This takes a few seconds.` };
    case "failed":
      // The same verb as before: the warning icon and the tooltip say the last try failed and why.
      if (update.selfUpdate === true) return { kind: "offer", label: "Update", failed: true, title: `The last try to update${to} failed: ${step.error ?? "unknown error"}. Click to try again.` };
      break;
  }
  const newer = update.state === "available" && update.available !== undefined && update.available !== update.current;
  if (!newer) return null;
  if (update.selfUpdate === true) {
    return { kind: "offer", label: "Update", title: `Meet Assistant ${update.current} runs now. A newer version is out: it installs between calls, never during one.` };
  }
  // No service restarts this one (installed with --no-service): the service's own words say how to switch by hand.
  if (update.selfUpdate === false) {
    return { kind: "note", label: "Update in a terminal", title: update.error ?? `Meet Assistant ${update.available} is out: run meet-assistant update in a terminal.` };
  }
  return null; // a service from before the button: the version's tooltip names the release
}

// This page's own request: shown as checking until the service reports another step than the one the click was made
// against (`requestedFrom`: a failure being retried stays on screen until the new attempt shows). A request that
// went wrong is said until the service's own state moves on: a step it reports, or nothing left to offer. `retry`:
// worth another click (the service was not reached); else only a terminal does it (no service restarts this one).
let requestedAt: number | null = null;
let requestedFrom = "";
let shownStep = "";
let refusal: { text: string; retry: boolean } | null = null;
const shownKey = new WeakMap<HTMLElement, string>();

async function requestUpdate(rerender: () => void): Promise<void> {
  requestedAt = Date.now();
  requestedFrom = shownStep;
  refusal = null;
  rerender();
  const reply = await ask<UpdateInstallReply>({ ui: "update" });
  if (reply.ok && reply.data.state === "started") return;
  requestedAt = null;
  refusal = reply.ok && reply.data.state === "refused" ? { text: reply.data.error, retry: false }
    : !reply.ok && reply.error === "offline" ? { text: "The service isn't responding. Start it and try again.", retry: true }
      : { text: "Couldn't start the update. Try again, or run meet-assistant update in a terminal.", retry: true };
  rerender();
}

/**
 * The brand row's end: the running version, or the update control in its place. Rebuilt only when what it shows
 * changes, and the control is one button that changes in place (a step it waits on disables it), so neither the
 * pages' polling nor a click takes the focus from under the keyboard.
 */
export function showVersion(slot: HTMLElement, service: ServiceStatus | null | undefined, rerender: () => void): void {
  const version = versionLabel(service, extensionVersion());
  shownStep = JSON.stringify(service?.update?.installing ?? null);
  if (requestedAt !== null && shownStep !== requestedFrom) requestedAt = null; // the service speaks for the request now
  let control = updateControl(service, requestedAt, Date.now());
  if (refusal !== null && control?.kind === "offer") {
    control = refusal.retry ? { kind: "offer", label: "Update", failed: true, title: refusal.text } : { kind: "note", label: "Update in a terminal", title: refusal.text };
  } else refusal = null;
  const key = JSON.stringify([version, control]);
  if (shownKey.get(slot) === key) return;
  shownKey.set(slot, key);
  slot.hidden = version === null && control === null;
  if (control === null) {
    slot.replaceChildren(version === null ? "" : h("span", { class: "version", title: version.title }, version.text));
    return;
  }
  const existing = slot.firstElementChild;
  const button = existing?.tagName === "BUTTON" ? existing as HTMLButtonElement : h("button", { class: "update-btn", type: "button" });
  const offer = control.kind === "offer";
  button.className = offer ? "update-btn" : "update-btn is-quiet";
  button.title = control.title;
  button.setAttribute("aria-disabled", String(!offer));
  button.onclick = offer ? () => void requestUpdate(rerender) : null;
  // The version in a label is its `detail`, which the popup's narrow bar leaves to the tooltip.
  const glyph = control.kind === "offer" ? icon(control.failed ? "warning" : "download") : control.kind === "note" ? icon("info") : icon(control.icon, control.icon === "spinner" ? "spin" : "");
  const detail = control.kind === "progress" && control.detail ? h("span", { class: "update-detail" }, control.detail) : null;
  button.replaceChildren(glyph, control.label, ...(detail ? [detail] : []));
  if (button !== existing) slot.replaceChildren(button);
}

// ---- AI notes: check now ------------------------------------------------------------------------------------------

/**
 * "Check now" after a note about paused AI notes: the service checks the provider again at once (POST /v2/ai/resume)
 * and answers the `ai` status it found, so the user who just signed in need not wait for its next pass. `checking`
 * while it does; `failed` when the answer still holds the notes (still signed out) or none came, so the control offers
 * another try; back to `idle` once the service says the notes run.
 */
export type AiCheck = "idle" | "checking" | "failed";
let aiCheck: AiCheck = "idle";
export const AI_CHECK_LABEL: Record<AiCheck, string> = { idle: "Check now", checking: "Checking…", failed: "Check again" };

export const aiHeld = (ai: AiStatus | null | undefined): boolean => ai != null && (ai.state === "paused" || ai.state === "error");

/** The check as the page shows it now: a service that says the notes run ends a `failed` one. */
export function aiCheckState(ai: AiStatus | null | undefined): AiCheck {
  if (aiCheck === "failed" && !aiHeld(ai)) aiCheck = "idle";
  return aiCheck;
}

/**
 * Asks the service to check now; `found` gets the `ai` status it answered, which is fresher than the last poll. The
 * buttons on the page show each step in place; `rerender` follows the answer (a note that is gone, or says more).
 */
export async function checkAiNow(found: (ai: AiStatus) => void, rerender: () => void): Promise<void> {
  if (aiCheck === "checking") return;
  aiCheck = "checking";
  showAiCheck();
  const reply = await ask<{ ai?: AiStatus }>({ ui: "ai.resume" });
  const ai = reply.ok ? reply.data.ai : undefined;
  if (ai !== undefined) found(ai);
  aiCheck = ai !== undefined && !aiHeld(ai) ? "idle" : "failed";
  showAiCheck();
  rerender();
}

// Inert while the service checks, but never disabled: a disabled button would drop the keyboard's focus.
function paintAiCheck(button: HTMLButtonElement, state: AiCheck): void {
  button.setAttribute("aria-disabled", String(state === "checking"));
  button.textContent = AI_CHECK_LABEL[state];
}

function showAiCheck(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>("button.ai-check")) paintAiCheck(button, aiCheck);
}

/** The control after the note's words: a button that reads as a link, inert while the service checks. */
export function aiCheckButton(state: AiCheck, run: () => void): HTMLButtonElement {
  const button = h("button", { class: "inline-link ai-check", type: "button", onclick: run });
  paintAiCheck(button, state);
  return button;
}

// ---- formatting ----------------------------------------------------------------------------------------------------

const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
export const monthDay = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric" });
const monthDayYear = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric" });

/** Calendar days from `t` back to today, in local time: 0 today, 1 yesterday, -1 tomorrow. */
export function daysAgo(t: number, now = Date.now()): number {
  const a = new Date(t), b = new Date(now);
  a.setHours(0, 0, 0, 0);
  b.setHours(0, 0, 0, 0);
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

/** A day heading: "Today", "Yesterday", "September 21", "September 21, 2025" */
export function dayLabel(t: number): string {
  const d = daysAgo(t);
  if (d === 0) return "Today";
  if (d === 1) return "Yesterday";
  return new Date(t).getFullYear() === new Date().getFullYear() ? monthDay.format(t) : monthDayYear.format(t);
}

/** For the middle of a sentence: "today at 4:30 PM", "yesterday at 11:00 AM", "September 21 at 10:00 AM" */
export function whenLabel(t: number, now = Date.now()): string {
  const d = daysAgo(t, now);
  const day = d === 0 ? "today" : d === 1 ? "yesterday" : d === -1 ? "tomorrow" : dayLabel(t);
  return `${day} at ${time.format(t)}`;
}

/** "today at 4:30 PM" at the start of a line. */
export const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

export const clock = (t: number): string => time.format(t);

/** "under 1 min", "6 min", "1 hr", "1 hr 12 min" */
export function durationLabel(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

/** Running timer: "0:07", "12:48", "1:02:15" */
export function timer(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** Offset inside a call: "00:14", "1:02:15" */
export function offset(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/** "1 match", "3 matches": the count and the noun that agrees with it. */
export function plural(n: number, one: string, other: string): string {
  return `${n} ${n === 1 ? one : other}`;
}

/** One letter reads best in a small round avatar; someone the pipeline could not name ("Speaker 3") gets the number. */
export function initials(name: string): string {
  const unknown = /^Speaker (\d+)$/u.exec(name);
  if (unknown) return unknown[1]!;
  return ([...name.trim()][0] ?? "?").toUpperCase();
}

/** Stable pastel tint per name, from the palette. */
export function tintOf(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return `tint-${(h % 4) + 1}`;
}

export const STATUS: Record<CallStatus, { label: string; icon: string; spin?: boolean }> = {
  recording: { label: "Recording", icon: "record" },
  processing: { label: "Processing", icon: "spinner", spin: true },
  retrying: { label: "Will retry", icon: "clock" },
  ready: { label: "Ready", icon: "check" },
  failed: { label: "Failed", icon: "warning" },
  empty: { label: "No speech", icon: "moon" },
};

// ---- DOM helpers ---------------------------------------------------------------------------------------------------

const ICONS: Record<string, string> = {
  check: iconCheck, spinner: iconSpinner, warning: iconWarning, clock: iconClock, moon: iconMoon, record: iconRecord,
  stop: iconStop, pencil: iconPencil, info: iconInfo, copy: iconCopy, download: iconDownload, search: iconSearch,
  retry: iconRetry, close: iconClose, done: iconDone, external: iconExternal, translate: iconTranslate, caret: iconCaret,
  trash: iconTrash, dots: iconDots,
};

/** An inline Phosphor icon (bundled SVG text, never user data). */
export function icon(name: keyof typeof ICONS | string, extra = ""): HTMLElement {
  const span = document.createElement("span");
  span.className = `icon ${extra}`.trim();
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = ICONS[name] ?? "";
  return span;
}

type Child = Node | string | null | undefined | false;
/** Tiny element builder; text always goes in as text nodes. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

/** A CLI command to type, set apart from the sentence around it. */
export const command = (text: string): HTMLElement => h("code", {}, text);

export function chip(status: CallStatus): HTMLElement {
  const s = STATUS[status];
  return h("span", { class: `chip chip-${status}` }, icon(s.icon, s.spin ? "spin" : ""), s.label);
}

/** The service's default call language from its status, else DEFAULT_LANGUAGE (a service that does not say). */
export const defaultLanguageOf = (status: ServiceStatus | null | undefined): string => callLanguage(status?.language) ?? DEFAULT_LANGUAGE;

/** The mark of a call held in another language than the default ("English"), in that language; null otherwise. */
export function languageTag(code: string | undefined, defaultCode: string = DEFAULT_LANGUAGE): HTMLElement | null {
  const language = LANGUAGES.find((l) => l.code === code);
  if (language === undefined || language.code === defaultCode) return null;
  return h("span", { class: "lang-tag", lang: language.code }, language.name);
}

/**
 * The language a text is written in, among the call languages, by the script most of its letters are in; null when it
 * has no letters. For the `lang` of notes, whose language (the summary language) the page is not told.
 */
export function textLanguage(text: string): string | null {
  let best: string | null = null;
  let most = 0;
  for (const l of LANGUAGES) {
    const count = text.match(new RegExp(`\\p{Script=${l.script}}`, "gu"))?.length ?? 0;
    if (count > most) { best = l.code; most = count; }
  }
  return best;
}

export function avatar(name: string): HTMLElement {
  return h("span", { class: `avatar ${tintOf(name)}`, "aria-hidden": "true" }, initials(name));
}

export type Pose = "hello" | "listening" | "writing" | "sleeping" | "unplugged" | "ready";
export function mascot(pose: Pose, cls: string, alt = ""): HTMLImageElement {
  return h("img", { class: cls, src: `img/mascot-${pose}.webp`, alt, draggable: "false" });
}
