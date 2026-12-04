import { test, expect } from "bun:test";
import { openDb, migrate } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { saveSummary, searchCalls, setHidden } from "../src/core/queries";
import type { MeetingTranscript } from "../src/core/transcript";
import { getPendingIndex, identityMismatch, indexCalls, indexSkipKey } from "../src/indexer";
import { metaMatchesEmbedder, readEmbedMeta, writeEmbedMeta } from "../src/core/vectors";
import { EmbedError, makeEmbedder } from "../src/embed";
import { FakeEmbedder, testConfig, transcript } from "./helpers";

function callWith(text: string): MeetingTranscript {
  return transcript({
    id: "S1", title: "t", meetingDate: "2026-05-20T09:00:00.000Z", duration: 1,
    speakers: [{ id: 1, name: "Test User" }],
    turns: [{ index: 0, text, speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1, sentiment: null }],
  });
}

test("indexCalls embeds chunks + summary, sets indexed_at, writes embed_meta", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "IX1", turns: [
    { index: 0, text: "billing discussion", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    { index: 1, text: "more billing", speakerName: "V", speakerId: 1, startTime: 1, endTime: 2, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "IX1", { overview: "billing", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: ["billing"] }, "m", "2026-05-30T00:00:00.000Z");

  expect(getPendingIndex(db).length).toBe(1);
  const report = await indexCalls(db, new FakeEmbedder("fake-1", 64), {});
  expect(report.ok).toBe(1);
  expect((db.query("SELECT count(*) n FROM chunks WHERE call_id='IX1'").get() as any).n).toBeGreaterThan(0);
  expect((db.query("SELECT count(*) n FROM summary_vectors WHERE call_id='IX1'").get() as any).n).toBe(1);
  expect(readEmbedMeta(db)).toEqual({ model: "fake-1", dim: 64, provider: null }); // FakeEmbedder does not name a provider
  expect(getPendingIndex(db).length).toBe(0); // indexed_at now set
});

test("indexCalls wipes old vectors and reindexes when the embed model/dim changes and the rebuild is allowed", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, new FakeEmbedder("model-A", 64), {});
  expect((db.query("SELECT count(*) n FROM chunks").get() as any).n).toBeGreaterThan(0);

  // switch model+dim; without --force, only the (already-fresh) call would be skipped — but a model change must full-reindex
  const rep = await indexCalls(db, new FakeEmbedder("model-B", 128), { reindex: true });
  expect(rep.ok).toBe(1);
  expect((db.query("SELECT model, dim FROM embed_meta WHERE id=1").get() as any)).toEqual({ model: "model-B", dim: 128 });
  // every stored vector is now 128-dim (512 bytes), none left at 64-dim (256 bytes)
  const lens = (db.query("SELECT DISTINCT length(embedding) n FROM chunks").all() as any[]).map((r) => r.n);
  expect(lens).toEqual([512]);
  // and semantic search works end-to-end at the new dim (no throw / no degrade)
  const r = await searchCalls(db, { query: "billing payment", mode: "semantic", minScore: 0 }, { embedder: new FakeEmbedder("model-B", 128) });
  expect(r.degraded).toBe(false);
});

test("indexCalls skips re-embedding when transcript+summary content is unchanged", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  let calls = 0;
  const e = { model: "fake-1", dim: 64, embed: async (t: string[]) => { calls++; return new FakeEmbedder("fake-1", 64).embed(t, "document"); } };
  await indexCalls(db, e as any, {});
  const after1 = calls;
  // simulate a re-sync that bumps synced_at but does not change content
  db.exec("UPDATE calls SET synced_at='2026-05-30T00:00:00.000Z', indexed_at='2026-05-29T00:00:00.000Z' WHERE id='C'");
  const report2 = await indexCalls(db, e as any, {});
  expect(calls).toBe(after1); // no new embed calls — content hash matched
  expect(report2.ok).toBe(1); // an already-up-to-date call counts as ok (fast-pathed), not failed/skipped
});

test("indexCalls embeds call by call, in requests of at most embed_max_batch texts", async () => {
  const db = openDb(":memory:"); migrate(db);
  for (let i = 0; i < 5; i++)
    upsertTranscript(db, { ...callWith("x"), id: "C" + i, turns: [
      { index: 0, text: "billing payment " + i, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ] }, "2026-05-29T00:00:00.000Z");
  const sizes: number[] = [];
  const e = { model: "fake-1", dim: 64, embed: async (t: string[]) => { sizes.push(t.length); return new FakeEmbedder("fake-1", 64).embed(t, "document"); } };
  const rep = await indexCalls(db, e as any, {});
  expect(rep.ok).toBe(5);
  // a fresh index probes its identity first; then one request per call: 1 chunk + 1 headline ("t"), no summary yet
  expect(sizes).toEqual([1, 2, 2, 2, 2, 2]);
  db.exec("UPDATE calls SET indexed_at = NULL, indexed_hash = NULL");
  sizes.length = 0;
  await indexCalls(db, e as any, { maxBatch: 1 });
  expect(sizes).toEqual(new Array(10).fill(1));
});

test("indexCalls records a failing call and stops, writing nothing half-way", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  writeEmbedMeta(db, "fake-1", 64); // an identity that indexed before: no probe
  const throwing = { model: "fake-1", dim: 64, embed: async () => { throw new Error("network down"); } };
  const rep = await indexCalls(db, throwing as any, {});
  expect(rep.failed).toBe(1);
  expect(rep.errors[0].error).toMatch(/network down/);
  expect(rep.stopped).toEqual({ kind: "unavailable", message: "network down" });
  expect((db.query("SELECT count(*) n FROM chunks").get() as any).n).toBe(0); // nothing half-written
  expect((db.query("SELECT indexed_at FROM calls WHERE id='C'").get() as any).indexed_at).toBeNull();
});

test("indexCalls commits each finished call: a failure keeps the earlier calls and the failing call's old index", async () => {
  const db = openDb(":memory:"); migrate(db);
  for (let i = 0; i < 4; i++) {
    upsertTranscript(db, { ...callWith("x"), id: "C" + i, title: "Title " + i, meetingDate: `2026-05-2${i}T09:00:00.000Z`, turns: [
      { index: 0, text: "original transcript " + i, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ] }, "2026-05-29T00:00:00.000Z");
  }
  await indexCalls(db, new FakeEmbedder("fake-1", 64), {}, () => new Date("2026-05-30T00:00:00.000Z"));
  const vectorsOf = (id: string) => db.query("SELECT hex(embedding) e FROM chunks WHERE call_id = ?").all(id);
  const before = Object.fromEntries(["C0", "C1", "C2", "C3"].map((id) => [id, vectorsOf(id)]));
  const stateBefore = db.query("SELECT id, indexed_at, indexed_hash FROM calls ORDER BY id").all() as { id: string }[];
  const metaBefore = db.query("SELECT model, dim FROM embed_meta WHERE id=1").get();

  db.exec("UPDATE sentences SET text = text || ' changed'; UPDATE calls SET synced_at='2026-05-31T00:00:00.000Z'");
  let requests = 0;
  const failingEmbedder = {
    model: "fake-1", dim: 64,
    embed: async (texts: string[]) => {
      requests++;
      if (requests === 2) throw new EmbedError("Voyage API 429: slow down", "rate_limited", 429, 60_000);
      return new FakeEmbedder("fake-1", 64).embed(texts, "document");
    },
  };
  const report = await indexCalls(db, failingEmbedder, {}, () => new Date("2026-06-01T00:00:00.000Z"));
  // newest first: C3 done, C2 failed, C1 and C0 not attempted
  expect(requests).toBe(2);
  expect({ ok: report.ok, total: report.total, failed: report.failed }).toEqual({ ok: 1, total: 4, failed: 1 });
  expect(report.stopped).toEqual({ kind: "rate_limited", message: "Voyage API 429: slow down", retryAfterMs: 60_000 });
  expect(vectorsOf("C3")).not.toEqual(before.C3);
  for (const id of ["C2", "C1", "C0"]) expect(vectorsOf(id)).toEqual(before[id]);
  const stateAfter = db.query("SELECT id, indexed_at, indexed_hash FROM calls ORDER BY id").all() as { id: string; indexed_at: string }[];
  expect(stateAfter.find((r) => r.id === "C3")!.indexed_at).toBe("2026-06-01T00:00:00.000Z");
  expect(stateAfter.filter((r) => r.id !== "C3") as unknown[]).toEqual(stateBefore.filter((r) => r.id !== "C3"));
  expect(db.query("SELECT model, dim FROM embed_meta WHERE id=1").get()).toEqual(metaBefore);
  // the next run picks up where this one stopped
  const resumed = await indexCalls(db, new FakeEmbedder("fake-1", 64), {}, () => new Date("2026-06-02T00:00:00.000Z"));
  expect(resumed).toMatchObject({ ok: 3, total: 3, failed: 0 });
});

test("a rejected key stops the run at the probe; once the identity has indexed, one call's refused input is skipped", async () => {
  const db = openDb(":memory:"); migrate(db);
  const add = (id: string, text: string, synced: string) => upsertTranscript(db, { ...callWith("x"), id, meetingDate: id === "A" ? "2026-05-21T00:00:00.000Z" : "2026-05-20T00:00:00.000Z", turns: [
    { index: 0, text, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, synced);
  for (const id of ["A", "B"]) add(id, "text " + id, "2026-05-29T00:00:00.000Z");
  const rejected = { model: "fake-1", dim: 64, embed: async () => { throw new EmbedError("Voyage API 401: invalid key", "key_rejected", 401); } };
  const r1 = await indexCalls(db, rejected, {});
  expect(r1).toMatchObject({ ok: 0, failed: 0, total: 2, stopped: { kind: "key_rejected" } });
  expect(await indexCalls(db, new FakeEmbedder("fake-1", 64), {}, () => new Date("2026-05-30T00:00:00.000Z"))).toMatchObject({ ok: 2 });

  // new content for both; the embedder refuses A's input (400) but has indexed before: A is skipped, B goes on
  for (const id of ["A", "B"]) add(id, "new text " + id, "2026-05-31T00:00:00.000Z");
  let n = 0;
  const oneBad = { model: "fake-1", dim: 64, embed: async (t: string[]) => {
    if (n++ === 0) throw new EmbedError("Voyage API 400: input too long", "bad_request", 400);
    return new FakeEmbedder("fake-1", 64).embed(t, "document");
  } };
  const r2 = await indexCalls(db, oneBad, { fingerprint: "fp-1", maxBatch: 128 }, () => new Date("2026-06-01T00:00:00.000Z"));
  expect(r2).toMatchObject({ ok: 1, failed: 1, total: 2 });
  expect(r2.stopped).toBeUndefined();
  // the refused call waits until its content or the configuration it was refused under changes
  expect(getPendingIndex(db, { skipKey: indexSkipKey("fp-1", 128) })).toEqual([]);
  expect(getPendingIndex(db)).toEqual([]);
  expect(getPendingIndex(db, { skipKey: indexSkipKey("fp-1", 32) })).toEqual(["A"]); // a smaller embed_max_batch
  expect(getPendingIndex(db, { skipKey: indexSkipKey("fp-2", 128) })).toEqual(["A"]); // another key, model or endpoint
  const r3 = await indexCalls(db, new FakeEmbedder("fake-1", 64), { fingerprint: "fp-1", maxBatch: 32 }, () => new Date("2026-06-02T00:00:00.000Z"));
  expect(r3).toMatchObject({ ok: 1, failed: 0, total: 1 });
});

test("a fresh index: a 400 from a bad model stops at the probe and marks nothing; the fixed config indexes everything", async () => {
  const db = openDb(":memory:"); migrate(db);
  for (const id of ["A", "B", "C"]) upsertTranscript(db, { ...callWith("x"), id, turns: [
    { index: 0, text: "billing " + id, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  expect(readEmbedMeta(db)).toBeNull();
  let requests = 0;
  const typo = { model: "voyage-44", dim: 64, provider: "voyage", embed: async () => { requests++; throw new EmbedError("Voyage API 400: model voyage-44 not found", "bad_request", 400); } };
  for (let pass = 0; pass < 3; pass++) {
    const report = await indexCalls(db, typo, { limit: 50 });
    expect(report).toMatchObject({ ok: 0, failed: 0, total: 3, stopped: { kind: "probe_failed" } });
    expect(report.stopped?.message).toContain("check embed_model");
  }
  expect(requests).toBe(3); // one probe per run, no call attempted
  expect(getPendingIndex(db).sort()).toEqual(["A", "B", "C"]);
  expect(readEmbedMeta(db)).toBeNull();

  // the probe passes but the first call's request is refused (a batch over the provider's cap): not the call's fault
  // before this identity indexed anything, so the run stops instead of marking the corpus done
  const capped = { model: "voyage-4", dim: 64, provider: "voyage", embed: async (t: string[]) => {
    if (t.length > 1) throw new EmbedError("Voyage API 400: too many inputs", "bad_request", 400);
    return new FakeEmbedder("voyage-4", 64).embed(t, "document");
  } };
  const stopped = await indexCalls(db, capped, {});
  expect(stopped).toMatchObject({ ok: 0, failed: 1, stopped: { kind: "bad_request" } });
  expect(stopped.stopped?.message).toContain("embed_max_batch");
  expect(getPendingIndex(db).sort()).toEqual(["A", "B", "C"]);

  const fixed = Object.assign(new FakeEmbedder("voyage-4", 64), { provider: "voyage" });
  expect(await indexCalls(db, fixed, {})).toMatchObject({ ok: 3, failed: 0, total: 3 });
  expect(readEmbedMeta(db)).toEqual({ model: "voyage-4", dim: 64, provider: "voyage" });
  expect(getPendingIndex(db)).toEqual([]);
});

test("a cancelled run stops between requests and says so; what it finished stays", async () => {
  const db = openDb(":memory:"); migrate(db);
  for (const id of ["A", "B", "C"]) upsertTranscript(db, { ...callWith("x"), id, meetingDate: `2026-05-2${id === "A" ? 3 : id === "B" ? 2 : 1}T00:00:00.000Z`, turns: [
    { index: 0, text: "billing " + id, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  writeEmbedMeta(db, "fake-1", 64);
  const stop = new AbortController();
  let beats = 0;
  const embedder = { model: "fake-1", dim: 64, embed: async (t: string[], k: "query" | "document", o?: { signal?: AbortSignal }) => {
    expect(o?.signal).toBe(stop.signal);
    return new FakeEmbedder("fake-1", 64).embed(t, k);
  } };
  const report = await indexCalls(db, embedder, { signal: stop.signal, onCall: () => { if (++beats === 2) stop.abort(); } });
  expect(report).toMatchObject({ ok: 1, failed: 0, total: 3, interrupted: true });
  expect(report.stopped).toBeUndefined();
  expect(getPendingIndex(db)).toEqual(["B", "C"]);
});

test("a changed identity wipes the index only after a probe embed with the new identity succeeded", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const voyage = Object.assign(new FakeEmbedder("voyage-4", 64), { provider: "voyage" });
  await indexCalls(db, voyage, {});
  const chunks = db.query("SELECT hex(embedding) e FROM chunks").all();
  // a typo in embed_model: the new model does not exist
  const typo = { model: "voyage-44", dim: 64, provider: "voyage", embed: async () => { throw new EmbedError("Voyage API 400: model voyage-44 not found", "bad_request", 400); } };
  const report = await indexCalls(db, typo, { force: true, reindex: true });
  expect(report.stopped?.kind).toBe("probe_failed");
  expect(report.stopped?.message).toContain("the index was kept");
  expect(db.query("SELECT hex(embedding) e FROM chunks").all()).toEqual(chunks);
  expect(readEmbedMeta(db)).toEqual({ model: "voyage-4", dim: 64, provider: "voyage" });
  // a wrong dimension from the probe is refused just the same
  const wrongDim = { model: "voyage-4", dim: 128, provider: "voyage", embed: (t: string[]) => new FakeEmbedder("voyage-4", 32).embed(t, "document") };
  expect((await indexCalls(db, wrongDim, { reindex: true })).stopped?.kind).toBe("probe_failed");
  expect(db.query("SELECT hex(embedding) e FROM chunks").all()).toEqual(chunks);
});

test("a changed identity is never rebuilt unasked, and never for one call: no request, no wipe", async () => {
  const db = openDb(":memory:"); migrate(db);
  for (const id of ["A", "B"]) {
    upsertTranscript(db, { ...callWith("x"), id, turns: [
      { index: 0, text: `billing payment ${id}`, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ] }, "2026-05-29T00:00:00.000Z");
  }
  await indexCalls(db, Object.assign(new FakeEmbedder("voyage-4", 64), { provider: "voyage" }), {});
  const chunks = db.query("SELECT call_id, hex(embedding) e FROM chunks ORDER BY call_id, idx_from").all();
  const marks = db.query("SELECT id, indexed_at, indexed_hash FROM calls ORDER BY id").all();
  // EMBED_DIM=32 in a shell: the probe would pass (the provider accepts the dimension), and nothing may be spent or wiped
  let requests = 0;
  const shell = { model: "voyage-4", dim: 32, provider: "voyage", embed: async (t: string[]) => { requests++; return new FakeEmbedder("voyage-4", 32).embed(t, "document"); } };
  for (const opts of [{}, { limit: 1 }, { callId: "A" }, { callId: "A", reindex: true }, { force: true }]) {
    const report = await indexCalls(db, shell, opts);
    expect(report).toMatchObject({ ok: 0, failed: 0, stopped: { kind: "identity_changed" } });
    expect(report.stopped?.message).toBe("the index was built with voyage voyage-4/64, the configuration asks for voyage voyage-4/32: the index was kept");
  }
  expect(requests).toBe(0);
  expect(db.query("SELECT call_id, hex(embedding) e FROM chunks ORDER BY call_id, idx_from").all()).toEqual(chunks);
  expect(db.query("SELECT id, indexed_at, indexed_hash FROM calls ORDER BY id").all()).toEqual(marks);
  expect(readEmbedMeta(db)).toEqual({ model: "voyage-4", dim: 64, provider: "voyage" });
  expect(identityMismatch(db, shell)).toEqual({ recorded: "voyage voyage-4/64", configured: "voyage voyage-4/32" });
  expect(identityMismatch(db, Object.assign(new FakeEmbedder("voyage-4", 64), { provider: "voyage" }))).toBeNull();
  // asked for: probe, wipe, rebuild
  const rebuilt = await indexCalls(db, shell, { reindex: true });
  expect(rebuilt).toMatchObject({ ok: 2, total: 2 });
  expect(readEmbedMeta(db)).toEqual({ model: "voyage-4", dim: 32, provider: "voyage" });
});

test("an ingest or a rename while a call's requests are in flight leaves it pending, with nothing written", async () => {
  const db = openDb(":memory:"); migrate(db);
  const ingest = (text: string, at: string) => upsertTranscript(db, { ...callWith("x"), id: "R", turns: [
    { index: 0, text, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, at);
  ingest("billing payment", "2026-05-29T00:00:00.000Z");
  let during: (() => void) | null = () => ingest("billing payment and the refund flow", "2026-05-29T00:00:05.000Z");
  const racing = {
    model: "fake-1", dim: 64,
    embed: async (t: string[]) => {
      if (!t.includes("meet-assistant index probe")) { // a fresh index probes first: the race is on the call's request
        during?.(); // the outbox, on the same event loop, while the request is out
        during = null;
      }
      return new FakeEmbedder("fake-1", 64).embed(t, "document");
    },
  };
  const at = () => new Date("2026-05-29T00:00:10.000Z"); // later than the new synced_at: an unguarded write would hide it
  const first = await indexCalls(db, racing, {}, at);
  expect(first).toMatchObject({ ok: 0, discarded: 1, total: 1 });
  expect(db.query("SELECT indexed_at, indexed_hash FROM calls WHERE id='R'").get()).toEqual({ indexed_at: null, indexed_hash: null });
  expect((db.query("SELECT count(*) n FROM chunks").get() as { n: number }).n).toBe(0);
  expect(getPendingIndex(db)).toEqual(["R"]);
  // the next run embeds the new content
  expect(await indexCalls(db, racing, {}, at)).toMatchObject({ ok: 1, discarded: 0 });
  expect(getPendingIndex(db)).toEqual([]);
  // a rename (store/title.ts writes only the title) while the requests are out: not marked with the old title's vectors
  db.run("UPDATE calls SET synced_at = '2026-05-29T00:01:00.000Z' WHERE id = 'R'");
  during = () => db.run("UPDATE calls SET title = 'Renamed' WHERE id = 'R'");
  expect(await indexCalls(db, racing, { force: true }, () => new Date("2026-05-29T00:02:00.000Z"))).toMatchObject({ ok: 0, discarded: 1 });
  expect(getPendingIndex(db)).toEqual(["R"]);
});

test("a call hidden during the run is not embedded or written, unless it was asked for by id", async () => {
  const db = openDb(":memory:"); migrate(db);
  for (const id of ["A", "B"]) {
    upsertTranscript(db, { ...callWith("x"), id, meetingDate: id === "A" ? "2026-05-21T09:00:00.000Z" : "2026-05-20T09:00:00.000Z", turns: [
      { index: 0, text: `billing payment ${id}`, speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
    ] }, "2026-05-29T00:00:00.000Z");
  }
  const seen: string[] = [];
  const hider = (hide: string) => ({
    model: "fake-1", dim: 64,
    embed: async (t: string[]) => {
      seen.push(...t);
      setHidden(db, hide, true, "duplicate"); // a duplicate tab ingested meanwhile
      return new FakeEmbedder("fake-1", 64).embed(t, "document");
    },
  });
  // B is hidden while A is embedded: B costs nothing
  const report = await indexCalls(db, hider("B"), {});
  expect(report).toMatchObject({ ok: 1, discarded: 1, total: 2 });
  expect(seen.some((t) => t.includes("payment B"))).toBe(false);
  expect(db.query("SELECT id FROM calls WHERE indexed_at IS NOT NULL").all()).toEqual([{ id: "A" }]);
  // A is hidden while its own requests are out: its vectors are not written; further batches are not sent
  setHidden(db, "B", false);
  db.run("UPDATE calls SET indexed_at = NULL, indexed_hash = NULL");
  db.run("DELETE FROM chunks");
  seen.length = 0;
  const own = await indexCalls(db, hider("A"), { maxBatch: 1 });
  expect(own).toMatchObject({ discarded: 1 });
  expect(seen.filter((t) => t.includes("payment A")).length).toBe(1); // one request, then it stopped asking
  expect((db.query("SELECT count(*) n FROM chunks WHERE call_id = 'A'").get() as { n: number }).n).toBe(0);
  // by id a hidden call is still indexed
  seen.length = 0;
  expect(await indexCalls(db, hider("A"), { callId: "A" })).toMatchObject({ ok: 1, discarded: 0 });
});

test("the owner's existing index (voyage, voyage-4, 1024) matches the default configuration: no paid re-embed", () => {
  const db = openDb(":memory:"); migrate(db);
  writeEmbedMeta(db, "voyage-4", 1024, "voyage");
  const embedder = makeEmbedder(testConfig({ voyageApiKey: "vk" }))!;
  expect({ provider: embedder.provider, model: embedder.model, dim: embedder.dim }).toEqual({ provider: "voyage", model: "voyage-4", dim: 1024 });
  expect(metaMatchesEmbedder(readEmbedMeta(db), embedder)).toBe(true);
  // a custom Voyage host keeps the identity too
  expect(makeEmbedder(testConfig({ voyageApiKey: "vk", embedBaseUrl: "https://voyage-proxy.example.test/v1/embeddings" }))!.provider).toBe("voyage");
  // an OpenAI-compatible host is part of the identity; api.openai.com stays "openai" as older indexes say
  expect(makeEmbedder(testConfig({ embedProvider: "openai", embedApiKey: "k", embedBaseUrl: "https://api.openai.com/v1/embeddings" }))!.provider).toBe("openai");
  expect(makeEmbedder(testConfig({ embedProvider: "openai", embedApiKey: "k", embedBaseUrl: "https://api.deepinfra.com/v1/openai/embeddings" }))!.provider).toBe("openai@api.deepinfra.com");
});

test("hidden calls are not indexed", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "V" }, "2026-05-29T00:00:00.000Z");
  upsertTranscript(db, { ...callWith("y"), id: "H" }, "2026-05-29T00:00:00.000Z");
  setHidden(db, "H", true, "duplicate");
  expect(getPendingIndex(db)).toEqual(["V"]);
  expect((await indexCalls(db, new FakeEmbedder("fake-1", 64), {})).total).toBe(1);
  expect(getPendingIndex(db, { callId: "H" })).toEqual(["H"]); // by id it still works
});

test("indexCalls writes headline_vectors and summary_bullets, keeps whole summary_vector", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "BX", title: "Product demo", turns: [
    { index: 0, text: "launch blockers and banks", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "BX", { overview: "- **Launch date**: go-live June 29\n- **Banks**: AIK", short_summary: "Review before launch.", action_items: [], decisions: [], open_questions: [], keywords: ["AIK"] }, "m", "2026-05-30T00:00:00.000Z");

  const report = await indexCalls(db, new FakeEmbedder("fake-1", 64), {});
  expect(report.ok).toBe(1);
  expect((db.query("SELECT count(*) n FROM headline_vectors WHERE call_id='BX'").get() as any).n).toBe(1);
  expect((db.query("SELECT count(*) n FROM summary_vectors WHERE call_id='BX'").get() as any).n).toBe(1); // whole, for related
  expect((db.query("SELECT count(*) n FROM summary_bullets WHERE call_id='BX'").get() as any).n).toBeGreaterThanOrEqual(3); // 2 overview bullets + short_summary
});

test("indexCalls re-embeds when only the title changes (title is in the content hash)", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "T", title: "Old", turns: [
    { index: 0, text: "billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  let calls = 0;
  const e = { model: "fake-1", dim: 64, embed: async (t: string[]) => { calls++; return new FakeEmbedder("fake-1", 64).embed(t, "document"); } };
  await indexCalls(db, e as any, {});
  const after1 = calls;
  // bump synced_at (so the call is pending) but keep content; only the title changes.
  // indexed_at is set back too, otherwise the freshly-indexed (real-now) timestamp would
  // outrank synced_at and the call would never be re-evaluated against the hash.
  db.exec("UPDATE calls SET title='New', synced_at='2026-05-30T00:00:00.000Z', indexed_at='2026-05-29T00:00:00.000Z' WHERE id='T'");
  await indexCalls(db, e as any, {});
  expect(calls).toBeGreaterThan(after1); // title change invalidated the hash → re-embed
});

test("indexCalls deletes the summary vector when the summary is cleared", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  saveSummary(db, "C", { overview: "deposits", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", "2026-05-30T00:00:00.000Z");
  await indexCalls(db, new FakeEmbedder("fake-1", 64), {});
  expect((db.query("SELECT count(*) n FROM summary_vectors WHERE call_id='C'").get() as any).n).toBe(1);
  // clear the summary and force a re-index
  db.exec("UPDATE calls SET overview=NULL, short_summary=NULL, summary_json=NULL WHERE id='C'");
  await indexCalls(db, new FakeEmbedder("fake-1", 64), { force: true });
  expect((db.query("SELECT count(*) n FROM summary_vectors WHERE call_id='C'").get() as any).n).toBe(0);
});

test("indexCalls records the embedder provider and wipes the index when it changes", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  const voyage = Object.assign(new FakeEmbedder("shared-model", 64), { provider: "voyage" });
  const openai = Object.assign(new FakeEmbedder("shared-model", 64), { provider: "openai" });

  await indexCalls(db, voyage, {});
  expect(readEmbedMeta(db)).toEqual({ model: "shared-model", dim: 64, provider: "voyage" });
  const vectorsBuiltByVoyage = db.query("SELECT hex(embedding) e FROM chunks ORDER BY idx_from").all();
  expect(vectorsBuiltByVoyage.length).toBeGreaterThan(0);

  // Same model/dim, different provider means a DIFFERENT vector space:
  // the index must be cleared and rebuilt, not extended.
  expect((await indexCalls(db, openai, {})).stopped?.kind).toBe("identity_changed"); // not unasked
  const report = await indexCalls(db, openai, { reindex: true });
  expect(report.ok).toBe(1);
  expect(readEmbedMeta(db)).toEqual({ model: "shared-model", dim: 64, provider: "openai" });
  expect((db.query("SELECT count(*) n FROM query_cache").get() as { n: number }).n).toBe(0);
});

test("indexCalls treats a legacy NULL provider as compatible (no forced reindex)", async () => {
  const db = openDb(":memory:"); migrate(db);
  upsertTranscript(db, { ...callWith("x"), id: "C", turns: [
    { index: 0, text: "billing payment", speakerName: "V", speakerId: 1, startTime: 0, endTime: 1, sentiment: null },
  ] }, "2026-05-29T00:00:00.000Z");
  await indexCalls(db, new FakeEmbedder("shared-model", 64), {}); // provider not named → NULL
  const indexedAt = db.query("SELECT indexed_at, indexed_hash FROM calls WHERE id='C'").get();

  const voyage = Object.assign(new FakeEmbedder("shared-model", 64), { provider: "voyage" });
  const report = await indexCalls(db, voyage, {});

  expect(report.total).toBe(0);                                       // nothing to reindex
  expect(db.query("SELECT indexed_at, indexed_hash FROM calls WHERE id='C'").get()).toEqual(indexedAt);
  expect((db.query("SELECT count(*) n FROM chunks").get() as { n: number }).n).toBeGreaterThan(0);
});
