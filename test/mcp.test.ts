import { test, expect } from "bun:test";
import { openDb, migrate } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { saveSummary } from "../src/core/queries";
import { saveSummaryVector, writeEmbedMeta } from "../src/core/vectors";
import { buildTools, SERVER_INSTRUCTIONS } from "../src/mcp";
import { FakeEmbedder, transcript } from "./helpers";
import { indexCalls } from "../src/indexer";

function seed() {
  const db = openDb(":memory:");
  migrate(db);
  const t = transcript({
    id: "C1", title: "Planning", meetingDate: "2026-05-28T09:00:00.000Z", duration: 10,
    speakers: [{ id: 1, name: "Test User" }],
    turns: [{ index: 0, text: "discuss the billing migration plan", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2, sentiment: null }],
  });
  upsertTranscript(db, t, "2026-05-29T00:00:00.000Z");
  return db;
}

test("search_calls tool returns text content with hits", async () => {
  const tools = buildTools(seed());
  const res = await tools.search_calls({ query: "billing" });
  expect(res.content[0].type).toBe("text");
  expect(res.content[0].text).toContain("C1");
});

test("search_calls finds an inner-substring match through the MCP tool", async () => {
  const db = seed(); // seed() inserts C1: "discuss the billing migration plan"
  const res = await buildTools(db).search_calls({ query: "illing" }); // inside "billing"
  expect(res.content[0].text).toContain("C1");
});

test("search_calls returns passages with a pivot", async () => {
  const res = await buildTools(seed()).search_calls({ query: "billing" });
  const { hits } = JSON.parse(res.content[0].text);
  expect(hits[0].call_id).toBe("C1");
  expect(Array.isArray(hits[0].passages)).toBe(true);
  expect(hits[0].matched).toContain("lexical");
});

test("get_transcript tool returns the transcript text", async () => {
  const tools = buildTools(seed());
  const res = await tools.get_transcript({ call_id: "C1" });
  expect(res.content[0].text).toContain("billing migration");
});

test("get_transcript names first what the transcript lacks: what could not be transcribed, and what arrived too late for it", async () => {
  const db = seed();
  const gaps = [
    { channel: "self", startTime: 30.5, endTime: 41.2, reason: "stt_failed" }, { channel: "source-2", startTime: 30.5, endTime: 41.2, reason: "stt_failed" },
    { startTime: 12, endTime: 16, reason: "arrived_late" },
  ];
  db.run("UPDATE calls SET gaps = ? WHERE id = 'C1'", [JSON.stringify(gaps)]);
  const tools = buildTools(db);
  const lines = (await tools.get_transcript({ call_id: "C1" })).content[0].text.split("\n");
  expect(lines).toEqual([
    "[not in this transcript: 12–16 s (its audio arrived after the transcript was made); 30–42 s (could not be transcribed)]",
    "Test User: discuss the billing migration plan",
  ]);
  // Only within the window asked for; none at all, no line.
  expect((await tools.get_transcript({ call_id: "C1", from_time: 0, to_time: 5 })).content[0].text).toBe("Test User: discuss the billing migration plan");
  db.run("UPDATE calls SET gaps = '[]' WHERE id = 'C1'");
  expect((await tools.get_transcript({ call_id: "C1", by_turn: true })).content[0].text).toBe("Test User: discuss the billing migration plan");
});

test("get_call tool returns metadata json", async () => {
  const tools = buildTools(seed());
  const res = await tools.get_call({ call_id: "C1" });
  expect(res.content[0].text).toContain("Planning");
});

test("get_call exposes keywords as an array and omits raw summary_json", async () => {
  const db = seed();
  saveSummary(db, "C1", { overview: "OV", short_summary: "SS", action_items: [{ owner: "Test User", task: "AI", due: null }], decisions: [], open_questions: [], keywords: ["alpha", "beta"] }, "claude-opus-4-8", "2026-05-30T00:00:00.000Z");
  const res = await buildTools(db).get_call({ call_id: "C1" });
  const obj = JSON.parse(res.content[0].text);
  expect(obj.keywords).toEqual(["alpha", "beta"]);
  expect(obj.overview).toBe("OV");
  expect(obj.action_items).toEqual([{ owner: "Test User", task: "AI", due: null }]);
  expect(obj.summary_model).toBe("claude-opus-4-8");
  expect(obj.summary_json).toBeUndefined();
});

test("get_call returns structured action_items and decisions", async () => {
  const db = seed();
  saveSummary(db, "C1", {
    overview: "o", short_summary: "s",
    action_items: [{ owner: "Test User", task: "t", due: null }],
    decisions: ["d1"], open_questions: [], keywords: ["k"],
  }, "m", "2026-05-30T00:00:00.000Z");
  const res = await buildTools(db).get_call({ call_id: "C1" });
  const obj = JSON.parse(res.content[0].text);
  expect(obj.action_items[0].owner).toBe("Test User");
  expect(obj.decisions).toEqual(["d1"]);
});

test("get_call returns empty keywords when not yet summarized", async () => {
  const res = await buildTools(seed()).get_call({ call_id: "C1" });
  const obj = JSON.parse(res.content[0].text);
  expect(obj.keywords).toEqual([]);
  expect(obj.summarized_at).toBeNull();
});

test("get_call returns structured JSON not_found", async () => {
  const res = await buildTools(seed()).get_call({ call_id: "NOPE" });
  const obj = JSON.parse(res.content[0].text);
  expect(obj).toEqual({ error: "not_found", call_id: "NOPE" });
});

test("get_transcript distinguishes not_found / no_transcript", async () => {
  const db = seed(); // C1 has a transcript
  const notFound = JSON.parse((await buildTools(db).get_transcript({ call_id: "NOPE" })).content[0].text);
  expect(notFound.error).toBe("not_found");
  // a call with a summary but no sentences
  saveSummary(db, "C1", { overview: "o", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  db.exec("DELETE FROM sentences WHERE call_id='C1'");
  const noTx = JSON.parse((await buildTools(db).get_transcript({ call_id: "C1" })).content[0].text);
  expect(noTx.error).toBe("no_transcript");
});

test("documented MCP errors stay in-band text results without isError", async () => {
  const db = seed();
  upsertTranscript(db, transcript({
    id: "EMPTY", title: "Summary only", meetingDate: "2026-05-29T09:00:00.000Z", duration: 10,
    speakers: [{ id: 1, name: "Test User" }],
    turns: [{ index: 0, text: "temporary transcript", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }],
  }), "2026-05-29T00:00:00.000Z");
  saveSummary(db, "EMPTY", { overview: "summary remains", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  db.exec("DELETE FROM sentences WHERE call_id='EMPTY'");
  const tools = buildTools(db);
  const cases = [
    { error: "not_found", invoke: () => tools.get_call({ call_id: "NOPE" }) },
    { error: "no_transcript", invoke: () => tools.get_transcript({ call_id: "EMPTY" }) },
    { error: "empty_window", invoke: () => tools.get_transcript({ call_id: "C1", from_time: 99, to_time: 100 }) },
    { error: "semantic_unavailable", invoke: () => tools.find_related_calls({ call_id: "C1" }) },
  ] as const;

  for (const c of cases) {
    const result = await c.invoke();
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text).error).toBe(c.error);
    expect(result).not.toHaveProperty("isError");
  }
});

test("get_call sanitizes summary_error (no filesystem paths)", async () => {
  const db = seed();
  db.exec("UPDATE calls SET summary_error='spawn /Users/tester/.bun/bin/claude ENOENT at /private/tmp/x' WHERE id='C1'");
  const obj = JSON.parse((await buildTools(db).get_call({ call_id: "C1" })).content[0].text);
  expect(obj.summary_error).not.toMatch(/\/Users\/|\/private\//);
});

test("get_call includes speaker_names and participants", async () => {
  const db = seed(); // seed() creates C1 with speaker "Test User"
  const res = await buildTools(db).get_call({ call_id: "C1" });
  const obj = JSON.parse(res.content[0].text);
  expect(Array.isArray(obj.speaker_names)).toBe(true);
  expect(obj).toHaveProperty("participants");
});

test("list_calls returns a slim shape with a has_summary flag", async () => {
  const db = seed();
  saveSummary(db, "C1", { overview: "HEAVY OVERVIEW TEXT", short_summary: "SS", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const res = await buildTools(db).list_calls({});
  const arr = JSON.parse(res.content[0].text);
  expect(arr[0]).toEqual({ id: "C1", title: "Planning", meeting_date: "2026-05-28T09:00:00.000Z", has_summary: true, has_transcript: true, sentence_count: 1 });
  expect(res.content[0].text).not.toContain("HEAVY OVERVIEW TEXT");
});

test("get_action_items returns flattened items", async () => {
  const db = seed();
  saveSummary(db, "C1", { overview: "", short_summary: "", action_items: [{ owner: "Test User", task: "ship", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const res = await buildTools(db).get_action_items({ owner: "test" });
  const arr = JSON.parse(res.content[0].text);
  expect(arr[0].task).toBe("ship");
});

test("search_calls forwards offset and exposes truncated", async () => {
  const db = openDb(":memory:");
  migrate(db);
  for (let i = 0; i < 4; i++) {
    const t = transcript({
      id: "P" + i, title: "P" + i, meetingDate: `2026-05-2${i}T09:00:00.000Z`, duration: 10,
      speakers: [{ id: 1, name: "Test User" }],
      turns: [{ index: 0, text: "billing deposit", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2, sentiment: null }],
    });
    upsertTranscript(db, t, "2026-05-29T00:00:00.000Z");
  }
  const tools = buildTools(db);
  const page1 = JSON.parse((await tools.search_calls({ query: "billing", mode: "lexical", limit: 2 })).content[0].text);
  expect(page1.hits.length).toBe(2);
  expect(page1.truncated).toBe(true);
  const page2 = JSON.parse((await tools.search_calls({ query: "billing", mode: "lexical", limit: 2, offset: 2 })).content[0].text);
  expect(page2.hits[0].call_id).not.toBe(page1.hits[0].call_id);
});

test("get_action_items forwards offset", async () => {
  const db = seed();
  saveSummary(db, "C1", { overview: "", short_summary: "", action_items: [{ owner: "V", task: "t1", due: null }, { owner: "V", task: "t2", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const arr = JSON.parse((await buildTools(db).get_action_items({ offset: 1 })).content[0].text);
  expect(arr[0].task).toBe("t2");
});

test("list_speakers returns names with counts", async () => {
  const res = await buildTools(seed()).list_speakers({});
  const arr = JSON.parse(res.content[0].text);
  expect(arr[0]).toHaveProperty("name");
  expect(arr[0]).toHaveProperty("call_count");
});

test("list_topics returns topics with counts", async () => {
  const db = seed();
  saveSummary(db, "C1", { overview: "o", short_summary: "s", action_items: [], decisions: [], open_questions: [], keywords: ["billing"] }, "m", "2026-05-30T00:00:00.000Z");
  const res = await buildTools(db).list_topics({});
  const arr = JSON.parse(res.content[0].text);
  expect(arr[0]).toEqual({ topic: "billing", call_count: 1 });
});

test("get_stats tool returns counts", async () => {
  const tools = buildTools(seed());
  const res = await tools.get_stats({});
  expect(res.content[0].text).toContain("\"calls\": 1");
});

test("with AI notes off (llm_provider none) nothing is pending: get_call says off, get_stats counts no pending call", async () => {
  const db = seed(); // C1 has a transcript and no notes
  const on = buildTools(db);
  expect(JSON.parse((await on.get_call({ call_id: "C1" })).content[0].text).summary_state).toBe("pending");
  expect(JSON.parse((await on.get_stats({})).content[0].text)).toMatchObject({ pending: 1, notes: "on" });
  const off = buildTools(db, null, { notesOff: true });
  expect(JSON.parse((await off.get_call({ call_id: "C1" })).content[0].text).summary_state).toBe("off");
  expect(JSON.parse((await off.get_stats({})).content[0].text)).toMatchObject({ pending: 0, notes: "off" });
  // Notes written before AI was turned off are still ready.
  saveSummary(db, "C1", { overview: "o", short_summary: "s", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  expect(JSON.parse((await off.get_call({ call_id: "C1" })).content[0].text).summary_state).toBe("ready");
  expect(SERVER_INSTRUCTIONS).toContain("off (AI notes are turned off");
  // Claude Code keeps only the first 2048 characters of a server's instructions.
  expect(SERVER_INSTRUCTIONS.slice(0, 2048)).toContain("\"Speaker N\" label is an unidentified voice");
});

test("search with semantic search turned off (embed_provider none) is lexical and not degraded; a missing index still is", async () => {
  const db = seed();
  const off = buildTools(db, null, { semanticOff: true });
  for (const mode of ["auto", "semantic"] as const) {
    const r = JSON.parse((await off.search_calls({ query: "billing", mode })).content[0].text);
    expect([mode, r.hits.map((h: { call_id: string }) => h.call_id), r.degraded]).toEqual([mode, ["C1"], false]);
    expect(r.note).toBe("semantic search is off (embed_provider none): keyword results only");
    const within = JSON.parse((await off.search_within_call({ call_id: "C1", query: "billing", mode })).content[0].text);
    expect([mode, within.degraded, within.passages.length > 0]).toEqual([mode, false, true]);
  }
  // Semantic search expected (a provider configured) but unavailable: degraded, as before.
  const expected = JSON.parse((await buildTools(db, null).search_calls({ query: "billing" })).content[0].text);
  expect(expected.degraded).toBe(true);
});

test("server instructions cover the key conventions", () => {
  const i = SERVER_INSTRUCTIONS.toLowerCase();
  expect(i).toContain("get_call");
  expect(i).toContain("get_transcript");
  expect(i).not.toContain("russian"); // the language of summaries is configuration, not a fact about every user
  expect(i).toContain("iso");
  expect(i).toContain("passage");        // new: passages explained
  expect(i).toContain("full transcript"); // new: encourage full-transcript pulls
});

test("server instructions mention hybrid/semantic search", () => {
  const i = SERVER_INSTRUCTIONS.toLowerCase();
  expect(i).toContain("semantic");
  expect(i).toContain("mode");
});

test("server instructions describe the relevance floor and speaker-in-semantic", () => {
  const i = SERVER_INSTRUCTIONS.toLowerCase();
  expect(i).toContain("semantic_score");
  expect(i).toContain("speaker");
});

test("server instructions mention the new navigation tools", () => {
  const i = SERVER_INSTRUCTIONS.toLowerCase();
  expect(i).toContain("find_related_calls");
  expect(i).toContain("search_within_call");
});

test("server instructions give a decision guide + locate-then-act + mode/error guidance", () => {
  const i = SERVER_INSTRUCTIONS.toLowerCase();
  expect(i).toContain("pick a tool by intent");      // decision guide
  expect(i).toContain("locate then act");             // call_id prerequisite chain
  expect(i).toContain("call_id");
  expect(i).toContain("mode=lexical");                // when to force lexical
  expect(i).toContain("list_speakers");               // resolve canonical speaker name first
  expect(i).toContain("due_before");                  // overdue tasks
  expect(i).toContain("no_transcript");               // structured error shapes
  expect(i).toContain("speakers");                    // passages name who said it
});

test("server instructions mention list_owners and the query/participant filters", () => {
  const i = SERVER_INSTRUCTIONS.toLowerCase();
  expect(i).toContain("list_owners");
});

test("find_related_calls tool returns similar calls", async () => {
  const db = seed(); // C1 transcript exists
  const e = new FakeEmbedder("fake-1", 64);
  writeEmbedMeta(db, e.model, e.dim); // index built at fake-1/64 (the readiness gate)
  const [v1] = await e.embed(["billing payment invoice deposit"], "document");
  saveSummaryVector(db, "C1", v1);
  upsertTranscript(db, transcript({ id: "C2", title: "Refund", meetingDate: "2026-05-27T09:00:00.000Z", duration: 10,
    speakers: [{ id: 1, name: "Test User" }],
    turns: [{ index: 0, text: "billing payment refund", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2, sentiment: null }],
  }), "2026-05-29T00:00:00.000Z");
  const [v2] = await e.embed(["billing payment refund"], "document");
  saveSummaryVector(db, "C2", v2);
  const res = await buildTools(db, e).find_related_calls({ call_id: "C1" });
  const arr = JSON.parse(res.content[0].text);
  expect(arr[0].call_id).toBe("C2");
  expect(typeof arr[0].similarity).toBe("number");
});

test("find_related_calls without an embedder reports semantic_unavailable", async () => {
  const res = await buildTools(seed()).find_related_calls({ call_id: "C1" });
  expect(JSON.parse(res.content[0].text).error).toBe("semantic_unavailable");
});

test("find_related_calls and search_within_call say not_found for an unknown call_id, with or without an embedder", async () => {
  const db = seed();
  const e = new FakeEmbedder("fake-1", 64);
  await indexCalls(db, e, {});
  for (const tools of [buildTools(db, e), buildTools(db), buildTools(db, null, { semanticOff: true })]) {
    for (const res of [
      await tools.find_related_calls({ call_id: "NOPE" }),
      await tools.search_within_call({ call_id: "NOPE", query: "billing" }),
    ]) {
      expect(JSON.parse(res.content[0].text)).toEqual({ error: "not_found", call_id: "NOPE" });
      expect(res).not.toHaveProperty("isError");
    }
  }
  // a known call still answers as before
  expect(JSON.parse((await buildTools(db, e).search_within_call({ call_id: "C1", query: "billing" })).content[0].text).passages.length).toBeGreaterThan(0);
});

test("search_calls: semantic_score is null for a hit that came only from lexical, even when its call has vectors", async () => {
  const db = seed();
  const e = new FakeEmbedder("fake-1", 64);
  await indexCalls(db, e, {});
  // "migration" matches C1's words lexically; a floor of 1.01 keeps every semantic list empty
  const res = JSON.parse((await buildTools(db, e).search_calls({ query: "migration", min_score: 1.01 })).content[0].text);
  expect(res.hits.map((h: { call_id: string }) => h.call_id)).toEqual(["C1"]);
  expect(res.hits[0].matched).toEqual(["lexical"]);
  expect(res.hits[0].semantic_score).toBeNull();
  // matched semantically too: the score is there
  const both = JSON.parse((await buildTools(db, e).search_calls({ query: "billing migration plan", min_score: 0 })).content[0].text);
  expect(both.hits[0].matched).toContain("semantic");
  expect(typeof both.hits[0].semantic_score).toBe("number");
});

test("search_within_call tool returns ranked passages inside one call", async () => {
  const db = openDb(":memory:");
  migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, transcript({ id: "C1", title: "Planning", meetingDate: "2026-05-28T09:00:00.000Z", duration: 10,
    speakers: [{ id: 1, name: "Test User" }],
    turns: [
      { index: 0, text: "intro hello team", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
      { index: 1, text: "billing payment invoice details", speakerName: "Test User", speakerId: 1, startTime: 1, endTime: 2, sentiment: null },
      { index: 2, text: "goodbye", speakerName: "Test User", speakerId: 1, startTime: 2, endTime: 3, sentiment: null },
    ],
  }), "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  const res = await buildTools(db, e).search_within_call({ call_id: "C1", query: "billing payment", mode: "semantic", context: 0 });
  const obj = JSON.parse(res.content[0].text);
  expect(Array.isArray(obj.passages)).toBe(true);
  expect(obj.passages.length).toBeGreaterThan(0);
  expect(obj.passages[0].text).toContain("billing");
});

test("list_decisions tool flattens decisions / open_questions across calls", async () => {
  const db = seed(); // C1 transcript exists
  saveSummary(db, "C1", { overview: "", short_summary: "", action_items: [], decisions: ["ship Monday"], open_questions: ["who owns billing?"], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const dec = JSON.parse((await buildTools(db).list_decisions({})).content[0].text);
  expect(dec.map((d: { text: string }) => d.text)).toEqual(["ship Monday"]);
  const oq = JSON.parse((await buildTools(db).list_decisions({ kind: "open_questions" })).content[0].text);
  expect(oq[0]).toMatchObject({ call_id: "C1", text: "who owns billing?" });
});

test("list_owners returns owners with counts", async () => {
  const db = seed();
  saveSummary(db, "C1", { overview: "", short_summary: "", action_items: [{ owner: "Test User", task: "t", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const arr = JSON.parse((await buildTools(db).list_owners({})).content[0].text);
  expect(arr[0]).toEqual({ owner: "Test User", task_count: 1, call_count: 1 });
});

test("get_transcript marks lines typed into the chat, by sentence and by turn", async () => {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "CH", title: "Design sync", meetingDate: "2026-10-01T09:00:00.000Z", duration: 5, speakers: [{ id: 1, name: "Anna Test" }],
    turns: [
      { index: 0, text: "Look at the mockup.", speakerId: 1, speakerName: "Anna Test", startTime: 0, endTime: 2, sentiment: null },
      { index: 1, text: "https://example.com/mockup", speakerId: 1, speakerName: "Anna Test", startTime: 3, endTime: 3, sentiment: null, kind: "chat" },
      { index: 2, text: "Second column.", speakerId: 1, speakerName: "Anna Test", startTime: 4, endTime: 6, sentiment: null },
    ],
  }), "2026-10-02T00:00:00.000Z");
  const tools = buildTools(db);
  expect((await tools.get_transcript({ call_id: "CH" })).content[0].text).toBe(
    "Anna Test: Look at the mockup.\nAnna Test (chat): https://example.com/mockup\nAnna Test: Second column.");
  expect((await tools.get_transcript({ call_id: "CH", by_turn: true })).content[0].text).toBe(
    "Anna Test: Look at the mockup.\nAnna Test (chat): https://example.com/mockup\nAnna Test: Second column.");
});
