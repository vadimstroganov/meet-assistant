import type { Database } from "bun:sqlite";
import type { SentenceRow } from "../db";
import type { EmbedCallOpts, Embedder } from "../embed";
import { turnLine } from "./chat";
import { groupIntoTurns } from "./queries";

export function normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const inv = s > 0 ? 1 / Math.sqrt(s) : 0;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] * inv;
  return out;
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** Float32Array → bytes for a BLOB column. */
export function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

/** BLOB bytes (bun:sqlite returns a Uint8Array) → Float32Array of `dim`.
 *  Copies into a fresh aligned buffer so unaligned BLOBs are safe. If the BLOB
 *  holds more than `dim` floats only the first `dim` are returned; fewer throws
 *  ("out of range") — both signal a model/dim mismatch the embed_meta gate
 *  should already prevent. */
export function fromBlob(b: Uint8Array, dim: number): Float32Array {
  const copy = Uint8Array.from(b);
  return new Float32Array(copy.buffer, 0, dim);
}

export interface ChunkSpec {
  idx_from: number;
  idx_to: number;
  start_time: number | null;
  end_time: number | null;
  text: string;
}

type Piece = SentenceRow;

/** Splits one sentence into <=maxChars pieces on sentence-final punctuation
 *  (imported legacy "sentences" are paragraph-sized monologues; splitting them keeps a
 *  chunk's embedding focused). Each piece inherits the parent sentence's idx/time
 *  so a get_transcript pivot stays valid. A short sentence yields one piece. */
function splitSentence(s: SentenceRow, maxChars: number): Piece[] {
  const base = { idx: s.idx, speaker_id: s.speaker_id, speaker_name: s.speaker_name, start_time: s.start_time, end_time: s.end_time, sentiment: s.sentiment, kind: s.kind };
  if (s.text.length <= maxChars) return [{ ...base, text: s.text }];
  const parts = s.text.split(/(?<=[.!?])\s+/);
  const pieces: Piece[] = []; let buf = "";
  for (const p of parts) {
    if (buf && buf.length + 1 + p.length > maxChars) { pieces.push({ ...base, text: buf }); buf = p; }
    else buf = buf ? buf + " " + p : p;
  }
  if (buf) pieces.push({ ...base, text: buf });
  return pieces;
}

/** Sliding window over idx-ordered sentences, budgeted by characters (not a fixed
 *  sentence count) with char-overlap so a thought spanning a boundary isn't split.
 *  Over-long sentences are pre-split (splitSentence). Each chunk's text is
 *  turn-grouped "Speaker: text" (core/chat.ts turnLine, so a chat message is labelled
 *  and on one line, as every reader prints it); bounds come from the window's pieces. */
export function buildChunks(sentences: SentenceRow[], opts: { maxChars?: number; overlapChars?: number } = {}): ChunkSpec[] {
  const maxChars = opts.maxChars ?? 500;
  const overlap = opts.overlapChars ?? 100;
  const pieces: Piece[] = [];
  for (const s of sentences) pieces.push(...splitSentence(s, maxChars));
  const out: ChunkSpec[] = [];
  let i = 0;
  while (i < pieces.length) {
    let j = i, len = 0;
    while (j < pieces.length) {
      const add = pieces[j].text.length + 1;
      if (len > 0 && len + add > maxChars) break;
      len += add; j++;
    }
    const win = pieces.slice(i, j);
    const turns = groupIntoTurns(win);
    out.push({
      idx_from: win[0].idx,
      idx_to: win[win.length - 1].idx,
      start_time: win[0].start_time,
      end_time: win[win.length - 1].end_time,
      text: turns.map((t) => turnLine(t.speaker_name, t.kind, t.text)).join("\n"),
    });
    if (j >= pieces.length) break;
    // advance with overlap: step back over trailing pieces summing ~overlap chars
    let back = 0, k = j;
    while (k > i + 1 && back < overlap) { back += pieces[k - 1].text.length; k--; }
    i = Math.max(k, i + 1);
  }
  return out;
}

/** One text per summary bullet for per-bullet embedding (round 12): each
 *  overview list-item (markdown "- ", "* " or "• "), stripped of bold markers,
 *  plus the short_summary as its own bullet. Blank items dropped. */
export function buildSummaryBullets(overview: string | null, shortSummary: string | null): string[] {
  const out: string[] = [];
  for (const line of (overview ?? "").split("\n")) {
    const m = line.match(/^\s*[-*•]\s+(.*)$/);
    if (!m) continue;
    const text = m[1].replace(/\*\*/g, "").replace(/:\s*/, ": ").trim();
    if (text) out.push(text);
  }
  const short = (shortSummary ?? "").trim();
  if (short) out.push(short);
  return out;
}

export interface EmbedMeta {
  model: string;
  dim: number;
  /** Provider that built the index. NULL means a row written before schema 8:
   *  the provider is unknown, and the index is considered compatible with any provider. */
  provider: string | null;
}

export function writeEmbedMeta(db: Database, model: string, dim: number, provider: string | null = null): void {
  db.prepare("INSERT INTO embed_meta(id, model, dim, provider) VALUES (1,$m,$d,$p) ON CONFLICT(id) DO UPDATE SET model=$m, dim=$d, provider=$p")
    .run({ $m: model, $d: dim, $p: provider });
}
export function readEmbedMeta(db: Database): EmbedMeta | null {
  return (db.query("SELECT model, dim, provider FROM embed_meta WHERE id=1").get() as EmbedMeta) ?? null;
}

/** The sole index/embedder compatibility rule: model and dimension match, while the
 *  providers either match or one side is unknown (a legacy row from before schema 8 /
 *  an embedder without a provider name). Used by both search gates and the wipe decision
 *  in indexCalls — they must stay consistent. */
export function metaMatchesEmbedder(meta: EmbedMeta | null, embedder: { model: string; dim: number; provider?: string }): boolean {
  if (!meta) return false;
  if (meta.model !== embedder.model || meta.dim !== embedder.dim) return false;
  return meta.provider === null || embedder.provider === undefined || meta.provider === embedder.provider;
}

/** Monotonic counter bumped on every vector write — the matrix cache key. */
export function readVecVersion(db: Database): number {
  const r = db.query("SELECT vec_version FROM embed_meta WHERE id=1").get() as { vec_version: number } | null;
  return r?.vec_version ?? 0;
}
export function bumpVecVersion(db: Database): void {
  db.exec("INSERT INTO embed_meta(id, vec_version) VALUES (1,1) ON CONFLICT(id) DO UPDATE SET vec_version = vec_version + 1");
}

export function saveSummaryVector(db: Database, callId: string, vec: Float32Array): void {
  db.prepare("INSERT INTO summary_vectors(call_id, embedding) VALUES ($c,$e) ON CONFLICT(call_id) DO UPDATE SET embedding=$e")
    .run({ $c: callId, $e: toBlob(vec) });
  bumpVecVersion(db);
}

export function saveHeadlineVector(db: Database, callId: string, vec: Float32Array): void {
  db.prepare("INSERT INTO headline_vectors(call_id, embedding) VALUES ($c,$e) ON CONFLICT(call_id) DO UPDATE SET embedding=$e")
    .run({ $c: callId, $e: toBlob(vec) });
  bumpVecVersion(db);
}
export function deleteHeadlineVector(db: Database, callId: string): void {
  db.prepare("DELETE FROM headline_vectors WHERE call_id = ?").run(callId);
  bumpVecVersion(db);
}

/** Replaces all per-bullet vectors for a call (delete-then-insert, ord = position). */
export function saveSummaryBullets(db: Database, callId: string, vecs: Float32Array[]): void {
  db.prepare("DELETE FROM summary_bullets WHERE call_id = ?").run(callId);
  const ins = db.prepare("INSERT INTO summary_bullets(call_id, ord, embedding) VALUES ($c,$o,$e)");
  vecs.forEach((v, ord) => ins.run({ $c: callId, $o: ord, $e: toBlob(v) }));
  bumpVecVersion(db);
}
export function deleteSummaryBullets(db: Database, callId: string): void {
  db.prepare("DELETE FROM summary_bullets WHERE call_id = ?").run(callId);
  bumpVecVersion(db);
}

/** Bump when chunk/bullet/headline layout changes so contentHash changes for every
 *  call → the index command re-embeds everything (no manual --force). */
export const INDEX_SCHEME = "v2-chunks+bullets+headline";

/** Stable content fingerprint for index staleness: scheme + title + transcript +
 *  summary. A title edit or a scheme bump invalidates the hash and triggers re-embed. */
export function contentHash(transcript: string, summary: string, title = ""): string {
  return String(Bun.hash([INDEX_SCHEME, title, transcript, summary].join(" "))); // wyhash; non-crypto fine
}
export function deleteSummaryVector(db: Database, callId: string): void {
  db.prepare("DELETE FROM summary_vectors WHERE call_id = ?").run(callId);
  bumpVecVersion(db);
}

export function saveChunkVectors(db: Database, callId: string, specs: ChunkSpec[], vecs: Float32Array[]): void {
  db.prepare("DELETE FROM chunks WHERE call_id = ?").run(callId);
  const ins = db.prepare(
    "INSERT INTO chunks(call_id, idx_from, idx_to, start_time, end_time, embedding) VALUES ($c,$f,$t,$s,$e,$v)"
  );
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    ins.run({ $c: callId, $f: s.idx_from, $t: s.idx_to, $s: s.start_time, $e: s.end_time, $v: toBlob(vecs[i]) });
  }
  bumpVecVersion(db);
}

export interface VecChunkHit { call_id: string; idx_from: number; idx_to: number; start_time: number | null; end_time: number | null; score: number; }
export interface VecResult {
  callRankSummary: string[];                 // calls ranked by best summary signal (whole summary OR bullet)
  callRankChunk: string[];                    // candidate calls ranked by their best chunk cosine
  callRankHeadline: string[];                 // calls ranked by headline (title) cosine
  chunkHitsByCall: Map<string, VecChunkHit[]>;// top transcript chunk hits per call (best first)
  contentScoreByCall: Map<string, number>;    // max(summary, chunk) per call — content relevance floor
  headlineScoreByCall: Map<string, number>;   // headline cosine per call — its own gate
  bestScoreByCall: Map<string, number>;       // max of all signals — for semantic_score display
}

/** Decodes a BLOB only when its length matches `dim`; a wrong-length row (model/
 *  dim mismatch left in the index) is skipped so it degrades only itself instead
 *  of throwing for the whole search. */
const FLOATS = (b: Uint8Array, dim: number): Float32Array | null =>
  b.byteLength === dim * 4 ? fromBlob(b, dim) : null;

/** Decoded vector matrix for one DB connection — built once per vec_version and
 *  reused across queries so a BLOB is decoded into a Float32Array only when the
 *  index changes (not per query). */
interface VecMatrix {
  version: number;
  summaries: { call_id: string; vec: Float32Array }[]; // summary_vectors (whole) ∪ summary_bullets
  chunks: { call_id: string; idx_from: number; idx_to: number; start_time: number | null; end_time: number | null; vec: Float32Array }[];
  headlines: { call_id: string; vec: Float32Array }[];
}
const matrixCache = new WeakMap<Database, VecMatrix>();

function loadMatrix(db: Database, dim: number): VecMatrix {
  const cached = matrixCache.get(db);
  const version = readVecVersion(db);
  if (cached && cached.version === version) return cached;
  const decode = (rows: { call_id: string; embedding: Uint8Array }[]) =>
    rows.map((r) => ({ call_id: r.call_id, vec: FLOATS(r.embedding, dim) }))
        .filter((r): r is { call_id: string; vec: Float32Array } => r.vec != null);
  const summaries = [
    ...decode(db.query("SELECT call_id, embedding FROM summary_vectors").all() as any[]),
    ...decode(db.query("SELECT call_id, embedding FROM summary_bullets").all() as any[]),
  ];
  const headlines = decode(db.query("SELECT call_id, embedding FROM headline_vectors").all() as any[]);
  const chunks = (db.query("SELECT call_id, idx_from, idx_to, start_time, end_time, embedding FROM chunks").all() as { call_id: string; idx_from: number; idx_to: number; start_time: number | null; end_time: number | null; embedding: Uint8Array }[])
    .map((r) => ({ call_id: r.call_id, idx_from: r.idx_from, idx_to: r.idx_to, start_time: r.start_time, end_time: r.end_time, vec: FLOATS(r.embedding, dim) }))
    .filter((r) => r.vec != null) as VecMatrix["chunks"];
  const m: VecMatrix = { version, summaries, chunks, headlines };
  matrixCache.set(db, m);
  return m;
}

/** Cosine search over the whole eligible corpus: rank calls by summary vector and
 *  by their best chunk cosine, scoring EVERY chunk of every date/speaker-eligible
 *  call (no summary-rank pre-filter, so a low-summary call with a great chunk is
 *  not dropped). Date- and speaker-eligibility comes from one cheap SQL; the
 *  vectors come from a per-connection cached matrix (decoded once per vec_version,
 *  not per query). All in-process. */
export function searchVectors(
  db: Database, q: Float32Array, dim: number,
  opts: { chunksPerCall?: number; speaker?: string; participant?: string; since?: string; until?: string; includeHidden?: boolean } = {}
): VecResult {
  const chunksPerCall = opts.chunksPerCall ?? 3;
  const speakerClause = opts.speaker
    ? "AND EXISTS (SELECT 1 FROM sentences s WHERE s.call_id = c.id AND s.speaker_name = $speaker)"
    : "";
  const participantClause = opts.participant
    ? `AND EXISTS (
        SELECT 1 FROM participants p WHERE p.call_id = c.id
          AND (lower(p.name) LIKE '%' || lower($participant) || '%'
            OR lower(p.email) LIKE '%' || lower($participant) || '%'))`
    : "";
  const eligible = new Set((db.query(
    `SELECT c.id AS id FROM calls c
     WHERE ($since IS NULL OR c.meeting_date >= $since)
       AND ($until IS NULL OR date(c.meeting_date) <= date($until)) ${speakerClause} ${participantClause}
       ${opts.includeHidden ? "" : "AND coalesce(c.hidden, 0) = 0"}`
  ).all({ $since: opts.since ?? null, $until: opts.until ?? null, $speaker: opts.speaker ?? null, $participant: opts.participant ?? null }) as { id: string }[]).map((r) => r.id));

  const m = loadMatrix(db, dim);
  const summaryBest = new Map<string, number>();   // best summary signal (whole ∪ bullets)
  const headlineBest = new Map<string, number>();
  const bump = (map: Map<string, number>, id: string, sc: number) => { const p = map.get(id); if (p == null || sc > p) map.set(id, sc); };

  for (const r of m.summaries) if (eligible.has(r.call_id)) bump(summaryBest, r.call_id, dot(q, r.vec));
  for (const r of m.headlines) if (eligible.has(r.call_id)) bump(headlineBest, r.call_id, dot(q, r.vec));

  // chunk level — score EVERY chunk of every eligible call
  const byCall = new Map<string, VecChunkHit[]>();
  const chunkBest = new Map<string, number>();
  for (const r of m.chunks) {
    if (!eligible.has(r.call_id)) continue;
    const score = dot(q, r.vec);
    bump(chunkBest, r.call_id, score);
    (byCall.get(r.call_id) ?? byCall.set(r.call_id, []).get(r.call_id)!).push({ call_id: r.call_id, idx_from: r.idx_from, idx_to: r.idx_to, start_time: r.start_time, end_time: r.end_time, score });
  }
  const chunkHitsByCall = new Map<string, VecChunkHit[]>();
  for (const [id, hits] of byCall) { hits.sort((a, b) => b.score - a.score); chunkHitsByCall.set(id, hits.slice(0, chunksPerCall)); }

  // per-call aggregate scores
  const contentScoreByCall = new Map<string, number>();
  const bestScoreByCall = new Map<string, number>();
  for (const id of new Set([...summaryBest.keys(), ...chunkBest.keys(), ...headlineBest.keys()])) {
    const content = Math.max(summaryBest.get(id) ?? -Infinity, chunkBest.get(id) ?? -Infinity);
    if (content > -Infinity) contentScoreByCall.set(id, content);
    bestScoreByCall.set(id, Math.max(content, headlineBest.get(id) ?? -Infinity));
  }
  const rankBy = (map: Map<string, number>) => [...map.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
  return {
    callRankSummary: rankBy(summaryBest),
    callRankChunk: rankBy(chunkBest),
    callRankHeadline: rankBy(headlineBest),
    chunkHitsByCall, contentScoreByCall, headlineScoreByCall: headlineBest, bestScoreByCall,
  };
}

const QUERY_CACHE_CAP = 2000;
/** FIFO-evict so query_cache never grows past `cap` rows (by insertion rowid). */
export function evictQueryCache(db: Database, cap = QUERY_CACHE_CAP): void {
  const n = (db.query("SELECT count(*) c FROM query_cache").get() as { c: number }).c;
  if (n > cap) db.prepare("DELETE FROM query_cache WHERE rowid IN (SELECT rowid FROM query_cache ORDER BY rowid LIMIT $k)").run({ $k: n - cap });
}

/**
 * The full identity of an embedder's vector space: provider (with the host for an OpenAI-compatible API), model and
 * dimension. The query cache is keyed by it (its `model` column holds this string), so a query vector from another
 * provider or dimension is never reused.
 */
export function embedIdentity(embedder: Pick<Embedder, "model" | "dim" | "provider">): string {
  return `${embedder.provider ?? ""}|${embedder.model}|${embedder.dim}`;
}

/** Embeds a query once and caches the vector by (query, embedder identity). */
export async function getQueryEmbedding(db: Database, embedder: Embedder, query: string, opts: EmbedCallOpts = {}): Promise<Float32Array> {
  const key = embedIdentity(embedder);
  const cached = db.query("SELECT embedding FROM query_cache WHERE query=$q AND model=$m").get({ $q: query, $m: key }) as { embedding: Uint8Array } | null;
  if (cached && cached.embedding.byteLength === embedder.dim * 4) return fromBlob(cached.embedding, embedder.dim);
  const [vec] = await embedder.embed([query], "query", opts);
  db.prepare("INSERT OR REPLACE INTO query_cache(query, model, embedding) VALUES ($q,$m,$e)").run({ $q: query, $m: key, $e: toBlob(vec) });
  evictQueryCache(db);
  return vec;
}
