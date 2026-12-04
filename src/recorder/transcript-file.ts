// A call's transcript files. writeTranscript is the one writer of transcript.json and transcript.md (record() and every
// rename go through it), readTranscriptFile the one strict reader (retention and the store's outbox trust a transcript
// only when it parses and validates), and setTitle the one way a published call is renamed: from the meetings page
// (POST /v2/calls/:id/title), by a late `call.title` event from the popup, and by a rename that arrived while the call
// was being finished (record() takes the latest title from the events before its write). Rewriting transcript.json
// changes its hash, which is what the store's outbox watches, so the database follows a rename even when the
// immediate update (onRetitled) could not be made.

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { CALL_ID, callTitle } from "../../extension/src/shared";
import { readJson, writeFileAtomic, writeJsonAtomic, type Log } from "./files";
import { toMarkdown, validate, type Transcript } from "./pipeline";
import { PENDING_TITLE } from "./wire-contract";

export const TRANSCRIPT_SCHEMA = "google-meet-catcher/transcript@1";

/** Called after a published call was renamed: the daemon updates the database row when the call is in it. */
export type RetitleListener = (dir: string, title: string) => void;

/** transcript.json, then transcript.md, each written atomically. */
export function writeTranscript(dir: string, transcript: Transcript): void {
  writeFileAtomic(join(dir, "transcript.json"), `${JSON.stringify(transcript, null, 2)}\n`);
  writeFileAtomic(join(dir, "transcript.md"), toMarkdown(transcript));
}

/** A transcript.json that exists but cannot be trusted (torn, foreign, or not what the pipeline writes). */
export class TranscriptInvalid extends Error {}

/** The parsed transcript of a text, or TranscriptInvalid: its schema, then what the database relies on (validate()). */
export function parseTranscript(text: string): Transcript {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new TranscriptInvalid("transcript.json does not parse");
  }
  const t = value as Partial<Transcript> | null;
  if (typeof t !== "object" || t === null || t.schema !== TRANSCRIPT_SCHEMA) throw new TranscriptInvalid(`transcript.json is not ${TRANSCRIPT_SCHEMA}`);
  if (!Array.isArray(t.turns) || !Array.isArray(t.speakers) || !Array.isArray(t.participants) || typeof t.title !== "string") {
    throw new TranscriptInvalid("transcript.json lacks turns, speakers, participants or a title");
  }
  try {
    validate(t as Transcript);
  } catch (error) {
    throw new TranscriptInvalid(`transcript.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  return t as Transcript;
}

/**
 * The call's transcript.json with its exact text, or null when there is none. Throws TranscriptInvalid when it is
 * there but cannot be trusted, and the read error when it cannot be read (a transient failure).
 */
export function readTranscriptFile(dir: string): { text: string; transcript: Transcript } | null {
  let text: string;
  try {
    text = readFileSync(join(dir, "transcript.json"), "utf8");
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return null;
    throw error;
  }
  return { text, transcript: parseTranscript(text) };
}

/**
 * Renames the published call in `dir`: its transcript files are rewritten atomically and `onRetitled` is told (its
 * failure is swallowed: the outbox catches the rename through the hash). False when the directory holds no published
 * transcript to rename, and then the caller keeps the title with the call's events. `title` is already a valid title.
 */
export function setTitle(dir: string, title: string, onRetitled?: RetitleListener): boolean {
  if (!CALL_ID.test(basename(dir)) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  const done = readJson<{ status?: unknown }>(join(dir, "done.json"));
  const transcript = readJson<Transcript>(join(dir, "transcript.json"));
  if (done?.status !== "published" || transcript === null || typeof transcript !== "object") return false;
  const pending = join(dir, PENDING_TITLE);
  if (transcript.title !== title || existsSync(pending)) {
    writeJsonAtomic(pending, { title });
    transcript.title = title;
    writeTranscript(dir, transcript);
    rmSync(pending);
  }
  try {
    onRetitled?.(dir, title);
  } catch {
    // the outbox catches the rename through the transcript's hash
  }
  return true;
}

/** Before ingest and the database outbox, complete only renames with a durable request. */
export function recoverTitles(callsDir: string, log: Log): void {
  try {
    if (!existsSync(callsDir)) return;
    for (const entry of readdirSync(callsDir, { withFileTypes: true })) {
      const id = entry.name;
      if (!entry.isDirectory() || !CALL_ID.test(id)) continue;
      const dir = join(callsDir, id);
      const pending = join(dir, PENDING_TITLE);
      if (!existsSync(pending)) continue;
      try {
        const title = callTitle(readJson<{ title?: unknown }>(pending)?.title);
        if (title === null || !setTitle(dir, title)) throw new Error("Cannot read the requested title or published transcript");
      } catch (error) {
        log(`could not recover title of ${id}: ${String(error)}`);
      }
    }
  } catch (error) {
    log(`could not check pending renames in ${callsDir}: ${String(error)}`);
  }
}
