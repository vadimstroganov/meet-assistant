// The daemon's database side (docs/design-v2.md §7, the `startStore` hook of src/daemon/main.ts): open the database at
// `db_path` and migrate it, then run the outbox (outbox.ts) that brings published calls into it. Recording never
// depends on any of this: a database that cannot be opened (locked by a migration elsewhere, a full disk, a corrupt
// file) is retried with backoff from 5 s to 5 min while the recorder keeps recording, and /v2/status says why
// (`store: {state, error}`).
//
// The hook returns at once and runs its loops in the background. The first open waits for the next turn of the event
// loop, so the hooks started after this one (the AI worker, the updater) have registered their onIngested listeners
// before the outbox ingests what was published while the store was down. The connection is the daemon's only one: the
// AI worker and the indexer use it through ctx.store.db(). Its busy timeout is short (STORE_BUSY_TIMEOUT_MS, set before
// the migration too): bun:sqlite blocks the event loop while it waits, and the recorder's HTTP must keep answering; a
// busy database is a transient failure the outbox backs off from. POST /v2/store/retry clears the calls the database
// refused for good (Outbox.retryFailed).
//
// The file under the connection can be replaced (`import-db --force` renames a copy over it, a restore by hand) or
// removed. The connection would then write into the old inode (upstream SQLite, as on Linux: the rows vanish when it
// closes, while db.json already says "ingested"), or fail with SQLITE_IOERR_VNODE / SQLITE_READONLY_DBMOVED forever
// (Apple's SQLite). So the store records the file's device and inode when it opens it, and every use of the database
// (each outbox candidate, each AI pass, db()) first checks them: on a change, a missing file or one of those errors, it
// closes the connection and opens db_path again. An ingest whose commit may have gone to the old file writes no db.json.

import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import type { ServiceStatusExtras } from "../../extension/src/shared";
import type { DaemonContext, StoreHandle } from "../daemon/main";
import { migrate, openDb } from "../db/index";
import type { Log } from "../recorder/files";
import { deletionProblems, finishPendingRemovals, takeRemovalRecoveryHint } from "../recorder/remove";
import { deletionStore } from "../recorder/removal-store";
import { ROUTES } from "../recorder/wire-contract";
import { Outbox, type OutboxCounts } from "./outbox";

export { readNotes } from "./notes";
export { updateTitle } from "./title";

/** Waits between attempts to open the database; the last one repeats. */
export const OPEN_RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
/** How often the outbox looks at the call directories without being woken. */
export const OUTBOX_EVERY_MS = 15_000;
export const STORE_BUSY_TIMEOUT_MS = 1_000;

export interface StoreOptions {
  dbPath: string;
  callsDir: string;
  log: Log;
  openRetryMs?: readonly number[];
  outboxEveryMs?: number;
  outboxBackoffMs?: readonly number[];
  busyTimeoutMs?: number;
  /** Opens the database (tests inject failures); openDb + migrate by default. */
  open?: (path: string, log: Log) => Database;
  /** The daemon's version, recorded with a permanent ingest failure (tests). */
  version?: string;
}

/** /v2/status `store`. */
export type StoreStatus = NonNullable<ServiceStatusExtras["store"]>;

// openDb's default busy timeout (5 s) is for commands that may wait; the daemon's event loop may not: the store's
// shorter one bounds the switch to WAL and the migration's BEGIN IMMEDIATE, whatever another process holds.
function openAndMigrate(path: string, log: Log, busyTimeoutMs: number): Database {
  const db = openDb(path, { busyTimeoutMs });
  try {
    migrate(db, { log });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** SQLite's words for "the file under this connection was replaced or moved" (Apple's SQLite checks the vnode). */
const MOVED_CODES = new Set(["SQLITE_IOERR_VNODE", "SQLITE_READONLY_DBMOVED"]);

export class Store implements StoreHandle {
  readonly outbox: Outbox;
  private database: Database | null = null;
  // The file the connection was opened on (null: in memory, or it could not be stat'ed).
  private identity: { dev: number; ino: number } | null = null;
  private current: { state: "starting" | "ok" | "error"; error?: string } = { state: "starting" };
  private readonly listeners: ((callId: string) => void)[] = [];
  private attempts = 0;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private soon: ReturnType<typeof setImmediate> | null = null;
  private outboxTimer: ReturnType<typeof setInterval> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private removalIds: ReadonlySet<string> = new Set();

  constructor(private readonly o: StoreOptions) {
    this.outbox = new Outbox({
      callsDir: o.callsDir,
      db: () => {
        const db = this.db();
        // A pass can yield between candidates. A deletion can leave a new stage before the next write.
        if (db && takeRemovalRecoveryHint(this.o.callsDir)) this.finishRemovals(db);
        return db;
      },
      removalReserved: (id) => this.removalIds.has(id),
      stillCurrent: () => this.fileChange() === null,
      onDbError: (error) => void this.revalidate(error),
      log: o.log,
      backoffMs: o.outboxBackoffMs,
      version: o.version,
      onIngested: (id) => {
        for (const listener of this.listeners) {
          try {
            listener(id);
          } catch (error) {
            o.log(`an ingest listener failed for ${id}: ${String(error)}`);
          }
        }
      },
    });
  }

  /** The open database, reopened first when its file was replaced or removed under it. */
  db(): Database | null {
    this.revalidate();
    return this.database;
  }

  private finishRemovals(db: Database): void {
    this.removalIds = finishPendingRemovals(this.o.callsDir, this.o.log, deletionStore(db));
  }

  private runOutbox(): void {
    const db = this.db();
    if (db === null) return;
    this.finishRemovals(db);
    void this.outbox.run();
  }

  // Why the file at db_path is no longer the one the connection was opened on, or null.
  private fileChange(): string | null {
    const known = this.identity;
    if (this.database === null || known === null) return null;
    try {
      const s = statSync(this.o.dbPath);
      return s.dev === known.dev && s.ino === known.ino ? null : "was replaced";
    } catch (error) {
      return (error as { code?: unknown } | null)?.code === "ENOENT" ? "is gone" : null;
    }
  }

  /**
   * Closes and reopens the database when its file was replaced or removed (or `error` says SQLite saw that). Returns
   * whether it did.
   */
  revalidate(error?: unknown): boolean {
    if (this.stopped || this.database === null) return false;
    const code = (error as { code?: unknown } | null | undefined)?.code;
    const why = typeof code === "string" && MOVED_CODES.has(code) ? `reported ${code}` : this.fileChange();
    if (why === null) return false;
    this.o.log(`the database file ${this.o.dbPath} ${why} under the open connection: closing it and opening the file again`);
    const old = this.database;
    this.database = null;
    this.identity = null;
    if (this.outboxTimer !== null) clearInterval(this.outboxTimer);
    this.outboxTimer = null;
    try {
      old.close();
    } catch (closeError) {
      this.o.log(`closing the replaced database: ${String(closeError)}`);
    }
    this.current = { state: "starting" };
    this.start();
    return true;
  }

  state(): { state: "starting" | "ok" | "error"; error?: string } {
    return { ...this.current };
  }

  onIngested(listener: (callId: string) => void): void {
    this.listeners.push(listener);
  }

  /** Runs the outbox soon (a call was just published or renamed); many wakes in a row make one pass. */
  wake(): void {
    if (this.stopped || this.database === null || this.wakeTimer !== null) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.runOutbox();
    }, 0);
  }

  busy(): boolean {
    return this.outbox.busy();
  }

  /** Clears the permanent ingest failures so they are tried again (POST /v2/store/retry); returns the directories. */
  retryFailed(): string[] {
    return this.database === null ? [] : this.outbox.retryFailed();
  }

  status(): StoreStatus {
    const counts: OutboxCounts = this.outbox.status();
    const status: StoreStatus = { state: this.current.state };
    if (this.current.error !== undefined) status.error = this.current.error;
    else if (deletionProblems(this.o.callsDir).length) status.error = deletionProblems(this.o.callsDir).join("; ");
    else if (counts.lastError !== undefined) status.error = `ingest retrying: ${counts.lastError}`;
    if (counts.pending > 0) status.pending = counts.pending;
    if (counts.failed > 0) status.failed = counts.failed;
    return status;
  }

  /** start() on the next turn of the event loop (the hooks started after this one subscribe first). */
  startSoon(): void {
    if (this.stopped || this.database !== null || this.openTimer !== null || this.soon !== null) return;
    this.soon = setImmediate(() => {
      this.soon = null;
      this.start();
    });
  }

  /** Opens the database now; on failure tries again with backoff, for as long as the daemon runs. */
  start(): void {
    if (this.stopped || this.database !== null) return;
    this.openTimer = null;
    const busyTimeoutMs = Math.max(1, Math.round(this.o.busyTimeoutMs ?? STORE_BUSY_TIMEOUT_MS));
    try {
      const db = this.o.open ? this.o.open(this.o.dbPath, this.o.log) : openAndMigrate(this.o.dbPath, this.o.log, busyTimeoutMs);
      try {
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
        this.finishRemovals(db);
      } catch (error) {
        db.close();
        throw error;
      }
      this.database = db;
      this.identity = this.fileIdentity();
      this.current = { state: "ok" };
      if (this.attempts > 0) this.o.log(`database open at ${this.o.dbPath} after ${this.attempts} failed attempt(s)`);
      this.attempts = 0;
      this.outboxTimer = setInterval(() => this.runOutbox(), this.o.outboxEveryMs ?? OUTBOX_EVERY_MS);
      void this.outbox.run();
    } catch (error) {
      this.attempts++;
      const delays = this.o.openRetryMs ?? OPEN_RETRY_MS;
      const delay = delays[Math.min(this.attempts - 1, delays.length - 1)]!;
      const text = error instanceof Error ? error.message : String(error);
      this.current = { state: "error", error: `cannot open the database at ${this.o.dbPath}: ${text}` };
      this.o.log(`${this.current.error}; recording goes on, trying again in ${Math.max(1, Math.round(delay / 1000))} s`);
      this.openTimer = setTimeout(() => this.start(), delay);
    }
  }

  private fileIdentity(): { dev: number; ino: number } | null {
    if (this.o.dbPath === ":memory:") return null;
    try {
      const s = statSync(this.o.dbPath);
      return { dev: s.dev, ino: s.ino };
    } catch {
      return null;
    }
  }

  /** Stops the loops and closes the database. A pass in flight finds no database and ends. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of [this.openTimer, this.wakeTimer]) if (timer !== null) clearTimeout(timer);
    if (this.soon !== null) clearImmediate(this.soon);
    this.soon = null;
    if (this.outboxTimer !== null) clearInterval(this.outboxTimer);
    this.openTimer = this.wakeTimer = this.outboxTimer = null;
    const db = this.database;
    this.database = null;
    await this.outbox.idle();
    if (db !== null) {
      db.close();
      this.o.log("database closed");
    }
  }
}

/**
 * The `startStore` hook: sets ctx.store, adds `store` to /v2/status and POST /v2/store/retry, and closes the database
 * on stop. Returns at once; the first open is tried on the next turn of the event loop (after the other hooks have
 * started and subscribed), later ones in the background.
 */
export function startStore(ctx: DaemonContext, opts: Partial<Omit<StoreOptions, "dbPath" | "callsDir" | "log">> = {}): Store {
  const store = new Store({ dbPath: ctx.config().dbPath, callsDir: ctx.recorderPaths.callsDir, log: ctx.log, ...opts });
  ctx.store = store;
  ctx.addStatus(() => ({ store: store.status() }));
  ctx.addRoute("POST", ROUTES.storeRetry, () => Response.json({ retried: store.retryFailed() }));
  ctx.onStop(() => store.stop());
  store.startSoon();
  return store;
}
