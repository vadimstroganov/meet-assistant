// What the popup says about the service itself, beside the call: one note at a time, the one that costs the user the
// most first. Chrome caps a popup at 600 px, so there is room for a single note, and the rest wait their turn (the
// service's `meet-assistant status` lists everything). Every field of /v2/status beyond disk/apiKey/finishing comes
// from newer services only and may be absent. Pure: the popup renders the parts.

import { AI_CHECK_LABEL, clock, daysAgo, whenLabel, type ServiceStatus } from "./shared";
import { EXTENSIONS_PAGE, STATUS_COMMAND, callLanguage } from "../src/shared";

/** A sentence piece: text, a command to type, or the link that opens chrome://extensions. */
export type Part = string | { code: string } | { extensions: string };

/**
 * `alert`: something does not work (coral); `info`: something waits for the user (the marker yellow). `full`: the
 * whole text when the service's own words were cut to fit (the popup shows it on hover). `action`: what the note offers
 * after its words; `ai.resume` asks the service to check the AI provider again now (POST /v2/ai/resume).
 */
export interface Note { tone: "alert" | "info"; parts: Part[]; full?: string; action?: "ai.resume" }

export interface NoteInput {
  status: ServiceStatus | null; // null: the service is down or predates /v2/status
  stuckReload: boolean; // the worker gave up reloading itself onto the service's build
  inCall: boolean; // the note sits on a call card: only what matters for this call
  now: number;
}

const gigabytes = (bytes: number): string => new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(bytes / 1e9);
const sentence = (text: string): string => (/[.!?]$/u.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** The most of the service's own words a note repeats: with the note's own words that is five lines of the popup. */
export const MESSAGE_MAX = 140;

/**
 * The service's message as the popup can hold it: whole when short, else its first sentence, else cut at a word with
 * an ellipsis. `cut` says whether anything was left out.
 */
export function clampMessage(message: string): { text: string; cut: boolean } {
  const text = message.replace(/\s+/gu, " ").trim();
  if (text.length <= MESSAGE_MAX) return { text: sentence(text), cut: false };
  const first = /^.*?[.!?](?=\s)/u.exec(text)?.[0];
  if (first !== undefined && first.length <= MESSAGE_MAX) return { text: first, cut: true };
  // One character past the limit tells a word cut in two (dropped) from one that ends right at it (kept).
  const words = text.slice(0, MESSAGE_MAX + 1).replace(/\s+\S*$/u, "").replace(/[\s,;:.!?-]+$/u, "");
  return { text: `${(words || text).slice(0, MESSAGE_MAX)}…`, cut: true };
}

/** Below 5 GB free the service says "low", below 1 GB "critical" (then it stops writing and the tab holds the call). */
function diskNote(status: ServiceStatus, inCall: boolean): { critical: boolean; note: Note } | null {
  const disk = status.disk;
  if (!disk || disk.state === "ok") return null;
  // "Left", not "on disk": the number is what remains, not what the call takes.
  const left = `${gigabytes(disk.free)} GB of disk space left.`;
  if (disk.state === "critical") return { critical: true, note: { tone: "alert", parts: [`${left} Calls won't be recorded until you free up space.`] } };
  return { critical: false, note: { tone: "alert", parts: [`${left} Free up space so ${inCall ? "this call is" : "calls are"} recorded in full.`] } };
}

// On a call card the note takes the people's place, two lines at most: what it means for this call, and the fix later.
function sttNote(status: ServiceStatus, inCall: boolean): Note | null {
  // A service without the stt part says only whether a key is set.
  const stt = status.stt ?? (status.apiKey === false ? { provider: "deepinfra", key: "missing" as const } : null);
  if (stt === null || stt.key === "ok") return null;
  const deepinfra = stt.provider === "deepinfra";
  if (inCall) {
    return {
      tone: "alert",
      parts: [stt.key === "missing" ? "No speech-to-text key: this call is recorded but not transcribed yet." : `${deepinfra ? "DeepInfra" : "The speech-to-text service"} refused the API key: this call waits to be transcribed.`],
    };
  }
  const setKey = { code: `meet-assistant config set ${deepinfra ? "deepinfra_api_key" : "stt_api_key"} <key>` };
  if (stt.key === "missing") {
    return { tone: "alert", parts: [`No ${deepinfra ? "DeepInfra" : "speech-to-text"} API key, so calls aren't transcribed. Add one with `, setKey, "."] };
  }
  const who = deepinfra ? "DeepInfra" : "The speech-to-text service";
  return { tone: "alert", parts: [`${who} refused the API key or the balance ran out, so calls wait to be transcribed. Top up, or set a new key with `, setKey, "."] };
}

function storeNote(status: ServiceStatus): Note | null {
  if (status.store?.state !== "error") return null;
  return {
    tone: "alert",
    parts: ["Recording works, but the meeting archive can't be opened, so AI notes and search are paused. Run ", { code: STATUS_COMMAND }, " to see why."],
  };
}

function aiNote(status: ServiceStatus, now: number): Note | null {
  const ai = status.ai;
  if (ai === undefined || (ai.state !== "paused" && ai.state !== "error")) return null;
  const retry = ai.retryAt !== undefined && ai.retryAt > now ? (daysAgo(ai.retryAt, now) === 0 ? clock(ai.retryAt) : whenLabel(ai.retryAt, now)) : null;
  const head = ai.state === "paused" ? `AI notes are paused${retry !== null ? ` until ${retry}` : ""}.` : "AI notes stopped working.";
  const tone = ai.state === "paused" ? "info" : "alert";
  const message = typeof ai.message === "string" && ai.message.trim() !== "" ? clampMessage(ai.message) : null;
  // Whatever the cause, once the user fixed it (signed in, topped up) the service can check now instead of later.
  const action = "ai.resume" as const;
  if (message === null) return { tone, parts: [head, " Run ", { code: STATUS_COMMAND }, " to see why."], action };
  if (!message.cut) return { tone, parts: [head, ` ${message.text}`], action };
  // A long message would push the popup past its 600 px: its start, and where to read the rest.
  return { tone, parts: [head, ` ${message.text} Run `, { code: STATUS_COMMAND }, " for details."], full: `${head} ${sentence(ai.message!.replace(/\s+/gu, " "))}`, action };
}

// Semantic search stopped (a refused key, a model or dimension the provider rejects): search still finds the words.
function searchNote(status: ServiceStatus, now: number): Note | null {
  const search = status.search;
  if (search?.state !== "error") return null;
  const retry = search.retryAt !== undefined && search.retryAt > now ? (daysAgo(search.retryAt, now) === 0 ? clock(search.retryAt) : whenLabel(search.retryAt, now)) : null;
  const head = `Search matches exact words only${retry !== null ? ` until ${retry}` : ""}.`;
  const message = typeof search.message === "string" && search.message.trim() !== "" ? clampMessage(search.message) : null;
  if (message === null) return { tone: "alert", parts: [head, " Run ", { code: STATUS_COMMAND }, " to see why."] };
  if (!message.cut) return { tone: "alert", parts: [head, ` ${message.text}`] };
  return { tone: "alert", parts: [head, ` ${message.text} Run `, { code: STATUS_COMMAND }, " for details."], full: `${head} ${sentence(search.message!.replace(/\s+/gu, " "))}` };
}

// config.json stopped parsing (a typo after `meet-assistant config edit`): the service keeps working on its last good
// settings, or, started on the broken file, records without finishing calls. Either way the file needs a fix.
function configNote(status: ServiceStatus): Note | null {
  if (status.config === undefined || typeof status.config.error !== "string") return null;
  const head = status.config.lastGood === false
    ? "The settings file is broken: calls are recorded but not transcribed until it is fixed."
    : "The settings file is broken; the service keeps its last good settings.";
  return { tone: "alert", parts: [`${head} Run `, { code: STATUS_COMMAND }, " to see the error."] };
}

/**
 * A check that failed within a day of one that worked is left to `status`: the repository's host was down for an hour, or a Mac's
 * ssh-agent stays empty after a restart until the user runs git. Past that, or when no check ever worked (the service
 * cannot read the repository without a password: an update_token fixes it), the popup says so.
 */
export const UPDATE_FAILURE_GRACE_MS = 24 * 3600_000;

function updateNote(status: ServiceStatus, now: number): Note | null {
  const update = status.update;
  if (update?.state === "needs_manual") {
    const what = update.available ? `Meet Assistant ${update.available}` : "A new version of Meet Assistant";
    return { tone: "info", parts: [`${what} needs a manual update. Run `, { code: "meet-assistant update" }, "."] };
  }
  if (update === undefined || (update.state !== "error" && update.state !== "offline")) return null;
  // `offline` is only reported after 3 days without a good check. An `error` after a good check (checkedAt equals
  // lastSuccessAt) is a release that failed to prepare or to switch to: said at once. An older service sends neither
  // time: the note shows.
  const { checkedAt, lastSuccessAt } = update;
  const passing = update.state === "error" && checkedAt !== undefined && lastSuccessAt !== undefined
    && checkedAt > lastSuccessAt && now - lastSuccessAt < UPDATE_FAILURE_GRACE_MS;
  if (passing) return null;
  return { tone: "info", parts: ["Meet Assistant can't update itself. Run ", { code: STATUS_COMMAND }, " to see why."] };
}

// The service transcribes calls in its default language, but the extension can only ask Meet's captions (which name
// the speakers) and offer the popup's picker in the languages it lists: another default goes unnoticed otherwise.
function languageNote(status: ServiceStatus): Note | null {
  const language = typeof status.language === "string" ? status.language.trim() : "";
  if (language === "" || callLanguage(language) !== null) return null;
  const shown = language.length > 12 ? `${language.slice(0, 12)}…` : language;
  return { tone: "info", parts: [`Calls default to “${shown}”, which the extension doesn't support. Switch to English with `, { code: "meet-assistant config set language en" }, " (or ru)."] };
}

const reloadNote: Note = {
  tone: "info",
  parts: ["Chrome didn't switch to the extension's new version. Reload Meet Assistant in ", { extensions: EXTENSIONS_PAGE }, "."],
};

/**
 * The one note worth the popup's room, or null. Calls first: a full disk loses them, a missing or refused key leaves
 * them untranscribed; then what waits for the user. On a call card only what matters for that call.
 */
export function serviceNote({ status, stuckReload, inCall, now }: NoteInput): Note | null {
  const disk = status === null ? null : diskNote(status, inCall);
  const candidates: (Note | null)[] = [
    disk?.critical === true ? disk.note : null,
    status === null ? null : sttNote(status, inCall),
    disk?.critical === false ? disk.note : null,
    ...(inCall ? [] : [
      stuckReload ? reloadNote : null,
      status === null ? null : configNote(status),
      status === null ? null : storeNote(status),
      status === null ? null : aiNote(status, now),
      status === null ? null : searchNote(status, now),
      status === null ? null : updateNote(status, now),
      status === null ? null : languageNote(status),
    ]),
  ];
  return candidates.find((note) => note !== null) ?? null;
}

/** The note's words as plain text (what the popup's re-render check compares). */
export const noteText = (note: Note | null): string | null =>
  note === null ? null : note.parts.map((p) => (typeof p === "string" ? p : "code" in p ? p.code : p.extensions)).join("");

/**
 * How many of the popup's recent rows a note in the centred hero takes the room of: two or three lines of text fit in
 * one row's height, four or five in two, and the longest (a service message cut to fit, six or seven lines) in three.
 * Counted in characters, which the popup's fixed width makes close enough; a note's action counts as its label.
 */
export const noteRows = (note: Note | null): number => {
  if (note === null) return 0;
  const length = noteText(note)!.length + (note.action !== undefined ? AI_CHECK_LABEL.failed.length + 1 : 0); // its longest label
  return length > 190 ? 3 : length > 105 ? 2 : 1;
};
