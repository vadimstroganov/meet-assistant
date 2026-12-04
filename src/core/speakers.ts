// Placeholder speakers: the label the pipeline gives a remote voice it could not name ("Speaker 1", "Speaker 2", ...,
// one per audio stream, numbered per call). The label is stored as the turn's speaker_name so the transcript still
// reads, but it names nobody: "Speaker 1" of two calls are unrelated people, and within one call a label may cover more
// than one unnamed person (Meet's audio slots change hands). Everything that treats speaker names as people (the
// speaker list, the speaker filters, task owners, the notes' participants) recognises it by this one pattern, at read
// time, so transcripts stored before the rule existed behave the same without a migration.
//
// The presentation: the label of the user's shared tab or screen audio (a video or a recording played to the call).
// It names nobody either, but it is the same thing in every call: it is never a participant, an owner or one of the
// speakers listed, and a speaker filter on it finds what was presented.

import { UNASSIGNED_OWNER } from "./prompt";

const PLACEHOLDER = /^Speaker \d+$/u;

/** The label of the n-th unnamed voice of a call (1-based). */
export function placeholderSpeaker(n: number): string {
  return `Speaker ${n}`;
}

/** Whether a speaker name is a placeholder for a voice nobody could name, not a person's name. */
export function isPlaceholderSpeaker(name: string | null | undefined): boolean {
  return typeof name === "string" && PLACEHOLDER.test(name);
}

/** The speaker of the user's shared tab or screen audio (the recorder's `share` channel). */
export const PRESENTATION_SPEAKER = "Presentation";

/** Whether a speaker name is the presentation's label, not a person's name. */
export function isPresentationSpeaker(name: string | null | undefined): boolean {
  return name === PRESENTATION_SPEAKER;
}

/**
 * The same test in SQL, for a column or expression: "Speaker ", then one or more digits and nothing else (GLOB is
 * case-sensitive, like the pattern above). NULL for a NULL name.
 */
export function placeholderSql(column: string): string {
  return `(${column} GLOB 'Speaker [0-9]*' AND substr(${column}, 9) NOT GLOB '*[^0-9]*')`;
}

/** What a speaker or owner filter on a placeholder answers: across calls it would join unrelated people. */
export const PLACEHOLDER_FILTER_NOTE =
  "\"Speaker N\" labels a voice the recorder could not name, numbered per call: it names nobody across calls, so it " +
  "filters nothing; search by topic, title or participant instead";

/** The same for an owner filter: where such a voice's tasks went. */
export const PLACEHOLDER_OWNER_NOTE =
  "\"Speaker N\" labels a voice the recorder could not name, numbered per call: tasks such a voice took on are listed " +
  "under owner \"unassigned\"; use get_call for one call's tasks";

/**
 * Whether an action item's owner names nobody: a placeholder (notes made before validation mapped it to `unassigned`)
 * or the presentation.
 */
export function isPlaceholderOwner(owner: unknown): boolean {
  return typeof owner === "string" && (isPlaceholderSpeaker(owner.trim()) || isPresentationSpeaker(owner.trim()));
}

/** An action item's owner as every reader shows and groups it: a missing, empty or placeholder owner is `unassigned`. */
export function taskOwner(owner: unknown): string {
  return typeof owner !== "string" || owner === "" || isPlaceholderOwner(owner) ? UNASSIGNED_OWNER : owner;
}
