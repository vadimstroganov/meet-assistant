import type { Database } from "bun:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { searchCalls, listCallSummaries, getCallDetail, getCall, getSentenceCount, getTranscript, getStats, groupIntoTurns, getActionItems, listSpeakers, listOwners, listTopics, relatedCalls, searchWithinCall, listSummaryItems } from "../core/queries";
import { isPlaceholderSpeaker, PLACEHOLDER_FILTER_NOTE, PLACEHOLDER_OWNER_NOTE } from "../core/speakers";
import { LATE_GAP } from "../core/transcript";
import { turnLine } from "../core/chat";
import type { Embedder } from "../embed";
import { VERSION } from "../version";

type ToolResult = { content: Array<{ type: "text"; text: string }> };
const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });

/** Strip absolute paths and collapse to a short, leak-free message. */
const sanitizeError = (s: string | null): string | null =>
  s == null ? null : s.replace(/(?:\/[\w.@-]+){2,}/g, "<path>").slice(0, 200);

export const SERVER_INSTRUCTIONS = [
  // Claude Code keeps only the first 2048 characters of these instructions: the placeholder rule must be in them.
  "Local store of the user's meeting transcripts and AI-generated summaries, with canonical speaker names (a \"Speaker N\" label is an unidentified voice numbered per call, never a person's name; \"Presentation\" is audio the user shared, a video or recording, never a person).",
  // Decision guide — pick a tool by intent:
  "Pick a tool by intent: find calls about a TOPIC/phrase → search_calls (relevance-ranked, hybrid); browse or filter calls by date / recurring-series title / participant / speaker → list_calls; what topics exist across calls → list_topics; who spoke and how often → list_speakers; one call's summary (overview, decisions, action_items, open_questions, participants) → get_call; the verbatim words of a call → get_transcript; tasks across calls or overdue tasks → get_action_items; decisions or open questions across calls → list_decisions; discover task owners → list_owners; meetings similar to a given one → find_related_calls; WHERE INSIDE one call a topic was discussed → search_within_call; corpus counts/date range → get_stats.",
  // Locate-then-act: the call_id prerequisite chain.
  "LOCATE THEN ACT: get_call, get_transcript, search_within_call and find_related_calls all require a call_id. If you only have a description, participants, a series name, or 'this/the call', first resolve the call_id with search_calls or list_calls, then call the id-based tool.",
  // search_calls behavior, mode guidance, and the who-said-it shortcut.
  "search_calls is hybrid by default (mode=auto): it blends keyword/substring (lexical) with meaning (semantic) so a query matches by what was meant, not only exact words. Force mode=lexical for exact strings, IDs, codes, quoted phrases, or rare proper nouns (semantic can dilute exact matches); force mode=semantic for purely conceptual queries. Each hit carries rank (1-based), semantic_score (cosine to the query, higher=better, null when the hit came only from lexical), and passages whose `speakers` field already names WHO said it (so search_calls alone can answer 'who discussed X' without a transcript drill). Semantic hits below a relevance floor are dropped, so an EMPTY result means nothing was relevant — not an error (lower min_score to loosen). degraded:true means the semantic index was expected but unavailable and the hits are real lexical results; when semantic search is turned off on purpose, hits are lexical, not degraded, and a note says so. Paginate with offset; truncated:true means more hits exist beyond limit+offset.",
  "The speaker filter is an EXACT match on a transcript speaker name (it narrows both lexical and semantic hits) — get the canonical spelling from list_speakers first; a wrong/partial name yields an empty result, not an error.",
  // Placeholders: stored as speaker names so transcripts read, but they name nobody.
  "\"Speaker N\" (Speaker 1, Speaker 2, …) is not a name: it labels a voice the recorder could not identify, numbered per call, so Speaker 1 of two calls are unrelated people and within one call one label may cover more than one unidentified person. list_speakers and list_owners leave these labels out, a task such a voice took on counts as unassigned, and a speaker or owner filter on one returns {error: unidentified_speaker}. \"Presentation\" labels the tab or screen audio the user shared (a video or recording played to the call), not a person: list_speakers and list_owners leave it out too and it owns no task, but a speaker filter on it finds what was presented.",
  // Navigation vs source of truth.
  "get_call = navigation (metadata + structured summary); get_transcript = source of truth (verbatim turns). Context is plentiful, so when details matter omit from_time/to_time to pull the FULL transcript; prefer get_transcript over summary text for direct quotes.",
  // Aggregators vs single-call.
  "get_action_items and list_decisions aggregate ACROSS calls; for everything from ONE known call_id use get_call instead (it already returns action_items, decisions, and open_questions). action_items are owned tasks {owner, task, due}; decisions are recorded resolutions. For tasks overdue now, pass get_action_items(due_before=<today's ISO date>) — it excludes items with no due date. Scope decisions/tasks to a subject with query=... (substring over the text); search_calls accepts participant= (invited/attended) like list_calls.",
  // Conventions + structured errors.
  "Dates are ISO; since/until accept YYYY-MM-DD and until is inclusive of that day. get_call's summary_state says where a call's notes are: ready, pending (not written yet — not that nothing happened), updating (the transcript changed; the older notes are still shown), failed, no_transcript, or off (AI notes are turned off: none are coming; use get_transcript).",
  "Hidden calls (a duplicate recording of the same meeting, a test, one the user hid) are left out of every list, search and aggregate; get_call, get_transcript and search_within_call still work on a hidden call_id and say hidden, hidden_reason and duplicate_of (the visible call it duplicates).",
  "A tool may return a structured {error}: not_found (no such call), no_transcript (call has a summary but no transcript — try get_call), empty_window (time window too narrow — widen or omit from_time/to_time), semantic_unavailable (no embedder configured), or unidentified_speaker (a speaker/owner filter named a \"Speaker N\" placeholder).",
].join(" ");

/** What the configuration turns off on purpose: then the tools say "off", never "pending" or "degraded". */
export interface ToolOptions {
  /** embed_provider none: search is lexical by choice, not degraded. */
  semanticOff?: boolean;
  /** llm_provider none: no AI notes are coming, so no call is pending. */
  notesOff?: boolean;
}

/**
 * A speaker or owner filter on a placeholder ("Speaker 1"): an error in-band, not an empty list that reads as "that
 * person said nothing" (the label is a different unnamed voice in every call).
 */
function placeholderFilter(field: "speaker" | "owner", value: string | undefined): ToolResult | null {
  return isPlaceholderSpeaker(value?.trim())
    ? text(JSON.stringify({ error: "unidentified_speaker", [field]: value, hint: field === "owner" ? PLACEHOLDER_OWNER_NOTE : PLACEHOLDER_FILTER_NOTE }))
    : null;
}

/**
 * What the transcript lacks within [from, to] (seconds from the call's start), from the call's gaps: audio that could
 * not be transcribed, and audio that reached the recorder only after the transcript was made. One line, or null.
 */
function missingLine(gaps: string | null, from?: number, to?: number): string | null {
  let list: unknown;
  try {
    list = JSON.parse(gaps ?? "[]");
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const stretches = new Map<string, number>();
  for (const g of list as { startTime?: unknown; endTime?: unknown; reason?: unknown }[]) {
    const { startTime: start, endTime: end } = g ?? {};
    if (typeof start !== "number" || typeof end !== "number" || (from !== undefined && end < from) || (to !== undefined && start > to)) continue;
    const why = g.reason === LATE_GAP ? "its audio arrived after the transcript was made" : "could not be transcribed";
    stretches.set(`${Math.floor(start)}–${Math.ceil(end)} s (${why})`, start); // one per stretch, however many channels
  }
  if (stretches.size === 0) return null;
  return `[not in this transcript: ${[...stretches].sort((a, b) => a[1] - b[1]).map(([what]) => what).join("; ")}]`;
}

export function buildTools(db: Database, embedder?: Embedder | null, options: ToolOptions = {}) {
  const semantic = { embedder, semanticOff: options.semanticOff === true };
  const notes = { notesOff: options.notesOff === true };
  return {
    search_calls: async (a: { query: string; speaker?: string; participant?: string; since?: string; until?: string; limit?: number; offset?: number; context?: number; mode?: "auto" | "lexical" | "semantic"; min_score?: number }) =>
      placeholderFilter("speaker", a.speaker) ?? text(JSON.stringify(await searchCalls(db, { ...a, minScore: a.min_score }, semantic), null, 2)),

    list_calls: async (a: { since?: string; until?: string; speaker?: string; participant?: string; title?: string; topic?: string; limit?: number; offset?: number }) =>
      placeholderFilter("speaker", a.speaker) ?? text(JSON.stringify(listCallSummaries(db, a), null, 2)),

    list_topics: async (a: { since?: string; until?: string; limit?: number }) =>
      text(JSON.stringify(listTopics(db, a), null, 2)),

    get_call: async (a: { call_id: string }) => {
      const d = getCallDetail(db, a.call_id, notes);
      if (!d) return text(JSON.stringify({ error: "not_found", call_id: a.call_id }));
      return text(JSON.stringify({ ...d, summary_error: sanitizeError(d.summary_error) }, null, 2));
    },

    get_transcript: async (a: { call_id: string; by_turn?: boolean; from_time?: number; to_time?: number }) => {
      const call = getCall(db, a.call_id);
      if (!call) return text(JSON.stringify({ error: "not_found", call_id: a.call_id }));
      if (getSentenceCount(db, a.call_id) === 0) return text(JSON.stringify({ error: "no_transcript", call_id: a.call_id, hint: "summary may exist; try get_call" }));
      const s = getTranscript(db, a.call_id, { fromTime: a.from_time, toTime: a.to_time });
      if (s.length === 0) return text(JSON.stringify({ error: "empty_window", call_id: a.call_id, hint: "widen from_time/to_time" }));
      const lines = a.by_turn
        ? groupIntoTurns(s).map((t) => turnLine(t.speaker_name, t.kind, t.text))
        : s.map((x) => turnLine(x.speaker_name, x.kind, x.text));
      const missing = missingLine(call.gaps, a.from_time, a.to_time);
      if (missing !== null) lines.unshift(missing);
      if ((call.hidden ?? 0) !== 0) {
        const why = [call.hidden_reason ? `reason: ${call.hidden_reason}` : null, call.duplicate_of ? `duplicate of ${call.duplicate_of}` : null].filter(Boolean).join("; ");
        lines.unshift(`[hidden call${why ? ` (${why})` : ""}]`);
      }
      return text(lines.join("\n"));
    },

    get_action_items: async (a: { owner?: string; query?: string; since?: string; until?: string; due_before?: string; limit?: number; offset?: number }) =>
      placeholderFilter("owner", a.owner) ?? text(JSON.stringify(getActionItems(db, a), null, 2)),

    list_speakers: async (a: { since?: string; until?: string }) =>
      text(JSON.stringify(listSpeakers(db, a), null, 2)),

    list_owners: async (a: { since?: string; until?: string }) =>
      text(JSON.stringify(listOwners(db, a), null, 2)),

    get_stats: async (_a: Record<string, never>) => text(JSON.stringify(getStats(db, notes), null, 2)),

    // An unknown call_id is {error: not_found}, as the instructions promise: an empty list would read as "nothing
    // related / nothing relevant" for a mistyped id.
    find_related_calls: async (a: { call_id: string; limit?: number; min_score?: number }) => {
      if (!getCall(db, a.call_id)) return text(JSON.stringify({ error: "not_found", call_id: a.call_id }));
      return embedder ? text(JSON.stringify(relatedCalls(db, a.call_id, embedder, a.limit ?? 5, a.min_score), null, 2))
                      : text(JSON.stringify({ error: "semantic_unavailable", hint: "no embedder configured" }));
    },

    search_within_call: async (a: { call_id: string; query: string; mode?: "auto" | "lexical" | "semantic"; limit?: number; context?: number }) => {
      if (!getCall(db, a.call_id)) return text(JSON.stringify({ error: "not_found", call_id: a.call_id }));
      return text(JSON.stringify(await searchWithinCall(db, a.call_id, a.query, { ...semantic, mode: a.mode, limit: a.limit, context: a.context }), null, 2));
    },

    list_decisions: async (a: { kind?: "decisions" | "open_questions"; query?: string; since?: string; until?: string; limit?: number; offset?: number }) =>
      text(JSON.stringify(listSummaryItems(db, a.kind ?? "decisions", a), null, 2)),
  };
}

export async function startMcpServer(db: Database, embedder?: Embedder | null, options: ToolOptions = {}): Promise<void> {
  const tools = buildTools(db, embedder, options);
  const server = new McpServer({ name: "meet-assistant", version: VERSION }, { instructions: SERVER_INSTRUCTIONS });

  const SPEAKER_NOTE =
    "Named speakers in transcripts are reliable — trust sentence speaker_name — except a \"Speaker N\" placeholder: an unidentified voice, numbered per call, that names nobody (one label may even cover more than one person), and \"Presentation\": audio the user shared (a video or recording), not a person.";

  server.registerTool(
    "search_calls",
    {
      title: "Search calls",
      description:
        "Hybrid search across transcripts and titles/summaries, ranked per call (RRF). " +
        "Each hit has rank (1-based) and semantic_score (cosine to the query, higher=better, null for lexical-only hits), plus passages: ±context windows around the match (source=transcript|summary) with a " +
        "pivot (start_time/idx_from..idx_to) for get_transcript, matched (which signals hit), and has_summary. " +
        "Matches by word-prefix and inner substring (≥3 chars). " +
        "mode=auto blends keyword/substring (lexical) and meaning (semantic) via RRF; force mode=lexical for exact strings/IDs/quoted phrases/rare proper nouns, mode=semantic for conceptual queries. Falls back to real lexical hits with degraded:true if the embedder is unavailable (not when semantic search is turned off on purpose: then a note says so). " +
        "Each passage's `speakers` field names who said it — so this tool alone can answer 'who discussed X' without a get_transcript drill. " +
        "The speaker filter (EXACT match — get the spelling from list_speakers first) narrows semantic hits too. Semantic hits below a cosine relevance floor are dropped, so an empty result means nothing was relevant (override the floor with min_score). " +
        "To find WHERE inside one known call use search_within_call; for the full summary of one call use get_call. " +
        "Paginate with offset; truncated:true means more hits exist beyond limit+offset. " +
        "Optional context = window size in turns (default 2). " +
        SPEAKER_NOTE,
      inputSchema: {
        query: z.string().describe("FTS5 query (keywords/phrases)"),
        speaker: z.string().optional().describe("Filter to a single speaker name (applies to lexical and semantic)"),
        participant: z.string().optional().describe("Filter to calls where an invited/attended participant name or email matches (substring); speaker = actually spoke"),
        since: z.string().optional().describe("ISO date lower bound on meeting_date"),
        until: z.string().optional().describe("ISO date upper bound on meeting_date"),
        limit: z.number().optional().describe("Max hits (default 20)"),
        offset: z.number().optional().describe("Skip the first N ranked hits (pagination; pair with truncated)"),
        min_score: z.number().optional().describe("Cosine relevance floor for semantic hits (default 0.46; calibrated so in-domain passes and off-domain is dropped); raise to be stricter, 0 to disable"),
        context: z.number().optional().describe("Context window size in turns around each hit (default 2)"),
        mode: z.enum(["auto", "lexical", "semantic"]).optional().describe("auto = hybrid lexical+semantic (default); lexical or semantic to force one"),
      },
    },
    tools.search_calls
  );

  server.registerTool(
    "list_calls",
    {
      title: "List calls",
      description:
        "List calls (id, title, meeting_date, has_summary, has_transcript, sentence_count) filtered by date/speaker/participant/title (recurring series), newest first. " +
        "participant = invited/attended (may be silent); speaker = actually spoke (EXACT match — see list_speakers). " +
        "title/topic are substring filters over stored METADATA only (topic = summary keywords, so un-summarized calls are invisible to it); to find calls by relevance to a topic/phrase in the content use search_calls instead. " +
        "Use get_call for the full summary of a single call.",
      inputSchema: {
        since: z.string().optional(),
        until: z.string().optional(),
        speaker: z.string().optional(),
        participant: z.string().optional().describe("Filter to calls where an invited/attended participant name or email matches (substring)"),
        title: z.string().optional().describe("Filter to calls whose title contains this substring (e.g. a recurring series name)"),
        topic: z.string().optional().describe("Filter to calls whose summary keywords contain this substring"),
        limit: z.number().optional(),
        offset: z.number().optional().describe("Skip the first N rows (pagination)"),
      },
    },
    tools.list_calls
  );

  server.registerTool(
    "get_call",
    {
      title: "Get call",
      description:
        "Full record for one call: metadata plus the AI-generated summary — overview (markdown bullets), " +
        "short_summary (paragraph), action_items (array of {owner, task, due}), decisions (array), " +
        "open_questions (array), keywords (array), summary_model, summarized_at, summary_state (ready | pending | updating | failed | no_transcript | off), " +
        "speaker_names, participants (invited/attended), and hidden / hidden_reason / duplicate_of for a hidden call. " +
        "summary_state pending means the notes have not been written yet; off means AI notes are turned off (none are coming).",
      inputSchema: { call_id: z.string() },
    },
    tools.get_call
  );

  server.registerTool(
    "get_transcript",
    {
      title: "Get transcript",
      description:
        "Transcript for a call (needs a call_id — resolve it via search_calls/list_calls first), by sentence or by turn. Omit from_time/to_time for the FULL transcript " +
        "(context is plentiful — prefer this when details matter). " +
        "Returns a structured {error}: not_found (no such call), no_transcript (call has a summary but no transcript — try get_call), or empty_window (from_time/to_time too narrow — widen or omit). " +
        "A first line in [brackets] names the stretches (seconds from the call's start) the transcript lacks: audio that could not be transcribed, or that reached the recorder after the transcript was made. " +
        "A line whose speaker is followed by (chat) or (private chat) was typed into the call's chat panel, not spoken: links and notes pasted there appear as that participant's text. " + SPEAKER_NOTE,
      inputSchema: {
        call_id: z.string(),
        by_turn: z.boolean().optional().describe("Merge consecutive same-speaker sentences"),
        from_time: z.number().optional().describe("Start time (seconds) lower bound"),
        to_time: z.number().optional().describe("Start time (seconds) upper bound"),
      },
    },
    tools.get_transcript
  );

  server.registerTool(
    "get_action_items",
    {
      title: "Get action items",
      description: "Owned tasks aggregated ACROSS calls as {call_id, title, meeting_date, owner, task, due}. Filter by owner (case-insensitive substring of the person's name), date range, and due_before (for tasks overdue NOW, pass today's ISO date; excludes items with no due date). " +
        "For decisions/open questions use list_decisions; for everything from ONE known call use get_call (it already returns action_items, decisions, open_questions).",
      inputSchema: {
        owner: z.string().optional().describe("Filter to an owner (substring of the canonical name)"),
        query: z.string().optional().describe("Filter to action items whose task text contains this substring (case-insensitive)"),
        since: z.string().optional().describe("ISO date lower bound on meeting_date"),
        until: z.string().optional().describe("ISO date upper bound (inclusive of the day)"),
        due_before: z.string().optional().describe("Only items due on/before this ISO date (overdue list); excludes items with no due date"),
        limit: z.number().optional(),
        offset: z.number().optional().describe("Skip the first N items (pagination)"),
      },
    },
    tools.get_action_items
  );

  server.registerTool(
    "list_speakers",
    {
      title: "List speakers",
      description: "Distinct named transcript speakers with how many calls each spoke in (most active first); the \"Speaker N\" placeholders of unidentified voices and the \"Presentation\" label of shared audio are left out. Use a returned name verbatim for the exact-match speaker filter on search_calls/list_calls.",
      inputSchema: { since: z.string().optional(), until: z.string().optional() },
    },
    tools.list_speakers
  );

  server.registerTool(
    "list_owners",
    {
      title: "List owners",
      description: "Distinct action-item owners with task_count + call_count (most tasks first); a task of an unidentified \"Speaker N\" voice counts as unassigned. Use a returned owner verbatim for get_action_items(owner=...) — handy when you don't know a person's canonical name.",
      inputSchema: { since: z.string().optional(), until: z.string().optional() },
    },
    tools.list_owners
  );

  server.registerTool(
    "list_topics",
    {
      title: "List topics",
      description: "Distinct summary keywords across calls with how many calls mention each (most frequent first). Use a returned topic with list_calls(topic) to get the calls, or as a search_calls query.",
      inputSchema: { since: z.string().optional(), until: z.string().optional(), limit: z.number().optional() },
    },
    tools.list_topics
  );

  server.registerTool(
    "get_stats",
    {
      title: "Get stats",
      description: "Database counts (visible calls, summarized, pending, failed, hidden) and the date range; notes is off when AI notes are turned off (then nothing is pending).",
      inputSchema: {},
    },
    tools.get_stats
  );

  server.registerTool(
    "find_related_calls",
    {
      title: "Find related calls",
      description:
        "Calls most semantically similar to a given call (by summary-vector cosine), excluding itself — " +
        "for 'what else is related to this meeting'. Needs a call_id (resolve via search_calls/list_calls first). " +
        "similarity is cosine (higher=better). Returns {error:not_found} for an unknown call_id, {error:semantic_unavailable} if no embedder is configured, and is empty if the call is not summarized+indexed (check get_call.summarized_at).",
      inputSchema: { call_id: z.string(), limit: z.number().optional(), min_score: z.number().optional().describe("Drop neighbours below this cosine similarity. Omit for no threshold (top `limit` regardless of sign); pass 0 to drop anti-correlated (negative-cosine) neighbours") },
    },
    tools.find_related_calls
  );

  server.registerTool(
    "search_within_call",
    {
      title: "Search within call",
      description:
        "Search WITHIN one call: ranked passages (lexical + semantic) matching the query inside the given call_id ONLY — " +
        "for 'where in this meeting did they discuss X'. Needs a call_id (resolve via search_calls/list_calls first); to find WHICH calls discuss a topic across the store use search_calls instead. Returns passages with idx/time pivots, or {error:not_found} for an unknown call_id.",
      inputSchema: {
        call_id: z.string(),
        query: z.string().describe("What to find inside the call"),
        mode: z.enum(["auto", "lexical", "semantic"]).optional().describe("auto = hybrid (default); force lexical for exact terms/IDs/quotes, semantic for concepts (same rule as search_calls)"),
        limit: z.number().optional().describe("Max passages (default 5)"),
        context: z.number().optional().describe("Context window size in turns around each match (default 2)"),
      },
    },
    tools.search_within_call
  );

  server.registerTool(
    "list_decisions",
    {
      title: "List decisions",
      description:
        "Decisions or open questions aggregated ACROSS calls as {call_id, title, meeting_date, text}, newest first. " +
        "kind=decisions (recorded resolutions, default) or open_questions (unresolved). Date range + offset pagination. " +
        "Filter to a subject with query (substring over the text). For owned follow-up tasks use get_action_items; for everything from ONE known call use get_call.",
      inputSchema: {
        kind: z.enum(["decisions", "open_questions"]).optional().describe("decisions (default) or open_questions"),
        query: z.string().optional().describe("Filter to items whose text contains this substring (case-insensitive)"),
        since: z.string().optional().describe("ISO date lower bound on meeting_date"),
        until: z.string().optional().describe("ISO date upper bound (inclusive of the day)"),
        limit: z.number().optional(),
        offset: z.number().optional().describe("Skip the first N items (pagination)"),
      },
    },
    tools.list_decisions
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("meet-assistant MCP server running on stdio");
}
