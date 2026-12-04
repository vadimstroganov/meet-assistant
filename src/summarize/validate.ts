// Semantic checks on a summary that already passed the schema decode (docs/design-v2.md §7, review finding 7): the
// summary is in the configured output language (by script, for ru and en), owners are participants or `unassigned`
// (a placeholder speaker such as "Speaker 1" is a voice nobody could name, never an owner), and due dates are real ISO
// dates near the meeting. Owners and dates are repaired in place; a wrong language is a failure the orchestrator
// retries once with a stronger instruction.
//
// The language check measures prose, not names. Notes on a technical call keep product names, codes and jargon in the
// other script ("Acme Wallet API", "KYC", "PAY-2743", "staging"): participant names are left out, and so are words
// that occur verbatim in what the notes were made from (the transcript, the title, the keywords). A word in the script
// the call was not mostly held in is jargon when the source has it (a Russian call's "staging"); a word in the call's
// own script goes only when it is name-like (a capital, a digit, inner punctuation), so notes written in the call's
// language instead of the output language keep their prose, and fail. The short summary (prose by design) decides;
// the whole text only when the short summary is too short to judge.

import { UNASSIGNED_OWNER } from "../core/prompt";
import { isPlaceholderSpeaker, isPresentationSpeaker } from "../core/speakers";
import type { SummaryFields } from "./schema";

export interface ValidateOpts {
  outputLanguage: string;
  participants: string[];
  meetingDate: string | null;
  /** What the notes were made from: its words of the other script say nothing about the notes' language. */
  source?: { transcript: string; title: string | null };
}

export type Validation =
  | { ok: true; summary: SummaryFields; fixes: string[] }
  | { ok: false; reason: "language" | "empty"; message: string; summary: SummaryFields; fixes: string[] };

/**
 * Share of letters in the language's script at or above which a text counts as written in it: the short summary, or
 * the whole text when the short summary is too short to judge. Calibrated on mixed ru/en technical notes
 * (test/summarize-language.test.ts): once names and source jargon are left out, short summaries in the right language
 * measure 0.65 and up (the most jargon-heavy ones), those in the wrong language 0.35 and below; the threshold sits in
 * the middle. The whole text is no judge when a short summary is there: a jargon-heavy Russian overview measures as
 * low as 0.28, lower than some overviews in the wrong language.
 */
export const SCRIPT_SHARE_MIN = 0.5;
/** Texts with fewer letters than this are not judged (a two-word overview says little about its language). */
const MIN_LETTERS = 20;
/** A call whose transcript has at least this share of Cyrillic letters was held in Russian (else in English). */
const HELD_IN_SCRIPT = 0.5;

const SCRIPTS: Record<string, RegExp> = { ru: /\p{Script=Cyrillic}/u, en: /\p{Script=Latin}/u };

function languageCode(language: string): string | null {
  const l = language.trim().toLowerCase();
  if (l.startsWith("ru") || l === "russian") return "ru";
  if (l.startsWith("en") || l === "english") return "en";
  return null;
}

/** The share of Cyrillic+Latin letters in `text` that belong to `code`'s script, or null when there are too few. */
export function scriptShare(text: string, code: "ru" | "en"): number | null {
  let own = 0;
  let total = 0;
  for (const ch of text) {
    const cyr = SCRIPTS.ru!.test(ch);
    const lat = !cyr && SCRIPTS.en!.test(ch);
    if (!cyr && !lat) continue;
    total++;
    if ((code === "ru" && cyr) || (code === "en" && lat)) own++;
  }
  return total < MIN_LETTERS ? null : own / total;
}

/** A word, with the inner punctuation of codes and names kept: `PAY-2743`, `v2.1`, `C++`, `node_modules`. */
const WORD = /[\p{L}\p{N}]+(?:[-_./+#'][\p{L}\p{N}]+)*[+#]*/gu;

/** A word that names something rather than says something: a capital (Acme, API), a digit (v2) or inner punctuation. */
function nameLike(word: string): boolean {
  return /[\p{Lu}\p{N}]/u.test(word) || /[-_./+#]/.test(word);
}

/** The script a word is written in (Cyrillic wins in a mixed word), or null for digits and symbols only. */
function scriptOf(word: string): "ru" | "en" | null {
  if (SCRIPTS.ru!.test(word)) return "ru";
  return SCRIPTS.en!.test(word) ? "en" : null;
}

const INNER = /[-_./+#']+/u;

/**
 * Which words of a summary the language check leaves out, given what it was made from. A word of the script the call
 * was NOT mostly held in that occurs in the source (case-insensitively) is jargon or a name: a Russian call's
 * "staging", "Wallet API", "PAY-2743". A word of the call's own script is left out only when it is name-like and occurs
 * exactly (a product name): the plain words of an English call never excuse an English summary of it.
 */
function sourceFilter(transcript: string, extra: string[]): (word: string) => boolean {
  const ru = scriptShare(transcript, "ru");
  const held: "ru" | "en" | null = ru === null ? null : ru >= HELD_IN_SCRIPT ? "ru" : "en";
  const exact = new Set<string>();
  const folded = new Set<string>();
  for (const word of [transcript, ...extra].join("\n").match(WORD) ?? []) {
    for (const part of [word, ...word.split(INNER).filter(Boolean)]) {
      exact.add(part);
      folded.add(part.toLowerCase());
    }
  }
  const known = (word: string, fold: boolean) => {
    const set = fold ? folded : exact;
    const key = (w: string) => (fold ? w.toLowerCase() : w);
    if (set.has(key(word))) return true;
    // a compound whose every part occurs (the transcript said "PAY 2743", the notes "PAY-2743")
    const parts = word.split(INNER).filter(Boolean);
    return parts.length > 1 && parts.every((part) => set.has(key(part)));
  };
  return (word) => {
    const script = scriptOf(word);
    if (script === null) return false;
    if (held !== null && script !== held) return known(word, true);
    return nameLike(word) && known(word, false);
  };
}

/** The text with participant names and excused words left out. */
function prose(text: string, names: string[], excused: (word: string) => boolean): string {
  let out = text;
  // Names are written as the participants spell them, in whatever script: they say nothing about the language.
  for (const name of names) if (name.trim()) out = out.split(name).join(" ");
  return out.replace(WORD, (word) => (excused(word) ? " " : word));
}

/**
 * The language measure of a summary: the output script's share of the short summary's letters (null when it is too
 * short to judge) and of the whole text, participant names and the source's jargon and names left out.
 */
export function languageShare(
  summary: Pick<SummaryFields, "overview" | "short_summary" | "keywords">,
  opts: Pick<ValidateOpts, "outputLanguage" | "participants" | "source">,
): { short: number | null; whole: number | null } | null {
  const code = languageCode(opts.outputLanguage);
  if (code !== "ru" && code !== "en") return null;
  const excused = opts.source !== undefined || summary.keywords.length > 0
    ? sourceFilter(opts.source?.transcript ?? "", [opts.source?.title ?? "", ...summary.keywords])
    : () => false;
  const measure = (text: string) => scriptShare(prose(text, opts.participants, excused), code);
  return { short: measure(summary.short_summary), whole: measure(`${summary.overview}\n${summary.short_summary}`) };
}

function isRealDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [y, m, d] = text.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

const DAY = 86_400_000;

/** A due date the notes may keep: a real date from a year before the meeting to three years after it. */
export function saneDue(due: string | null, meetingDate: string | null): string | null {
  if (due === null) return null;
  const text = due.trim();
  if (!isRealDate(text)) return null;
  const at = Date.parse(`${text}T00:00:00Z`);
  const meeting = meetingDate ? Date.parse(meetingDate) : Number.NaN;
  if (Number.isFinite(meeting)) return at >= meeting - 366 * DAY && at <= meeting + 3 * 366 * DAY ? text : null;
  const year = Number(text.slice(0, 4));
  return year >= 2000 && year <= 2100 ? text : null;
}

export function validateSummary(summary: SummaryFields, opts: ValidateOpts): Validation {
  const fixes: string[] = [];
  // Placeholders and the presentation stay in `participants` (the language check leaves them out of the prose like any
  // name) but own nothing.
  const byKey = new Map(opts.participants.filter((name) => !isPlaceholderSpeaker(name.trim()) && !isPresentationSpeaker(name.trim()))
    .map((name) => [name.trim().toLowerCase(), name]));
  const actionItems = summary.action_items.map((item) => {
    const owner = item.owner.trim();
    let fixedOwner = owner === "" ? UNASSIGNED_OWNER : owner;
    if (fixedOwner.toLowerCase() === UNASSIGNED_OWNER) fixedOwner = UNASSIGNED_OWNER;
    else if (isPlaceholderSpeaker(fixedOwner)) {
      fixes.push(`owner "${owner}" is an unidentified voice, not a person`);
      fixedOwner = UNASSIGNED_OWNER;
    } else if (isPresentationSpeaker(fixedOwner)) {
      fixes.push(`owner "${owner}" is the presentation, not a person`);
      fixedOwner = UNASSIGNED_OWNER;
    } else if (opts.participants.length > 0) {
      const known = byKey.get(fixedOwner.toLowerCase());
      if (known === undefined) {
        fixes.push(`owner "${owner}" is not a participant`);
        fixedOwner = UNASSIGNED_OWNER;
      } else fixedOwner = known;
    }
    const due = saneDue(item.due, opts.meetingDate);
    if (item.due !== null && due === null) fixes.push(`due "${item.due}" is not a usable date`);
    return { owner: fixedOwner, task: item.task.trim(), due };
  }).filter((item) => item.task !== "");
  const fixed: SummaryFields = { ...summary, action_items: actionItems };

  if (summary.overview.trim() === "") {
    return { ok: false, reason: "empty", message: "the summary has an empty overview", summary: fixed, fixes };
  }
  const shares = languageShare(summary, opts);
  // The short summary (prose by design) decides; the whole text only when the short summary is too short to judge.
  const share = shares === null ? null : shares.short ?? shares.whole;
  if (share !== null && share < SCRIPT_SHARE_MIN) {
    return {
      ok: false, reason: "language", summary: fixed, fixes,
      message: `the summary is not in the output language (${languageCode(opts.outputLanguage)}: ${Math.round(share * 100)}% of its letters)`,
    };
  }
  return { ok: true, summary: fixed, fixes };
}
