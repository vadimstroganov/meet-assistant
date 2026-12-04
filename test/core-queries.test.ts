import { test, expect } from "bun:test";
import { openDb, migrate } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { searchCalls, listCalls, getCall, getTranscript, getStats, groupIntoTurns, toFtsQuery, toTrigramQuery, toCallDetail, saveSummary, renderActionItems, getActionItems, getParticipants, getCallDetail, listSpeakers, listCallSummaries, getSpeakerStats, rrfMerge, pickPassageCenters, buildPassagesForCall, listTopics, relatedCalls, searchWithinCall, listSummaryItems, listOwners } from "../src/core/queries";
import { saveSummaryVector, writeEmbedMeta, normalize } from "../src/core/vectors";
import type { MeetingTranscript } from "../src/core/transcript";
import type { ActionItem } from "../src/summarize/schema";
import { FakeEmbedder, transcript } from "./helpers";
import { indexCalls } from "../src/indexer";
import { deleteCalls, duplicatesOf } from "../src/core/queries";

test("deleteCalls removes every derived row and lexical index, preserves other calls and invalidates vectors once", async () => {
  const db = fresh();
  try {
    writeEmbedMeta(db, "fake-1", 64);
    for (const id of ["C1", "C2"]) {
      db.run("INSERT INTO participants (call_id, name) VALUES (?, 'Guest')", [id]);
      db.run("UPDATE calls SET overview = ? WHERE id = ?", [`notes${id}`, id]);
      db.run("INSERT INTO chunks (call_id, idx_from, idx_to, embedding) VALUES (?, 0, 1, X'00000000')", [id]);
      for (const table of ["summary_vectors", "headline_vectors"]) db.run(`INSERT INTO ${table} (call_id, embedding) VALUES (?, X'00000000')`, [id]);
      db.run("INSERT INTO summary_bullets (call_id, ord, embedding) VALUES (?, 0, X'00000000')", [id]);
    }
    const tables = ["chunks", "summary_vectors", "summary_bullets", "headline_vectors", "sentences", "speakers", "participants"];
    const other = tables.map((table) => db.query(`SELECT * FROM ${table} WHERE call_id = 'C2'`).all());
    const otherCall = getCall(db, "C2");
    const version = db.query("SELECT vec_version FROM embed_meta").get();
    for (const table of ["sentences_fts", "sentences_trigram"]) {
      expect(db.query(`SELECT rowid FROM ${table} WHERE ${table} MATCH 'billing'`).all()).toHaveLength(1);
    }
    expect(db.query("SELECT call_id FROM calls_fts WHERE calls_fts MATCH 'notesC1'").all()).toHaveLength(1);
    expect(deleteCalls(db, ["missing", "C1", "C1"])).toEqual(["C1"]);
    expect(getCall(db, "C1")).toBeNull();
    expect(getCall(db, "C2")).toEqual(otherCall);
    for (const [i, table] of tables.entries()) {
      expect(db.query(`SELECT * FROM ${table} WHERE call_id = 'C1'`).all()).toEqual([]);
      expect(db.query(`SELECT * FROM ${table} WHERE call_id = 'C2'`).all()).toEqual(other[i]);
    }
    for (const table of ["sentences_fts", "sentences_trigram"]) {
      expect(db.query(`SELECT rowid FROM ${table} WHERE ${table} MATCH 'billing'`).all()).toEqual([]);
    }
    expect(db.query("SELECT call_id FROM calls_fts WHERE calls_fts MATCH 'notesC1'").all()).toEqual([]);
    expect((await searchCalls(db, { query: "billing", mode: "lexical" })).hits).toEqual([]);
    expect((await searchCalls(db, { query: "standup", mode: "lexical" })).hits.map((hit) => hit.call_id)).toEqual(["C2"]);
    expect(db.query("SELECT vec_version FROM embed_meta").get()).toEqual({ vec_version: (version as { vec_version: number }).vec_version + 1 });
  } finally { db.close(); }
});

test("deleteCalls never creates embed_meta, and only invalidates an existing index when vectors were removed", () => {
  for (const metadata of [false, true]) {
    for (const vectors of [false, true]) {
      const db = fresh();
      try {
        if (metadata) writeEmbedMeta(db, "fake-1", 64);
        if (vectors) db.run("INSERT INTO headline_vectors (call_id, embedding) VALUES ('C1', X'00000000')");
        const before = db.query("SELECT * FROM embed_meta").get() as { vec_version: number } | null;
        expect(deleteCalls(db, ["C1"])).toEqual(["C1"]);
        expect(db.query("SELECT * FROM embed_meta").get()).toEqual(before === null ? null : { ...before, vec_version: before.vec_version + Number(vectors) });
      } finally { db.close(); }
    }
  }
});

test("duplicatesOf follows duplicate_of, and deleteCalls rolls back the entire group on failure", () => {
  const db = fresh();
  try {
    db.run("UPDATE calls SET hidden = 1, hidden_reason = 'duplicate', duplicate_of = 'C1' WHERE id = 'C2'");
    expect(duplicatesOf(db, "C1")).toEqual(["C2"]);
    expect(duplicatesOf(db, "C2")).toEqual([]);
    db.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON calls WHEN old.id = 'C2' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(() => deleteCalls(db, ["C1", "C2"])).toThrow("refused");
    expect(getCall(db, "C1")).not.toBeNull();
    expect(getTranscript(db, "C1")).toHaveLength(2);
    expect(db.query("SELECT rowid FROM sentences_fts WHERE sentences_fts MATCH 'billing'").all()).toHaveLength(1);
    expect(getTranscript(db, "C2")).toHaveLength(1);
  } finally { db.close(); }
});

test("renderActionItems groups by owner with optional due", () => {
  const items: ActionItem[] = [
    { owner: "Test User", task: "write to Bob", due: "2026-06-02" },
    { owner: "Test User", task: "review the plan", due: null },
    { owner: "Alice Kim", task: "finalize the termination", due: "2026-06-07" },
  ];
  expect(renderActionItems(items)).toBe(
    "**Test User**\n- write to Bob (2026-06-02)\n- review the plan\n\n**Alice Kim**\n- finalize the termination (2026-06-07)"
  );
  expect(renderActionItems([])).toBe("");
});

function call(id: string, date: string, turns: MeetingTranscript["turns"]): MeetingTranscript {
  return transcript({
    id, title: "Call " + id, meetingDate: date, duration: 10,
    speakers: [{ id: 1, name: "Test User" }, { id: 2, name: "Lead" }],
    turns,
  });
}

function fresh() {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, call("C1", "2026-05-20T09:00:00.000Z", [
    { index: 0, text: "we need to plan the billing migration", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2, sentiment: null },
    { index: 1, text: "I agree with the migration timeline", speakerName: "Lead", speakerId: 2, startTime: 2, endTime: 4, sentiment: null },
  ]), "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, call("C2", "2026-05-28T09:00:00.000Z", [
    { index: 0, text: "quick standup nothing about money", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2, sentiment: null },
  ]), "2026-05-29T00:00:00.000Z");
  return db;
}

test("searchCalls finds matching sentences with a passage", async () => {
  const db = fresh();
  const { hits } = await searchCalls(db, { query: "billing", limit: 10 });
  expect(hits.length).toBe(1);
  expect(hits[0].call_id).toBe("C1");
  expect(hits[0].passages.some((p) => p.text.toLowerCase().includes("billing"))).toBe(true);
});

test("searchCalls filters by speaker", async () => {
  const db = fresh();
  // "migration" appears in two C1 sentences (Test User's + Lead's) → one grouped call row.
  const all = (await searchCalls(db, { query: "migration", limit: 10 })).hits;
  expect(all.length).toBe(1);
  expect(all[0].call_id).toBe("C1");
  // Restricting to Lead keeps only the sentence Lead spoke; still the same call.
  const lead = (await searchCalls(db, { query: "migration", speaker: "Lead", limit: 10 })).hits;
  expect(lead.length).toBe(1);
  expect(lead[0].call_id).toBe("C1");
});

test("searchCalls filters by participant (invited/attended), lexical + semantic", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  const seed = async (id: string, attendee: string) => {
    upsertTranscript(db, { ...callWith("x"), id, participants: [{ name: attendee, email: attendee.toLowerCase() + "@e.com" }], turns: [
      { index: 0, text: "billing payment invoice", speakerName: "Spk", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ] }, "2026-05-29T00:00:00.000Z");
  };
  await seed("A", "Alice"); await seed("B", "Bob");
  await indexCalls(db, e, {});
  const lex = await searchCalls(db, { query: "billing", mode: "lexical", participant: "alice" });
  expect(lex.hits.map((h) => h.call_id)).toEqual(["A"]);
  const sem = await searchCalls(db, { query: "billing payment invoice", mode: "semantic", participant: "alice", minScore: 0 }, { embedder: e });
  expect(sem.hits.map((h) => h.call_id)).toEqual(["A"]); // semantic honors participant too
});

test("searchCalls participant filter is NOT bypassed by the summary (calls_fts) source", async () => {
  const db = openDb(":memory:"); migrate(db);
  const seed = (id: string, attendee: string) =>
    upsertTranscript(db, { ...call(id, "2026-05-28T09:00:00.000Z", [
      { index: 0, text: "weekly sync notes", speakerName: "Spk", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ]), participants: [{ name: attendee, email: attendee.toLowerCase() + "@e.com" }] }, "2026-05-29T00:00:00.000Z");
  seed("A", "Alice");
  seed("B", "Bob");
  // Only B's SUMMARY contains the term; no transcript sentence does. The query can
  // therefore match B only via calls_fts (summary/title). Bob — not Alice — attended B.
  saveSummary(db, "B", { overview: "- zorblax returns to lead the team", short_summary: "zorblax", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  // Filtering by Alice (absent from B) must drop B — the summary source must honor the participant filter.
  const leaked = await searchCalls(db, { query: "zorblax", mode: "lexical", participant: "alice" });
  expect(leaked.hits.map((h) => h.call_id)).toEqual([]);
  // Sanity: Bob, the real participant of B, still matches.
  const ok = await searchCalls(db, { query: "zorblax", mode: "lexical", participant: "bob" });
  expect(ok.hits.map((h) => h.call_id)).toEqual(["B"]);
});

test("searchCalls speaker filter excludes summary-only calls_fts matches", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, call("SUMMARY", "2026-05-28T09:00:00.000Z", [
    { index: 0, text: "weekly sync notes", speakerName: "Lead", speakerId: 2, startTime: 0, endTime: 1, sentiment: null },
  ]), "2026-05-29T00:00:00.000Z");
  saveSummary(db, "SUMMARY", { overview: "- quuxonium launch plan", short_summary: "quuxonium", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");

  const withoutSpeaker = await searchCalls(db, { query: "quuxonium", mode: "lexical" });
  expect(withoutSpeaker.hits.map((h) => h.call_id)).toEqual(["SUMMARY"]);

  const withSpeaker = await searchCalls(db, { query: "quuxonium", mode: "lexical", speaker: "Lead" });
  expect(withSpeaker.hits.map((h) => h.call_id)).toEqual([]);
});

test("search_calls headline gate is independent of the minScore content floor", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64); writeEmbedMeta(db, "fake-1", 64);
  // HX: title matches the query; transcript/bullets are off-topic. minScore=2 is
  // above cosine's maximum, so only the separate headline gate can retain it.
  upsertTranscript(db, { ...callWith("x"), id: "HX", title: "Serbia", turns: [
    { index: 0, text: "weather forest river fog", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "HX", { overview: "- weather and forest", short_summary: "weather forest river", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  await indexCalls(db, e, {});

  const r = await searchCalls(db, { query: "Serbia", mode: "semantic", minScore: 2 }, { embedder: e });
  expect(r.hits.map((h) => h.call_id)).toEqual(["HX"]);
  expect(r.degraded).toBe(false);
});

test("headline boost lifts a strong title match above a multi-list rival", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64); writeEmbedMeta(db, "fake-1", 64);
  // RIVAL: the query word is in transcript + summary → many lexical lists + content match,
  // so without a boost RRF (list-membership) ranks it above a single-signal title match.
  upsertTranscript(db, { ...callWith("x"), id: "RIVAL", title: "Daily standup", turns: [
    { index: 0, text: "serbia launch banks payment", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "RIVAL", { overview: "- serbia launch", short_summary: "serbia launch banks", action_items: [], decisions: [], open_questions: [], keywords: ["serbia"] }, "m", "2026-05-30T00:00:00.000Z");
  // NAMED: title IS the query word; content off-topic → only the headline matches.
  upsertTranscript(db, { ...callWith("x"), id: "NAMED", title: "serbia", turns: [
    { index: 0, text: "weather forest river fog mushrooms", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "NAMED", { overview: "- weather forest", short_summary: "weather forest river", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  await indexCalls(db, e, {});

  const ids = (await searchCalls(db, { query: "serbia" }, { embedder: e })).hits.map((h) => h.call_id);
  expect(ids).toContain("NAMED");
  expect(ids.indexOf("NAMED")).toBeLessThan(ids.indexOf("RIVAL")); // boost put the title match ahead
  expect(ids[0]).toBe("NAMED");
});

test("searchCalls filters by since date", async () => {
  const db = fresh();
  const recent = (await searchCalls(db, { query: "standup", since: "2026-05-25T00:00:00.000Z", limit: 10 })).hits;
  expect(recent.length).toBe(1);
  expect(recent[0].call_id).toBe("C2");
});

test("listCalls returns calls newest first", () => {
  const db = fresh();
  const calls = listCalls(db, { limit: 10 });
  expect(calls.map((c) => c.id)).toEqual(["C2", "C1"]);
});

test("getCall returns metadata, with no summary until one is generated", () => {
  const db = fresh();
  const c = getCall(db, "C1");
  expect(c?.title).toBe("Call C1");
  expect(c?.overview).toBeNull();
});

test("getTranscript returns ordered sentences", () => {
  const db = fresh();
  const s = getTranscript(db, "C1");
  expect(s.map((x) => x.text)).toEqual([
    "we need to plan the billing migration",
    "I agree with the migration timeline",
  ]);
});

test("getTranscript time slice", () => {
  const db = fresh();
  const s = getTranscript(db, "C1", { fromTime: 2 });
  expect(s.length).toBe(1);
  expect(s[0].speaker_name).toBe("Lead");
});

test("groupIntoTurns merges consecutive same-speaker sentences", () => {
  const turns = groupIntoTurns([
    { idx: 0, speaker_id: 1, speaker_name: "V", text: "a", start_time: 0, end_time: 1, sentiment: null, kind: null },
    { idx: 1, speaker_id: 1, speaker_name: "V", text: "b", start_time: 1, end_time: 2, sentiment: null, kind: null },
    { idx: 2, speaker_id: 2, speaker_name: "L", text: "c", start_time: 2, end_time: 3, sentiment: null, kind: null },
  ]);
  expect(turns.length).toBe(2);
  expect(turns[0].text).toBe("a b");
  expect(turns[0].speaker_name).toBe("V");
  expect(turns[1].text).toBe("c");
});

test("getStats reports counts and date range", () => {
  const db = fresh();
  const stats = getStats(db);
  expect(stats.calls).toBe(2);
  expect(stats.sentences).toBe(3);
  expect(stats.earliest).toBe("2026-05-20T09:00:00.000Z");
  expect(stats.latest).toBe("2026-05-28T09:00:00.000Z");
});

test("toFtsQuery quotes each token as a literal and prefixes it", () => {
  expect(toFtsQuery("what about roadmap?")).toBe('"what"* "about"* "roadmap"*');
  expect(toFtsQuery("billing/payment")).toBe('"billing"* "payment"*');
  expect(toFtsQuery("  OKR: roadmap (Q3  ")).toBe('"OKR"* "roadmap"* "Q3"*');
  // Bareword keyword operators are quoted, so they parse as plain words.
  expect(toFtsQuery("billing OR payment")).toBe('"billing"* "OR"* "payment"*');
  expect(toFtsQuery("AND")).toBe('"AND"*');
  expect(toFtsQuery("!?.,")).toBe("");
  expect(toFtsQuery("")).toBe("");
});

function callWith(text: string): MeetingTranscript {
  return transcript({
    id: "S1", title: "t", meetingDate: "2026-05-20T09:00:00.000Z", duration: 1,
    speakers: [{ id: 1, name: "Test User" }],
    turns: [{ index: 0, text, speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }],
  });
}

test("searchCalls prefix-matches a typed stem / word-start", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, callWith("we discussed migrating billing systems"), "2026-05-29T00:00:00.000Z");
  // Prefix matching: the English fixtures deliberately use word starts inside longer words.
  expect((await searchCalls(db, { query: "bill" })).hits.length).toBe(1);        // billing
  expect((await searchCalls(db, { query: "migrat" })).hits.length).toBe(1);      // migrating
  expect((await searchCalls(db, { query: "migrat bill" })).hits.length).toBe(1); // multi-word AND
  // NOT full stemming: a different form that is not a prefix does not match.
  expect((await searchCalls(db, { query: "migration" })).hits.length).toBe(0);   // migration ≠ prefix of migrating
});

test("searchCalls does not throw on punctuation and returns [] for empty query", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, callWith("roadmap discussion"), "2026-05-29T00:00:00.000Z");
  await expect(searchCalls(db, { query: "what about roadmap?" })).resolves.toBeDefined();
  expect((await searchCalls(db, { query: "!?." })).hits).toEqual([]);
});

test("searchCalls does not throw on FTS5 keyword operators and finds the words", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, callWith("billing OR payment options"), "2026-05-29T00:00:00.000Z");
  // Uppercase AND/OR/NOT/NEAR are FTS5 bareword operators; they must be treated
  // as plain search words, not parsed as operators (which would crash).
  await expect(searchCalls(db, { query: "billing OR payment" })).resolves.toBeDefined();
  await expect(searchCalls(db, { query: "Q3 AND Q4" })).resolves.toBeDefined();
  await expect(searchCalls(db, { query: "AND" })).resolves.toBeDefined();
  expect((await searchCalls(db, { query: "billing OR payment" })).hits.length).toBe(1);
});

test("until is inclusive of the whole day", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("hello"), id: "D1", meetingDate: "2026-05-29T14:00:00.000Z" }, "2026-05-29T00:00:00.000Z");
  expect(listCalls(db, { until: "2026-05-29" }).length).toBe(1);
  expect((await searchCalls(db, { query: "hello", until: "2026-05-29" })).hits.length).toBe(1);
});

test("toCallDetail parses keywords and drops raw summary_json", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "V1" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "V1", { overview: "o", short_summary: "s", action_items: [], decisions: [], open_questions: [], keywords: ["k1"] }, "m", "2026-05-30T00:00:00.000Z");
  const view = toCallDetail(getCall(db, "V1")!);
  expect(view.keywords).toEqual(["k1"]);
  expect(view.overview).toBe("o");
  expect((view as any).summary_json).toBeUndefined();
});

test("toCallDetail returns empty keywords when unsummarized", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "V2" }, "2026-05-29T00:00:00.000Z");
  expect(toCallDetail(getCall(db, "V2")!).keywords).toEqual([]);
});

test("toCallDetail surfaces structured action_items, decisions, open_questions", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "AD1" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "AD1", {
    overview: "o", short_summary: "s",
    action_items: [{ owner: "Test User", task: "do x", due: "2026-06-02" }],
    decisions: ["ship Friday"], open_questions: ["who owns infra?"], keywords: ["k"],
  }, "m", "2026-05-30T00:00:00.000Z");
  const d = toCallDetail(getCall(db, "AD1")!);
  expect(d.action_items).toEqual([{ owner: "Test User", task: "do x", due: "2026-06-02" }]);
  expect(d.decisions).toEqual(["ship Friday"]);
  expect(d.open_questions).toEqual(["who owns infra?"]);
  expect(d.keywords).toEqual(["k"]);
  expect((d as any).summary_json).toBeUndefined();
});

test("toCallDetail defaults structured fields to [] for an unsummarized or legacy row", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "AD2" }, "2026-05-29T00:00:00.000Z");
  const d = toCallDetail(getCall(db, "AD2")!);
  expect(d.action_items).toEqual([]);
  expect(d.decisions).toEqual([]);
  expect(d.open_questions).toEqual([]);
});

test("listCallSummaries reports has_transcript and sentence_count", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("a"), id: "S1" }, "2026-05-29T00:00:00.000Z"); // 1 sentence
  // a call with no transcript (no sentences): insert metadata only via an empty-sentence upsert
  upsertTranscript(db, { ...callWith("b"), id: "S2", turns: [] }, "2026-05-29T00:00:00.000Z");
  const rows = listCallSummaries(db, {});
  const s1 = rows.find((r) => r.id === "S1")!;
  const s2 = rows.find((r) => r.id === "S2")!;
  expect(s1.has_transcript).toBe(true);
  expect(s1.sentence_count).toBe(1);
  expect(s2.has_transcript).toBe(false);
  expect(s2.sentence_count).toBe(0);
});

test("getCallDetail reports sentence_count and has_transcript", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("a"), id: "S3" }, "2026-05-29T00:00:00.000Z");
  const d = getCallDetail(db, "S3")!;
  expect(d.sentence_count).toBe(1);
  expect(d.has_transcript).toBe(true);
});

test("getStats reports summarized and pending counts", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("a"), id: "ST1" }, "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("b"), id: "ST2" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "ST1", { overview: "", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const s = getStats(db);
  expect(s.summarized).toBe(1);
  expect(s.pending).toBe(1); // ST2 has a transcript, not summarized
});

test("getActionItems flattens items across calls and filters by owner", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "G1", meetingDate: "2026-05-28T09:00:00.000Z" }, "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("y"), id: "G2", meetingDate: "2026-05-29T09:00:00.000Z" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "G1", { overview: "", short_summary: "", action_items: [{ owner: "Test User", task: "A", due: "2026-06-01" }, { owner: "Alice Kim", task: "B", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  saveSummary(db, "G2", { overview: "", short_summary: "", action_items: [{ owner: "Test User", task: "C", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");

  const all = getActionItems(db, {});
  expect(all.length).toBe(3);
  expect(all[0]).toHaveProperty("call_id");
  expect(all[0]).toHaveProperty("meeting_date");

  const testUserItems = getActionItems(db, { owner: "test user" }); // case-insensitive substring
  expect(testUserItems.map((i) => i.task).sort()).toEqual(["A", "C"]);

  const dated = getActionItems(db, { since: "2026-05-29" });
  expect(dated.every((i) => (i.meeting_date ?? "") >= "2026-05-29")).toBe(true);
});

test("getActionItems filters by due_before (overdue)", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", title: "C" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "C", { overview: "", short_summary: "", action_items: [
    { owner: "V", task: "overdue", due: "2026-05-20" }, { owner: "V", task: "future", due: "2026-12-01" }, { owner: "V", task: "no-due", due: null },
  ], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const od = getActionItems(db, { due_before: "2026-06-02" });
  expect(od.map((i) => i.task)).toEqual(["overdue"]); // only dated items strictly due on/before the date
});

test("getParticipants returns stored attendees; getCallDetail bundles speakers + participants", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, {
    ...callWith("hello"), id: "P1",
    participants: [{ name: "Test User", email: "test.user@example.com" }],
    speakers: [{ id: 1, name: "Test User" }],
    turns: [{ index: 0, text: "hello", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }],
  }, "2026-05-29T00:00:00.000Z");
  expect(getParticipants(db, "P1")).toEqual([{ name: "Test User", email: "test.user@example.com" }]);
  const d = getCallDetail(db, "P1")!;
  expect(d.speaker_names).toEqual(["Test User"]);
  expect(d.participants).toEqual([{ name: "Test User", email: "test.user@example.com" }]);
  expect(d.keywords).toEqual([]); // still a CallDetail
  expect(getCallDetail(db, "NOPE")).toBeNull();
});

test("listSpeakers returns distinct speakers with call counts", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("a"), id: "L1", meetingDate: "2026-05-28T09:00:00.000Z", speakers: [{ id: 1, name: "Test User" }], turns: [{ index: 0, text: "a", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }] }, "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("b"), id: "L2", meetingDate: "2026-05-29T09:00:00.000Z", speakers: [{ id: 1, name: "Test User" }, { id: 2, name: "Alice Kim" }], turns: [
    { index: 0, text: "b", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    { index: 1, text: "c", speakerName: "Alice Kim", speakerId: 2, startTime: 1, endTime: 2, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const sp = listSpeakers(db, {});
  expect(sp).toEqual([{ name: "Test User", call_count: 2 }, { name: "Alice Kim", call_count: 1 }]);
  expect(listSpeakers(db, { since: "2026-05-29" }).find((s) => s.name === "Test User")?.call_count).toBe(1);
});

test("searchCalls returns RRF-ranked calls with passages and a pivot", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "S1", turns: [
    { index: 0, text: "intro", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    { index: 1, text: "discussed billing in detail", speakerName: "Test User", speakerId: 1, startTime: 1, endTime: 2, sentiment: null },
    { index: 2, text: "then something else", speakerName: "Test User", speakerId: 1, startTime: 2, endTime: 3, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const { hits } = await searchCalls(db, { query: "billing", context: 1 });
  expect(hits.length).toBe(1);
  const h = hits[0];
  expect(h.call_id).toBe("S1");
  expect(h.matched).toEqual(["lexical"]);
  expect(typeof h.score).toBe("number");
  expect(h.has_summary).toBe(false);
  expect(h.passages.length).toBeGreaterThanOrEqual(1);
  const p = h.passages[0];
  expect(p.source).toBe("transcript");
  expect(p.idx_from).toBe(0); // center idx 1, ctx 1 → 0..2
  expect(p.idx_to).toBe(2);
  expect(p.text).toContain("billing");
  expect(typeof p.start_time).toBe("number"); // pivot for get_transcript
});

test("searchCalls surfaces a summary-only match as a summary passage", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("nothing"), id: "S2", title: "t2" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "S2", { overview: "discussed redis caching", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const { hits } = await searchCalls(db, { query: "redis" });
  const h = hits.find((x) => x.call_id === "S2")!;
  expect(h.has_summary).toBe(true);
  expect(h.passages.some((p) => p.source === "summary")).toBe(true);
});

test("searchCalls returns [] for an all-punctuation query", async () => {
  const db = openDb(":memory:"); migrate(db);
  expect((await searchCalls(db, { query: "?!.," })).hits).toEqual([]);
});

test("searchCalls finds a call by its title even when the body never says the word", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("discussed project details"), id: "T1", title: "Onboarding sync" }, "2026-05-29T00:00:00.000Z");
  const { hits } = await searchCalls(db, { query: "onboarding" });
  expect(hits.map((h) => h.call_id)).toContain("T1");
});

test("searchCalls finds a call by summary text", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("nothing noteworthy"), id: "T2", title: "t2" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "T2", { overview: "discussed redis caching", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  const { hits } = await searchCalls(db, { query: "redis" });
  expect(hits.map((h) => h.call_id)).toContain("T2");
});

test("searchCalls (lexical only, no embedder) returns hits and not degraded", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "S1", turns: [
    { index: 0, text: "discussed billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const r = await searchCalls(db, { query: "billing" });
  expect(r.hits[0].call_id).toBe("S1");
  expect(r.degraded).toBe(false);
});

test("searchCalls mode=auto marks degraded only for an explicit null embedder", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "AUTO", turns: [
    { index: 0, text: "billing migration", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");

  const withUndefined = await searchCalls(db, { query: "billing", mode: "auto" }, { embedder: undefined });
  const withNull = await searchCalls(db, { query: "billing", mode: "auto" }, { embedder: null });

  expect(withUndefined.hits.map((h) => h.call_id)).toEqual(["AUTO"]);
  expect(withNull.hits).toEqual(withUndefined.hits);
  expect(withUndefined.degraded).toBe(false);
  expect(withNull.degraded).toBe(true);
});

test("searchCalls mode=semantic finds a call by meaning and marks it semantic", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "SEM", turns: [
    { index: 0, text: "invoice payment billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  const r = await searchCalls(db, { query: "billing", mode: "semantic" }, { embedder: e });
  expect(r.hits.map((h) => h.call_id)).toContain("SEM");
  expect(r.hits.find((h) => h.call_id === "SEM")!.matched).toContain("semantic");
});

test("searchCalls mode=semantic with no embedder degrades to lexical", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "S2", turns: [
    { index: 0, text: "billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const r = await searchCalls(db, { query: "billing", mode: "semantic" }, { embedder: null });
  expect(r.degraded).toBe(true);
  expect(typeof r.note).toBe("string");
});

test("listCalls filters by participant (name/email substring)", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("a"), id: "PF1", participants: [{ name: "Alice Kim", email: "alice.kim@example.com" }], turns: [{ index: 0, text: "a", speakerName: "Alice Kim", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }] }, "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("b"), id: "PF2", participants: [{ name: "Dana Volk", email: "x@e.com" }], turns: [{ index: 0, text: "b", speakerName: "Dana Volk", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }] }, "2026-05-29T00:00:00.000Z");
  expect(listCalls(db, { participant: "alice.kim@" }).map((c) => c.id)).toEqual(["PF1"]);
  expect(listCalls(db, { participant: "alice kim" }).map((c) => c.id)).toEqual(["PF1"]);
});

test("getSpeakerStats sums talk time per speaker, most-talkative first", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, {
    ...callWith("x"), id: "TK1",
    turns: [
      { index: 0, text: "a", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 10, sentiment: null },
      { index: 1, text: "b", speakerName: "Alice Kim", speakerId: 2, startTime: 10, endTime: 13, sentiment: null },
      { index: 2, text: "c", speakerName: "Test User", speakerId: 1, startTime: 13, endTime: 18, sentiment: null },
    ],
  }, "2026-05-29T00:00:00.000Z");
  expect(getSpeakerStats(db, "TK1")).toEqual([
    { name: "Test User", talk_seconds: 15, sentence_count: 2 },
    { name: "Alice Kim", talk_seconds: 3, sentence_count: 1 },
  ]);
});

test("getCallDetail includes speaker_stats", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "TK2" }, "2026-05-29T00:00:00.000Z");
  expect(Array.isArray(getCallDetail(db, "TK2")!.speaker_stats)).toBe(true);
});

test("listCallSummaries / listCalls filter by title substring", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("a"), id: "TT1", title: "Daily standup" }, "2026-05-28T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("b"), id: "TT2", title: "Daily standup" }, "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("c"), id: "TT3", title: "Planning" }, "2026-05-29T00:00:00.000Z");
  expect(listCallSummaries(db, { title: "daily" }).map((r) => r.id).sort()).toEqual(["TT1", "TT2"]);
  expect(listCalls(db, { title: "Planning" }).map((c) => c.id)).toEqual(["TT3"]);
});

test("toTrigramQuery quotes tokens, drops <3-char tokens, no prefix star", () => {
  expect(toTrigramQuery("billing, migration!")).toBe('"billing" "migration"');
  expect(toTrigramQuery("an at")).toBe("");            // both below trigram min length
  expect(toTrigramQuery("API/v2 changes")).toBe('"API" "changes"'); // "v2" dropped (2 chars)
  expect(toTrigramQuery('say "hi"')).toBe('"say"');    // "hi" dropped; quotes neutralized
});

test("rrfMerge fuses ranked lists; items in more lists / higher ranks score higher", () => {
  const a = ["x", "y", "z"]; // x best
  const b = ["y", "x"];      // y best
  const fused = rrfMerge([a, b], 60);
  // x: 1/61 + 1/62 ; y: 1/62 + 1/61  -> equal; z only in a
  expect(fused.get("x")!).toBeCloseTo(1 / 61 + 1 / 62, 10);
  expect(fused.get("y")!).toBeCloseTo(1 / 62 + 1 / 61, 10);
  expect(fused.get("z")!).toBeCloseTo(1 / 63, 10);
  expect(fused.get("z")!).toBeLessThan(fused.get("x")!); // z ranks below x
});

test("pickPassageCenters picks non-overlapping centers in priority order", () => {
  // ctx=2 → windows ±2; centers within 4 of a picked one are skipped
  expect(pickPassageCenters([10, 11, 30, 31, 50], 2, 3)).toEqual([10, 30, 50]);
  expect(pickPassageCenters([10, 11, 12], 2, 3)).toEqual([10]); // 11,12 overlap 10
  expect(pickPassageCenters([], 2, 3)).toEqual([]);
});

test("buildPassagesForCall builds multiple non-overlapping passages in one pass", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "P", turns: Array.from({ length: 12 }, (_, i) => (
    { index: i, text: "s" + i, speakerName: "V", speakerId: 1, startTime: i, endTime: i + 1, sentiment: null }
  )) }, "2026-05-29T00:00:00.000Z");
  const ps = buildPassagesForCall(db, "P", [{ center: 1 }, { idxFrom: 8, idxTo: 9 }], 1, 3);
  expect(ps.length).toBe(2);
  expect([ps[0].idx_from, ps[0].idx_to]).toEqual([0, 2]);   // center 1 ±1
  expect([ps[1].idx_from, ps[1].idx_to]).toEqual([8, 9]);
  expect(ps[0].text).toBe("V: s0 s1 s2");
});

function seedTopic(db: import("bun:sqlite").Database, id: string, keywords: string[]) {
  upsertTranscript(db, { ...callWith("x"), id, title: id }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, id, { overview: "o", short_summary: "s", action_items: [], decisions: [], open_questions: [], keywords }, "m", "2026-05-30T00:00:00.000Z");
}

test("listTopics counts calls per keyword, most frequent first", () => {
  const db = openDb(":memory:"); migrate(db);
  seedTopic(db, "K1", ["billing", "hiring"]);
  seedTopic(db, "K2", ["billing"]);
  const t = listTopics(db, {});
  expect(t[0]).toEqual({ topic: "billing", call_count: 2 });
  expect(t.find((x) => x.topic === "hiring")?.call_count).toBe(1);
});

test("listTopics counts distinct calls, not keyword occurrences (dedupes per call)", () => {
  const db = openDb(":memory:"); migrate(db);
  // LLM output is schema-constrained to items:string with NO uniqueness — duplicates are realistic.
  seedTopic(db, "D1", ["billing", "billing"]);
  seedTopic(db, "D2", ["billing"]);
  const t = listTopics(db, {});
  expect(t.find((x) => x.topic === "billing")?.call_count).toBe(2); // two calls, not three occurrences
});

test("listCalls filters by topic (keyword substring)", () => {
  const db = openDb(":memory:"); migrate(db);
  seedTopic(db, "K1", ["billing"]);
  seedTopic(db, "K2", ["hiring"]);
  expect(listCalls(db, { topic: "bill" }).map((c) => c.id)).toEqual(["K1"]);
});

test("searchCalls semantic: off-domain query returns nothing (relevance floor)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment invoice deposit", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  const r = await searchCalls(db, { query: "quantum chromodynamics banana spaceship", mode: "semantic", minScore: 0.5 }, { embedder: e });
  expect(r.hits).toEqual([]); // nothing clears the floor
});

test("searchCalls semantic: empty/whitespace query returns nothing (no embed, no corpus dump)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, callWith("billing"), "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  expect((await searchCalls(db, { query: "   ", mode: "semantic" }, { embedder: e })).hits).toEqual([]);
  expect((await searchCalls(db, { query: "", mode: "auto" }, { embedder: e })).hits).toEqual([]);
});

test("searchCalls exposes semantic_score and rank on hits", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment invoice", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  const r = await searchCalls(db, { query: "billing payment invoice", mode: "semantic" }, { embedder: e });
  expect(r.hits[0].rank).toBe(1);
  expect(typeof r.hits[0].semantic_score).toBe("number");
  expect(r.hits[0].semantic_score!).toBeGreaterThan(0.5);
});

test("searchCalls mode=semantic: a thrown embed degrades to real lexical results with a sanitized note", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "discussed billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {}); // embed_meta = fake-1/64 so the readiness gate passes
  const throwing = { model: "fake-1", dim: 64, embed: async () => { throw new Error("spawn /Users/x/.bun/claude ENOENT"); } };
  const r = await searchCalls(db, { query: "billing", mode: "semantic" }, { embedder: throwing as any });
  expect(r.hits.map((h) => h.call_id)).toContain("C"); // catch-path ran the real lexical fallback
  expect(r.degraded).toBe(true);
  expect(r.note).toMatch(/lexical/i);
  expect(r.note ?? "").not.toMatch(/\/Users\//); // the thrown path never reaches the note
});

test("searchCalls mode=semantic with no embedder returns lexical hits, not zero", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "discussed billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const r = await searchCalls(db, { query: "billing", mode: "semantic" }, { embedder: null });
  expect(r.hits.map((h) => h.call_id)).toContain("C"); // lexical fallback actually ran
  expect(r.degraded).toBe(true);
  expect(r.note).toMatch(/lexical/i);
});

test("searchCalls supports offset and reports truncated", async () => {
  const db = openDb(":memory:"); migrate(db);
  for (let i = 0; i < 5; i++)
    upsertTranscript(db, { ...callWith("x"), id: "C" + i, turns: [
      { index: 0, text: "billing deposit", speakerName: "V", speakerId: 1, startTime: i, endTime: i + 1, sentiment: null },
    ] }, `2026-05-2${i}T00:00:00.000Z`);
  const page1 = await searchCalls(db, { query: "billing", mode: "lexical", limit: 2 });
  expect(page1.hits.length).toBe(2);
  expect(page1.truncated).toBe(true);
  const page2 = await searchCalls(db, { query: "billing", mode: "lexical", limit: 2, offset: 2 });
  expect(page2.hits[0].call_id).not.toBe(page1.hits[0].call_id); // different page
});

test("getActionItems supports offset", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", title: "C" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "C", { overview: "", short_summary: "", action_items: [{ owner: "V", task: "t1", due: null }, { owner: "V", task: "t2", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  expect(getActionItems(db, { offset: 1 })[0].task).toBe("t2");
});

test("relatedCalls ranks other calls by summary-vector cosine", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  writeEmbedMeta(db, e.model, e.dim);
  const seed = async (id: string, words: string) => { upsertTranscript(db, { ...callWith("x"), id, title: id }, "2026-05-29T00:00:00.000Z");
    const [v] = await e.embed([words], "document"); saveSummaryVector(db, id, v); };
  await seed("BILL", "billing payment invoice deposit");
  await seed("BILL2", "billing payment refund");      // close to BILL
  await seed("HIRE", "hiring interview offer salary"); // far from BILL
  const r = relatedCalls(db, "BILL", e, 5);
  expect(r[0].call_id).toBe("BILL2");                  // closest first
  expect(r.map((x) => x.call_id)).not.toContain("BILL"); // never itself
  expect(typeof r[0].similarity).toBe("number");
});

test("relatedCalls degrades gracefully on embed_meta dim/model mismatch (no crash, no wrong neighbors)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  writeEmbedMeta(db, e.model, e.dim); // index built at fake-1/64
  const seed = async (id: string, words: string) => { upsertTranscript(db, { ...callWith("x"), id, title: id }, "2026-05-29T00:00:00.000Z");
    const [v] = await e.embed([words], "document"); saveSummaryVector(db, id, v); };
  await seed("BILL", "billing payment invoice deposit");
  await seed("BILL2", "billing payment refund");
  // Config now disagrees with the index (e.g. EMBED_DIM changed without reindex).
  const mismatched = new FakeEmbedder("fake-1", 128);
  expect(relatedCalls(db, "BILL", mismatched, 5)).toEqual([]);     // dim mismatch → gated off
  const otherModel = new FakeEmbedder("fake-2", 64);
  expect(relatedCalls(db, "BILL", otherModel, 5)).toEqual([]);     // model mismatch → gated off
});

test("relatedCalls returns [] when no embedder is configured", () => {
  const db = openDb(":memory:"); migrate(db);
  expect(relatedCalls(db, "BILL", null, 5)).toEqual([]);
});

test("relatedCalls drops neighbours below minScore", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  writeEmbedMeta(db, e.model, e.dim);
  const seed = async (id: string, words: string) => { upsertTranscript(db, { ...callWith("x"), id, title: id }, "2026-05-29T00:00:00.000Z");
    const [v] = await e.embed([words], "document"); saveSummaryVector(db, id, v); };
  await seed("BILL", "billing payment invoice deposit");
  await seed("BILL2", "billing payment refund");
  await seed("HIRE", "hiring interview offer salary onboarding");
  const all = relatedCalls(db, "BILL", e, 5);
  expect(all.length).toBeGreaterThanOrEqual(2);
  // threshold BETWEEN the close neighbour (BILL2 ~0.58) and the far one (HIRE ~0)
  // so the filter is load-bearing: it must KEEP BILL2 and DROP HIRE (not just return []).
  const strict = relatedCalls(db, "BILL", e, 5, 0.4);
  expect(strict.map((r) => r.call_id)).toContain("BILL2");    // close neighbour retained
  expect(strict.map((r) => r.call_id)).not.toContain("HIRE"); // far one dropped
  expect(strict.every((r) => r.similarity >= 0.4)).toBe(true);
});

test("relatedCalls (no-arg minScore) keeps negative-cosine neighbours (old no-threshold behavior)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 4);
  writeEmbedMeta(db, e.model, e.dim);
  // Hand-crafted L2-normalized summary vectors; OPP is anti-correlated with SEED
  // (cosine = -1). FakeEmbedder's bag-of-words can't produce negatives, so we
  // write the vectors directly.
  const seed = (id: string, v: number[]) => {
    upsertTranscript(db, { ...callWith("x"), id, title: id }, "2026-05-29T00:00:00.000Z");
    saveSummaryVector(db, id, normalize(new Float32Array(v)));
  };
  seed("SEED", [1, 0, 0, 0]);
  seed("OPP", [-1, 0, 0, 0]);  // cosine to SEED = -1
  seed("ORTH", [0, 1, 0, 0]);  // cosine to SEED =  0
  // No-arg: must return ALL neighbours regardless of sign (old behavior).
  const all = relatedCalls(db, "SEED", e);
  expect(all.map((r) => r.call_id).sort()).toEqual(["OPP", "ORTH"]);
  const opp = all.find((r) => r.call_id === "OPP")!;
  expect(opp.similarity).toBeLessThan(0); // negative neighbour NOT dropped
  // Opt-in minScore=0 drops the negative-cosine neighbour.
  const nonNeg = relatedCalls(db, "SEED", e, 5, 0);
  expect(nonNeg.map((r) => r.call_id)).not.toContain("OPP");
});

test("searchWithinCall returns ranked passages within one call (semantic)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "intro hello team", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    { index: 1, text: "billing payment invoice details", speakerName: "V", speakerId: 1, startTime: 1, endTime: 2, sentiment: null },
    { index: 2, text: "goodbye", speakerName: "V", speakerId: 1, startTime: 2, endTime: 3, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  const r = await searchWithinCall(db, "C", "billing payment", { embedder: e, mode: "semantic", limit: 3, context: 0 });
  expect(r.passages.length).toBeGreaterThan(0);
  expect(r.passages[0].text).toContain("billing"); // the billing passage ranks first
});

test("searchWithinCall gates semantic search on both embed_meta model and dim", async () => {
  const db = openDb(":memory:"); migrate(db);
  const indexed = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment invoice", speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, indexed, {});

  let embedCalls = 0;
  const mismatchedDim = { model: "fake-1", dim: 128, embed: async (...args: Parameters<FakeEmbedder["embed"]>) => { embedCalls++; return indexed.embed(...args); } };
  const mismatchedModel = { model: "fake-2", dim: 64, embed: async (...args: Parameters<FakeEmbedder["embed"]>) => { embedCalls++; return indexed.embed(...args); } };

  const byDim = await searchWithinCall(db, "C", "billing", { embedder: mismatchedDim, mode: "auto", limit: 3, context: 0 });
  const byModel = await searchWithinCall(db, "C", "billing", { embedder: mismatchedModel, mode: "auto", limit: 3, context: 0 });

  expect(byDim.passages.map((p) => p.text)).toEqual(["Test User: billing payment invoice"]);
  expect(byModel.passages.map((p) => p.text)).toEqual(["Test User: billing payment invoice"]);
  expect(byDim.degraded).toBe(true);
  expect(byModel.degraded).toBe(true);
  expect(byDim.note).toBe("semantic unavailable; lexical only");
  expect(byModel.note).toBe("semantic unavailable; lexical only");
  expect(embedCalls).toBe(0);
});

test("searchWithinCall semantic: empty/punctuation-only query skips the embed (no API call, no noise)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment invoice details", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  // A throwing embedder would set degraded/note if the embed path were entered;
  // the empty/punctuation-only guard must skip it entirely.
  let embedCalls = 0;
  const counting = { model: "fake-1", dim: 64, embed: async (...args: Parameters<FakeEmbedder["embed"]>) => { embedCalls++; return e.embed(...args); } };
  const r = await searchWithinCall(db, "C", "  ?! ", { embedder: counting as any, mode: "semantic", limit: 3, context: 0 });
  expect(embedCalls).toBe(0);        // never embedded an empty/punctuation-only query
  expect(r.passages).toEqual([]);    // no semantic passages from noise
  expect(r.degraded).toBe(false);    // skipping is not degradation
});

test("searchWithinCall mode=auto surfaces semantic passages even when lexical centers fill the limit", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  // Two sentences contain the lexical token "alpha"; a third, semantically related
  // sentence ("billing payment") does NOT contain it. With limit=2, lexical centers
  // alone saturate the spec list — the semantic-only passage must still surface.
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "alpha topic one", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    { index: 1, text: "alpha topic two", speakerName: "V", speakerId: 1, startTime: 1, endTime: 2, sentiment: null },
    { index: 2, text: "billing payment invoice", speakerName: "V", speakerId: 1, startTime: 2, endTime: 3, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, e, {});
  // Query carries both a lexical token (alpha) and a semantic signal (billing payment).
  const r = await searchWithinCall(db, "C", "alpha billing payment", { embedder: e, mode: "auto", limit: 2, context: 0 });
  const joined = r.passages.map((p) => p.text).join("\n");
  expect(joined).toContain("billing"); // semantic-only passage is not discarded by the lexical cap
});

test("listSummaryItems flattens decisions / open_questions across calls", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", title: "C" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "C", { overview: "", short_summary: "", action_items: [], decisions: ["ship Monday", "drop feature X"], open_questions: ["who owns billing?"], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  expect(listSummaryItems(db, "decisions", {}).map((d) => d.text)).toEqual(["ship Monday", "drop feature X"]);
  const oq = listSummaryItems(db, "open_questions", {});
  expect(oq[0]).toMatchObject({ call_id: "C", title: "C", text: "who owns billing?" });
});

test("listSummaryItems filters by query substring (case-insensitive)", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", title: "C" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "C", { overview: "", short_summary: "", action_items: [], decisions: ["ship BILLING Monday", "drop feature X"], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  expect(listSummaryItems(db, "decisions", { query: "billing" }).map((d) => d.text)).toEqual(["ship BILLING Monday"]);
  expect(listSummaryItems(db, "decisions", { query: "zzz" })).toEqual([]);
});

test("getActionItems filters by query substring on the task", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", title: "C" }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "C", { overview: "", short_summary: "", action_items: [
    { owner: "V", task: "migrate VPAID player", due: null }, { owner: "V", task: "unrelated chore", due: null },
  ], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  expect(getActionItems(db, { query: "vpaid" }).map((i) => i.task)).toEqual(["migrate VPAID player"]);
});

test("listOwners aggregates action-item owners with task counts", () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C1", title: "C1" }, "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("x"), id: "C2", title: "C2" }, "2026-05-30T00:00:00.000Z");
  saveSummary(db, "C1", { overview: "", short_summary: "", action_items: [{ owner: "Test User", task: "a", due: null }, { owner: "Test User", task: "b", due: null }, { owner: "Dana Volk", task: "c", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  saveSummary(db, "C2", { overview: "", short_summary: "", action_items: [{ owner: "Test User", task: "d", due: null }], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-31T00:00:00.000Z");
  const o = listOwners(db, {});
  expect(o[0]).toEqual({ owner: "Test User", task_count: 3, call_count: 2 });
  expect(o.find((x) => x.owner === "Dana Volk")).toEqual({ owner: "Dana Volk", task_count: 1, call_count: 1 });
});

test("searchCalls degrades when the index was built by another embed provider", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "P", turns: [
    { index: 0, text: "billing payment invoice", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const voyage = Object.assign(new FakeEmbedder("shared-model", 64), { provider: "voyage" });
  await indexCalls(db, voyage, {});

  let embedCalls = 0;
  const openai = Object.assign(new FakeEmbedder("shared-model", 64), {
    provider: "openai",
    embed: async (texts: string[]) => { embedCalls++; return voyage.embed(texts, "query"); },
  });

  const r = await searchCalls(db, { query: "billing", mode: "semantic" }, { embedder: openai });

  // Identical model/dim from different providers do not represent the same index.
  expect(r.degraded).toBe(true);
  expect(r.note).toContain("model/provider mismatch");
  expect(embedCalls).toBe(0);
  expect(r.hits.map((h) => h.call_id)).toEqual(["P"]); // lexical search still works
});

function chatSeed() {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "CH", title: "Design sync", meetingDate: "2026-10-01T09:00:00.000Z", duration: 5,
    speakers: [{ id: 1, name: "Anna Test" }, { id: 2, name: "Boris Test" }],
    turns: [
      { index: 0, text: "Let us look at the mockup.", speakerId: 1, speakerName: "Anna Test", startTime: 0, endTime: 2, sentiment: null },
      { index: 1, text: "https://example.com/mockup", speakerId: 1, speakerName: "Anna Test", startTime: 3, endTime: 3, sentiment: null, kind: "chat" },
      { index: 2, text: "second link https://example.com/spec", speakerId: 1, speakerName: "Anna Test", startTime: 4, endTime: 4, sentiment: null, kind: "chat" },
      { index: 3, text: "It is the second column.", speakerId: 1, speakerName: "Anna Test", startTime: 5, endTime: 7, sentiment: null },
      { index: 4, text: "can you send it to me only", speakerId: 2, speakerName: "Boris Test", startTime: 8, endTime: 8, sentiment: null, kind: "chat_private" },
    ],
  }), "2026-10-02T00:00:00.000Z");
  return db;
}

test("getTranscript carries kind, and groupIntoTurns never merges a chat message with speech or another message", () => {
  const db = chatSeed();
  expect(getTranscript(db, "CH").map((s) => [s.idx, s.kind])).toEqual([[0, null], [1, "chat"], [2, "chat"], [3, null], [4, "chat_private"]]);
  const turns = groupIntoTurns(getTranscript(db, "CH"));
  expect(turns.map((t) => [t.speaker_name, t.kind, t.text])).toEqual([
    ["Anna Test", null, "Let us look at the mockup."],
    ["Anna Test", "chat", "https://example.com/mockup"],
    ["Anna Test", "chat", "second link https://example.com/spec"],
    ["Anna Test", null, "It is the second column."],
    ["Boris Test", "chat_private", "can you send it to me only"],
  ]);
  // Speech of one speaker still merges across a chat-free stretch.
  const speech = groupIntoTurns(getTranscript(db, "CH").filter((s) => s.kind === null));
  expect(speech.map((t) => t.text)).toEqual(["Let us look at the mockup. It is the second column."]);
});

test("passages label chat lines, so search answers who typed what", async () => {
  const db = chatSeed();
  const [p] = buildPassagesForCall(db, "CH", [{ idxFrom: 0, idxTo: 4 }], 0, 1);
  expect(p!.text).toBe([
    "Anna Test: Let us look at the mockup.",
    "Anna Test (chat): https://example.com/mockup",
    "Anna Test (chat): second link https://example.com/spec",
    "Anna Test: It is the second column.",
    "Boris Test (private chat): can you send it to me only",
  ].join("\n"));
  const within = await searchWithinCall(db, "CH", "spec", { mode: "lexical" });
  expect(within.passages.some((x) => x.text.includes("Anna Test (chat): second link https://example.com/spec"))).toBe(true);
});
