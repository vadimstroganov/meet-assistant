// Validate the full deletion before moving a directory. The staging directory holds its journal and the recordings.
// Its name records the commit decision for recovery. Once the store deletes all rows, its contents can be erased.

import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { CALL_ID, type MembershipGuard } from "../../extension/src/shared";
import { transcriptHash } from "../db/repository";
import type { DbFile } from "../store/outbox";
import { callSummary, pageOf, partOf, type Runtime } from "./calls";
import { readJson, readLines, writeJsonAtomic, type Log } from "./files";
import { IN_CALL_FRESH_MS } from "./finish";
import { ID, inCallReport, type Ingest } from "./ingest";
import { changedMembership } from "./meeting-action";
import { matchesMembership } from "./meeting-groups";
import { carriedJoin, recorderCallId } from "./parts";
import { isRecordingIdentity, recordingIdentity, recordingMembership } from "./recording-id";
import type { CallStore, RemovalRow } from "./removal-store";
import { readTranscriptFile } from "./transcript-file";
import { DELETION_JOURNAL } from "./wire-contract";

export type { CallStore } from "./removal-store";

export type RemoveOutcome = { ok: true; removed: string[] } | { ok: false; status: 404 | 409 | 412 | 500 | 503; error: string };

interface RemoveDeps {
  callsDir: string;
  runtime(): Runtime;
  recording(): string[];
  ingest: Pick<Ingest, "forget" | "drop"> & Partial<Pick<Ingest, "reserveRemovalNames">>;
  store(): CallStore | null;
  log: Log;
  now?(): number;
}

const PREPARING = ".deleting-";
const COMMITTING = ".delete-commit-";
const DELETED = ".deleted-";
const ROLLBACK = "rollback.json";
interface Member { name: string; identity: string }
interface Deletion {
  version: 3;
  members: Member[];
  database: { identity: string; rows: RemovalRow[] } | null;
  at: number;
}
interface LegacyDeletion { names: string[]; at: number }
// Only exceptional live operations need a rescan. Startup checks the journals independently of this hint.
const unsettled = new Set<string>();
const problems = new Map<string, Map<string, string>>();
const rollbackNames = new Map<string, Map<string, Set<string>>>();

export const takeRemovalRecoveryHint = (callsDir: string): boolean => unsettled.delete(callsDir);
export const deletionProblems = (callsDir: string): string[] => [...(problems.get(callsDir)?.values() ?? [])];

function trackProblem(callsDir: string, name: string, message: string | null, log: Log): void {
  let issues = problems.get(callsDir);
  if (message === null) {
    issues?.delete(name);
    if (issues?.size === 0) problems.delete(callsDir);
    return;
  }
  if (!issues) problems.set(callsDir, issues = new Map());
  if (issues.get(name) !== message) log(message);
  issues.set(name, message);
}

function erase(dir: string, log: Log): Promise<void> {
  return rm(dir, { recursive: true, force: true }).catch((error) => {
    log(`could not remove ${dir}: ${String(error)}`);
  });
}

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function directoryExists(path: string): boolean {
  const stat = entry(path);
  if (stat === undefined) return false;
  if (!stat.isDirectory()) throw new Error(`Expected a real directory at ${path}`);
  return true;
}

const isName = (name: unknown): name is string => typeof name === "string" && CALL_ID.test(name);
const isToken = (token: unknown): boolean => typeof token === "string" && /^[a-f0-9]{32}$/u.test(token);
const isNullableString = (value: unknown): boolean => value === null || typeof value === "string";

function journal(stage: string): Deletion | LegacyDeletion {
  if (!directoryExists(stage)) throw new Error("Missing operation directory");
  const path = join(stage, DELETION_JOURNAL);
  if (!entry(path)?.isFile()) throw new Error("Expected a regular deletion journal");
  const data = readJson<Omit<Partial<Deletion>, "version"> & Partial<LegacyDeletion> & { version?: number }>(path);
  if (data && typeof data.at === "number" && Number.isSafeInteger(data.at)) {
    if (data.version === 3) {
      const { members, database } = data;
      if (Array.isArray(members) && members.length > 0 &&
          members.every((member) => member && isName(member.name) && isRecordingIdentity(member.identity)) &&
          new Set(members.map((member) => member.name)).size === members.length &&
          (database === null || (database && isToken(database.identity) && Array.isArray(database.rows) && database.rows.length > 0 &&
            database.rows.every((row) => row && typeof row.id === "string" && row.id.length > 0 && isToken(row.token) &&
              isNullableString(row.source) && isNullableString(row.started) && isNullableString(row.hash)) &&
            new Set(database.rows.map((row) => row.id)).size === database.rows.length))) return data as Deletion;
    } else {
      // Older stages can restore names that are still free, but cannot authorize a committed deletion.
      const names = data.version === 2 && Array.isArray(data.members) ? data.members.map(member => member?.name)
        : data.version === undefined ? data.names : undefined;
      if (Array.isArray(names) && names.length > 0 && names.every(isName) && new Set(names).size === names.length) {
        return { names, at: data.at };
      }
    }
  }
  throw new Error("Invalid deletion journal");
}

function rollbackRequested(stage: string): boolean {
  if (!directoryExists(stage)) return false;
  const path = join(stage, ROLLBACK);
  const value = entry(path);
  if (value === undefined) return false;
  if (!value.isFile() || readJson<{ requested?: unknown }>(path)?.requested !== true) throw new Error("Invalid deletion rollback marker");
  return true;
}

function stagedMembers(stage: string, data: Deletion | LegacyDeletion, committed: boolean): string[] {
  if (!directoryExists(stage)) throw new Error("Missing operation directory");
  const members = "members" in data ? data.members : data.names.map((name) => ({ name, identity: null }));
  const present = new Set(readdirSync(stage).filter(isName));
  const expected = new Set(members.map((member) => member.name));
  if ([...present].some((name) => !expected.has(name))) throw new Error("The operation contains an unexpected recording");
  for (const { name, identity } of members) {
    if (!present.has(name) && !committed) continue;
    const dir = join(stage, name);
    if (!directoryExists(dir) || (identity !== null && recordingIdentity(dir) !== identity)) throw new Error(`Staged recording ${name} changed`);
  }
  return [...present];
}

function restore(callsDir: string, stage: string, data: Deletion | LegacyDeletion): void {
  const names = stagedMembers(stage, data, false);
  for (const name of names) {
    if (entry(join(callsDir, name))) throw new Error(`Could not restore ${name} over an existing entry`);
  }
  for (const name of names) renameSync(join(stage, name), join(callsDir, name));
}

function complete(callsDir: string, stage: string, prefix: string, log: Log): void {
  const dest = join(callsDir, DELETED + basename(stage).slice(prefix.length));
  if (!directoryExists(stage)) throw new Error("Missing operation directory");
  if (entry(dest)) throw new Error(`Deletion cleanup path already exists: ${dest}`);
  renameSync(stage, dest);
  void erase(dest, log);
}

function drop(ingest: RemoveDeps["ingest"], data: Deletion): void {
  for (const { name } of data.members) {
    ingest.forget(name);
    if (ID.test(name)) ingest.drop(name, data.at);
  }
}

function marker(dir: string): DbFile | null {
  const path = join(dir, "db.json");
  return entry(path)?.isFile() ? readJson<DbFile>(path) : null;
}

function matchedRow(store: CallStore, dir: string, db: DbFile): RemovalRow | null {
  if (typeof db.id !== "string" || db.pending || typeof db.error === "string" || typeof db.hash !== "string") return null;
  const row = store.row(db.id);
  if (!row || row.source !== "recorder" || !isToken(row.token)) return null;
  if (!entry(join(dir, "transcript.json"))?.isFile()) return null;
  const read = readTranscriptFile(dir);
  if (!read || createHash("sha256").update(read.text).digest("hex") !== db.hash) return null;
  const transcript = read.transcript;
  return row.started === transcript.meetingDate && row.hash === transcriptHash(transcript.turns) ? row : null;
}

export function removeCall(o: RemoveDeps, id: string, startedAt?: number, members: readonly string[] = [id],
  expected?: MembershipGuard): RemoveOutcome {
  if (!isName(id)) return { ok: false, status: 404, error: "not found" };
  const runtime = o.runtime();
  const summary = callSummary(o.callsDir, id, runtime);
  if (summary === null) return expected ? changedMembership : { ok: false, status: 404, error: "not found" };
  if (startedAt !== undefined && startedAt !== summary.startedAt) return { ok: false, status: 412, error: "the call changed since it was listed" };
  if (members[0] !== id) return changedMembership;
  const now = (o.now ?? Date.now)();
  const recording = new Set(o.recording());
  const eligible = (name: string, status: string): boolean => {
    if (!["ready", "empty", "failed", "retrying"].includes(status) || runtime.current === name ||
        runtime.queued.includes(name)) return false;
    // From the page's own events (a finished one keeps later ones aside in late-events.jsonl): whether its tab left the
    // meeting, and when the tab last reported being in it. A join a part carried over from the one before (parts.ts)
    // is not the tab's: a part that voice reopened after a leave starts with that leave and such a join.
    let joined = -Infinity;
    let ended = -Infinity;
    let inCall = -Infinity;
    for (const file of ["events.jsonl", "late-events.jsonl"]) {
      for (const event of readLines<{ name: string; t: number; data?: Record<string, unknown> | null; received?: unknown }>(join(o.callsDir, name, file))) {
        if (!Number.isFinite(event.t)) continue;
        if (event.name === "call.joined" && !carriedJoin(event)) joined = Math.max(joined, event.t);
        if (event.name === "call.ended" || event.name === "capture.stopped") ended = Math.max(ended, event.t);
        const report = inCallReport(event, typeof event.received === "number" ? event.received : event.t);
        if (report !== null) inCall = Math.max(inCall, report);
      }
    }
    const left = ended > joined;
    // A call still being recorded (a retrying one whose meeting goes on), but not a tab left open after the leave.
    if (recording.has(name) && !left) return false;
    // A finished part whose tab still reports being in the meeting (the minutely in-call health, or a join): the part
    // after it is built from its join, language and title, which a deletion would take away.
    return !(ID.test(name) && !left && now - inCall <= IN_CALL_FRESH_MS);
  };
  const busy: RemoveOutcome = { ok: false, status: 409, error: "the call or one of its copies is still recording or processing" };
  const ownership = (name: string): RemoveOutcome => ({
    ok: false, status: 503, error: `archive ownership of recording ${name} is unresolved; retry after the database processes the recording`,
  });
  const checkedMembers: Member[] = [];
  const rows = new Map<string, RemovalRow>();
  const owners = new Map<string, string>();
  const copies = new Set<string>();
  let store: CallStore | null = null;
  let database: Deletion["database"] = null;
  try {
    for (const name of members) {
      if (!isName(name)) return changedMembership;
      const identity = recordingIdentity(join(o.callsDir, name));
      if (!identity) return changedMembership;
      checkedMembers.push({ name, identity });
    }
    if (new Set(members).size !== members.length ||
        (expected && !matchesMembership(expected, recordingMembership(checkedMembers.map(m => m.identity))))) {
      return changedMembership;
    }
    for (const { name } of checkedMembers) {
      const dir = join(o.callsDir, name);
      const member = name === id ? summary : callSummary(o.callsDir, name, runtime);
      if (!member) return changedMembership;
      if (!eligible(name, member.status)) return busy;

      const db = marker(dir);
      const published = readJson<{ status?: string }>(join(dir, "done.json"))?.status === "published" || entry(join(dir, "transcript.json")) !== undefined;
      if (!published && typeof db?.id !== "string") continue;
      if (db?.skipped === true && db.id === undefined && !db.pending && db.error === undefined) continue;
      if (!db || typeof db.id !== "string" || db.pending || db.error !== undefined) return ownership(name);
      store ??= o.store();
      if (!store) return { ok: false, status: 503, error: "the database is not available" };
      const row = matchedRow(store, dir, db);
      if (!row || owners.has(row.id)) return ownership(name);
      rows.set(row.id, row);
      owners.set(row.id, name);
      for (const copy of store.duplicatesOf(row.id)) copies.add(copy);
    }

    if (store) {
      for (const copy of copies) {
        const row = store.row(copy);
        if (!row || !isToken(row.token)) return ownership(copy);
        rows.set(row.id, row);
      }
      const dirs = readdirSync(o.callsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && isName(entry.name)).map((entry) => entry.name).sort();
      const selected = new Set(checkedMembers.map(({ name }) => name));
      for (const name of dirs) {
        if (selected.has(name)) continue;
        const dir = join(o.callsDir, name);
        const db = marker(dir);
        const matchesMarker = typeof db?.id === "string" && rows.has(db.id);
        const inferred = db?.id === undefined && copies.size > 0 && readJson<{ status?: string }>(join(dir, "done.json"))?.status === "published"
          ? recorderCallId(pageOf(name), partOf(o.callsDir, name, dirs)) : null;
        if (!matchesMarker && (inferred === null || !copies.has(inferred) || db?.skipped === true)) continue;
        // A failed collision marker has no claim on the row selected by another directory.
        if (matchesMarker && owners.has(db.id!) && typeof db.error === "string") continue;
        const copy = callSummary(o.callsDir, name, runtime);
        if (copy === null || !eligible(name, copy.status)) return busy;
        const identity = recordingIdentity(dir);
        const row = db === null ? null : matchedRow(store, dir, db);
        if (!identity || !row || !copies.has(row.id) || owners.has(row.id)) return ownership(name);
        owners.set(row.id, name);
        checkedMembers.push({ name, identity });
      }
      database = { identity: store.archive(), rows: [...rows.values()] };
    }
  } catch (error) {
    o.log(`could not verify archive ownership of ${id}: ${String(error)}`);
    return ownership(id);
  }

  const data: Deletion = { version: 3, members: checkedMembers, database, at: now };
  const names = checkedMembers.map(({ name }) => name);
  let preparing: string | undefined;
  let committing: string | undefined;
  let decided = false;
  const cancel = (): void => {
    if (!preparing) return;
    let stage = decided ? committing! : preparing;
    try {
      if (decided) {
        try {
          if (!directoryExists(stage)) throw new Error("Missing operation directory");
          writeJsonAtomic(join(stage, ROLLBACK), { requested: true });
        } catch (error) {
          // A blocked write inside the stage can still allow the old rollback transition in its parent.
          if (entry(preparing)) throw error;
          renameSync(stage, preparing);
          stage = preparing;
        }
      }
      restore(o.callsDir, stage, data);
      rmSync(stage, { recursive: true, force: true });
    } catch (error) {
      unsettled.add(o.callsDir);
      // Protect the staged names immediately; the sweep will include this stage with any older reservations.
      recoverRemovals(o.callsDir, o.log, o.ingest, false);
      o.log(`could not roll back deletion of ${id}: ${String(error)}`);
    }
  };
  try {
    preparing = mkdtempSync(join(o.callsDir, PREPARING));
    committing = join(o.callsDir, COMMITTING + basename(preparing).slice(PREPARING.length));
    writeJsonAtomic(join(preparing, DELETION_JOURNAL), data);
    if (entry(committing)) throw new Error("Deletion commit path already exists");
    for (const { name, identity } of data.members) {
      const dir = join(o.callsDir, name);
      if (!directoryExists(dir) || recordingIdentity(dir) !== identity) {
        cancel();
        return changedMembership;
      }
      renameSync(dir, join(preparing, name));
    }
    renameSync(preparing, committing);
    decided = true;
  } catch (error) {
    cancel();
    o.log(`could not move ${id} for deletion: ${String(error)}`);
    return { ok: false, status: 500, error: "could not remove the call directory" };
  }
  try {
    if (database !== null) store!.deleteCalls(database.identity, database.rows);
  } catch (error) {
    cancel();
    o.log(`could not delete ${id} from the database: ${String(error)}`);
    return { ok: false, status: 503, error: "could not delete the call from the database" };
  }
  drop(o.ingest, data);
  try { complete(o.callsDir, committing, COMMITTING, o.log); }
  catch (error) {
    unsettled.add(o.callsDir);
    trackProblem(o.callsDir, basename(committing), `could not queue deletion cleanup of ${id}: ${String(error)}`, o.log);
  }
  o.log(`deleted ${id} (db: ${[...rows.keys()].join(", ") || "none"}, directories: ${names.join(", ")})`);
  return { ok: true, removed: names };
}

function scanStages(callsDir: string, log: Log, visit: (name: string, stage: string) => void): Set<string> | null {
  let names: Set<string>;
  try {
    names = new Set(readdirSync(callsDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`could not check pending deletions in ${callsDir}: ${String(error)}`);
    return null;
  }
  for (const name of problems.get(callsDir)?.keys() ?? []) {
    if (!names.has(name)) trackProblem(callsDir, name, null, log);
  }
  for (const name of [...names].sort()) {
    try {
      visit(name, join(callsDir, name));
    } catch (error) {
      trackProblem(callsDir, name, `could not recover deletion ${name}: ${String(error)}`, log);
    }
  }
  return names;
}

/** Restore uncommitted recordings before accepting ingest, and retry them on each recorder sweep. */
export function recoverRemovals(callsDir: string, log: Log, ingest: RemoveDeps["ingest"], rememberCommitted = true): void {
  const stages = rollbackNames.get(callsDir) ?? new Map<string, Set<string>>();
  const seen = scanStages(callsDir, log, (name, stage) => {
    const preparing = name.startsWith(PREPARING);
    const committing = name.startsWith(COMMITTING);
    if (preparing || (committing && rollbackRequested(stage))) {
      if (!directoryExists(stage)) return;
      const stageNames = stages.get(name) ?? new Set<string>();
      stages.set(name, stageNames);
      let data: Deletion | LegacyDeletion | undefined;
      try {
        data = journal(stage);
      } catch (error) {
        const entries = readdirSync(stage);
        for (const name of entries.filter(isName)) stageNames.add(name);
        if (entries.length > 0) throw error;
      }
      if (data) {
        for (const name of "members" in data ? data.members.map((member) => member.name) : data.names) stageNames.add(name);
        restore(callsDir, stage, data);
      }
      stages.delete(name);
      complete(callsDir, stage, preparing ? PREPARING : COMMITTING, log);
      trackProblem(callsDir, name, null, log);
    } else if (committing) {
      const data = journal(stage);
      if (!("version" in data)) throw new Error("Unbound legacy deletion journal; staged recordings were kept");
      stagedMembers(stage, data, true);
      if (rememberCommitted) drop(ingest, data);
      if (data.database === null) {
        complete(callsDir, stage, COMMITTING, log);
        trackProblem(callsDir, name, null, log);
      }
    }
  });
  if (seen) for (const name of stages.keys()) if (!seen.has(name)) stages.delete(name);
  if (stages.size > 0) rollbackNames.set(callsDir, stages);
  else rollbackNames.delete(callsDir);
  ingest.reserveRemovalNames?.(new Set([...stages.values()].flatMap((names) => [...names])));
}

/** Replay committed stages independently. A failed stage retains its files and cannot hold the store closed. */
export function finishPendingRemovals(callsDir: string, log: Log, store: CallStore): ReadonlySet<string> {
  const reserved = new Set<string>();
  scanStages(callsDir, log, (name, stage) => {
    if (!name.startsWith(COMMITTING) || rollbackRequested(stage)) return;
    const data = journal(stage);
    if (!("version" in data)) throw new Error("Unbound legacy deletion journal; staged recordings were kept");
    try {
      stagedMembers(stage, data, true);
      if (data.database !== null) store.deleteCalls(data.database.identity, data.database.rows);
      complete(callsDir, stage, COMMITTING, log);
    } catch (error) {
      // The outbox can still publish every unrelated id while this transaction or its cleanup is retried.
      try {
        if (data.database !== null && store.archive() === data.database.identity) {
          for (const row of data.database.rows) {
            const current = store.row(row.id);
            if (current === null || current.token === row.token) reserved.add(row.id);
          }
        }
      } catch {
        // Keep the stage's original error when the same database failure prevents checking reservations.
      }
      throw error;
    }
    trackProblem(callsDir, name, null, log);
  });
  return reserved;
}

/** Read-only fallback for status and doctor when the recorder is down. */
export function pendingRemovalProblems(callsDir: string, store?: Pick<CallStore, "verifyRows">): string[] {
  let names: string[];
  try {
    names = readdirSync(callsDir).filter((name) => name.startsWith(PREPARING) || name.startsWith(COMMITTING)).sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    try {
      const stage = join(callsDir, name);
      const data = journal(stage);
      const committed = name.startsWith(COMMITTING) && !rollbackRequested(stage);
      if (committed && !("version" in data)) throw new Error("Unbound legacy deletion journal; staged recordings were kept");
      stagedMembers(stage, data, committed);
      if (committed && "version" in data && data.database !== null) store?.verifyRows(data.database.identity, data.database.rows);
      return `pending recovery of ${name}`;
    } catch (error) {
      return `could not recover deletion ${name}: ${String(error)}`;
    }
  });
}

/** Finishes background removals interrupted by a daemon stop; these names can never be call ids. */
export async function removeLeftovers(callsDir: string, log: Log): Promise<void> {
  try {
    const entries = readdirSync(callsDir, { withFileTypes: true });
    await Promise.all(entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(DELETED))
      .map((entry) => erase(join(callsDir, entry.name), log)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`could not clean deleted calls in ${callsDir}: ${String(error)}`);
  }
}
