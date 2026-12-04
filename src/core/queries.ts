import type { Database } from "bun:sqlite";
import type { CallRow, SentenceRow } from "../db";
import type { SummaryFields, ActionItem, SummaryFailureKind, SummaryUsage } from "../summarize/schema";
import type { Embedder } from "../embed";
import type { VecChunkHit } from "./vectors";
import { getQueryEmbedding, searchVectors, readEmbedMeta, metaMatchesEmbedder, fromBlob, dot } from "./vectors";
import { UNASSIGNED_OWNER } from "./prompt";
import { turnLine, type ChatKind } from "./chat";
import { isPlaceholderOwner, isPlaceholderSpeaker, PLACEHOLDER_FILTER_NOTE, placeholderSql, PRESENTATION_SPEAKER, taskOwner } from "./speakers";

// Content floor for semantic hits (max of summary (whole ∪ bullets) & chunk cosine,
// voyage-normalized). Recalibrated 2026-06-02 after round 12 (finer chunks + per-bullet
// summary vectors): on this 40-call corpus in-domain content_top spans 0.467–0.62
// (complex/conversational queries land low, ~0.47), while genuine off-domain
// ("borscht"/"weather"/"quantum"/"butter") tops out at ≈0.40–0.45. The bands overlap
// in 0.45–0.50 (a 40-call domain corpus has a ~0.45 nearest-neighbour noise floor for
// anything), so there is no clean separator. 0.46 is the local optimum: it admits ALL
// in-domain (incl. former empty results) and drops 4/5 off-domain; the lone leak
// ("football championship results" 0.50) is legitimate — the corpus really discusses
// that topic. Biased toward recall: the user's pain was empty/missed real queries,
// and a leaked off-domain hit just ranks low rather than blocking a real one. Overridable
// via opts.minScore.
const SEMANTIC_MIN_SCORE = 0.46;

// Headline (title-only) gate + boost. Measured 2026-06-02: on-topic title matches land
// 0.49–0.65 (incl. a compound title at 0.49), off-domain ≤0.36 — gate 0.45 admits
// genuine title matches with a ~0.09 margin. The live regression gate revealed RRF rewards
// list-membership, not cosine magnitude: a strongly title-matching call ranked only #2
// behind a call merely present in more lexical lists. So a headline-fired call also gets
// an additive boost = HEADLINE_BOOST × headlineScore
// on the fused score — lifting a confident title match toward #1, tuned so a strong title
// (~0.65 → +0.065) overtakes a close multi-list rival but not a genuinely better content match.
const HEADLINE_MIN_SCORE = 0.45;
/** A query embedding inside a tool call gets one attempt and this long; then search falls back to lexical, degraded. */
export const QUERY_EMBED_TIMEOUT_MS = 5_000;
const HEADLINE_BOOST = 0.1;
/**
 * What a search says when semantic search is turned off on purpose (embed_provider none): its lexical results are
 * complete, so it is not `degraded` (that means semantic search was expected and failed).
 */
export const SEMANTIC_OFF_NOTE = "semantic search is off (embed_provider none): keyword results only";

/**
 * The visibility condition every list, search and aggregate applies to `calls c` (docs/design-v2.md §6): hidden calls
 * (a duplicate recording, a test, one the user hid) are left out unless asked for. Id-based reads (get_call,
 * get_transcript, search_within_call) still work on a hidden call and say that it is hidden.
 */
export function visibleClause(includeHidden = false, alias = "c"): string {
  return includeHidden ? "" : `AND coalesce(${alias}.hidden, 0) = 0`;
}

export interface SearchHit {
  call_id: string;
  title: string | null;
  meeting_date: string | null;
  has_summary: boolean;
  score: number;
  rank: number;
  semantic_score: number | null;
  matched: ("lexical" | "semantic")[];
  passages: Passage[];
}

export interface Passage {
  source: "transcript" | "summary";
  start_time: number | null;
  end_time: number | null;
  idx_from: number;
  idx_to: number;
  speakers: string[];
  text: string;
}

export interface SearchOpts {
  query: string;
  speaker?: string;
  participant?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
  context?: number;
  mode?: "auto" | "lexical" | "semantic";
  minScore?: number;
  /** Also search hidden calls (duplicates, tests, hidden by the user). Off by default everywhere. */
  includeHidden?: boolean;
}

export interface SearchResult {
  hits: SearchHit[];
  degraded: boolean;
  note?: string;
  truncated: boolean;
}

/**
 * Turns a user/agent query into a safe FTS5 MATCH expression: split on any
 * run of non-alphanumeric characters (so FTS5 punctuation operators like
 * : ? / ( ) * " can't break the parse, and intra-token punctuation like
 * "billing/payment" splits into the same tokens the unicode61 tokenizer
 * indexed), then wrap each token as a double-quoted string literal (any
 * embedded `"` doubled) so FTS5's bareword keyword operators (AND/OR/NOT/NEAR)
 * are matched as plain words rather than parsed as operators, and append `*`
 * for prefix matching. Prefix matching lets a typed word-start/stem match
 * longer forms (e.g. "bill" → "billing"); it is NOT full stemming — FTS5
 * has no English stemmer, so a different word form ("migration") only matches
 * that same prefix. Returns "" when nothing usable remains.
 */
export function toFtsQuery(input: string): string {
  return input
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0)
    .map((t) => `"${t.replace(/"/g, '""')}"*`)
    .join(" ");
}

/**
 * Builds a trigram FTS5 MATCH expression: split on any run of non-alphanumeric
 * characters, keep only tokens of length ≥ 3 (the trigram tokenizer produces no
 * trigrams for shorter tokens, so a shorter quoted token would match nothing and
 * zero out the implicit AND), then double-quote each token (any embedded `"`
 * doubled) so FTS5 keyword operators are treated as literals. No `*`: the trigram
 * index already matches substrings, not just prefixes. Tokens join with a space
 * (implicit AND of substring matches). Returns "" when nothing usable remains.
 */
export function toTrigramQuery(input: string): string {
  return input
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(" ");
}

/** Reciprocal Rank Fusion. Combines several ranked id lists (each ordered
 *  best→worst) into one id→score map: score = Σ 1/(k + rank), rank 1-based.
 *  k=60 by convention dampens the contribution of low ranks. Blends rankers with
 *  incomparable raw scores (bm25 vs cosine) using only their order. */
export function rrfMerge(lists: string[][], k = 60): Map<string, number> {
  const score = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (k + i + 1)));
  }
  return score;
}

/** Picks up to k passage centers from idxs (already in priority order) whose
 *  ±ctx windows don't overlap an already-picked window — so a long call with
 *  several distinct discussions surfaces each, not one repeated spot. */
export function pickPassageCenters(idxs: number[], ctx: number, k: number): number[] {
  const picked: number[] = [];
  for (const i of idxs) {
    if (picked.length >= k) break;
    if (picked.some((p) => Math.abs(p - i) <= 2 * ctx)) continue;
    picked.push(i);
  }
  return picked;
}

/** Builds up to `k` non-overlapping passages for ONE call from a single sentence
 *  read (replaces per-passage queries). Each spec is either a {center} (±ctx) or an
 *  explicit {idxFrom,idxTo}. */
export function buildPassagesForCall(db: Database, callId: string, specs: ({ center: number } | { idxFrom: number; idxTo: number })[], ctx: number, k: number): Passage[] {
  const ranges = specs.map((s) => "center" in s ? { from: s.center - ctx, to: s.center + ctx } : { from: s.idxFrom, to: s.idxTo });
  if (!ranges.length) return [];
  const lo = Math.min(...ranges.map((r) => r.from)), hi = Math.max(...ranges.map((r) => r.to));
  const rows = db.query(
    `SELECT idx, speaker_id, speaker_name, text, start_time, end_time, sentiment, kind FROM sentences
     WHERE call_id=$id AND idx>=$lo AND idx<=$hi ORDER BY idx`
  ).all({ $id: callId, $lo: lo, $hi: hi }) as SentenceRow[];
  const out: Passage[] = []; const used: [number, number][] = [];
  for (const r of ranges) {
    if (used.some(([f, t]) => !(r.to < f || r.from > t))) continue; // skip overlap
    const win = rows.filter((s) => s.idx >= r.from && s.idx <= r.to);
    if (!win.length) continue;
    used.push([win[0].idx, win[win.length - 1].idx]);
    const turns = groupIntoTurns(win);
    out.push({ source: "transcript", idx_from: win[0].idx, idx_to: win[win.length - 1].idx, start_time: win[0].start_time, end_time: win[win.length - 1].end_time,
      speakers: [...new Set(win.map((s) => s.speaker_name).filter((x): x is string => x != null))], text: turns.map((t) => turnLine(t.speaker_name, t.kind, t.text)).join("\n") });
    if (out.length >= k) break;
  }
  return out;
}

export async function searchCalls(
  db: Database, opts: SearchOpts, deps: { embedder?: Embedder | null; semanticOff?: boolean } = {}
): Promise<SearchResult> {
  // A placeholder ("Speaker 1") is a different unnamed voice in every call: as a filter it would join unrelated people.
  if (isPlaceholderSpeaker(opts.speaker)) return { hits: [], degraded: false, note: PLACEHOLDER_FILTER_NOTE, truncated: false };
  const mode = opts.mode ?? "auto";
  const limit = opts.limit ?? 20;
  const ctx = opts.context ?? 2;
  const K = 3; // max passages per call

  // ---- lexical sources (skip entirely when mode === "semantic") ----
  const lists: string[][] = [];
  const meta = new Map<string, { title: string | null; meeting_date: string | null; summarized_at: string | null }>();
  const idxByCall = new Map<string, number[]>();
  const summaryByCall = new Map<string, string>();
  const matchedKind = new Map<string, Set<"lexical" | "semantic">>();
  const mark = (id: string, kind: "lexical" | "semantic") => (matchedKind.get(id) ?? matchedKind.set(id, new Set()).get(id)!).add(kind);

  // Runs the keyword/substring (lexical) sources, populating lists/meta/idxByCall/
  // summaryByCall and marking calls "lexical". Used directly for non-semantic modes
  // and as the degraded fallback when mode=semantic but the index is unavailable.
  let lexicalRan = false;
  const runLexical = () => {
    lexicalRan = true;
    const ftsMatch = toFtsQuery(opts.query);
    const triMatch = toTrigramQuery(opts.query);

    type Row = { sid: number; call_id: string; title: string | null; meeting_date: string | null; summarized_at: string | null; idx: number };
    const sentenceQuery = (table: "sentences_fts" | "sentences_trigram", match: string): Row[] =>
      db
        .query(
          `SELECT s.id AS sid, s.call_id AS call_id, c.title AS title, c.meeting_date AS meeting_date,
                  c.summarized_at AS summarized_at, s.idx AS idx
           FROM ${table} JOIN sentences s ON s.id = ${table}.rowid JOIN calls c ON c.id = s.call_id
           WHERE ${table} MATCH $q
             AND ($speaker IS NULL OR s.speaker_name = $speaker)
             AND ($participant IS NULL OR EXISTS (
               SELECT 1 FROM participants p WHERE p.call_id = c.id
                 AND (lower(p.name) LIKE '%' || lower($participant) || '%'
                   OR lower(p.email) LIKE '%' || lower($participant) || '%')
             ))
             AND ($since IS NULL OR c.meeting_date >= $since)
             AND ($until IS NULL OR date(c.meeting_date) <= date($until))
             ${visibleClause(opts.includeHidden)}
           ORDER BY bm25(${table})`
        )
        .all({ $q: match, $speaker: opts.speaker ?? null, $participant: opts.participant ?? null, $since: opts.since ?? null, $until: opts.until ?? null }) as Row[];

    const ftsRows = ftsMatch ? sentenceQuery("sentences_fts", ftsMatch) : [];
    const triRows = triMatch ? sentenceQuery("sentences_trigram", triMatch) : [];

    // An all-punctuation/empty query yields no usable MATCH; skip the summary
    // query (an empty FTS5 MATCH would throw a syntax error).
    type SumRow = { call_id: string; title: string | null; meeting_date: string | null; summarized_at: string | null; snippet: string };
    const summaryRows: SumRow[] = !opts.speaker && (ftsMatch || triMatch)
      ? (db
          .query(
            `SELECT cf.call_id AS call_id, c.title AS title, c.meeting_date AS meeting_date, c.summarized_at AS summarized_at,
                    snippet(calls_fts, 1, '[', ']', '…', 16) AS snippet
             FROM calls_fts cf JOIN calls c ON c.id = cf.call_id
             WHERE calls_fts MATCH $q
               AND ($participant IS NULL OR EXISTS (
                 SELECT 1 FROM participants p WHERE p.call_id = c.id
                   AND (lower(p.name) LIKE '%' || lower($participant) || '%'
                     OR lower(p.email) LIKE '%' || lower($participant) || '%')
               ))
               AND ($since IS NULL OR c.meeting_date >= $since)
               AND ($until IS NULL OR date(c.meeting_date) <= date($until))
               ${visibleClause(opts.includeHidden)}
             ORDER BY bm25(calls_fts)`
          )
          // calls_fts is unicode61; use ftsMatch. (ftsMatch is non-empty whenever
          // triMatch is — any ≥3-char trigram token is also a >0-char fts token —
          // so the `|| triMatch` is a defensive fallback that never actually fires.)
          // Participant filter must be applied here too: without it a call whose
          // SUMMARY matches the query would leak past a participant filter even
          // though the named person never attended. (Speaker is handled by the
          // `!opts.speaker` guard above, since calls_fts has no speaker column.)
          .all({ $q: ftsMatch || triMatch, $participant: opts.participant ?? null, $since: opts.since ?? null, $until: opts.until ?? null }) as SumRow[])
      : [];

    // per-call metadata
    for (const r of [...ftsRows, ...triRows, ...summaryRows])
      if (!meta.has(r.call_id)) meta.set(r.call_id, { title: r.title, meeting_date: r.meeting_date, summarized_at: r.summarized_at });

    // matched transcript sentence idxs per call (priority: fts then trigram; dedup by sentence id)
    const seenSid = new Set<number>();
    for (const r of [...ftsRows, ...triRows]) {
      if (seenSid.has(r.sid)) continue;
      seenSid.add(r.sid);
      (idxByCall.get(r.call_id) ?? idxByCall.set(r.call_id, []).get(r.call_id)!).push(r.idx);
    }
    for (const r of summaryRows) if (!summaryByCall.has(r.call_id)) summaryByCall.set(r.call_id, r.snippet);

    // ranked call lists per source → RRF
    const rankedCalls = (rows: { call_id: string }[]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const r of rows) {
        if (seen.has(r.call_id)) continue;
        seen.add(r.call_id);
        out.push(r.call_id);
      }
      return out;
    };
    for (const l of [rankedCalls(ftsRows), rankedCalls(triRows), rankedCalls(summaryRows)]) {
      if (l.length) { lists.push(l); l.forEach((id) => mark(id, "lexical")); }
    }
  };

  if (mode !== "semantic") runLexical();

  // ---- semantic source (when requested + available) ----
  let degraded = false; let note: string | undefined;
  const vecChunksByCall = new Map<string, VecChunkHit[]>();
  let semanticScore = new Map<string, number>();
  let headlineScores = new Map<string, number>();
  if (mode !== "lexical") {
    const embedder = deps.embedder ?? null;
    const m = readEmbedMeta(db);
    const ready = embedder && metaMatchesEmbedder(m, embedder);
    if (!ready && deps.semanticOff === true && !embedder) {
      // Turned off on purpose (embed_provider none): the lexical results are the whole answer, not a fallback.
      if (!lexicalRan) runLexical();
      note = SEMANTIC_OFF_NOTE;
    } else if (!ready) {
      if (mode === "semantic") {
        if (!lexicalRan) runLexical(); // real lexical fallback
        degraded = true;
        note = embedder
          ? "semantic index unavailable (model/provider mismatch or not built); returned lexical results"
          : "no embedder configured; returned lexical results";
      } else if (deps.embedder === null) {
        degraded = true; // auto: caller asked for semantic but the embedder is unavailable
      }
    } else {
      try {
        const usable = toFtsQuery(opts.query) || toTrigramQuery(opts.query); // any real tokens?
        if (!usable.trim()) { /* empty/punctuation-only query: no semantic */ }
        else {
          const floor = opts.minScore ?? SEMANTIC_MIN_SCORE;
          const q = await getQueryEmbedding(db, embedder!, opts.query, { attempts: 1, timeoutMs: QUERY_EMBED_TIMEOUT_MS });
          const vr = searchVectors(db, q, embedder!.dim, { since: opts.since, until: opts.until, speaker: opts.speaker, participant: opts.participant, includeHidden: opts.includeHidden });
          const contentKeep = (id: string) => (vr.contentScoreByCall.get(id) ?? -1) >= floor;
          const headlineKeep = (id: string) => (vr.headlineScoreByCall.get(id) ?? -1) >= HEADLINE_MIN_SCORE;
          for (const list of [vr.callRankSummary.filter(contentKeep), vr.callRankChunk.filter(contentKeep)]) {
            if (list.length) { lists.push(list); list.forEach((id) => mark(id, "semantic")); }
          }
          const hl = vr.callRankHeadline.filter(headlineKeep);
          if (hl.length) { lists.push(hl); hl.forEach((id) => mark(id, "semantic")); }
          for (const [callId, hits] of vr.chunkHitsByCall) if (contentKeep(callId)) vecChunksByCall.set(callId, hits);
          // ensure meta for semantic-only calls (content- OR headline-kept)
          for (const id of new Set([...vr.callRankSummary, ...vr.callRankChunk, ...vr.callRankHeadline])) {
            if ((contentKeep(id) || headlineKeep(id)) && !meta.has(id)) {
              const c = db.query("SELECT title, meeting_date, summarized_at FROM calls WHERE id=?").get(id) as any;
              if (c) meta.set(id, { title: c.title, meeting_date: c.meeting_date, summarized_at: c.summarized_at });
            }
          }
          semanticScore = vr.bestScoreByCall; // keep for assembly
          headlineScores = vr.headlineScoreByCall; // for the post-fusion headline boost
        }
      } catch {
        if (!lexicalRan) runLexical(); // ensure real lexical results back the degraded note
        degraded = true; note = "semantic search failed; returned lexical results";
      }
    }
  }

  // ---- fuse + assemble ----
  const offset = opts.offset ?? 0;
  const fused = rrfMerge(lists);
  // Headline boost: RRF rewards list-membership, not cosine magnitude, so a strongly
  // title-matching call can rank below one that merely hits more lexical lists. Add a
  // magnitude-aware bump for headline-fired calls (gate already applied to the list).
  for (const [id, hs] of headlineScores) if (hs >= HEADLINE_MIN_SCORE && fused.has(id)) fused.set(id, fused.get(id)! + HEADLINE_BOOST * hs);
  const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const ordered = ranked.slice(offset, offset + limit);
  const truncated = ranked.length > offset + limit;
  const hits: SearchHit[] = ordered.map(([callId, score], i) => {
    const mt = meta.get(callId) ?? { title: null, meeting_date: null, summarized_at: null };
    const specs = [
      ...pickPassageCenters(idxByCall.get(callId) ?? [], ctx, K).map((c) => ({ center: c })),
      ...(vecChunksByCall.get(callId) ?? []).map((h) => ({ idxFrom: h.idx_from, idxTo: h.idx_to })),
    ];
    const passages = buildPassagesForCall(db, callId, specs, ctx, K);
    const sum = summaryByCall.get(callId);
    if (sum) passages.push({ source: "summary", start_time: null, end_time: null, idx_from: -1, idx_to: -1, speakers: [], text: sum });
    return {
      call_id: callId, title: mt.title, meeting_date: mt.meeting_date, has_summary: mt.summarized_at != null,
      // Only a hit the semantic lists kept has a semantic score: a lexical-only hit has none, even when its call has
      // vectors (below the floor), as the MCP instructions say.
      score, rank: i + 1, semantic_score: matchedKind.get(callId)?.has("semantic") ? semanticScore.get(callId) ?? null : null,
      matched: [...(matchedKind.get(callId) ?? [])], passages,
    };
  });
  return { hits, degraded, note, truncated };
}

export interface ListOpts {
  since?: string;
  until?: string;
  speaker?: string;
  participant?: string;
  title?: string;
  topic?: string;
  limit?: number;
  offset?: number;
  /** `list --all`: hidden calls too. */
  includeHidden?: boolean;
}

export function listCalls(db: Database, opts: ListOpts = {}): CallRow[] {
  if (isPlaceholderSpeaker(opts.speaker)) return []; // names nobody across calls (see searchCalls)
  return db
    .query(
      `SELECT DISTINCT c.* FROM calls c
       LEFT JOIN sentences s ON s.call_id = c.id
       WHERE ($since IS NULL OR c.meeting_date >= $since)
         AND ($until IS NULL OR date(c.meeting_date) <= date($until))
         AND ($speaker IS NULL OR s.speaker_name = $speaker)
         AND ($participant IS NULL OR EXISTS (
           SELECT 1 FROM participants p WHERE p.call_id = c.id
             AND (lower(p.name) LIKE '%' || lower($participant) || '%'
               OR lower(p.email) LIKE '%' || lower($participant) || '%')
         ))
         AND ($title IS NULL OR lower(c.title) LIKE '%' || lower($title) || '%')
         AND ($topic IS NULL OR (c.summary_json IS NOT NULL AND EXISTS (
           SELECT 1 FROM json_each(c.summary_json, '$.keywords') je
           WHERE lower(je.value) LIKE '%' || lower($topic) || '%')))
         ${visibleClause(opts.includeHidden)}
       ORDER BY c.meeting_date DESC
       LIMIT $limit OFFSET $offset`
    )
    .all({
      $since: opts.since ?? null,
      $until: opts.until ?? null,
      $speaker: opts.speaker ?? null,
      $participant: opts.participant ?? null,
      $title: opts.title ?? null,
      $topic: opts.topic ?? null,
      $limit: opts.limit ?? 50,
      $offset: opts.offset ?? 0,
    }) as CallRow[];
}

export function getCall(db: Database, callId: string): CallRow | null {
  return (db.query("SELECT * FROM calls WHERE id = ?").get(callId) as CallRow) ?? null;
}

export interface CallSummary {
  id: string;
  title: string | null;
  meeting_date: string | null;
  has_summary: boolean;
  has_transcript: boolean;
  sentence_count: number;
  /** Present only when hidden calls were asked for (`list --all`). */
  hidden?: boolean;
}

export function getSentenceCount(db: Database, callId: string): number {
  return (db.query("SELECT count(*) n FROM sentences WHERE call_id = ?").get(callId) as { n: number }).n;
}

/** Slim per-call rows for list_calls, including transcript presence. Honors the
 *  same filters as listCalls. */
export function listCallSummaries(db: Database, opts: ListOpts = {}): CallSummary[] {
  if (isPlaceholderSpeaker(opts.speaker)) return []; // names nobody across calls (see searchCalls)
  const rows = db
    .query(
      `SELECT c.id AS id, c.title AS title, c.meeting_date AS meeting_date, c.summarized_at AS summarized_at,
              coalesce(c.hidden, 0) AS hidden,
              (SELECT count(*) FROM sentences s WHERE s.call_id = c.id) AS sentence_count
       FROM calls c
       WHERE ($since IS NULL OR c.meeting_date >= $since)
         AND ($until IS NULL OR date(c.meeting_date) <= date($until))
         AND ($speaker IS NULL OR EXISTS (SELECT 1 FROM sentences s WHERE s.call_id = c.id AND s.speaker_name = $speaker))
         AND ($participant IS NULL OR EXISTS (
           SELECT 1 FROM participants p WHERE p.call_id = c.id
             AND (lower(p.name) LIKE '%' || lower($participant) || '%' OR lower(p.email) LIKE '%' || lower($participant) || '%')
         ))
         AND ($title IS NULL OR lower(c.title) LIKE '%' || lower($title) || '%')
         AND ($topic IS NULL OR (c.summary_json IS NOT NULL AND EXISTS (
           SELECT 1 FROM json_each(c.summary_json, '$.keywords') je
           WHERE lower(je.value) LIKE '%' || lower($topic) || '%')))
         ${visibleClause(opts.includeHidden)}
       ORDER BY c.meeting_date DESC
       LIMIT $limit OFFSET $offset`
    )
    .all({
      $since: opts.since ?? null, $until: opts.until ?? null, $speaker: opts.speaker ?? null,
      $participant: opts.participant ?? null, $title: opts.title ?? null, $topic: opts.topic ?? null, $limit: opts.limit ?? 50,
      $offset: opts.offset ?? 0,
    }) as { id: string; title: string | null; meeting_date: string | null; summarized_at: string | null; hidden: number; sentence_count: number }[];
  return rows.map((r) => ({
    id: r.id, title: r.title, meeting_date: r.meeting_date,
    has_summary: r.summarized_at != null, has_transcript: r.sentence_count > 0, sentence_count: r.sentence_count,
    ...(opts.includeHidden ? { hidden: r.hidden !== 0 } : {}),
  }));
}

export interface TopicCount { topic: string; call_count: number; }

/** Aggregates summary keywords across summarized calls: how many calls mention
 *  each topic, most frequent first (then alphabetical), optional date range. */
export function listTopics(db: Database, opts: { since?: string; until?: string; limit?: number } = {}): TopicCount[] {
  const rows = db
    .query(
      `SELECT summary_json FROM calls c
       WHERE summarized_at IS NOT NULL AND summary_json IS NOT NULL
         AND ($since IS NULL OR date(meeting_date) >= date($since))
         AND ($until IS NULL OR date(meeting_date) <= date($until))
         ${visibleClause()}`
    )
    .all({ $since: opts.since ?? null, $until: opts.until ?? null }) as { summary_json: string }[];
  const counts = new Map<string, number>();
  for (const r of rows) {
    let kws: unknown;
    try { kws = JSON.parse(r.summary_json).keywords; } catch { continue; }
    if (!Array.isArray(kws)) continue;
    // Dedupe per call: count distinct calls mentioning a topic, not keyword
    // occurrences (LLM keyword arrays can repeat the same string).
    for (const k of new Set(kws)) if (typeof k === "string" && k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const out = [...counts].map(([topic, call_count]) => ({ topic, call_count }));
  out.sort((a, b) => b.call_count - a.call_count || a.topic.localeCompare(b.topic));
  return opts.limit ? out.slice(0, opts.limit) : out;
}

/** A call's summary, as get_call, `show` and the meetings page's notesState see it. */
export type SummaryState = "ready" | "pending" | "updating" | "failed" | "no_transcript" | "off";

/** Whether AI notes are written at all: `notesOff` when no provider is configured (llm_provider none). */
export interface NotesMode {
  notesOff?: boolean;
}

/** Per-call failures before a call counts as failed (`summarize <id>` resets it). */
export const MAX_SUMMARY_ATTEMPTS = 3;
/** Wait after the 1st, 2nd and 3rd per-call failure (after the 3rd the call is failed; the time is informational). */
export const SUMMARY_BACKOFF_MS = [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000] as const;

/**
 * ready: notes for the current transcript (or an archived summary, both hashes NULL); updating: the transcript changed
 * after the notes were written and new ones are due (the old ones stay visible); pending: never summarized yet;
 * failed: MAX_SUMMARY_ATTEMPTS per-call failures; no_transcript: nothing to summarize; off: AI notes are turned off
 * (`notesOff`), so none are coming (notes written earlier are still shown).
 */
export function summaryStateOf(
  row: Pick<CallRow, "summarized_at" | "transcript_hash" | "summary_hash" | "summary_attempts">,
  hasTranscript: boolean,
  mode: NotesMode = {},
): SummaryState {
  const current = row.transcript_hash === null || row.summary_hash === row.transcript_hash;
  if (row.summarized_at !== null && current) return "ready";
  if (!hasTranscript) return row.summarized_at !== null ? "ready" : "no_transcript";
  if (mode.notesOff === true) return "off";
  if ((row.summary_attempts ?? 0) >= MAX_SUMMARY_ATTEMPTS) return "failed";
  return row.summarized_at !== null ? "updating" : "pending";
}

/**
 * One call as get_call and `show --json` expose it: an explicit allowlist of fields. Internal columns (hashes, index
 * state, usage, sync bookkeeping) and the inert legacy ones (promises_*, fireflies_created_at) never leave the store.
 */
export interface CallDetail {
  id: string;
  title: string | null;
  meeting_date: string | null;
  /** Minutes. */
  duration: number | null;
  source: string | null;
  language: string | null;
  meeting_code: string | null;
  meeting_link: string | null;
  host_email: string | null;
  organizer_email: string | null;
  calendar_type: string | null;
  transcript_url: string | null;
  hidden: boolean;
  hidden_reason: string | null;
  duplicate_of: string | null;
  overview: string | null;
  short_summary: string | null;
  action_items: ActionItem[];
  decisions: string[];
  open_questions: string[];
  keywords: string[];
  summary_model: string | null;
  summarized_at: string | null;
  summary_state: SummaryState;
  /** The notes were written for an older transcript; new ones are due (they stay visible meanwhile). */
  summary_stale: boolean;
  summary_error: string | null;
  summary_error_kind: string | null;
  summary_attempts: number;
  summary_next_at: string | null;
  /** Stretches the recorder could not transcribe. */
  gaps: unknown[] | null;
  speaker_names: string[];
  participants: { name: string | null; email: string | null }[];
  sentence_count: number;
  has_transcript: boolean;
  speaker_stats: SpeakerStat[];
}

/** The fields of CallDetail, in order: the allowlist test pins it. */
export const CALL_DETAIL_FIELDS: readonly (keyof CallDetail)[] = [
  "id", "title", "meeting_date", "duration", "source", "language", "meeting_code", "meeting_link", "host_email",
  "organizer_email", "calendar_type", "transcript_url", "hidden", "hidden_reason", "duplicate_of", "overview",
  "short_summary", "action_items", "decisions", "open_questions", "keywords", "summary_model", "summarized_at",
  "summary_state", "summary_stale", "summary_error", "summary_error_kind", "summary_attempts", "summary_next_at", "gaps",
  "speaker_names", "participants", "sentence_count", "has_transcript", "speaker_stats",
];

function parseJson(text: string | null | undefined): any {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** Projects a CallRow for display/transport through the CallDetail allowlist, parsing the structured summary fields
 *  (action_items, decisions, open_questions, keywords) out of summary_json. Speakers, participants and speaker stats
 *  are filled in by getCallDetail. */
export function toCallDetail(row: CallRow, sentenceCount = 0, mode: NotesMode = {}): CallDetail {
  const parsed = parseJson(row.summary_json) ?? {};
  const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const gaps = parseJson(row.gaps);
  const stale = row.summarized_at !== null && row.transcript_hash != null && row.summary_hash !== row.transcript_hash;
  return {
    id: row.id,
    title: row.title,
    meeting_date: row.meeting_date,
    duration: row.duration,
    source: row.source ?? null,
    language: row.language ?? null,
    meeting_code: row.meeting_code ?? null,
    meeting_link: row.meeting_link,
    host_email: row.host_email,
    organizer_email: row.organizer_email,
    calendar_type: row.calendar_type,
    transcript_url: row.transcript_url,
    hidden: (row.hidden ?? 0) !== 0,
    hidden_reason: row.hidden_reason ?? null,
    duplicate_of: row.duplicate_of ?? null,
    overview: row.overview,
    short_summary: row.short_summary,
    // A placeholder owner reads as unassigned here too, so get_call agrees with get_action_items on the same call.
    action_items: arr(parsed.action_items).map((it) => (isPlaceholderOwner(it?.owner) ? { ...it, owner: UNASSIGNED_OWNER } : it)),
    decisions: arr(parsed.decisions),
    open_questions: arr(parsed.open_questions),
    keywords: arr(parsed.keywords),
    summary_model: row.summary_model,
    summarized_at: row.summarized_at,
    summary_state: summaryStateOf(row, sentenceCount > 0, mode),
    summary_stale: stale,
    summary_error: row.summary_error,
    summary_error_kind: row.summary_error_kind ?? null,
    summary_attempts: row.summary_attempts ?? 0,
    summary_next_at: row.summary_next_at ?? null,
    gaps: Array.isArray(gaps) ? gaps : null,
    speaker_names: [],
    participants: [],
    sentence_count: sentenceCount,
    has_transcript: sentenceCount > 0,
    speaker_stats: [],
  };
}

export function getParticipants(db: Database, callId: string): { name: string | null; email: string | null }[] {
  return db
    .query("SELECT name, email FROM participants WHERE call_id = ? ORDER BY name")
    .all(callId) as { name: string | null; email: string | null }[];
}

/** Full detail for one call (hidden or not): the projected row plus its speakers and participants. */
export function getCallDetail(db: Database, callId: string, mode: NotesMode = {}): CallDetail | null {
  const row = getCall(db, callId);
  if (!row) return null;
  const sentence_count = getSentenceCount(db, callId);
  return {
    ...toCallDetail(row, sentence_count, mode),
    speaker_names: getSpeakerNames(db, callId),
    participants: getParticipants(db, callId),
    speaker_stats: getSpeakerStats(db, callId),
  };
}

/**
 * Hides a call from every list, search and aggregate (reason `user` unless given), or shows it again (which also
 * forgets what it duplicated). False when there is no such call.
 */
export function setHidden(db: Database, callId: string, hidden: boolean, reason: string | null = null): boolean {
  const result = hidden
    ? db.prepare("UPDATE calls SET hidden = 1, hidden_reason = $r WHERE id = $id").run({ $r: reason ?? "user", $id: callId })
    : db.prepare("UPDATE calls SET hidden = 0, hidden_reason = NULL, duplicate_of = NULL WHERE id = $id").run({ $id: callId });
  return result.changes > 0;
}

/** The copies hidden behind this call; deleting the meeting must not bring a copy back. */
export function duplicatesOf(db: Database, id: string): string[] {
  return (db.query("SELECT id FROM calls WHERE duplicate_of = ? ORDER BY id").all(id) as { id: string }[]).map((row) => row.id);
}

/** Deletes calls and their derived rows together; the sentence and call triggers also remove their lexical indexes. */
export function deleteCalls(db: Database, ids: string[]): string[] {
  return db.transaction(() => {
    const vectors = ["chunks", "summary_vectors", "summary_bullets", "headline_vectors"]
      .map((table) => db.prepare(`DELETE FROM ${table} WHERE call_id = ?`));
    const rows = ["sentences", "speakers", "participants"].map((table) => db.prepare(`DELETE FROM ${table} WHERE call_id = ?`));
    const call = db.prepare("DELETE FROM calls WHERE id = ?");
    const removed: string[] = [];
    let changed = false;
    for (const id of ids) {
      for (const statement of vectors) if (statement.run(id).changes > 0) changed = true;
      for (const statement of rows) statement.run(id);
      if (call.run(id).changes > 0) removed.push(id);
    }
    // A never-indexed database has no metadata: an upsert would create an incomplete index identity.
    if (changed) db.run("UPDATE embed_meta SET vec_version = vec_version + 1 WHERE id = 1");
    return removed;
  }).immediate();
}

export interface TranscriptOpts {
  fromTime?: number;
  toTime?: number;
}

export function getTranscript(db: Database, callId: string, opts: TranscriptOpts = {}): SentenceRow[] {
  return db
    .query(
      `SELECT idx, speaker_id, speaker_name, text, start_time, end_time, sentiment, kind
       FROM sentences
       WHERE call_id = $id
         AND ($from IS NULL OR start_time >= $from)
         AND ($to IS NULL OR start_time <= $to)
       ORDER BY idx`
    )
    .all({ $id: callId, $from: opts.fromTime ?? null, $to: opts.toTime ?? null }) as SentenceRow[];
}

export interface Turn {
  speaker_id: number | null;
  speaker_name: string | null;
  text: string;
  start_time: number | null;
  end_time: number | null;
  /** NULL for speech; "chat" / "chat_private" for a message typed into the call's chat. */
  kind: ChatKind | null;
}

export function groupIntoTurns(sentences: SentenceRow[]): Turn[] {
  const turns: Turn[] = [];
  for (const s of sentences) {
    const kind = s.kind ?? null;
    const last = turns[turns.length - 1];
    if (last && kind === null && last.kind === null && last.speaker_id === s.speaker_id) {
      last.text += " " + s.text;
      last.end_time = s.end_time;
    } else {
      turns.push({
        speaker_id: s.speaker_id,
        speaker_name: s.speaker_name,
        text: s.text,
        start_time: s.start_time,
        end_time: s.end_time,
        kind,
      });
    }
  }
  return turns;
}

export interface Stats {
  /** Visible calls (hidden ones are counted apart). */
  calls: number;
  sentences: number;
  summarized: number;
  /**
   * Calls that need notes (never written, or written for an older transcript), failed ones excluded; 0 while AI notes
   * are off (`notes: "off"`), since none are coming.
   */
  pending: number;
  /** Whether AI notes are written at all (off: no provider configured). */
  notes: "on" | "off";
  /** Calls whose notes failed MAX_SUMMARY_ATTEMPTS times. */
  failed: number;
  hidden: number;
  earliest: string | null;
  latest: string | null;
}

/**
 * A call has something to summarize, and no notes or notes for an older transcript (archived rows with both hashes
 * NULL are summarized, not pending). An SQL condition over `calls c` (the alias must be `c`), without the visibility
 * and attempt conditions: `status` counts waiting (`... AND coalesce(c.summary_attempts, 0) < MAX_SUMMARY_ATTEMPTS`)
 * and failed (`>=`) notes with it, exactly as the AI worker and get_stats see them.
 */
export const NEEDS_SUMMARY = `EXISTS (SELECT 1 FROM sentences s WHERE s.call_id = c.id)
  AND (c.summarized_at IS NULL OR (c.transcript_hash IS NOT NULL AND c.summary_hash IS NOT c.transcript_hash))`;

export function getStats(db: Database, mode: NotesMode = {}): Stats {
  const cov = db.query(
    `SELECT
       count(*) AS calls,
       SUM(CASE WHEN c.summarized_at IS NOT NULL THEN 1 ELSE 0 END) AS summarized,
       SUM(CASE WHEN ${NEEDS_SUMMARY} AND coalesce(c.summary_attempts, 0) < ${MAX_SUMMARY_ATTEMPTS} THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN ${NEEDS_SUMMARY} AND coalesce(c.summary_attempts, 0) >= ${MAX_SUMMARY_ATTEMPTS} THEN 1 ELSE 0 END) AS failed,
       min(c.meeting_date) AS lo, max(c.meeting_date) AS hi
     FROM calls c WHERE coalesce(c.hidden, 0) = 0`
  ).get() as { calls: number; summarized: number | null; pending: number | null; failed: number | null; lo: string | null; hi: string | null };
  const sentences = (db.query("SELECT count(*) n FROM sentences s JOIN calls c ON c.id = s.call_id WHERE coalesce(c.hidden, 0) = 0").get() as { n: number }).n;
  const hidden = (db.query("SELECT count(*) n FROM calls WHERE coalesce(hidden, 0) != 0").get() as { n: number }).n;
  return {
    calls: cov.calls,
    sentences,
    summarized: cov.summarized ?? 0,
    pending: mode.notesOff === true ? 0 : cov.pending ?? 0,
    notes: mode.notesOff === true ? "off" : "on",
    failed: cov.failed ?? 0,
    hidden,
    earliest: cov.lo ?? null,
    latest: cov.hi ?? null,
  };
}

export interface PendingOpts {
  callId?: string;
  /** Every visible call with a transcript, summarized or not (`summarize --force`). */
  force?: boolean;
  limit?: number;
  /** The clock for the per-call backoff (summary_next_at); the current time by default. */
  now?: Date;
  /** Only calls from this ISO time on: the AI worker's window. Older ones wait for `summarize --backlog`. */
  since?: string | null;
}

/**
 * Calls needing a summary, newest first: visible, with sentences, never summarized or summarized from an older
 * transcript, not failed, and past their backoff. A specific callId is returned as-is (if it exists), hidden or not.
 */
export function getPendingCalls(db: Database, opts: PendingOpts = {}): string[] {
  if (opts.callId) {
    const row = db.query("SELECT id FROM calls WHERE id = ?").get(opts.callId);
    return row ? [opts.callId] : [];
  }
  const condition = opts.force
    ? "EXISTS (SELECT 1 FROM sentences s WHERE s.call_id = c.id)"
    : `${NEEDS_SUMMARY}
       AND coalesce(c.summary_attempts, 0) < ${MAX_SUMMARY_ATTEMPTS}
       AND (c.summary_next_at IS NULL OR c.summary_next_at <= $now)`;
  const rows = db
    .query(
      `SELECT c.id AS id FROM calls c
       WHERE ${condition}
         AND coalesce(c.hidden, 0) = 0
         AND ($since IS NULL OR coalesce(c.meeting_date, c.synced_at) >= $since)
       ORDER BY coalesce(c.meeting_date, c.synced_at) DESC
       LIMIT $limit`
    )
    .all({ $limit: opts.limit ?? 1000, $now: (opts.now ?? new Date()).toISOString(), $since: opts.since ?? null }) as { id: string }[];
  return rows.map((r) => r.id);
}

/** How many pending calls from before `before` (ISO) wait for `summarize --backlog`. */
export function countBacklog(db: Database, before: string, now: Date = new Date()): number {
  return (db.query(
    `SELECT count(*) n FROM calls c
     WHERE ${NEEDS_SUMMARY}
       AND coalesce(c.summary_attempts, 0) < ${MAX_SUMMARY_ATTEMPTS}
       AND (c.summary_next_at IS NULL OR c.summary_next_at <= $now)
       AND coalesce(c.hidden, 0) = 0
       AND coalesce(c.meeting_date, c.synced_at) < $before`
  ).get({ $before: before, $now: now.toISOString() }) as { n: number }).n;
}

/** Renders structured action items into the markdown stored in the action_items
 *  column (for human display / back-compat): grouped by owner, one bullet per task. */
export function renderActionItems(items: ActionItem[]): string {
  const byOwner = new Map<string, ActionItem[]>();
  for (const it of items) {
    const owner = it.owner || UNASSIGNED_OWNER;
    const list = byOwner.get(owner) ?? [];
    list.push(it);
    byOwner.set(owner, list);
  }
  const blocks: string[] = [];
  for (const [owner, list] of byOwner) {
    const lines = list.map((it) => `- ${it.task}${it.due ? ` (${it.due})` : ""}`);
    blocks.push(`**${owner}**\n${lines.join("\n")}`);
  }
  return blocks.join("\n\n");
}

export interface SaveSummaryOpts {
  /**
   * The transcript_hash the summary was made from. When given, the save happens only if the call still has that
   * transcript (a re-finished call's new transcript must not be marked summarized with the old one's notes); the
   * result is then false and the call stays pending.
   */
  transcriptHash?: string | null;
  usage?: SummaryUsage | null;
  /**
   * Save only if the call is still visible: a call hidden while its notes were being written (a duplicate tab
   * ingested meanwhile) is left without them. Set when the call was not asked for by id.
   */
  visibleOnly?: boolean;
}

/**
 * Writes a summary and clears the failure bookkeeping. False when the conditional save found a newer transcript, or
 * (visibleOnly) a hidden call.
 */
export function saveSummary(
  db: Database,
  callId: string,
  s: SummaryFields,
  model: string | null,
  nowIso: string,
  opts?: SaveSummaryOpts,
): boolean {
  const conditional = opts !== undefined && "transcriptHash" in opts;
  const result = db.prepare(
    `UPDATE calls SET overview=$o, short_summary=$s, action_items=$a, summary_json=$j,
       summary_model=$m, summarized_at=$t, summary_error=NULL, summary_error_kind=NULL, summary_attempts=0,
       summary_next_at=NULL, summary_usage=$u, summary_hash=${conditional ? "$h" : "transcript_hash"}
     WHERE id=$id ${conditional ? "AND transcript_hash IS $h" : ""} ${opts?.visibleOnly === true ? "AND coalesce(hidden, 0) = 0" : ""}`
  ).run({
    $o: s.overview, $s: s.short_summary, $a: renderActionItems(s.action_items),
    $j: JSON.stringify(s), $m: model, $t: nowIso, $id: callId,
    $u: opts?.usage ? JSON.stringify(opts.usage) : null,
    ...(conditional ? { $h: opts!.transcriptHash ?? null } : {}),
  });
  return result.changes > 0;
}

export interface SummaryFailureRecord {
  kind: SummaryFailureKind;
  message: string;
  now: Date;
  /** A per-call failure: count an attempt and back off 1 h / 6 h / 24 h (failed after MAX_SUMMARY_ATTEMPTS). */
  charge: boolean;
  /** Without a charge: do not retry this call before now + deferMs (a call-level failure nobody could blame yet). */
  deferMs?: number;
  /**
   * The transcript_hash the failed run was made from. When given, a call whose transcript changed since (the outbox
   * re-ingested it while the model was running, which reset its attempts) is left as it is: the failure was about
   * the old transcript, and the new one stays pending.
   */
  transcriptHash?: string | null;
}

/**
 * Records why a call's summary failed. A provider-level failure only leaves the message (the provider is paused, not
 * the call); a per-call one counts an attempt and sets the backoff. summarized_at is never touched: old notes stay.
 * `recorded` is false when nothing was written (no such call, or a changed transcript).
 */
export function recordSummaryFailure(
  db: Database, callId: string, f: SummaryFailureRecord,
): { attempts: number; nextAt: string | null; recorded: boolean } {
  const guarded = "transcriptHash" in f;
  const same = guarded ? "AND transcript_hash IS $h" : "";
  const params = { $id: callId, ...(guarded ? { $h: f.transcriptHash ?? null } : {}) };
  // IMMEDIATE: the read and the write are one step (a writer in between would fail a deferred upgrade).
  return db.transaction(() => {
    const row = db.query(`SELECT summary_attempts, summary_next_at FROM calls WHERE id = $id ${same}`).get(params) as
      { summary_attempts: number | null; summary_next_at: string | null } | null;
    if (!row) return { attempts: 0, nextAt: null, recorded: false };
    let attempts = row.summary_attempts ?? 0;
    let nextAt = row.summary_next_at;
    if (f.charge) {
      attempts += 1;
      nextAt = new Date(f.now.getTime() + SUMMARY_BACKOFF_MS[Math.min(attempts, SUMMARY_BACKOFF_MS.length) - 1]!).toISOString();
    } else if (f.deferMs !== undefined) {
      nextAt = new Date(f.now.getTime() + f.deferMs).toISOString();
    }
    db.prepare(`UPDATE calls SET summary_error=$e, summary_error_kind=$k, summary_attempts=$a, summary_next_at=$n WHERE id=$id ${same}`)
      .run({ ...params, $e: f.message.slice(0, 1000), $k: f.kind, $a: attempts, $n: nextAt });
    return { attempts, nextAt, recorded: true };
  }).immediate();
}

/** `summarize <id>` (and a Retry from the meetings page): the call gets its attempts back and is due now. */
export function resetSummaryAttempts(db: Database, callId: string): boolean {
  return db.prepare("UPDATE calls SET summary_attempts=0, summary_next_at=NULL, summary_error_kind=NULL, summary_error=NULL WHERE id=?")
    .run(callId).changes > 0;
}

export interface SpeakerCount { name: string; call_count: number; }

/** Distinct speakers (from transcripts) with the number of calls they spoke in,
 *  most-active first, optionally within a date range. Placeholders ("Speaker 1") are
 *  left out: each names a different unnamed voice in every call. So is the presentation
 *  (the audio the user shared): no person. */
export function listSpeakers(db: Database, opts: { since?: string; until?: string } = {}): SpeakerCount[] {
  return db
    .query(
      `SELECT s.speaker_name AS name, COUNT(DISTINCT s.call_id) AS call_count
       FROM sentences s JOIN calls c ON c.id = s.call_id
       WHERE s.speaker_name IS NOT NULL AND NOT ${placeholderSql("s.speaker_name")} AND s.speaker_name <> $presentation
         AND ($since IS NULL OR c.meeting_date >= $since)
         AND ($until IS NULL OR date(c.meeting_date) <= date($until))
         ${visibleClause()}
       GROUP BY s.speaker_name
       ORDER BY call_count DESC, name`
    )
    .all({ $since: opts.since ?? null, $until: opts.until ?? null, $presentation: PRESENTATION_SPEAKER }) as SpeakerCount[];
}

export interface OwnerCount { owner: string; task_count: number; call_count: number; }
/** Distinct action-item owners across summarized calls with how many tasks and how
 *  many calls each owns, most tasks first — so an agent can discover the canonical
 *  owner name to pass to get_action_items(owner=...). Optional date range. A placeholder
 *  owner ("Speaker 1", in notes made before validation mapped it) counts as unassigned. */
export function listOwners(db: Database, opts: { since?: string; until?: string } = {}): OwnerCount[] {
  const rows = db.query(
    `SELECT id, summary_json FROM calls c WHERE summarized_at IS NOT NULL AND summary_json IS NOT NULL
       AND ($since IS NULL OR date(meeting_date) >= date($since))
       AND ($until IS NULL OR date(meeting_date) <= date($until))
       ${visibleClause()}`
  ).all({ $since: opts.since ?? null, $until: opts.until ?? null }) as { id: string; summary_json: string }[];
  const tasks = new Map<string, number>(); const calls = new Map<string, Set<string>>();
  for (const r of rows) {
    let items: unknown; try { items = JSON.parse(r.summary_json).action_items; } catch { continue; }
    if (!Array.isArray(items)) continue;
    for (const it of items) {
      if (!it || typeof it.task !== "string") continue;
      const owner = taskOwner(it.owner);
      tasks.set(owner, (tasks.get(owner) ?? 0) + 1);
      (calls.get(owner) ?? calls.set(owner, new Set()).get(owner)!).add(r.id);
    }
  }
  return [...tasks].map(([owner, task_count]) => ({ owner, task_count, call_count: calls.get(owner)!.size }))
    .sort((a, b) => b.task_count - a.task_count || a.owner.localeCompare(b.owner));
}

/** Distinct canonical speaker names for a call, as used in the transcript. */
export function getSpeakerNames(db: Database, callId: string): string[] {
  const rows = db
    .query("SELECT DISTINCT speaker_name FROM sentences WHERE call_id = ? AND speaker_name IS NOT NULL ORDER BY speaker_name")
    .all(callId) as { speaker_name: string }[];
  return rows.map((r) => r.speaker_name);
}

export interface SpeakerStat {
  name: string;
  talk_seconds: number;
  sentence_count: number;
}

/** Per-speaker talk time (sum of end_time-start_time) and sentence count for a
 *  call, most-talkative first. */
export function getSpeakerStats(db: Database, callId: string): SpeakerStat[] {
  return db
    .query(
      `SELECT speaker_name AS name,
              COALESCE(SUM(end_time - start_time), 0) AS talk_seconds,
              COUNT(*) AS sentence_count
       FROM sentences
       WHERE call_id = ? AND speaker_name IS NOT NULL
       GROUP BY speaker_name
       ORDER BY talk_seconds DESC, name`
    )
    .all(callId) as SpeakerStat[];
}

export interface ActionItemRow {
  call_id: string;
  title: string | null;
  meeting_date: string | null;
  owner: string;
  task: string;
  due: string | null;
}

export interface ActionItemsOpts {
  owner?: string;
  query?: string;
  since?: string;
  until?: string;
  due_before?: string;
  limit?: number;
  offset?: number;
}

/** Flattens action items from every summarized call (newest first) into rows,
 *  optionally filtered by owner (case-insensitive substring) and date range. A
 *  placeholder owner ("Speaker 1") reads as unassigned, as in listOwners. */
export function getActionItems(db: Database, opts: ActionItemsOpts = {}): ActionItemRow[] {
  const rows = db
    .query(
      `SELECT id, title, meeting_date, summary_json FROM calls c
       WHERE summarized_at IS NOT NULL
         AND ($since IS NULL OR date(meeting_date) >= date($since))
         AND ($until IS NULL OR date(meeting_date) <= date($until))
         ${visibleClause()}
       ORDER BY meeting_date DESC`
    )
    .all({ $since: opts.since ?? null, $until: opts.until ?? null }) as
    { id: string; title: string | null; meeting_date: string | null; summary_json: string | null }[];

  const ownerNeedle = opts.owner?.toLowerCase();
  const taskNeedle = opts.query?.toLowerCase();
  const out: ActionItemRow[] = [];
  for (const r of rows) {
    if (!r.summary_json) continue;
    let items: ActionItem[] = [];
    try {
      const parsed = JSON.parse(r.summary_json);
      if (Array.isArray(parsed.action_items)) items = parsed.action_items;
    } catch { /* skip malformed */ }
    for (const it of items) {
      if (!it || typeof it.task !== "string") continue;
      const owner = taskOwner(it.owner);
      if (ownerNeedle && !owner.toLowerCase().includes(ownerNeedle)) continue;
      if (opts.due_before && !(it.due && it.due <= opts.due_before)) continue;
      if (taskNeedle && !it.task.toLowerCase().includes(taskNeedle)) continue;
      out.push({ call_id: r.id, title: r.title, meeting_date: r.meeting_date, owner, task: it.task, due: it.due ?? null });
    }
  }
  const offset = opts.offset ?? 0;
  return out.slice(offset, opts.limit ? offset + opts.limit : undefined);
}

export interface SummaryItemRow { call_id: string; title: string | null; meeting_date: string | null; text: string; }
/** Flattens a string-array summary field (decisions | open_questions) across
 *  summarized calls, newest first, with date range + pagination. */
export function listSummaryItems(db: Database, kind: "decisions" | "open_questions", opts: { query?: string; since?: string; until?: string; limit?: number; offset?: number } = {}): SummaryItemRow[] {
  const rows = db.query(
    `SELECT id, title, meeting_date, summary_json FROM calls c
     WHERE summarized_at IS NOT NULL AND summary_json IS NOT NULL
       AND ($since IS NULL OR date(meeting_date) >= date($since))
       AND ($until IS NULL OR date(meeting_date) <= date($until))
       ${visibleClause()}
     ORDER BY meeting_date DESC`
  ).all({ $since: opts.since ?? null, $until: opts.until ?? null }) as { id: string; title: string | null; meeting_date: string | null; summary_json: string }[];
  const needle = opts.query?.toLowerCase();
  const out: SummaryItemRow[] = [];
  for (const r of rows) {
    let arr: unknown; try { arr = JSON.parse(r.summary_json)[kind]; } catch { continue; }
    if (Array.isArray(arr)) for (const t of arr) {
      if (typeof t !== "string" || !t) continue;
      if (needle && !t.toLowerCase().includes(needle)) continue;
      out.push({ call_id: r.id, title: r.title, meeting_date: r.meeting_date, text: t });
    }
  }
  const offset = opts.offset ?? 0;
  return out.slice(offset, opts.limit ? offset + opts.limit : undefined);
}

export interface RelatedCall { call_id: string; title: string | null; meeting_date: string | null; similarity: number; }
/** Calls whose summary vector is most cosine-similar to the given call's, excluding
 *  itself. Requires the call to have a summary vector (indexed + summarized).
 *  Gates on embed_meta matching the configured embedder (model + dim) — exactly like
 *  search_calls/search_within_call — so a config-vs-index mismatch (e.g. EMBED_DIM
 *  changed without reindex) degrades gracefully to [] instead of decoding truncated
 *  vectors (wrong neighbors) or throwing RangeError from fromBlob.
 *  minScore defaults to -Infinity (no threshold): the top `limit` neighbours are
 *  returned regardless of cosine sign. Summary vectors are L2-normalized so dot() is
 *  true cosine in [-1,1] and negatives are reachable; pass minScore=0 explicitly to
 *  opt into dropping anti-correlated neighbours. */
export function relatedCalls(db: Database, callId: string, embedder: Embedder | null, limit = 5, minScore = -Infinity): RelatedCall[] {
  const m = readEmbedMeta(db);
  if (!embedder || !metaMatchesEmbedder(m, embedder)) return [];
  const dim = embedder.dim;
  const self = db.query("SELECT embedding FROM summary_vectors WHERE call_id=?").get(callId) as { embedding: Uint8Array } | null;
  if (!self) return [];
  const q = fromBlob(self.embedding, dim);
  const rows = db.query(
    `SELECT sv.call_id, sv.embedding, c.title, c.meeting_date
     FROM summary_vectors sv JOIN calls c ON c.id = sv.call_id WHERE sv.call_id != $id ${visibleClause()}`
  ).all({ $id: callId }) as { call_id: string; embedding: Uint8Array; title: string | null; meeting_date: string | null }[];
  return rows
    .map((r) => ({ call_id: r.call_id, title: r.title, meeting_date: r.meeting_date, similarity: dot(q, fromBlob(r.embedding, dim)) }))
    .filter((r) => r.similarity >= minScore)
    .sort((a, b) => b.similarity - a.similarity).slice(0, limit);
}

export interface WithinCallResult {
  passages: Passage[];
  degraded: boolean;
  note?: string;
  /** Set when the call is hidden: it is still searchable by id, and says so. */
  hidden?: true;
  hidden_reason?: string | null;
  duplicate_of?: string | null;
}
/** Search WITHIN one call: ranks passages by lexical (scoped sentence FTS) and/or
 *  semantic (scoped chunk cosine) signal, then materializes them with
 *  buildPassagesForCall. mode=auto runs both; lexical/semantic force one. Degrades
 *  to lexical-only (degraded:true) when the semantic index is unavailable. */
export async function searchWithinCall(db: Database, callId: string, query: string, deps: { embedder?: Embedder | null; semanticOff?: boolean; mode?: "auto" | "lexical" | "semantic"; limit?: number; context?: number } = {}): Promise<WithinCallResult> {
  const mode = deps.mode ?? "auto"; const limit = deps.limit ?? 5; const ctx = deps.context ?? 2;
  const call = getCall(db, callId);
  if (!call) return { passages: [], degraded: false, note: "call not found" };
  const hiddenInfo = (call.hidden ?? 0) !== 0 ? { hidden: true as const, hidden_reason: call.hidden_reason ?? null, duplicate_of: call.duplicate_of ?? null } : {};
  // Semantic search turned off on purpose (embed_provider none): lexical is the whole answer, in every mode.
  const semanticOff = deps.semanticOff === true && !deps.embedder;
  const centers: number[] = []; // lexical: matching sentence idxs within the call
  if (mode !== "semantic" || semanticOff) {
    const m = toFtsQuery(query);
    if (m) for (const r of db.query(`SELECT s.idx FROM sentences_fts JOIN sentences s ON s.id=sentences_fts.rowid WHERE sentences_fts MATCH $q AND s.call_id=$id ORDER BY bm25(sentences_fts)`).all({ $q: m, $id: callId }) as { idx: number }[]) centers.push(r.idx);
  }
  const ranges: { idxFrom: number; idxTo: number }[] = []; let degraded = false; let note: string | undefined;
  if (mode !== "lexical" && semanticOff) note = SEMANTIC_OFF_NOTE;
  else if (mode !== "lexical") {
    const m = readEmbedMeta(db); const ready = deps.embedder && metaMatchesEmbedder(m, deps.embedder);
    const usable = toFtsQuery(query) || toTrigramQuery(query); // any real tokens? (skip embedding empty/punctuation-only)
    if (!ready) { degraded = true; note = "semantic unavailable; lexical only"; }
    else if (usable.trim()) { try {
      const q = await getQueryEmbedding(db, deps.embedder!, query, { attempts: 1, timeoutMs: QUERY_EMBED_TIMEOUT_MS });
      const chunks = db.query("SELECT idx_from, idx_to, embedding FROM chunks WHERE call_id=?").all(callId) as { idx_from: number; idx_to: number; embedding: Uint8Array }[];
      chunks.map((c) => ({ c, score: dot(q, fromBlob(c.embedding, deps.embedder!.dim)) })).sort((a, b) => b.score - a.score)
        .slice(0, limit).forEach((x) => ranges.push({ idxFrom: x.c.idx_from, idxTo: x.c.idx_to }));
    } catch { degraded = true; note = "semantic failed; lexical only"; } }
  }
  // Interleave lexical centers and semantic ranges so neither signal saturates the
  // limit cap in buildPassagesForCall — otherwise enough lexical centers in auto mode
  // would discard every semantic range, throwing away the embed work and hiding
  // semantic-only relevant passages.
  const centerSpecs = centers.map((c) => ({ center: c }) as { center: number } | { idxFrom: number; idxTo: number });
  const rangeSpecs = ranges as ({ center: number } | { idxFrom: number; idxTo: number })[];
  const specs: ({ center: number } | { idxFrom: number; idxTo: number })[] = [];
  for (let i = 0; i < Math.max(centerSpecs.length, rangeSpecs.length); i++) {
    if (i < centerSpecs.length) specs.push(centerSpecs[i]);
    if (i < rangeSpecs.length) specs.push(rangeSpecs[i]);
  }
  return { passages: buildPassagesForCall(db, callId, specs, ctx, limit), degraded, ...(note === undefined ? {} : { note }), ...hiddenInfo };
}
