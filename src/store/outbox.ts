// The outbox: published call directories into the database (docs/design-v2.md §7). The recorder never touches the
// database; it finishes a call with its transcript.json (and a `db.json {pending: true}` saying "ingest me"), and this
// reads the files and writes the calls row, as often as it takes.
//
// A directory is ingested when all of these hold:
//   - its name is a call id (`<page>` or an earlier part `<page>~n`);
//   - done.json says published;
//   - it has a db.json: the recorder writes one for every call it publishes, the owner's migration writes one for every
//     directory it imports, and a directory without one (an archive from before this code) is never ingested by itself
//     (write `{"pending": true}` into its db.json to ask for it);
//   - db.json is not `{skipped: true, ...}`: a directory the owner's migration deliberately left out (a test session)
//     stays out, renamed or not, until someone writes `{"pending": true}` over it;
//   - sha256(transcript.json) differs from db.json's `hash` (a new call, a rename, a re-finish), or the stretches whose
//     audio arrived after the transcript was made (late-audio.jsonl, calls.ts lateAudio) differ from its `late`: they
//     are the call's gaps too (reason `arrived_late`), and they come after the publish.
// After the commit, db.json becomes `{id, hash, late?, at}`. A transient failure (the database busy, locked, full, an I/O
// error, a file being replaced) backs the transcript off from 15 s to an hour (the backoff follows the transcript's
// hash, not the directory's name, which a rejoin gives to the next part); a permanent one (a transcript that does not
// validate, a constraint, a bug) is written into db.json as `{id?, error, hash, at, version}`, counted in the store's
// status, and tried again when the transcript changes, once after the daemon is updated to another version (a fix may
// have come with it), and on POST /v2/store/retry (retryFailed).
//
// Call ids: `meet:<page>` for part 1, `meet:<page>-part<N>` after it, N from part.json (a missing part.json is
// inferred from the page's other directories). db.json keeps the id, so the row stays the same when the directory is
// renamed to `<page>~n` by a rejoin, and a second directory claiming an id another one holds is refused.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CALL_ID } from "../../extension/src/shared";
import { chatKind } from "../core/chat";
import { LATE_GAP, type MeetingTranscript } from "../core/transcript";
import { meetingCodeFromLink } from "../db/index";
import { upsertTranscript } from "../db/repository";
import { lateAudio } from "../recorder/calls";
import { readJson, sha256File, writeJsonAtomic, type Log } from "../recorder/files";
import { LATE_AUDIO } from "../recorder/ingest";
import type { Transcript } from "../recorder/pipeline";
import { TranscriptInvalid, readTranscriptFile } from "../recorder/transcript-file";
import { ROUTES } from "../recorder/wire-contract";
import { VERSION } from "../version";
import { hideOverlapping, type DedupeResult } from "./dedupe";

/**
 * db.json: the directory's standing with the database. `version`: the daemon that recorded a permanent `error`.
 * `skipped`: left out on purpose by the owner's migration. `late`: the stretches that arrived too late for the
 * transcript, as ingested (Outbox lateOf); absent when there were none.
 */
export interface DbFile { id?: string; hash?: string | null; late?: string; at?: string; pending?: boolean; error?: string; version?: string; skipped?: boolean }

type Stretch = { startTime: number; endTime: number };

/** Waits before a directory is tried again after a transient failure; the last one repeats. */
export const OUTBOX_BACKOFF_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 3600_000];

/** A failure that no retry can fix while the transcript stays as it is. */
export class PermanentIngestError extends Error {}

const TRANSIENT_SQLITE = /^SQLITE_(?:BUSY|LOCKED|IOERR|FULL|CANTOPEN|PROTOCOL|NOMEM|INTERRUPT|READONLY|CORRUPT|NOTADB|SCHEMA|ERROR)/u;

/** Whether a failed ingest may succeed later with the same transcript (the database or the disk, not the call). */
export function isTransient(error: unknown): boolean {
  if (error instanceof PermanentIngestError || error instanceof TranscriptInvalid) return false;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.startsWith("SQLITE_")) return TRANSIENT_SQLITE.test(code);
  // node:fs errors (EBUSY, EIO, ENOSPC, EACCES while a file is replaced) are about the disk, not the call
  if (typeof code === "string" && /^E[A-Z]+$/u.test(code)) return true;
  return false;
}

/** The database id of a recorder call. */
export function recorderCallId(page: string, part: number): string {
  return part > 1 ? `meet:${page}-part${part}` : `meet:${page}`;
}

const pageOf = (name: string): string => name.replace(/~\d+$/u, "");
// The directories of one page, oldest first: `<page>~1`, `<page>~2`, ..., then `<page>` itself (the newest part).
const suffix = (name: string): number => {
  const m = /~(\d+)$/u.exec(name);
  return m === null ? Infinity : Number(m[1]);
};

/**
 * The part number of directory `name`: its part.json, else inferred from the page's directories before it (a reopen
 * cut short before part.json was written must not take part 1's id): one more than the previous directory's part, the
 * same when that one never joined a call or nobody spoke in it (its number is not used up, parts.ts continuation).
 */
export function partOf(callsDir: string, name: string, names: readonly string[]): number {
  const own = readJson<{ part?: unknown }>(join(callsDir, name, "part.json"))?.part;
  if (typeof own === "number" && Number.isInteger(own) && own >= 1) return own;
  const page = pageOf(name);
  const siblings = names.filter((n) => pageOf(n) === page).sort((a, b) => suffix(a) - suffix(b));
  const at = siblings.indexOf(name);
  if (at <= 0) return 1;
  const previous = siblings[at - 1]!;
  const previousPart = partOf(callsDir, previous, siblings.slice(0, at));
  const previousStatus = readJson<{ status?: unknown }>(join(callsDir, previous, "done.json"))?.status;
  return previousStatus === "not_joined" || previousStatus === "empty" ? previousPart : previousPart + 1;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * transcript.json as the database's MeetingTranscript. Duration is in minutes (the unit of every calls row), exact
 * from the pipeline's call bounds (debug.json) when known, else the transcript's whole minutes. The stretches that
 * arrived too late for it (`late`) follow its own gaps, as gaps of their own reason.
 */
export function toMeetingTranscript(id: string, t: Transcript, debug: { callStartMs?: unknown; callEndMs?: unknown } | null, late: readonly Stretch[] = []): MeetingTranscript {
  const start = debug?.callStartMs;
  const end = debug?.callEndMs;
  const exact = typeof start === "number" && typeof end === "number" && Number.isFinite(start) && Number.isFinite(end) && end > start ? round2((end - start) / 60_000) : null;
  return {
    id,
    title: t.title,
    meetingDate: t.meetingDate,
    duration: exact ?? (Number.isFinite(t.duration) ? t.duration : null),
    hostEmail: null,
    organizerEmail: null,
    meetingLink: t.meetingLink ?? null,
    calendarType: null,
    sourceUrl: null,
    sourceCreatedAt: null,
    participants: t.participants.map((p) => ({ name: p.name ?? null, email: null })),
    speakers: t.speakers.map((s) => ({ id: s.id, name: s.name ?? null })),
    turns: t.turns.map((u) => ({
      index: u.index, text: u.text, speakerId: u.speakerId, speakerName: u.speakerName, startTime: u.startTime, endTime: u.endTime, sentiment: null,
      kind: chatKind(u.via),
    })),
    source: "recorder",
    language: typeof t.language === "string" && t.language !== "" ? t.language : null,
    meetingCode: meetingCodeFromLink(t.meetingLink),
    gaps: [...(Array.isArray(t.gaps) ? t.gaps : []), ...late.map((g) => ({ startTime: g.startTime, endTime: g.endTime, reason: LATE_GAP }))],
  };
}

export interface OutboxOptions {
  callsDir: string;
  /** The open database, or null while there is none (then a pass does nothing). */
  db: () => Database | null;
  /**
   * After a commit, before db.json: whether the database file is still the one the connection wrote to. False (it was
   * replaced meanwhile): the row may be in the old file, so the call stays pending and is written again.
   */
  stillCurrent?: () => boolean;
  /** Every failed ingest's error, before it is judged (the store reopens a database whose file was replaced). */
  onDbError?: (error: unknown) => void;
  log: Log;
  /** After a directory's row was committed: the database id and the directory. */
  onIngested?: (id: string, dir: string) => void;
  backoffMs?: readonly number[];
  now?: () => number;
  /** The daemon's version, recorded with a permanent failure (tests). */
  version?: string;
}

export interface OutboxCounts {
  /** Directories waiting for their first or next ingest (including those backing off). */
  pending: number;
  /** Directories whose transcript the database refused for good (until it changes). */
  failed: number;
  /** The last transient error, while a directory is backing off because of it. */
  lastError?: string;
}

interface Candidate { name: string; dir: string; db: DbFile }

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// The backoff of a transcript: by its hash, so it moves with a directory a rejoin renames to `<page>~n` and never
// applies to the next part that takes the name.
const retryKey = (c: { name: string }, hash: string | null): string => hash ?? `dir:${c.name}`;

const NO_LATE: { stretches: Stretch[]; key: string | null } = { stretches: [], key: null };

export class Outbox {
  private readonly hashes = new Map<string, { stamp: string; hash: string | null }>();
  private readonly lates = new Map<string, { stamp: string; late: { stretches: Stretch[]; key: string | null } }>();
  private readonly retry = new Map<string, { attempts: number; nextAt: number; error: string }>();
  private running: Promise<void> | null = null;
  private again = false;
  private counts: OutboxCounts = { pending: 0, failed: 0 };

  constructor(private readonly o: OutboxOptions) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private version(): string {
    return this.o.version ?? VERSION;
  }

  status(): OutboxCounts {
    return { ...this.counts };
  }

  /** Whether a pass is running now (the updater waits for it before a restart). */
  busy(): boolean {
    return this.running !== null;
  }

  /** Resolves once no pass is running. */
  async idle(): Promise<void> {
    while (this.running !== null) await this.running;
  }

  /** One pass over the call directories; a call while one runs asks for one more pass after it. */
  run(): Promise<void> {
    if (this.running !== null) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again);
      } catch (error) {
        this.o.log(`outbox pass failed: ${String(error)}`);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  // sha256 of transcript.json, recomputed only when the file changed (it is rewritten through a new inode).
  private hashOf(dir: string): string | null {
    const path = join(dir, "transcript.json");
    let stamp: string;
    try {
      const s = statSync(path);
      stamp = `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return null;
    }
    const known = this.hashes.get(dir);
    if (known?.stamp === stamp) return known.hash;
    const hash = sha256File(path);
    this.hashes.set(dir, { stamp, hash });
    return hash;
  }

  // The stretches that arrived too late for the directory's transcript, and the key db.json keeps of them (none without
  // late-audio.jsonl), read again only when that file or the call's bounds (debug.json) changed.
  private lateOf(dir: string): { stretches: Stretch[]; key: string | null } {
    const stat = (file: string): string => {
      const s = statSync(join(dir, file));
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    };
    let stamp: string;
    try {
      stamp = stat(LATE_AUDIO);
    } catch {
      return NO_LATE;
    }
    try {
      stamp += `|${stat("debug.json")}`;
    } catch {
      // no bounds: lateAudio places nothing
    }
    const known = this.lates.get(dir);
    if (known?.stamp === stamp) return known.late;
    let stretches: Stretch[];
    try {
      stretches = lateAudio(dir);
    } catch {
      return known?.late ?? NO_LATE; // a file replaced under us: read on the next pass
    }
    const late = { stretches, key: stretches.length === 0 ? null : stretches.map((g) => `${g.startTime}-${g.endTime}`).join(",") };
    this.lates.set(dir, { stamp, late });
    return late;
  }

  private candidates(names: readonly string[]): Candidate[] {
    const out: Candidate[] = [];
    for (const name of names) {
      const dir = join(this.o.callsDir, name);
      try {
        const dbPath = join(dir, "db.json");
        if (!existsSync(dbPath)) continue; // still recording, or an archive from before this code: never by itself
        if (readJson<{ status?: unknown }>(join(dir, "done.json"))?.status !== "published") continue;
        const db = readJson<DbFile>(dbPath);
        const file = typeof db === "object" && db !== null && !Array.isArray(db) ? db : {};
        if (file.skipped === true) continue; // left out on purpose
        out.push({ name, dir, db: file });
      } catch {
        // a directory changing under us (renamed to a part) is seen on the next pass
      }
    }
    return out;
  }

  private async pass(): Promise<void> {
    if (this.o.db() === null) return;
    let names: string[] = [];
    try {
      if (existsSync(this.o.callsDir)) names = readdirSync(this.o.callsDir).filter((name) => CALL_ID.test(name));
    } catch (error) {
      this.o.log(`outbox cannot read ${this.o.callsDir}: ${String(error)}`);
      return;
    }
    const candidates = this.candidates(names);
    // Which directory holds which id: a second one claiming it is refused instead of overwriting that call's row. When
    // two db.json name the same id, the older directory of the page (`~1` before `~2` before the page itself) keeps it.
    const owners = new Map<string, string>();
    const oldestFirst = [...candidates].sort((a, b) => suffix(a.name) - suffix(b.name));
    for (const c of oldestFirst) if (typeof c.db.id === "string" && !owners.has(c.db.id)) owners.set(c.db.id, c.name);
    const counts: OutboxCounts = { pending: 0, failed: 0 };
    for (const c of candidates) {
      const hash = this.hashOf(c.dir);
      if (c.db.hash !== undefined && c.db.hash === hash && (c.db.late ?? null) === this.lateOf(c.dir).key) {
        const failed = typeof c.db.error === "string";
        // A permanent failure recorded by another version is tried once more: the update may have fixed its cause.
        if (!failed || c.db.version === this.version()) {
          if (failed) counts.failed++;
          this.retry.delete(retryKey(c, hash));
          continue;
        }
        this.o.log(`trying ${c.name} again after an update (it failed for good under ${c.db.version ?? "an earlier version"}: ${c.db.error})`);
      }
      const waiting = this.retry.get(retryKey(c, hash));
      if (waiting !== undefined && waiting.nextAt > this.now()) {
        counts.pending++;
        counts.lastError = waiting.error;
        continue;
      }
      const db = this.o.db();
      if (db === null) return; // the store stopped meanwhile
      const outcome = this.ingest(db, c, names, owners);
      if (outcome === "failed") counts.failed++;
      else if (outcome === "retry") {
        counts.pending++;
        counts.lastError = this.retry.get(retryKey(c, this.hashOf(c.dir)))?.error;
      }
      await turn(); // the recorder's requests get their turn between calls
    }
    this.counts = counts;
  }

  /**
   * Clears every permanent failure recorded in a db.json (POST /v2/store/retry: after a fix, or to try once more), so
   * the next pass ingests those directories again; runs that pass now. Returns the directories cleared.
   */
  retryFailed(): string[] {
    const cleared: string[] = [];
    let names: string[] = [];
    try {
      if (existsSync(this.o.callsDir)) names = readdirSync(this.o.callsDir).filter((name) => CALL_ID.test(name));
    } catch (error) {
      this.o.log(`outbox cannot read ${this.o.callsDir}: ${String(error)}`);
    }
    for (const name of names) {
      const path = join(this.o.callsDir, name, "db.json");
      const db = readJson<DbFile>(path);
      if (typeof db !== "object" || db === null || typeof db.error !== "string") continue;
      try {
        writeJsonAtomic(path, { ...(typeof db.id === "string" ? { id: db.id } : {}), pending: true });
        cleared.push(name);
      } catch (error) {
        this.o.log(`could not clear the failed ingest of ${name}: ${String(error)}`);
      }
    }
    if (cleared.length > 0) this.o.log(`retrying ${cleared.length} call(s) the database refused: ${cleared.join(", ")}`);
    void this.run();
    return cleared;
  }

  private ingest(db: Database, c: Candidate, names: readonly string[], owners: Map<string, string>): "ok" | "retry" | "failed" | "gone" {
    // The pass yields between calls: a rejoin may have renamed this directory to `<page>~n` and started a fresh one
    // under its name since the candidates were read. Checked again here, with no await from here to the writes.
    if (readJson<{ status?: unknown }>(join(c.dir, "done.json"))?.status !== "published") return "gone";
    const now = readJson<DbFile>(join(c.dir, "db.json"));
    if (typeof now === "object" && now !== null && !Array.isArray(now)) c = { ...c, db: now };
    let id = typeof c.db.id === "string" ? c.db.id : null;
    let hash: string | null = null;
    const late = this.lateOf(c.dir);
    const lateKey = late.key === null ? {} : { late: late.key };
    try {
      const read = readTranscriptFile(c.dir);
      if (read === null) throw new PermanentIngestError("published without transcript.json");
      hash = createHash("sha256").update(read.text).digest("hex");
      id ??= recorderCallId(pageOf(c.name), partOf(this.o.callsDir, c.name, names));
      const owner = owners.get(id);
      if (owner !== undefined && owner !== c.name) throw new PermanentIngestError(`${id} already belongs to ${owner}`);
      const debug = readJson<{ callStartMs?: unknown; callEndMs?: unknown; noAudio?: unknown }>(join(c.dir, "debug.json"));
      const meeting = toMeetingTranscript(id, read.transcript, debug, late.stretches);
      const callId = id;
      // A call the recorder published from Meet's captions alone (no audio in its tab) never hides one with audio.
      const captionsOnly = (other: string): boolean => {
        const name = owners.get(other);
        const of = other === callId ? debug : name === undefined ? null : readJson<{ noAudio?: unknown }>(join(this.o.callsDir, name, "debug.json"));
        return of?.noAudio === true;
      };
      let dedupe: DedupeResult | null = null;
      db.transaction(() => {
        const existed = db.query("SELECT 1 FROM calls WHERE id = ?").get(callId) !== null;
        upsertTranscript(db, meeting, new Date(this.now()).toISOString());
        if (!existed) dedupe = hideOverlapping(db, callId, captionsOnly);
      }).immediate();
      if (this.o.stillCurrent?.() === false) throw Object.assign(new Error("the database file was replaced while the call was written"), { code: "EDBMOVED" });
      writeJsonAtomic(join(c.dir, "db.json"), { id, hash, ...lateKey, at: new Date(this.now()).toISOString() });
      owners.set(id, c.name);
      this.retry.delete(retryKey(c, hash));
      const d = dedupe as DedupeResult | null;
      const note = d === null ? "" : d.kept === id ? `; hid its duplicate(s) ${d.hidden.join(", ")}` : `; hidden as a duplicate of ${d.kept}`;
      this.o.log(`ingested ${c.name} as ${id}${note}`);
      try {
        this.o.onIngested?.(id, c.dir);
      } catch (error) {
        this.o.log(`after ingesting ${id}: ${String(error)}`);
      }
      return "ok";
    } catch (error) {
      try {
        this.o.onDbError?.(error);
      } catch (hookError) {
        this.o.log(`after a failed ingest of ${c.name}: ${String(hookError)}`);
      }
      const text = error instanceof Error ? error.message : String(error);
      const key = retryKey(c, hash ?? this.hashOf(c.dir));
      if (isTransient(error)) {
        const attempts = (this.retry.get(key)?.attempts ?? 0) + 1;
        const delays = this.o.backoffMs ?? OUTBOX_BACKOFF_MS;
        const delay = delays[Math.min(attempts - 1, delays.length - 1)]!;
        this.retry.set(key, { attempts, nextAt: this.now() + delay, error: text });
        this.o.log(`ingest of ${c.name} failed (attempt ${attempts}), retrying in ${Math.max(1, Math.round(delay / 1000))} s: ${text}`);
        return "retry";
      }
      this.retry.delete(key);
      try {
        const record: DbFile = { ...(id !== null && c.db.id === id ? { id } : {}), error: text, hash: this.hashOf(c.dir), ...lateKey, at: new Date(this.now()).toISOString(), version: this.version() };
        writeJsonAtomic(join(c.dir, "db.json"), record);
      } catch (writeError) {
        this.o.log(`could not record the failed ingest of ${c.name}: ${String(writeError)}`);
      }
      this.o.log(`ingest of ${c.name} failed for good (tried again when its transcript changes, after an update, or on POST ${ROUTES.storeRetry}): ${text}`);
      return "failed";
    }
  }
}
