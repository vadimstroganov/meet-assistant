// Deletes a meeting and its duplicate recordings. Eligibility, directory renames and the database transaction run
// without yielding, so ingest and the outbox cannot recreate the call between them (as in compress.ts/outbox.ts).
// Renamed directories are outside CALL_ID and invisible to every recorder sweep; their bytes are removed afterwards.
// A failed transaction puts the directories back. A restart cleans up any deletion whose background removal stopped.

import { existsSync, readdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { CALL_ID } from "../../extension/src/shared";
import { callSummary, dbIdOf, type Runtime } from "./calls";
import { readLines, type Log } from "./files";
import { IN_CALL_FRESH_MS } from "./finish";
import { ID, inCallReport, type Ingest } from "./ingest";
import { carriedJoin } from "./parts";

export interface CallStore {
  duplicatesOf(id: string): string[];
  deleteCalls(ids: string[]): string[];
}

export type RemoveOutcome = { ok: true; removed: string[] } | { ok: false; status: 404 | 409 | 412 | 500 | 503; error: string };

interface RemoveDeps {
  callsDir: string;
  runtime(): Runtime;
  recording(): string[];
  ingest: Pick<Ingest, "forget" | "drop">;
  store(): CallStore | null;
  log: Log;
  now?(): number;
}

function erase(dir: string, log: Log): Promise<void> {
  return rm(dir, { recursive: true, force: true }).catch((error) => {
    log(`could not remove ${dir}: ${String(error)}`);
  });
}

export function removeCall(o: RemoveDeps, id: string, startedAt?: number): RemoveOutcome {
  const runtime = o.runtime();
  const summary = callSummary(o.callsDir, id, runtime);
  if (summary === null) return { ok: false, status: 404, error: "not found" };
  if (startedAt !== undefined && startedAt !== summary.startedAt) return { ok: false, status: 412, error: "the call changed since it was listed" };
  const now = (o.now ?? Date.now)();
  const recording = new Set(o.recording());
  const eligible = (name: string, status: string): boolean => {
    if (!["ready", "empty", "failed", "retrying"].includes(status) || runtime.current === name || runtime.queued.includes(name)) return false;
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
  if (!eligible(id, summary.status)) return busy;
  const dbId = dbIdOf(join(o.callsDir, id));
  let store: CallStore | null = null;
  let duplicates: string[] = [];
  if (dbId !== null) {
    try {
      store = o.store();
      if (store === null) return { ok: false, status: 503, error: "the database is not available" };
      duplicates = store.duplicatesOf(dbId);
    } catch (error) {
      o.log(`could not read copies of ${id} (${dbId}): ${String(error)}`);
      return { ok: false, status: 503, error: "the database is not available" };
    }
  }
  const names = [id];
  try {
    if (duplicates.length > 0) {
      const copies = new Set(duplicates);
      for (const name of readdirSync(o.callsDir).sort()) {
        if (name === id || !CALL_ID.test(name) || !copies.has(dbIdOf(join(o.callsDir, name)) ?? "")) continue;
        const copy = callSummary(o.callsDir, name, runtime);
        if (copy === null || !eligible(name, copy.status)) return busy;
        names.push(name);
      }
    }
  } catch (error) {
    o.log(`could not read directories of ${id}: ${String(error)}`);
    return { ok: false, status: 500, error: "could not read the call directories" };
  }

  const moved: { from: string; to: string }[] = [];
  const restore = (): void => {
    for (const { from, to } of [...moved].reverse()) {
      try {
        renameSync(to, from);
      } catch (error) {
        o.log(`could not restore ${from} from ${to}: ${String(error)}`);
      }
    }
  };
  try {
    for (const name of names) {
      const from = join(o.callsDir, name);
      const to = join(o.callsDir, `.deleted-${name}-${now}`);
      if (existsSync(to)) throw new Error(`deletion directory already exists: ${to}`);
      renameSync(from, to);
      moved.push({ from, to });
    }
  } catch (error) {
    restore();
    o.log(`could not move ${id} for deletion: ${String(error)}`);
    return { ok: false, status: 500, error: "could not remove the call directory" };
  }
  try {
    if (dbId !== null) store!.deleteCalls([dbId, ...duplicates]);
  } catch (error) {
    restore();
    o.log(`could not delete ${id} (${dbId}) from the database: ${String(error)}`);
    return { ok: false, status: 503, error: "could not delete the call from the database" };
  }
  for (const name of names) {
    o.ingest.forget(name);
    if (ID.test(name)) o.ingest.drop(name, now);
  }
  for (const { to } of moved) void erase(to, o.log);
  o.log(`deleted ${id} (db: ${dbId ?? "none"}, copies: ${duplicates.join(", ") || "none"}, directories: ${names.join(", ")})`);
  return { ok: true, removed: names };
}

/** Finishes background removals interrupted by a daemon stop; these names can never be call ids. */
export async function removeLeftovers(callsDir: string, log: Log): Promise<void> {
  try {
    if (!existsSync(callsDir)) return;
    await Promise.all(readdirSync(callsDir).filter((name) => name.startsWith(".deleted-")).map((name) => erase(join(callsDir, name), log)));
  } catch (error) {
    log(`could not clean deleted calls in ${callsDir}: ${String(error)}`);
  }
}
