import type { Turn } from "../core/queries";
import { chatKind, turnLine } from "../core/chat";
import { languageName, UNASSIGNED_OWNER } from "../core/prompt";
import { PRESENTATION_SPEAKER, isPlaceholderSpeaker, isPresentationSpeaker } from "../core/speakers";

export interface CallMeta {
  title: string | null;
  /** ISO timestamp (or date) of the meeting. */
  meetingDate: string | null;
  /** calls.gaps: stretches the recorder could not transcribe (JSON text or the parsed array). */
  gaps?: string | unknown[] | null;
}

export interface PromptOpts {
  /** output_language: repeated after the transcript, where a long transcript cannot bury it. */
  outputLanguage?: string;
  /** The zone the meeting date is shown in (the machine's by default): "by Friday" must resolve to the right day. */
  timeZone?: string;
  /** The second try after an answer in the wrong language: the instruction says so plainly. */
  languageRetry?: boolean;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function zoneOrLocal(zone: string | undefined): string {
  if (zone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return zone;
    } catch {
      // an invalid zone falls back to the machine's
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** "2026-09-25 (Friday), 14:30, time zone Europe/Moscow"; a date without a time keeps just the date and weekday. */
export function formatMeetingDate(meetingDate: string | null, timeZone?: string): string {
  const text = (meetingDate ?? "").trim();
  if (!text) return "(unknown)";
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.exec(text);
  if (dateOnly) {
    const [y, m, d] = text.split("-").map(Number) as [number, number, number];
    const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    return `${text} (${weekday})`;
  }
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return text.slice(0, 10) || "(unknown)";
  const zone = zoneOrLocal(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "long",
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} (${get("weekday")}), ${get("hour")}:${get("minute")}, time zone ${zone}`;
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mmss = `${String(m).padStart(h > 0 ? 2 : 1, "0")}:${String(sec).padStart(2, "0")}`;
  return h > 0 ? `${h}:${mmss}` : mmss;
}

/** The recorder's gaps ({startTime, endTime} in seconds from the start) as "12:30-13:10, 45:00-46:20", or null. */
export function describeGaps(gaps: CallMeta["gaps"]): string | null {
  let list: unknown = gaps;
  if (typeof gaps === "string") {
    try {
      list = JSON.parse(gaps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list)) return null;
  const spans = list
    .map((g) => (typeof g === "object" && g !== null ? g as { startTime?: unknown; endTime?: unknown; start?: unknown; end?: unknown } : null))
    .map((g) => {
      const start = Number(g?.startTime ?? g?.start);
      const end = Number(g?.endTime ?? g?.end);
      return Number.isFinite(start) && Number.isFinite(end) && end > start ? `${clock(start)}-${clock(end)}` : null;
    })
    .filter((s): s is string => s !== null);
  return spans.length ? [...new Set(spans)].join(", ") : null;
}

/**
 * The prompt for one call: the editable instruction template (already rendered with the output language), the meeting
 * date with its weekday and time zone (so "by Friday" becomes the right ISO date), the title, the canonical participant
 * names (the placeholders of voices nobody could name, and the presentation, listed apart), any stretches that could
 * not be transcribed, the transcript turns, and the output language once more after the transcript, where an
 * instruction at the top of 100k tokens of speech would otherwise fade.
 */
export function buildSummaryInput(template: string, meta: CallMeta, participants: string[], turns: Turn[], opts: PromptOpts = {}): string {
  // A placeholder ("Speaker 1") is a voice nobody could name, and the presentation is what the user played to the call:
  // both listed apart, as labels that are never owners.
  const people = participants.filter((n) => !isPlaceholderSpeaker(n) && !isPresentationSpeaker(n));
  const voices = participants.filter((n) => isPlaceholderSpeaker(n));
  const names = people.length ? people.map((n) => `- ${n}`).join("\n") : "- (unknown)";
  const voiceNote = voices.length
    ? `\nUNIDENTIFIED VOICES: ${voices.join(", ")}. These transcript labels stand for voices the recorder could not name; they are not names, and the people behind them are unknown. Summarize what they said, but never make one an owner (a task only such a voice took on is "${UNASSIGNED_OWNER}") and do not guess which participant a voice is.\n`
    : "";
  const presentationNote = participants.some((n) => isPresentationSpeaker(n))
    ? `\nPRESENTATION: "${PRESENTATION_SPEAKER}" in the transcript is audio shared to the call (a video or a recording playing), not a participant. Summarize what it said as what was presented, never as someone's own words, and never make it an owner.\n`
    : "";
  const chatNote = turns.some((t) => chatKind(t.kind) !== null)
    ? `\nCHAT: lines marked "(chat)" or "(private chat)" were typed into the meeting's chat panel, not spoken. A link or a note pasted there is part of what that participant said: summarize it with the rest, and keep a link exactly as written.\n`
    : "";
  const body = turns.map((t) => turnLine(t.speaker_name, t.kind, t.text)).join("\n");
  const gaps = describeGaps(meta.gaps ?? null);
  const gapNote = gaps
    ? `\nGAPS: parts of the call could not be transcribed (${gaps}, minutes:seconds from the start); do not guess what was said then.\n`
    : "";
  let text = `${template}\n\nMEETING DATE: ${formatMeetingDate(meta.meetingDate, opts.timeZone)}\nTITLE: ${meta.title ?? "(untitled)"}\n\nPARTICIPANTS:\n${names}\n${voiceNote}${presentationNote}${chatNote}${gapNote}\nTRANSCRIPT:\n${body}\n`;
  if (opts.outputLanguage) {
    const language = languageName(opts.outputLanguage);
    text += `\nOUTPUT LANGUAGE: write every field in ${language}, whatever language the transcript is in. Keep names exactly as in PARTICIPANTS and the owner "${UNASSIGNED_OWNER}" untranslated. Return only the JSON object; do not call tools.\n`;
    if (opts.languageRetry) text += `IMPORTANT: the previous answer was not written in ${language}. Write the overview, short_summary, tasks, decisions, open questions and keywords in ${language}.\n`;
  }
  return text;
}
