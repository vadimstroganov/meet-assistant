// The embedding index: chunk, summary, bullet and headline vectors per call (src/core/vectors.ts). Work is committed
// per call, so an interrupted or failing run keeps everything it finished and never re-spends tokens on it; a
// rejected key or a busy service stops the run (the AI worker's embed breaker decides when to try again) instead of
// failing every remaining call.
//
// An identity (provider, model, dimension) that has not indexed a call yet is on probation: it must pass a probe embed
// first (a typo in embed_model must neither destroy a paid index nor mark the corpus done), and a request it gets
// refused (400: a bad embed_dim, a batch over the provider's cap) stops the run instead of skipping the call. Only
// once the identity has embedded a call does a refused input count against that one call. A changed identity wipes
// the old index only when the caller allows the rebuild (`reindex`: `index --reindex`, or the daemon for an identity
// that comes from the config file) and only after its probe succeeded; otherwise the run stops and the index is kept.
//
// A call is written only if it is still the call that was read: hidden since (unless it was asked for by id), or
// re-ingested, renamed or re-summarized while its requests were in flight, it is left alone (and stays pending when
// it changed).

import type { Database } from "bun:sqlite";
import type { Embedder } from "./embed";
import { EmbedError, type EmbedFailureKind } from "./embed";
import { getTranscript } from "./core/queries";
import {
  buildChunks, buildSummaryBullets, bumpVecVersion, contentHash, deleteHeadlineVector, deleteSummaryBullets, deleteSummaryVector,
  metaMatchesEmbedder, readEmbedMeta, saveChunkVectors, saveHeadlineVector, saveSummaryBullets, saveSummaryVector,
  writeEmbedMeta, type ChunkSpec, type EmbedMeta,
} from "./core/vectors";

export interface IndexOpts {
  callId?: string;
  force?: boolean;
  limit?: number;
  /** Texts per embedding request (embed_max_batch). */
  maxBatch?: number;
  /**
   * embedKeyFingerprint of the configuration. A call whose input was refused is marked with it (and the batch size),
   * so a changed key, endpoint, model, dimension or batch size makes it pending again. Default: the embedder identity.
   */
  fingerprint?: string;
  /** Ends the run between calls and requests, and cancels a request in flight (the daemon is stopping). */
  signal?: AbortSignal;
  /** Called as each call starts (the `ai` lock's heartbeat). */
  onCall?: () => void;
  /**
   * Allow the destructive rebuild: when the configured identity differs from the one the index was built with, probe
   * it, then wipe every vector and re-embed the whole corpus (paid). Without it, and always for a single call, a
   * changed identity stops the run (`identity_changed`) before any request and the index is kept.
   */
  reindex?: boolean;
}

export const DEFAULT_EMBED_BATCH = 128;

/** indexed_hash of a call whose input the embedder refused: `skipped:<configuration>`. */
export const SKIPPED_PREFIX = "skipped:";

/** The mark a refused call gets under this configuration; pending again once the configuration changes. */
export function indexSkipKey(fingerprint: string, maxBatch: number = DEFAULT_EMBED_BATCH): string {
  return `${SKIPPED_PREFIX}${Bun.hash(`${fingerprint}\0${Math.max(1, maxBatch)}`).toString(36)}`;
}

/** Calls needing (re)indexing: visible, with a transcript, and never indexed or indexed before their latest
 *  sync/summary, or refused under another configuration than `skipKey`. A specific callId is returned as-is (if it
 *  exists). */
export function getPendingIndex(db: Database, opts: { callId?: string; force?: boolean; limit?: number; skipKey?: string } = {}): string[] {
  if (opts.callId) {
    const row = db.query("SELECT id FROM calls WHERE id = ?").get(opts.callId);
    return row ? [opts.callId] : [];
  }
  const params: Record<string, string | number> = { $limit: opts.limit ?? 1000 };
  let staleClause = "";
  if (!opts.force) {
    const refusedElsewhere = opts.skipKey === undefined ? "" : `OR (c.indexed_hash LIKE '${SKIPPED_PREFIX}%' AND c.indexed_hash <> $skip)`;
    if (opts.skipKey !== undefined) params.$skip = opts.skipKey;
    staleClause = `AND (c.indexed_at IS NULL OR c.indexed_at < c.synced_at OR (c.summarized_at IS NOT NULL AND c.indexed_at < c.summarized_at) ${refusedElsewhere})`;
  }
  const rows = db.query(
    `SELECT c.id AS id FROM calls c
     WHERE EXISTS (SELECT 1 FROM sentences s WHERE s.call_id = c.id) ${staleClause}
       AND coalesce(c.hidden, 0) = 0
     ORDER BY c.meeting_date DESC LIMIT $limit`
  ).all(params) as { id: string }[];
  return rows.map((r) => r.id);
}

function summaryText(db: Database, callId: string): string {
  const r = db.query("SELECT overview, short_summary, summary_json FROM calls WHERE id=?").get(callId) as
    { overview: string | null; short_summary: string | null; summary_json: string | null } | null;
  if (!r) return "";
  let keywords = "";
  try { const k = JSON.parse(r.summary_json ?? "{}").keywords; if (Array.isArray(k)) keywords = k.join(" "); } catch { /* ignore */ }
  return [r.overview, r.short_summary, keywords].filter(Boolean).join("\n").trim();
}

export interface IndexStop {
  /**
   * key_rejected: until the key changes; rate_limited/unavailable: back off; probe_failed: the identity failed its
   * probe embed; bad_request: a request was refused before the identity had indexed any call (a configuration problem);
   * identity_changed: the configured identity is not the index's and the rebuild was not allowed (IndexOpts.reindex).
   */
  kind: EmbedFailureKind | "probe_failed" | "identity_changed";
  message: string;
  retryAfterMs?: number;
}

export interface IndexReport {
  ok: number;
  total: number;
  failed: number;
  errors: { callId: string; error: string }[];
  /**
   * Calls left alone because they were hidden, or changed while their requests were in flight (then still pending).
   * indexCalls always sets it.
   */
  discarded?: number;
  /** The run stopped early; the calls after the failing one were not attempted. */
  stopped?: IndexStop;
  /** The run was cancelled (IndexOpts.signal): nothing is known about the embedder. */
  interrupted?: boolean;
}

const PROBE_TEXT = "meet-assistant index probe";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withRetry(stop: IndexStop, error: unknown): IndexStop {
  return error instanceof EmbedError && error.retryAfterMs !== undefined ? { ...stop, retryAfterMs: error.retryAfterMs } : stop;
}

/** What a failed call means for the run: null = skip this call and go on (only for an identity with evidence). */
function stopOf(error: unknown, proven: boolean, identity: string): IndexStop | null {
  const message = messageOf(error);
  if (error instanceof EmbedError) {
    if (error.kind === "bad_request") {
      if (proven) return null; // this call's input: skip it, keep going
      return {
        kind: "bad_request",
        message: `${identity} was refused before it indexed any call (${message}): check embed_model, embed_dim and embed_max_batch`,
      };
    }
    return withRetry({ kind: error.kind, message }, error);
  }
  // An unclassified failure (a malformed response, a network error from a custom embedder) would hit every call alike.
  return { kind: "unavailable", message };
}

/** A failed probe: a rejected key or a busy service keeps its kind (the breaker treats them as such); anything else
 *  (a refused model or dimension, a vector of the wrong length) is the identity's. */
function probeStop(error: unknown, identity: string, kept: boolean): IndexStop {
  const message = messageOf(error);
  if (error instanceof EmbedError && error.kind !== "bad_request") return withRetry({ kind: error.kind, message }, error);
  const prefix = kept ? "the index was kept: " : "";
  return withRetry({ kind: "probe_failed", message: `${prefix}${identity} failed a probe embed (${message}): check embed_model and embed_dim` }, error);
}

/** The recorded identity, or null when none was recorded yet (a row that only carries vec_version). */
function recordedMeta(db: Database): EmbedMeta | null {
  const meta = readEmbedMeta(db);
  return meta !== null && meta.model != null ? meta : null;
}

function identityOf(embedder: { provider?: string | null; model: string | null; dim: number | null }): string {
  return `${embedder.provider ?? "unknown provider"} ${embedder.model}/${embedder.dim}`;
}

/**
 * The index was built with another identity than this embedder's: both named, or null when they match or nothing was
 * recorded yet (a fresh index needs no rebuild).
 */
export function identityMismatch(db: Database, embedder: Embedder): { recorded: string; configured: string } | null {
  const meta = recordedMeta(db);
  if (meta === null || metaMatchesEmbedder(meta, embedder)) return null;
  return { recorded: identityOf(meta), configured: identityOf(embedder) };
}

/** A call as one pass read it: its content, and what its write is conditional on. */
interface CallSnapshot {
  title: string | null;
  overview: string | null;
  short_summary: string | null;
  indexed_hash: string | null;
  synced_at: string | null;
  summarized_at: string | null;
  hidden: number | null;
}

/** The write's condition: the call is still the one that was read (not re-ingested, renamed or re-summarized since). */
const UNCHANGED = "id=$id AND synced_at IS $synced AND summarized_at IS $summarized AND title IS $title";

/** ... and still visible, unless it was asked for by id. */
function guardOf(byId: boolean): string {
  return byId ? UNCHANGED : `${UNCHANGED} AND coalesce(hidden, 0) = 0`;
}

function guardParams(id: string, snap: CallSnapshot): Record<string, string | null> {
  return { $id: id, $synced: snap.synced_at, $summarized: snap.summarized_at, $title: snap.title };
}

function isHidden(db: Database, id: string): boolean {
  const row = db.query("SELECT coalesce(hidden, 0) AS hidden FROM calls WHERE id=?").get(id) as { hidden: number } | null;
  return row === null || row.hidden !== 0;
}

/** Builds chunk + summary vectors for pending calls, committing each call as it is done. */
export async function indexCalls(
  db: Database, embedder: Embedder,
  opts: IndexOpts,
  now: () => Date = () => new Date()
): Promise<IndexReport> {
  const report: IndexReport & { discarded: number } = { ok: 0, total: 0, failed: 0, errors: [], discarded: 0 };
  const identity = identityOf(embedder);
  const byId = opts.callId !== undefined;
  const batch = Math.max(1, opts.maxBatch ?? DEFAULT_EMBED_BATCH);
  const skipKey = indexSkipKey(opts.fingerprint ?? identity, batch);
  const signal = opts.signal;
  const callOpts = signal ? { signal } : {};
  const cancelled = () => signal?.aborted === true;

  // Changing model/dim makes every stored vector unreadable at the new dimension, and changing the provider makes them
  // incomparable (another vector space): the index is rebuilt, never mixed. Only once the new embedder has proved it
  // works, though: a wrong model name or a dead endpoint must leave the old index searchable.
  const meta = recordedMeta(db);
  const matched = meta !== null && metaMatchesEmbedder(meta, embedder);
  // A mismatch wipes the index below, which makes every visible call pending: the same list as `force`.
  const ids = getPendingIndex(db, { ...opts, force: opts.force === true || (meta !== null && !matched), skipKey });
  report.total = ids.length;
  if (ids.length === 0) return report; // nothing to do: no probe, no wipe
  if (meta !== null && !matched && (opts.reindex !== true || byId)) {
    // A rebuild re-embeds the whole corpus: only on request, and never for one call (it could not be mixed in either).
    return {
      ...report,
      stopped: { kind: "identity_changed", message: `the index was built with ${identityOf(meta)}, the configuration asks for ${identity}: the index was kept` },
    };
  }
  if (!matched) {
    try {
      const [probe] = await embedder.embed([PROBE_TEXT], "document", callOpts);
      if (!probe || probe.length !== embedder.dim) throw new Error(`probe returned ${probe?.length ?? 0} dimensions, expected ${embedder.dim}`);
    } catch (error) {
      if (cancelled()) return { ...report, interrupted: true };
      return { ...report, stopped: probeStop(error, identity, meta !== null) };
    }
    if (meta !== null) {
      // The meta row keeps the old identity until a call is indexed with the new one: that is the new identity's
      // evidence (the next run probes again until then, and re-wiping an empty index costs nothing).
      db.transaction(() => {
        db.exec("DELETE FROM chunks");
        db.exec("DELETE FROM summary_vectors");
        db.exec("DELETE FROM summary_bullets");
        db.exec("DELETE FROM headline_vectors");
        db.exec("DELETE FROM query_cache");                 // cached query vectors belong to the old space too
        db.exec("UPDATE calls SET indexed_at = NULL, indexed_hash = NULL"); // every call stale (the hash cannot skip it)
        bumpVecVersion(db); // the raw DELETEs bypass save*/delete*: invalidate any cached matrix
      })();
    }
  }
  // Evidence: this identity embedded a call before (the recorded meta is its own) or does in this run.
  let proven = matched;
  let metaWritten = false; // written with the first finished call (a legacy row without a provider gets one)
  const ensureMeta = () => {
    if (!metaWritten) writeEmbedMeta(db, embedder.model, embedder.dim, embedder.provider ?? null);
    metaWritten = true;
    proven = true;
  };

  for (const id of ids) {
    if (cancelled()) {
      report.interrupted = true;
      break;
    }
    opts.onCall?.();
    // One snapshot of the call (a read transaction): its content, and what its write below is conditional on.
    const read = db.transaction(() => {
      const snap = db.query(
        "SELECT title, overview, short_summary, indexed_hash, synced_at, summarized_at, hidden FROM calls WHERE id=?",
      ).get(id) as CallSnapshot | null;
      return snap === null ? null : { snap, sentences: getTranscript(db, id), st: summaryText(db, id) };
    })();
    if (read === null || (!byId && (read.snap.hidden ?? 0) !== 0)) {
      report.discarded++; // gone, or hidden since the list was read
      continue;
    }
    const { snap, sentences, st } = read;
    const guard = guardOf(byId);
    const title = snap.title;
    const bullets = buildSummaryBullets(snap.overview, snap.short_summary);
    const hash = contentHash(sentences.map((s) => s.text).join("\n"), st, title ?? "");
    // The stored vectors are this identity's only when the recorded meta matched at the start.
    if (!opts.force && matched && snap.indexed_hash === hash) {
      const marked = db.prepare(`UPDATE calls SET indexed_at=$t WHERE ${guard}`).run({ $t: now().toISOString(), ...guardParams(id, snap) }).changes > 0;
      if (marked) {
        ensureMeta();
        report.ok++;
      } else report.discarded++;
      continue;
    }
    const specs: ChunkSpec[] = buildChunks(sentences);
    const texts: string[] = [...specs.map((s) => s.text), ...(st ? [st] : []), ...bullets, ...(title ? [title] : [])];
    const vecs: Float32Array[] = [];
    let hiddenMeanwhile = false;
    try {
      for (let i = 0; i < texts.length; i += batch) {
        if (cancelled()) break;
        if (!byId && isHidden(db, id)) {
          hiddenMeanwhile = true; // no more paid requests for a call nobody will see
          break;
        }
        vecs.push(...await embedder.embed(texts.slice(i, i + batch), "document", callOpts));
      }
    } catch (error) {
      if (cancelled()) {
        report.interrupted = true;
        break;
      }
      report.failed++;
      report.errors.push({ callId: id, error: messageOf(error) });
      const stop = stopOf(error, proven, identity);
      if (stop !== null) {
        report.stopped = stop;
        break;
      }
      // This call's input was refused: leave its old vectors and do not retry it until its content or this
      // configuration changes (the mark names the configuration it was refused under; a call that changed meanwhile
      // is not marked: its new content gets a try of its own).
      db.prepare(`UPDATE calls SET indexed_at=$t, indexed_hash=$h WHERE ${guard}`).run({ $t: now().toISOString(), $h: skipKey, ...guardParams(id, snap) });
      continue;
    }
    if (cancelled()) {
      report.interrupted = true;
      break;
    }
    if (hiddenMeanwhile) {
      report.discarded++;
      continue;
    }
    let k = 0;
    const chunkVecs = vecs.slice(k, k += specs.length);
    const summaryVec = st ? vecs[k++] : undefined;
    const bulletVecs = vecs.slice(k, k += bullets.length);
    const headlineVec = title ? vecs[k++] : undefined;
    // The mark goes first: it takes the write lock, and when the call was hidden, re-ingested, renamed or re-summarized
    // while the requests were in flight it changes nothing and nothing else is written (a changed call stays pending).
    const written = db.transaction(() => {
      const marked = db.prepare(`UPDATE calls SET indexed_at=$t, indexed_hash=$h WHERE ${guard}`)
        .run({ $t: now().toISOString(), $h: hash, ...guardParams(id, snap) }).changes > 0;
      if (!marked) return false;
      if (specs.length) saveChunkVectors(db, id, specs, chunkVecs);
      if (st && summaryVec) saveSummaryVector(db, id, summaryVec); else if (!st) deleteSummaryVector(db, id);
      if (bullets.length && bulletVecs.length) saveSummaryBullets(db, id, bulletVecs); else deleteSummaryBullets(db, id);
      if (title && headlineVec) saveHeadlineVector(db, id, headlineVec); else deleteHeadlineVector(db, id);
      ensureMeta();
      return true;
    })();
    if (written) report.ok++;
    else report.discarded++;
  }
  return report;
}
