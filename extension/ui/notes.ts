// A call's AI notes on the meetings page, above its transcript: the short summary, the overview's topics, action
// items, decisions and open questions, or what state they are in (being prepared, off, failed). The same notes go into
// the copied text and the downloaded markdown. The notes come from newer services only (CallDetail.notesState/notes);
// with neither, nothing is shown.

import {
  avatar, command, h, icon, mascot, monthDay, textLanguage, type AiStatus, type CallNotes, type CallSummary, type NotesState, type ServiceStatus,
} from "./shared";
import { STATUS_COMMAND } from "../src/shared";

/** The summarizer's word for a task nobody took (never translated, whatever the notes' language). */
const UNASSIGNED = "unassigned";

export function hasNotes(notes: CallNotes | null | undefined): notes is CallNotes {
  if (notes === null || notes === undefined || typeof notes !== "object") return false;
  return [notes.short_summary, notes.overview].some((s) => typeof s === "string" && s.trim() !== "") ||
    [notes.action_items, notes.decisions, notes.open_questions].some((list) => Array.isArray(list) && list.length > 0);
}

const texts = (list: unknown): string[] => (Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);
const tasks = (list: unknown): CallNotes["action_items"] =>
  (Array.isArray(list) ? list : []).filter((a): a is CallNotes["action_items"][number] => typeof a === "object" && a !== null && typeof a.task === "string" && a.task.trim() !== "");
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The notes to show and copy: current ones, or the previous ones while new ones are written. Read defensively (the
 * service's JSON, not this build's): every field in its own shape, whatever is malformed left out.
 */
export function shownNotes(state: NotesState | undefined, notes: CallNotes | null | undefined): CallNotes | null {
  if ((state !== "ready" && state !== "updating") || typeof notes !== "object" || notes === null) return null;
  const clean: CallNotes = {
    overview: str(notes.overview),
    short_summary: str(notes.short_summary),
    action_items: tasks(notes.action_items).map((a) => ({ owner: str(a.owner), task: a.task, due: typeof a.due === "string" ? a.due : null })),
    decisions: texts(notes.decisions),
    open_questions: texts(notes.open_questions),
    keywords: texts(notes.keywords),
  };
  return hasNotes(clean) ? clean : null;
}

// ---- asking again -----------------------------------------------------------------------------------------------------
//
// Notes arrive without the call's summary in the list changing, so the page asks for the open call again now and
// then: every NOTES_POLL_MS while its notes are being written, and while a call that just became ready is not in the
// database yet (its details carry no notesState until the service has stored it, a moment after the list says ready),
// for NOTES_WINDOW_MS after it ended or turned ready, if the service stores calls and writes notes at all. Failed notes
// are asked about every FAILED_POLL_MS: `meet-assistant summarize` in a terminal sends them back to pending.

export const NOTES_POLL_MS = 15_000;
export const FAILED_POLL_MS = 60_000;
export const NOTES_WINDOW_MS = 30 * 60_000;

export interface NotesPoll {
  notesState: NotesState | undefined; // what the details said last time
  call: Pick<CallSummary, "status" | "endedAt">; // the call as the list says now
  readyAt?: number; // when the page saw the call turn ready, if it did
  fetchedAt: number; // when the details were fetched
  service: ServiceStatus | null; // the service's status, when it says
}

/** Whether the open call's details are worth asking for again at `now`. */
export function notesRefreshDue(p: NotesPoll, now: number): boolean {
  const age = now - p.fetchedAt;
  if (p.notesState === "pending" || p.notesState === "updating") return age >= NOTES_POLL_MS;
  if (p.notesState === "failed" || p.notesState === "unwritten") return age >= FAILED_POLL_MS;
  if (p.notesState !== undefined || p.call.status !== "ready") return false;
  // The service reports its store or its AI, and AI notes are not off: a new call gets notes once it is stored.
  const s = p.service;
  if (s === null || (s.store === undefined && s.ai === undefined) || s.ai?.state === "off") return false;
  const since = Math.max(p.call.endedAt ?? 0, p.readyAt ?? 0);
  return now - since < NOTES_WINDOW_MS && age >= NOTES_POLL_MS;
}

// ---- the overview: a markdown list of "- **Topic**: what was said" ------------------------------------------------

export interface Topic { topic: string | null; text: string }

/** The overview's bullets, each with its bold topic when it has one; prose without bullets is one item. */
export function overviewItems(overview: string): Topic[] {
  const items: Topic[] = [];
  let open = false;
  for (const raw of overview.split("\n")) {
    const line = raw.trim();
    if (line === "") { open = false; continue; }
    const bullet = /^(?:[-*•]|\d+[.)])\s+(.*)$/u.exec(line);
    if (bullet === null && open && items.length > 0) {
      items.at(-1)!.text = `${items.at(-1)!.text} ${line}`.trim(); // a bullet wrapped onto the next line
      continue;
    }
    const body = (bullet?.[1] ?? line).trim();
    const topic = /^\*\*(.+?)\*\*\s*[:.\-–—]?\s*(.*)$/u.exec(body);
    items.push(topic ? { topic: topic[1]!.trim(), text: topic[2]!.trim() } : { topic: null, text: body });
    open = bullet !== null;
  }
  return items;
}

/** Text with **bold** runs as <strong>, everything else as text. */
function inline(text: string): (string | Node)[] {
  return text.split(/\*\*(.+?)\*\*/u).map((part, i) => (i % 2 === 1 ? h("strong", {}, part) : part)).filter((p) => p !== "");
}
const plain = (text: string): string => text.replace(/\*\*(.+?)\*\*/gu, "$1");

// ---- action items ----------------------------------------------------------------------------------------------------

export const ownerLabel = (owner: string): string => (owner.trim() === "" || owner.trim().toLowerCase() === UNASSIGNED ? "Unassigned" : owner.trim());

/** A due date as the page writes dates ("September 30", with the year when it is not this one); null without one. */
export function dueLabel(due: string | null, now = Date.now()): string | null {
  if (due === null || due.trim() === "") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(due.trim());
  if (m === null) return due.trim();
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(date.getTime())) return due.trim();
  const label = monthDay.format(date);
  return date.getFullYear() === new Date(now).getFullYear() ? label : `${label}, ${date.getFullYear()}`;
}

// ---- copy and download ---------------------------------------------------------------------------------------------

/** The notes as plain text, for the copied transcript. */
export function notesText(notes: CallNotes, now = Date.now()): string {
  const out: string[] = [];
  const section = (title: string, lines: string[]) => { if (lines.length > 0) out.push(title, ...lines, ""); };
  if (notes.short_summary?.trim()) out.push("Summary", notes.short_summary.trim(), "");
  section("Overview", overviewItems(notes.overview ?? "").map((t) => `- ${t.topic !== null ? `${plain(t.topic)}: ` : ""}${plain(t.text)}`));
  section("Action items", tasks(notes.action_items).map((a) => {
    const due = dueLabel(a.due, now);
    return `- ${ownerLabel(a.owner ?? "")}: ${a.task.trim()}${due !== null ? ` (due ${due})` : ""}`;
  }));
  section("Decisions", texts(notes.decisions).map((d) => `- ${d.trim()}`));
  section("Open questions", texts(notes.open_questions).map((q) => `- ${q.trim()}`));
  return out.join("\n");
}

/** The notes as markdown sections, for the downloaded file. */
export function notesMarkdown(notes: CallNotes): string {
  const out: string[] = [];
  const section = (title: string, lines: string[]) => { if (lines.length > 0) out.push(`## ${title}`, "", ...lines, ""); };
  if (notes.short_summary?.trim()) out.push("## Summary", "", notes.short_summary.trim(), "");
  section("Overview", overviewItems(notes.overview ?? "").map((t) => `- ${t.topic !== null ? `**${t.topic}**: ` : ""}${t.text}`));
  section("Action items", tasks(notes.action_items).map((a) => `- [ ] **${ownerLabel(a.owner ?? "")}**: ${a.task.trim()}${a.due ? ` (due ${a.due})` : ""}`));
  section("Decisions", texts(notes.decisions).map((d) => `- ${d.trim()}`));
  section("Open questions", texts(notes.open_questions).map((q) => `- ${q.trim()}`));
  return out.join("\n");
}

/**
 * Whether the service's markdown already has the notes: a heading of its notes section (the service writes "## Notes"
 * with "### Action items" and the like under it; this page writes the sections below). The transcript itself has no
 * headings (its lines start with a "[mm:ss]" offset), so what was said can never pass for them.
 */
export const hasNotesSection = (markdown: string): boolean =>
  /^#{2,3} (?:Notes|Summary|Overview|Action items|Decisions|Open questions)[ \t]*$/mu.test(markdown);

/**
 * The service's markdown with the notes in it: a service that already writes them is left alone, an older one gets
 * them between the header and the transcript.
 */
export function withNotes(markdown: string, notes: CallNotes | null): string {
  if (notes === null || !hasNotes(notes) || hasNotesSection(markdown)) return markdown;
  const section = notesMarkdown(notes);
  const at = markdown.search(/^\[\d{2}:\d{2}(?::\d{2})?\]/mu);
  if (at < 0) return `${markdown.trimEnd()}\n\n${section}`;
  return `${markdown.slice(0, at)}${section}\n## Transcript\n\n${markdown.slice(at)}`;
}

// ---- the page ------------------------------------------------------------------------------------------------------

const sentence = (text: string): string => (/[.!?]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`);

function quiet(pose: "writing" | "sleeping" | "unplugged", title: string, body: (string | Node)[], cls: string, action?: Node): HTMLElement {
  return h("section", { class: `notes-state ${cls}`, "aria-label": "Notes" },
    mascot(pose, "notes-state-mascot"),
    h("div", {}, h("h2", {}, title), h("p", {}, ...body), action));
}

// The page speaks English; what the notes say is in the summary language, marked with `lang` where it is written.
function list(title: string, items: string[], cls: string, lang: string | undefined): HTMLElement | null {
  if (items.length === 0) return null;
  return h("section", { class: `notes-block ${cls}` }, h("h3", {}, title), h("ul", { lang }, ...items.map((item) => h("li", {}, ...inline(item.trim())))));
}

function actionItems(items: CallNotes["action_items"], now: number, lang: string | undefined): HTMLElement | null {
  if (items.length === 0) return null;
  return h("section", { class: "notes-block notes-tasks" }, h("h3", {}, "Action items"),
    h("ul", {}, ...items.map((a) => {
      const owner = ownerLabel(a.owner ?? "");
      const due = dueLabel(a.due, now);
      return h("li", { class: "task" },
        owner === "Unassigned" ? h("span", { class: "avatar avatar-none", "aria-hidden": "true" }, "?") : avatar(owner),
        h("div", { class: "task-body" }, h("span", { class: "task-owner" }, owner), h("span", { class: "task-text", lang }, ...inline(a.task.trim()))),
        due !== null ? h("span", { class: "task-due", title: `Due ${a.due ?? ""}` }, icon("clock"), due) : null);
    })));
}

/**
 * The notes section above a transcript, or null when there is nothing to say (a service without notes, or notes that
 * came out empty). `ai` is the service's AI status, which says why notes wait; `dbId` names the call for the CLI;
 * `checkNow` makes the control that asks the service to check a paused provider again now.
 */
export function notesView(
  state: NotesState | undefined, notes: CallNotes | null | undefined, opts: {
    ai?: AiStatus; dbId?: string; error?: string; now?: number; checkNow?: () => Node; requestGroupNotes?: (label: string) => Node;
  } = {},
): HTMLElement | null {
  const now = opts.now ?? Date.now();
  const shown = shownNotes(state, notes);
  if (state === "off" || (state !== "ready" && opts.ai?.state === "off" && opts.requestGroupNotes)) {
    const message = opts.ai?.state === "off" && opts.ai.message;
    return quiet("sleeping", "AI notes are off", message ? [sentence(message)] :
      ["Run ", command(STATUS_COMMAND), " to see how to turn them on."], "is-off");
  }
  if (state === "unwritten" && opts.requestGroupNotes) {
    return h("section", { class: "notes-state", "aria-label": "Notes" },
      h("div", {}, h("h2", {}, "Whole-meeting notes haven't been written"), opts.requestGroupNotes("Write notes")));
  }
  if (state === "failed") {
    if (opts.requestGroupNotes) return quiet("unplugged", "Couldn't write notes for this meeting",
      [opts.error ? sentence(opts.error) : "The transcript is below."], "is-failed", opts.requestGroupNotes("Try again"));
    return quiet("unplugged", "Couldn't write notes for this call",
      opts.dbId ? ["The transcript is below. To try again, run ", command(`meet-assistant summarize ${opts.dbId}`), "."] : ["The transcript is below. Run ", command(STATUS_COMMAND), " to see why."],
      "is-failed");
  }
  if ((state === "pending" || state === "updating") && shown === null) {
    // Queued behind an AI provider that waits for the user: the service's own words say what to do.
    const ai = opts.ai;
    const held = ai !== undefined && (ai.state === "paused" || ai.state === "error")
      ? `${ai.state === "paused" ? "AI notes are paused" : "AI notes stopped working"}${ai.message ? `: ${sentence(ai.message)}` : "."}`
      : null;
    return quiet("writing", "Notes are being prepared", [held ?? "They show up here a few minutes after the transcript."], "is-pending",
      held !== null ? opts.checkNow?.() : undefined);
  }
  if (shown === null) return null;

  const all = [shown.short_summary, shown.overview, ...texts(shown.decisions), ...texts(shown.open_questions), ...tasks(shown.action_items).map((a) => a.task)].join(" ");
  const lang = textLanguage(all) ?? undefined;
  const topics = overviewItems(shown.overview ?? "");
  const decisions = list("Decisions", texts(shown.decisions), "notes-decisions", lang);
  const questions = list("Open questions", texts(shown.open_questions), "notes-questions", lang);
  return h("section", { class: "notes", "aria-labelledby": "notes-title" },
    h("div", { class: "notes-head" },
      h("h2", { id: "notes-title" }, "Notes"),
      state === "updating" ? h("span", { class: "chip chip-processing", title: "The transcript changed: new notes are on the way" }, icon("spinner", "spin"), "Updating") : null),
    shown.short_summary?.trim() ? h("p", { class: "notes-summary", lang }, shown.short_summary.trim()) : null,
    topics.length > 0
      ? h("ul", { class: "notes-topics", lang }, ...topics.map((t) => h("li", {}, t.topic !== null ? h("strong", {}, plain(t.topic)) : null, t.topic !== null && t.text ? ": " : null, ...inline(t.text))))
      : null,
    actionItems(tasks(shown.action_items), now, lang),
    decisions !== null || questions !== null ? h("div", { class: "notes-pair" }, decisions, questions) : null);
}
