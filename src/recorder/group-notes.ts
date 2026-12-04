import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallDetail, CallSummary } from "../../extension/src/shared";
import { MAX_SUMMARY_ATTEMPTS } from "../core/queries";
import { backlogCutoff } from "../summarize";
import { decodeSummary, type SummaryFailureKind, type SummaryFields } from "../summarize/schema";
import { readJson, writeJsonAtomic } from "./files";

const ACTIVATION_FILE = "group-notes-activation.json";
export const GROUP_NOTES_FILE = "group-notes.json";

function activation(file: string): { activatedAt: number; repaired?: true } | null {
  const state = readJson<{ activatedAt?: unknown; repaired?: unknown }>(file);
  const at = state?.activatedAt;
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0
    ? { activatedAt: at, ...(state?.repaired === true && { repaired: true }) } : null;
}

/** Publish the activation time once, even if a starter is interrupted or two starters race. */
export function activateGroupNotes(stateDir: string, now: number): number {
  const file = join(stateDir, ACTIVATION_FILE);
  if (!existsSync(file)) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmp = join(stateDir, `.group-activation-${randomUUID()}`);
    try {
      writeFileSync(tmp, JSON.stringify({ activatedAt: now }) + "\n", { flag: "wx", mode: 0o600, flush: true });
      linkSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  const state = activation(file);
  if (state !== null) return state.activatedAt;
  writeJsonAtomic(file, { activatedAt: now, repaired: true });
  return now;
}

/** Doctor reads the activation marker without creating or changing it. */
export function groupActivationWarning(stateDir: string): string | null {
  const file = join(stateDir, ACTIVATION_FILE);
  if (!existsSync(file)) return null;
  const state = activation(file);
  if (state === null) return "The whole-meeting notes activation file is unreadable or invalid.";
  return state.repaired ? "The daemon repaired an invalid whole-meeting notes activation file." : null;
}

export interface GroupNotes {
  membership: string;
  hash: string;
  revision: string;
  state: "pending" | "updating" | "failed" | "ready";
  notes: SummaryFields | null;
  attempts: number;
  automaticHash?: string;
  requestedMembership?: string;
  nextAt?: number;
  errorKind?: SummaryFailureKind;
  error?: string;
  model?: string | null;
  at?: string;
}

type StoredGroupNotes = Omit<GroupNotes, "membership"> & { membership?: string; requestedParts?: string[] };

function notesPath(dir: string, membership: string): string {
  if (!/^[a-f0-9]{64}$/u.test(membership)) throw new Error("Invalid whole-meeting notes membership");
  return join(dir, `group-notes-${membership}.json`);
}

export function storedGroupNotes(dir: string, membership?: string): StoredGroupNotes | null {
  const state = (membership === undefined ? null : readJson<StoredGroupNotes>(notesPath(dir, membership))) ??
    readJson<StoredGroupNotes>(join(dir, GROUP_NOTES_FILE));
  if (!state || typeof state.hash !== "string" || typeof state.revision !== "string" ||
      (state.membership !== undefined && state.membership !== membership) ||
      !Number.isSafeInteger(state.attempts) || state.attempts < 0 ||
      (state.nextAt !== undefined && !Number.isFinite(state.nextAt)) ||
      !["pending", "updating", "failed", "ready"].includes(state.state)) return null;
  if (state.state === "ready" && !decodeSummary(state.notes)) return null;
  return state;
}

export function groupStateFor(saved: StoredGroupNotes | null, hash: string, membership: string,
  legacyHash?: string): GroupNotes {
  if (saved?.membership === membership) {
    if (saved.hash === hash) return { ...saved, membership };
    return {
      membership, hash, revision: saved.revision, notes: saved.notes, attempts: 0,
      state: saved.notes || saved.state === "updating" ? "updating" : "pending",
      automaticHash: saved.automaticHash, requestedMembership: saved.requestedMembership,
    };
  }
  if (saved?.state === "ready" && saved.membership === undefined && saved.hash === legacyHash) {
    // Historical notes can be shown for the same transcript. Old requests only named directories.
    return { membership, hash, state: "ready", revision: saved.revision, notes: saved.notes, attempts: 0,
      model: saved.model, at: saved.at };
  }
  return { membership, hash, revision: "", notes: null, attempts: 0, state: "pending" };
}

export function writeGroupNotes(dir: string, state: GroupNotes): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Whole-meeting notes directory is unavailable");
  writeJsonAtomic(notesPath(dir, state.membership), state);
}

export function requestGroupNotes(dir: string, state: GroupNotes, membership: string): void {
  if (state.state === "ready" || (state.requestedMembership === membership && state.state !== "failed")) return;
  writeGroupNotes(dir, {
    ...state, state: state.state === "updating" ? "updating" : "pending",
    attempts: 0, requestedMembership: membership, nextAt: undefined, errorKind: undefined, error: undefined,
  });
}

/** Only a recording's live finish may authorize an automatic request for this exact input. */
export function markAutomaticGroupNotes(dir: string, state: GroupNotes): void {
  if (state.state === "ready" || state.automaticHash !== undefined || state.requestedMembership !== undefined) return;
  writeGroupNotes(dir, { ...state, automaticHash: state.hash });
}

/** A terminal failed member can contribute a gap when others have turns. */
export function groupHasTranscript(meeting: CallSummary): boolean {
  return !!meeting.parts &&
    (meeting.status === "ready" || (meeting.status === "failed" && meeting.turns > 0));
}

export function groupNotesEligible(meeting: CallSummary, state: GroupNotes, now: number): boolean {
  return state.requestedMembership === state.membership || (state.automaticHash === state.hash &&
    meeting.startedAt >= Date.parse(backlogCutoff(new Date(now))));
}

export function groupDue(state: GroupNotes, now: number): boolean {
  return state.state !== "ready" && state.attempts < MAX_SUMMARY_ATTEMPTS && (state.nextAt ?? 0) <= now;
}

export function readGroupNotes(state: GroupNotes, aiOff = false, eligible = true): Pick<CallDetail, "notesState" | "notes"> {
  let notesState: CallDetail["notesState"] = state.state;
  if (state.state !== "ready" && aiOff) notesState = "off";
  else if ((state.state === "pending" || state.state === "updating") && !eligible) notesState = "unwritten";
  return { notesState, notes: state.state === "ready" ? state.notes : null };
}
