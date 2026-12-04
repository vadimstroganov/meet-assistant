import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { CALL_DETAIL_FIELDS, saveSummary, setHidden } from "../src/core/queries";
import { indexCalls } from "../src/indexer";
import { buildTools } from "../src/mcp";
import { FakeEmbedder, transcript, turn } from "./helpers";

// A visible call V, a hidden duplicate H of it (same words, plus things only H has) and an unrelated visible call R.
async function fixture(): Promise<{ db: Database; embedder: FakeEmbedder }> {
  const db = openDb(":memory:");
  migrate(db);
  const add = (id: string, date: string, speaker: string, text: string, participant: string) => upsertTranscript(db, transcript({
    id, title: `Billing sync ${id}`, meetingDate: date, duration: 30,
    speakers: [{ id: 1, name: speaker }], participants: [{ name: participant, email: `${participant.toLowerCase()}@example.com` }],
    turns: [turn(0, text, { speakerName: speaker, speakerId: 1, startTime: 0, endTime: 5 })],
  }), "2026-09-26T00:00:00.000Z");
  add("V", "2026-09-24T09:00:00.000Z", "Test User", "we discuss the billing migration plan", "Alice");
  add("H", "2026-09-24T09:01:00.000Z", "Hidden Speaker", "we discuss the billing migration plan zebracorn", "Zed");
  add("R", "2026-09-20T09:00:00.000Z", "Test User", "the billing refund policy review", "Alice");
  const notes = (id: string, extra: string) => ({
    overview: `- **Billing**: migration ${extra}`, short_summary: `billing ${extra}`,
    action_items: [{ owner: id === "H" ? "Hidden Speaker" : "Test User", task: `task ${extra}`, due: "2026-09-30" }],
    decisions: [`decision ${extra}`], open_questions: [`question ${extra}`], keywords: ["billing", `topic-${extra}`],
  });
  saveSummary(db, "V", notes("V", "visible"), "m", "2026-09-26T01:00:00.000Z");
  saveSummary(db, "H", notes("H", "zebracorn"), "m", "2026-09-26T01:00:00.000Z");
  saveSummary(db, "R", notes("R", "refund"), "m", "2026-09-26T01:00:00.000Z");
  const embedder = new FakeEmbedder("fake-1", 64);
  await indexCalls(db, embedder, {}); // H is indexed while still visible: its vectors exist
  setHidden(db, "H", true, "duplicate");
  db.run("UPDATE calls SET duplicate_of = 'V' WHERE id = 'H'");
  return { db, embedder };
}

const json = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text);
const mentionsHidden = (value: unknown) => /"H"|zebracorn|Hidden Speaker|Zed/.test(JSON.stringify(value));

test("every MCP tool leaves hidden calls out, or (by id) serves them and says they are hidden", async () => {
  const { db, embedder } = await fixture();
  const tools = buildTools(db, embedder);
  const checks: Record<keyof typeof tools, () => Promise<void>> = {
    search_calls: async () => {
      for (const mode of ["auto", "lexical", "semantic"] as const) {
        for (const query of ["billing migration", "zebracorn"]) {
          const r = json(await tools.search_calls({ query, mode, min_score: 0 }));
          expect(r.hits.map((h: { call_id: string }) => h.call_id)).not.toContain("H");
        }
      }
      expect(json(await tools.search_calls({ query: "billing", participant: "Zed" })).hits).toEqual([]);
      expect(json(await tools.search_calls({ query: "billing", speaker: "Hidden Speaker" })).hits).toEqual([]);
    },
    list_calls: async () => {
      const rows = json(await tools.list_calls({}));
      expect(rows.map((r: { id: string }) => r.id)).toEqual(["V", "R"]);
      expect(json(await tools.list_calls({ speaker: "Hidden Speaker" }))).toEqual([]);
    },
    list_topics: async () => expect(mentionsHidden(json(await tools.list_topics({})))).toBe(false),
    get_call: async () => {
      const h = json(await tools.get_call({ call_id: "H" }));
      expect(h).toMatchObject({ id: "H", hidden: true, hidden_reason: "duplicate", duplicate_of: "V", overview: "- **Billing**: migration zebracorn" });
      expect(json(await tools.get_call({ call_id: "V" }))).toMatchObject({ hidden: false, hidden_reason: null, duplicate_of: null });
    },
    get_transcript: async () => {
      const text = (await tools.get_transcript({ call_id: "H" })).content[0]!.text;
      expect(text.split("\n")[0]).toBe("[hidden call (reason: duplicate; duplicate of V)]");
      expect(text).toContain("zebracorn");
      expect((await tools.get_transcript({ call_id: "V" })).content[0]!.text.startsWith("[hidden")).toBe(false);
    },
    get_action_items: async () => expect(mentionsHidden(json(await tools.get_action_items({})))).toBe(false),
    list_speakers: async () => expect(json(await tools.list_speakers({})).map((s: { name: string }) => s.name)).toEqual(["Test User"]),
    list_owners: async () => expect(json(await tools.list_owners({})).map((o: { owner: string }) => o.owner)).toEqual(["Test User"]),
    get_stats: async () => {
      const stats = json(await tools.get_stats({}));
      expect(stats).toMatchObject({ calls: 2, sentences: 2, summarized: 2, hidden: 1 });
      expect(stats).not.toHaveProperty("lastSyncedAt");
    },
    find_related_calls: async () => {
      expect(json(await tools.find_related_calls({ call_id: "V" })).map((r: { call_id: string }) => r.call_id)).toEqual(["R"]);
      // by id a hidden call still finds its (visible) neighbours
      expect(json(await tools.find_related_calls({ call_id: "H" })).map((r: { call_id: string }) => r.call_id)).toEqual(["V", "R"]);
    },
    search_within_call: async () => {
      const h = json(await tools.search_within_call({ call_id: "H", query: "zebracorn" }));
      expect(h).toMatchObject({ hidden: true, hidden_reason: "duplicate", duplicate_of: "V" });
      expect(h.passages[0].text).toContain("zebracorn");
      expect(json(await tools.search_within_call({ call_id: "V", query: "billing" }))).not.toHaveProperty("hidden");
    },
    list_decisions: async () => {
      expect(mentionsHidden(json(await tools.list_decisions({})))).toBe(false);
      expect(mentionsHidden(json(await tools.list_decisions({ kind: "open_questions" })))).toBe(false);
    },
  };
  expect(Object.keys(tools).sort()).toEqual(Object.keys(checks).sort()); // a new tool needs a hidden-call check here
  for (const [name, check] of Object.entries(checks)) {
    try {
      await check();
    } catch (error) {
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
});

test("unhiding brings a call back everywhere", async () => {
  const { db, embedder } = await fixture();
  setHidden(db, "H", false);
  const tools = buildTools(db, embedder);
  expect(json(await tools.list_calls({})).map((r: { id: string }) => r.id)).toEqual(["H", "V", "R"]);
  expect(json(await tools.get_call({ call_id: "H" }))).toMatchObject({ hidden: false, hidden_reason: null, duplicate_of: null });
  expect(json(await tools.search_calls({ query: "zebracorn", mode: "lexical" })).hits[0].call_id).toBe("H");
});

test("get_call exposes exactly the allowlist: no legacy promise columns, internal hashes, index state or usage", async () => {
  const { db, embedder } = await fixture();
  db.run("UPDATE calls SET promises_pushed_at = 'x', promises_error = 'y', fireflies_created_at = 'z', summary_usage = '{\"inputTokens\":1}' WHERE id = 'V'");
  const view = json(await buildTools(db, embedder).get_call({ call_id: "V" }));
  expect(Object.keys(view)).toEqual([...CALL_DETAIL_FIELDS]);
  for (const hidden of ["promises_pushed_at", "promises_error", "fireflies_created_at", "transcript_hash", "summary_hash", "indexed_hash", "indexed_at", "summary_usage", "summary_json", "synced_at"]) {
    expect(view).not.toHaveProperty(hidden);
  }
  expect(view).toMatchObject({ summary_state: "ready", summary_stale: false, has_transcript: true, sentence_count: 1, speaker_names: ["Test User"] });
});
