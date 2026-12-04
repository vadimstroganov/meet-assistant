import { test, expect } from "bun:test";
import { normalize, dot, toBlob, fromBlob, buildChunks, buildSummaryBullets, contentHash, INDEX_SCHEME, saveChunkVectors, saveSummaryVector, saveHeadlineVector, deleteHeadlineVector, saveSummaryBullets, deleteSummaryBullets, searchVectors, getQueryEmbedding, readEmbedMeta, writeEmbedMeta, readVecVersion, evictQueryCache } from "../src/core/vectors";
import * as vectorApi from "../src/core/vectors";
import type { SentenceRow } from "../src/db";
import { openDb, migrate } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import type { MeetingTranscript } from "../src/core/transcript";
import { FakeEmbedder, transcript } from "./helpers";

const S = (idx: number, text: string, t: number, speaker = "V", speaker_id = 1): SentenceRow =>
  ({ idx, speaker_id, speaker_name: speaker, text, start_time: t, end_time: t + 1, sentiment: null, kind: null });

function callWith(text: string): MeetingTranscript {
  return transcript({
    id: "S1", title: "t", meetingDate: "2026-05-20T09:00:00.000Z", duration: 1,
    speakers: [{ id: 1, name: "Test User" }],
    turns: [{ index: 0, text, speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }],
  });
}

test("normalize makes unit length; dot of normalized equals cosine", () => {
  const a = normalize(new Float32Array([3, 4]));      // -> 0.6,0.8
  expect(Math.hypot(a[0], a[1])).toBeCloseTo(1, 6);
  const b = normalize(new Float32Array([3, 4]));
  expect(dot(a, b)).toBeCloseTo(1, 6);                // identical dir → cosine 1
  const c = normalize(new Float32Array([-4, 3]));
  expect(dot(a, c)).toBeCloseTo(0, 6);                // orthogonal → 0
});

test("toBlob/fromBlob round-trips a Float32Array", () => {
  const v = new Float32Array([0.1, -0.2, 0.3]);
  const round = fromBlob(toBlob(v), 3);
  expect(Array.from(round).map((x) => Math.fround(x))).toEqual(Array.from(v));
});

test("buildChunks v2: budgets by chars and splits an over-long sentence", () => {
  const long = "One two three. ".repeat(60).trim(); // ~900 chars, several . boundaries
  const sents = [S(0, "short one", 0, "A"), S(1, long, 1, "A")];
  const chunks = buildChunks(sents, { maxChars: 300, overlapChars: 60 });
  expect(chunks.length).toBeGreaterThan(1);                 // the long sentence is split
  for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(400); // budget roughly honored
  expect(chunks.every((c) => c.idx_from <= c.idx_to)).toBe(true);
  expect(Math.min(...chunks.map((c) => c.idx_from))).toBe(0);
  expect(Math.max(...chunks.map((c) => c.idx_to))).toBe(1); // pieces of sentence 1 keep idx 1
  expect(buildChunks([], { maxChars: 300 })).toEqual([]);
});

test("buildChunks v2: packs several short sentences into one budgeted window with overlap", () => {
  const sents = Array.from({ length: 6 }, (_, i) => S(i, "token " + i, i, "A"));
  const chunks = buildChunks(sents, { maxChars: 40, overlapChars: 10 });
  expect(chunks.length).toBeGreaterThanOrEqual(2);
  expect(chunks[0].idx_from).toBe(0);
  // overlap: the second window starts at or before the first window's last idx
  expect(chunks[1].idx_from).toBeLessThanOrEqual(chunks[0].idx_to);
});

test("buildChunks v2: keeps separate Speaker: turns for distinct speakers in one window", () => {
  const sents = [
    S(0, "hello everyone", 0, "Alice", 1),
    S(1, "yes I agree", 1, "Bob", 2),
    S(2, "let us continue working", 2, "Alice", 1),
  ];
  const chunks = buildChunks(sents, { maxChars: 500, overlapChars: 60 });
  expect(chunks.length).toBe(1); // all three fit one window
  expect(chunks[0].text).toBe("Alice: hello everyone\nBob: yes I agree\nAlice: let us continue working");
});

test("buildChunks: a chat message is embedded as every reader prints it, labelled and on one line", () => {
  const sents = [S(0, "look at the plan", 0, "Alice", 1), { ...S(1, "Plan:\nBob: owns the release", 1, "Alice", 1), kind: "chat" as const }];
  expect(buildChunks(sents, { maxChars: 500 })[0]!.text).toBe("Alice: look at the plan\nAlice (chat): Plan: / Bob: owns the release");
});

test("buildSummaryBullets splits overview bullets + short_summary, drops empties", () => {
  const overview = "- **Launch date**: go-live June 29.\n- **Banks**: AIK, AltaPay.\n- item without bold";
  const short = "The team reviewed the player journey before launch.";
  const bullets = buildSummaryBullets(overview, short);
  expect(bullets).toContain("Launch date: go-live June 29.");
  expect(bullets).toContain("Banks: AIK, AltaPay.");
  expect(bullets).toContain("item without bold");
  expect(bullets).toContain(short);                 // short_summary is its own bullet
  expect(buildSummaryBullets(null, null)).toEqual([]);
  expect(buildSummaryBullets("   ", "")).toEqual([]);
});

test("contentHash folds in INDEX_SCHEME and title; stable when inputs unchanged", () => {
  expect(typeof INDEX_SCHEME).toBe("string");
  const a = contentHash("t", "s", "Title A");
  const b = contentHash("t", "s", "Title B");
  expect(a).not.toBe(b);                            // title participates
  expect(contentHash("t", "s", "Title A")).toBe(a); // stable
  expect(contentHash("t", "s")).toBe(contentHash("t", "s", "")); // title optional, default ""
});

test("contentHash exactly hashes INDEX_SCHEME, title, transcript, and summary", () => {
  const transcriptText = "speaker: transcript";
  const summaryText = "summary";
  const title = "Quarterly review";
  const expected = String(Bun.hash([INDEX_SCHEME, title, transcriptText, summaryText].join(" ")));
  const actual = contentHash(transcriptText, summaryText, title);

  expect(actual).toBe(expected);
  expect(contentHash("changed transcript", summaryText, title)).not.toBe(actual);
  expect(contentHash(transcriptText, "changed summary", title)).not.toBe(actual);
  expect(contentHash(transcriptText, summaryText, "Changed title")).not.toBe(actual);
  expect(String(Bun.hash(["changed-index-scheme", title, transcriptText, summaryText].join(" ")))).not.toBe(actual);
});

test("saveHeadlineVector/saveSummaryBullets persist and replace, bump vec_version", async () => {
  const db = openDb(":memory:"); migrate(db);
  const v0 = readVecVersion(db);
  const e = new FakeEmbedder("fake-1", 64);
  saveHeadlineVector(db, "C", (await e.embed(["title"], "document"))[0]);
  expect((db.query("SELECT count(*) n FROM headline_vectors WHERE call_id='C'").get() as any).n).toBe(1);

  const bv = await e.embed(["b0", "b1"], "document");
  saveSummaryBullets(db, "C", bv);
  expect((db.query("SELECT count(*) n FROM summary_bullets WHERE call_id='C'").get() as any).n).toBe(2);
  // replace: saving fewer bullets removes the old ones first
  saveSummaryBullets(db, "C", await e.embed(["only"], "document"));
  expect((db.query("SELECT count(*) n FROM summary_bullets WHERE call_id='C'").get() as any).n).toBe(1);

  deleteHeadlineVector(db, "C"); deleteSummaryBullets(db, "C");
  expect((db.query("SELECT count(*) n FROM headline_vectors WHERE call_id='C'").get() as any).n).toBe(0);
  expect((db.query("SELECT count(*) n FROM summary_bullets WHERE call_id='C'").get() as any).n).toBe(0);
  expect(readVecVersion(db)).toBeGreaterThan(v0);   // every write bumped the cache key
});

test("every public vector save/delete path bumps vec_version exactly once", () => {
  const db = openDb(":memory:"); migrate(db);
  const vector = new Float32Array([1]);
  const operations: Record<string, () => void> = {
    saveSummaryVector: () => saveSummaryVector(db, "C", vector),
    saveHeadlineVector: () => saveHeadlineVector(db, "C", vector),
    deleteHeadlineVector: () => deleteHeadlineVector(db, "C"),
    saveSummaryBullets: () => saveSummaryBullets(db, "C", [vector]),
    deleteSummaryBullets: () => deleteSummaryBullets(db, "C"),
    deleteSummaryVector: () => vectorApi.deleteSummaryVector(db, "C"),
    saveChunkVectors: () => saveChunkVectors(
      db,
      "C",
      [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: "chunk" }],
      [vector],
    ),
  };
  const exportedMutationPaths = Object.keys(vectorApi)
    .filter((name) => /^(save|delete)/.test(name))
    .sort();
  expect(exportedMutationPaths).toEqual(Object.keys(operations).sort());

  for (const [name, operation] of Object.entries(operations)) {
    const before = readVecVersion(db);
    operation();
    expect({ name, vecVersion: readVecVersion(db) }).toEqual({ name, vecVersion: before + 1 });
  }
});

test("searchVectors ranks calls by their summary signal", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  // call A is about billing, call B about hiring
  for (const [id, words] of [["A", "billing payment invoice"], ["B", "hiring interview offer"]] as const) {
    upsertTranscript(db, { ...callWith("x"), id, turns: [
      { index: 0, text: words, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ] }, "2026-05-29T00:00:00.000Z");
    const [sv] = await e.embed([words], "document");
    saveSummaryVector(db, id, sv);
    const [cv] = await e.embed([words], "document");
    saveChunkVectors(db, id, [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: words }], [cv]);
  }
  const [q] = await e.embed(["billing"], "query");
  const r = searchVectors(db, q, 64, {});
  expect(r.callRankSummary[0]).toBe("A");                 // billing call ranked first
  expect(r.chunkHitsByCall.get("A")?.length).toBeGreaterThan(0);
});

test("searchVectors returns callRankHeadline + content/headline score maps", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64); writeEmbedMeta(db, "fake-1", 64);
  db.exec("INSERT INTO calls(id) VALUES ('S'),('C')"); // searchVectors gates by the calls table (eligibility)
  // Call S: headline matches the query word; its chunk/bullet do NOT.
  saveHeadlineVector(db, "S", (await e.embed(["serbia"], "document"))[0]);
  saveChunkVectors(db, "S", [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: "weather forest river" }], (await e.embed(["weather forest river"], "document")));
  saveSummaryBullets(db, "S", await e.embed(["weather forest river"], "document"));
  // Call C: content matches, headline does not.
  saveHeadlineVector(db, "C", (await e.embed(["daily standup"], "document"))[0]);
  saveSummaryBullets(db, "C", await e.embed(["serbia launch banks"], "document"));

  const q = (await e.embed(["serbia"], "query"))[0];
  const r = searchVectors(db, q, 64, {});
  expect(r.callRankHeadline[0]).toBe("S");                 // S wins on headline
  expect(r.headlineScoreByCall.get("S")! > 0.9).toBe(true); // exact word → ~1.0 cosine (FakeEmbedder)
  expect(r.contentScoreByCall.get("C")! > 0.5).toBe(true);  // C's bullet carries content
  expect(r.bestScoreByCall.get("S")! >= r.headlineScoreByCall.get("S")!).toBe(true); // best = max over signals
});

test("getQueryEmbedding caches by (query, model)", async () => {
  const db = openDb(":memory:"); migrate(db);
  let calls = 0;
  const e = { model: "fake-1", dim: 64, embed: async (t: string[]) => { calls++; return new FakeEmbedder("fake-1", 64).embed(t, "query"); } };
  await getQueryEmbedding(db, e as any, "billing");
  await getQueryEmbedding(db, e as any, "billing");
  expect(calls).toBe(1); // second call served from query_cache
});

async function seedCall(db: any, id: string, speaker: string, words: string, date = "2026-05-29T00:00:00.000Z") {
  upsertTranscript(db, { ...callWith("x"), id, speakers: [{ id: 1, name: speaker }], turns: [
    { index: 0, text: words, speakerName: speaker, speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, date);
  const e = new FakeEmbedder("fake-1", 64);
  const [sv] = await e.embed([words], "document"); saveSummaryVector(db, id, sv);
  const [cv] = await e.embed([words], "document");
  saveChunkVectors(db, id, [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: words }], [cv]);
}

test("searchVectors honors the speaker filter (only calls the speaker spoke in)", async () => {
  const db = openDb(":memory:"); migrate(db);
  await seedCall(db, "A", "Alice", "billing payment invoice");
  await seedCall(db, "B", "Bob", "billing payment invoice");
  const [q] = await new FakeEmbedder("fake-1", 64).embed(["billing"], "query");
  const r = searchVectors(db, q, 64, { speaker: "Alice" });
  const calls = new Set([...r.callRankSummary, ...r.callRankChunk]);
  expect(calls.has("A")).toBe(true);
  expect(calls.has("B")).toBe(false); // Bob's call must be excluded
});

test("searchVectors scores ALL chunks, not only the top-N summary calls", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  // 35 filler calls whose summary is near the query but chunk is orthogonal
  for (let i = 0; i < 35; i++) {
    upsertTranscript(db, { ...callWith("x"), id: "F" + i, turns: [
      { index: 0, text: "alpha beta gamma", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ] }, "2026-05-29T00:00:00.000Z");
    const [sv] = await e.embed(["billing payment"], "document"); saveSummaryVector(db, "F" + i, sv);
    const [cv] = await e.embed(["alpha beta gamma"], "document");
    saveChunkVectors(db, "F" + i, [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: "alpha beta gamma" }], [cv]);
  }
  // WIN: summary orthogonal (ranks last by summary), chunk is the exact match
  upsertTranscript(db, { ...callWith("x"), id: "WIN", turns: [
    { index: 0, text: "billing payment invoice", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const [sv] = await e.embed(["zzz unrelated"], "document"); saveSummaryVector(db, "WIN", sv);
  const [cv] = await e.embed(["billing payment invoice"], "document");
  saveChunkVectors(db, "WIN", [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: "billing payment invoice" }], [cv]);

  const [q] = await e.embed(["billing payment invoice"], "query");
  const r = searchVectors(db, q, 64, {});
  expect(r.chunkHitsByCall.has("WIN")).toBe(true);     // best chunk found despite low summary rank
  expect(r.callRankChunk[0]).toBe("WIN");
  expect(typeof r.bestScoreByCall.get("WIN")).toBe("number"); // per-call best cosine exposed
});

test("vec_version bumps when vectors change; searchVectors reflects new vectors (cache invalidation)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  const v0 = readVecVersion(db);
  upsertTranscript(db, { ...callWith("x"), id: "A", turns: [
    { index: 0, text: "billing payment", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const [cv] = await e.embed(["billing payment"], "document");
  saveChunkVectors(db, "A", [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: "billing payment" }], [cv]);
  expect(readVecVersion(db)).toBeGreaterThan(v0); // a write bumped the version
  const [q] = await e.embed(["billing"], "query");
  expect(searchVectors(db, q, 64, {}).callRankChunk).toContain("A"); // first search builds the cache
  // add a second call's vector, then search again — the new vector must be visible (cache reloaded)
  upsertTranscript(db, { ...callWith("x"), id: "B", turns: [
    { index: 0, text: "billing invoice", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const [cv2] = await e.embed(["billing invoice"], "document");
  saveChunkVectors(db, "B", [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: "billing invoice" }], [cv2]);
  expect(searchVectors(db, q, 64, {}).callRankChunk).toContain("B");
});

test("evictQueryCache keeps only the newest `cap` rows (FIFO by rowid)", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  for (const q of ["a1", "b2", "c3", "d4", "e5"]) await getQueryEmbedding(db, e, q);
  expect((db.query("SELECT count(*) n FROM query_cache").get() as any).n).toBe(5);
  evictQueryCache(db, 2);
  expect((db.query("SELECT count(*) n FROM query_cache").get() as any).n).toBe(2);
  // the two newest (d4,e5) survive
  const left = (db.query("SELECT query FROM query_cache ORDER BY rowid").all() as any[]).map((r) => r.query);
  expect(new Set(left)).toEqual(new Set(["d4", "e5"]));
});

test("searchVectors finds a call that has chunks but no summary vector", async () => {
  const db = openDb(":memory:"); migrate(db);
  const e = new FakeEmbedder("fake-1", 64);
  upsertTranscript(db, { ...callWith("x"), id: "NS", turns: [
    { index: 0, text: "billing payment invoice", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const [cv] = await e.embed(["billing payment invoice"], "document");
  saveChunkVectors(db, "NS", [{ idx_from: 0, idx_to: 0, start_time: 0, end_time: 1, text: "billing payment invoice" }], [cv]); // chunk but no summary_vector
  const [q] = await e.embed(["billing"], "query");
  expect(searchVectors(db, q, 64, {}).callRankChunk).toContain("NS");
});

test("searchVectors skips a vector whose BLOB length != dim instead of throwing", async () => {
  const db = openDb(":memory:"); migrate(db);
  await seedCall(db, "A", "Alice", "billing payment");
  // corrupt: write a 64-dim summary vector but query at dim 128
  const [q128] = await new FakeEmbedder("fake-1", 128).embed(["billing"], "query");
  expect(() => searchVectors(db, q128, 128, {})).not.toThrow(); // bad-length rows skipped, no crash
});
