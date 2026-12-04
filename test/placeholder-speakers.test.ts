// "Speaker N" placeholders (review finding names-languages#6): the pipeline stores the label of a voice nobody could
// name as the turn's speaker_name, and every reader that treats speaker names as people must tell it from a name.
// The archive here is written the way the recorder and older notes wrote it (the labels already in the rows), so the
// tests also show that existing archives behave the same without a migration.
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import {
  getActionItems, getCallDetail, getTranscript, listCallSummaries, listCalls, listOwners, listSpeakers, saveSummary, searchCalls,
} from "../src/core/queries";
import { isPlaceholderSpeaker, isPresentationSpeaker, PLACEHOLDER_FILTER_NOTE, PLACEHOLDER_OWNER_NOTE, placeholderSql, taskOwner } from "../src/core/speakers";
import { buildTools, SERVER_INSTRUCTIONS } from "../src/mcp";
import { notesOf } from "../src/store/notes";
import type { SummaryFields } from "../src/summarize/schema";
import { transcript, turn } from "./helpers";

const NAMES = [
  "Speaker 1", "Speaker 10", "Speaker 0", // placeholders
  "Speaker", "Speaker ", "Speaker 1a", "Speaker  1", " Speaker 1", "Speaker 1 ", "speaker 1", "SPEAKER 1", "Speaker Smith",
  "Speaker ١", "Anna Test", "", // names (or nothing like a placeholder)
];

test("the placeholder test in code and in SQL agree, and only 'Speaker <digits>' is a placeholder", () => {
  const db = openDb(":memory:");
  const inSql = (name: string) => (db.query(`SELECT ${placeholderSql("$n")} AS p`).get({ $n: name }) as { p: number }).p === 1;
  expect(NAMES.map((n) => [n, isPlaceholderSpeaker(n)])).toEqual(NAMES.map((n, i) => [n, i < 3]));
  expect(NAMES.map((n) => [n, inSql(n)])).toEqual(NAMES.map((n) => [n, isPlaceholderSpeaker(n)]));
  expect(isPlaceholderSpeaker(null)).toBe(false);
  expect(isPlaceholderSpeaker(undefined)).toBe(false);
  expect([taskOwner("Speaker 3"), taskOwner(" Speaker 3 "), taskOwner(""), taskOwner(undefined), taskOwner(7), taskOwner("Anna Test")])
    .toEqual(["unassigned", "unassigned", "unassigned", "unassigned", "unassigned", "Anna Test"]);
});

const NOTES = (items: SummaryFields["action_items"]): SummaryFields =>
  ({ overview: "- **Billing**: plan", short_summary: "s", action_items: items, decisions: [], open_questions: [], keywords: [] });

/**
 * Two unrelated calls, each with an unnamed voice stored as "Speaker 1" (call B also has a "Speaker 10"), and notes
 * written before validation mapped placeholder owners, so "Speaker 1" owns tasks in both.
 */
function archive(): Database {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "A", title: "Billing sync", meetingDate: "2026-05-27T09:00:00.000Z", duration: 10,
    speakers: [{ id: 0, name: "Test User" }, { id: 1, name: "Speaker 1" }, { id: 2, name: "Speaker Smith" }],
    turns: [
      turn(0, "the billing migration starts on Monday", { speakerName: "Test User", speakerId: 0, startTime: 0, endTime: 2 }),
      turn(1, "I will check the billing invoices", { speakerName: "Speaker 1", speakerId: 1, startTime: 2, endTime: 4 }),
      turn(2, "and I review the billing report", { speakerName: "Speaker Smith", speakerId: 2, startTime: 4, endTime: 6 }),
    ],
  }), "2026-05-28T00:00:00.000Z");
  upsertTranscript(db, transcript({
    id: "B", title: "Hiring", meetingDate: "2026-05-28T09:00:00.000Z", duration: 10,
    speakers: [{ id: 0, name: "Test User" }, { id: 1, name: "Speaker 1" }, { id: 2, name: "Speaker 10" }],
    turns: [
      turn(0, "two billing candidates are left", { speakerName: "Test User", speakerId: 0, startTime: 0, endTime: 2 }),
      turn(1, "I can call the billing candidate", { speakerName: "Speaker 1", speakerId: 1, startTime: 2, endTime: 4 }),
      turn(2, "I send the billing offer", { speakerName: "Speaker 10", speakerId: 2, startTime: 4, endTime: 6 }),
    ],
  }), "2026-05-29T00:00:00.000Z");
  saveSummary(db, "A", NOTES([{ owner: "Speaker 1", task: "check invoices", due: null }, { owner: "Test User", task: "start migration", due: null }]), "m", "2026-05-28T01:00:00.000Z");
  saveSummary(db, "B", NOTES([{ owner: "Speaker 1", task: "call the candidate", due: null }, { owner: "Speaker 10", task: "send the offer", due: null }]), "m", "2026-05-29T01:00:00.000Z");
  return db;
}

test("list_speakers leaves the placeholders out; a real name that starts with 'Speaker' stays", () => {
  expect(listSpeakers(archive())).toEqual([{ name: "Test User", call_count: 2 }, { name: "Speaker Smith", call_count: 1 }]);
});

test("a placeholder owner is unassigned in list_owners, get_action_items and get_call; an owner filter on one matches nothing", () => {
  const db = archive();
  expect(listOwners(db)).toEqual([
    { owner: "unassigned", task_count: 3, call_count: 2 },
    { owner: "Test User", task_count: 1, call_count: 1 },
  ]);
  expect(getActionItems(db).map((i) => [i.call_id, i.owner, i.task])).toEqual([
    ["B", "unassigned", "call the candidate"], ["B", "unassigned", "send the offer"],
    ["A", "unassigned", "check invoices"], ["A", "Test User", "start migration"],
  ]);
  expect(getActionItems(db, { owner: "Speaker 1" })).toEqual([]); // no longer the unrelated people of A and B (and "Speaker 10")
  expect(getActionItems(db, { owner: "unassigned" }).length).toBe(3);
  const detail = getCallDetail(db, "A")!;
  expect(detail.action_items).toEqual([{ owner: "unassigned", task: "check invoices", due: null }, { owner: "Test User", task: "start migration", due: null }]);
  // The transcript still reads: the label stays in the call's own speakers and turns.
  expect(detail.speaker_names).toContain("Speaker 1");
  expect(getTranscript(db, "A").map((s) => s.speaker_name)).toEqual(["Test User", "Speaker 1", "Speaker Smith"]);
});

test("a speaker filter on a placeholder matches no call (it would join unrelated people); a name still filters", async () => {
  const db = archive();
  expect((await searchCalls(db, { query: "billing", mode: "lexical" })).hits.map((h) => h.call_id).sort()).toEqual(["A", "B"]);
  const placeholder = await searchCalls(db, { query: "billing", speaker: "Speaker 1", mode: "lexical" });
  expect(placeholder).toEqual({ hits: [], degraded: false, note: PLACEHOLDER_FILTER_NOTE, truncated: false });
  expect((await searchCalls(db, { query: "billing", speaker: "Speaker Smith", mode: "lexical" })).hits.map((h) => h.call_id)).toEqual(["A"]);
  expect(listCallSummaries(db, { speaker: "Speaker 1" })).toEqual([]);
  expect(listCalls(db, { speaker: "Speaker 1" })).toEqual([]);
  expect(listCallSummaries(db, { speaker: "Test User" }).map((c) => c.id)).toEqual(["B", "A"]);
});

test("the meetings page's notes show a placeholder owner as unassigned", () => {
  const notes = notesOf({ overview: null, short_summary: null, summary_json: JSON.stringify(NOTES([
    { owner: "Speaker 2", task: "t1", due: null }, { owner: "Anna Test", task: "t2", due: null }, { owner: "", task: "t3", due: null },
  ])) });
  expect(notes.action_items.map((a) => a.owner)).toEqual(["unassigned", "Anna Test", ""]);
});

test("MCP: placeholders are out of list_speakers/list_owners, a filter on one is an in-band error, and the instructions say why", async () => {
  const tools = buildTools(archive());
  const json = async (p: Promise<{ content: { text: string }[] }>) => JSON.parse((await p).content[0]!.text);
  expect((await json(tools.list_speakers({}))).map((s: { name: string }) => s.name)).toEqual(["Test User", "Speaker Smith"]);
  expect((await json(tools.list_owners({}))).map((o: { owner: string }) => o.owner)).toEqual(["unassigned", "Test User"]);
  for (const [name, call] of [
    ["search_calls", tools.search_calls({ query: "billing", speaker: "Speaker 1" })],
    ["list_calls", tools.list_calls({ speaker: "Speaker 1" })],
  ] as const) {
    expect([name, await json(call)]).toEqual([name, { error: "unidentified_speaker", speaker: "Speaker 1", hint: PLACEHOLDER_FILTER_NOTE }]);
  }
  expect(await json(tools.get_action_items({ owner: "Speaker 1" }))).toEqual({ error: "unidentified_speaker", owner: "Speaker 1", hint: PLACEHOLDER_OWNER_NOTE });
  expect((await json(tools.list_calls({ speaker: "Speaker Smith" }))).map((c: { id: string }) => c.id)).toEqual(["A"]);
  expect(SERVER_INSTRUCTIONS).toContain("\"Speaker N\" (Speaker 1, Speaker 2, …) is not a name");
  expect(SERVER_INSTRUCTIONS).toContain("unidentified_speaker");
});

test("the Presentation label (the user's shared audio) names nobody: out of list_speakers, never an owner, but a speaker filter finds it", async () => {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "P", title: "Demo", meetingDate: "2026-05-30T09:00:00.000Z", duration: 10,
    speakers: [{ id: 0, name: "Test User" }, { id: 1, name: "Presentation" }],
    turns: [
      turn(0, "let me play the billing video", { speakerName: "Test User", speakerId: 0, startTime: 0, endTime: 2 }),
      turn(1, "the billing dashboard lists every invoice", { speakerName: "Presentation", speakerId: 1, startTime: 2, endTime: 6 }),
    ],
  }), "2026-05-31T00:00:00.000Z");
  // Notes that made it an owner (validation maps it now) read as unassigned everywhere.
  saveSummary(db, "P", NOTES([{ owner: "Presentation", task: "open the dashboard", due: null }]), "m", "2026-05-31T01:00:00.000Z");
  expect(listSpeakers(db)).toEqual([{ name: "Test User", call_count: 1 }]);
  expect(listOwners(db)).toEqual([{ owner: "unassigned", task_count: 1, call_count: 1 }]);
  expect(getActionItems(db).map((i) => i.owner)).toEqual(["unassigned"]);
  expect(getCallDetail(db, "P")!.action_items).toEqual([{ owner: "unassigned", task: "open the dashboard", due: null }]);
  expect(notesOf({ overview: null, short_summary: null, summary_json: JSON.stringify(NOTES([{ owner: "Presentation", task: "t", due: null }])) })
    .action_items.map((a) => a.owner)).toEqual(["unassigned"]);
  expect([taskOwner("Presentation"), taskOwner(" Presentation "), taskOwner("Presentation Team")]).toEqual(["unassigned", "unassigned", "Presentation Team"]);
  expect(["Presentation", "presentation", " Presentation", "Presentation 1", null].map((n) => isPresentationSpeaker(n))).toEqual([true, false, false, false, false]);
  // The same thing in every call, unlike a placeholder: a filter on it answers what was presented.
  expect(listCalls(db, { speaker: "Presentation" }).map((c) => c.id)).toEqual(["P"]);
  expect((await searchCalls(db, { query: "invoice", speaker: "Presentation", mode: "lexical" })).hits.map((h) => h.call_id)).toEqual(["P"]);
  const tools = buildTools(db);
  expect(JSON.parse((await tools.list_speakers({})).content[0]!.text).map((s: { name: string }) => s.name)).toEqual(["Test User"]);
  expect(SERVER_INSTRUCTIONS.slice(0, 2048)).toContain("\"Presentation\" is audio the user shared");
});
