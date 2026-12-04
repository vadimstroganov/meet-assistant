import { test, expect } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDb, migrate } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { getPendingCalls, getCallDetail, saveSummary, setHidden, MAX_SUMMARY_ATTEMPTS } from "../src/core/queries";
import { backlogCutoff, STUB_MODEL, stubSummary, summarize, type SummarizeDeps } from "../src/summarize";
import { summaryFailure, type Summarizer, type SummaryFields, type SummaryRequest, type SummaryResult } from "../src/summarize/schema";
import type { MeetingTranscript } from "../src/core/transcript";
import { runWithModelFallback } from "../src/llm/models";
import { transcript, turn } from "./helpers";

const NOW = new Date("2026-05-29T10:00:00.000Z");
const LONG = "we need to plan the billing migration carefully because the payment provider changes its API next month and every invoice template has to be checked twice by finance and engineering before we switch the traffic over to the new endpoint in production, and the support team needs a short written guide for customers who see a failed renewal during the first week after the switch";

function call(id: string, date: string, text = LONG, extra: Partial<MeetingTranscript> = {}): MeetingTranscript {
  return transcript({
    id, title: "Call " + id, meetingDate: date, duration: 10,
    speakers: [{ id: 1, name: "Test User" }, { id: 2, name: "Alice Kim" }],
    turns: [
      turn(0, text, { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2 }),
      turn(1, "yes, agreed, let us do it", { speakerName: "Alice Kim", speakerId: 2, startTime: 2, endTime: 4 }),
    ],
    ...extra,
  });
}

function seeded(): Database {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, call("C1", "2026-05-27T09:00:00.000Z"), "2026-05-28T00:00:00.000Z");
  return db;
}

const NOTES: SummaryFields = { overview: "- **Billing**: the plan", short_summary: "SS", action_items: [{ owner: "Test User", task: "AI", due: null }], decisions: [], open_questions: [], keywords: ["k1"] };

const okSummarizer = (capture?: (req: SummaryRequest) => void, notes = NOTES): Summarizer => ({
  run: async (req): Promise<SummaryResult> => {
    capture?.(req);
    return { ok: true, summary: notes, model: "sonnet", usage: { provider: "claude", model: "sonnet", inputTokens: 10, outputTokens: 5, durationMs: 7 } };
  },
});

const deps = (summarizer: Summarizer, over: Partial<SummarizeDeps> = {}): SummarizeDeps =>
  ({ summarizer, now: () => NOW, loadPrompt: () => "TEMPLATE", outputLanguage: "en", timeZone: "UTC", ...over });

const row = (db: Database, id: string) => db.query("SELECT * FROM calls WHERE id = ?").get(id) as Record<string, any>;

test("summarize writes the notes, the model, the usage and the hash they were made from", async () => {
  const db = seeded();
  let seen: SummaryRequest | null = null;
  const report = await summarize(db, {}, deps(okSummarizer((r) => { seen = r; })));
  expect(report).toEqual({ total: 1, ok: 1, failed: 0, stubbed: 0, discarded: 0, errors: [] });
  const r = row(db, "C1");
  expect(r.overview).toBe("- **Billing**: the plan");
  expect(r.action_items).toContain("AI");
  expect(JSON.parse(r.summary_json).keywords).toEqual(["k1"]);
  expect(r.summary_model).toBe("sonnet");
  expect(r.summarized_at).toBe(NOW.toISOString());
  expect(r.summary_hash).toBe(r.transcript_hash);
  expect(JSON.parse(r.summary_usage)).toEqual({ provider: "claude", model: "sonnet", inputTokens: 10, outputTokens: 5, durationMs: 7 });
  expect(r.summary_error).toBeNull();
  expect(seen!.prompt).toContain("TEMPLATE");
  expect(seen!.prompt).toContain("- Test User");
  expect(seen!.prompt).toContain("Alice Kim: yes, agreed, let us do it");
  expect(seen!.prompt).toContain("MEETING DATE: 2026-05-27 (Wednesday), 09:00, time zone UTC");
  expect(seen!.prompt.trimEnd().split("\n").at(-1)).toContain("OUTPUT LANGUAGE: write every field in English");
  expect(seen!.callId).toBe("C1");
  expect(seen!.transcriptChars).toBe(LONG.length + "yes, agreed, let us do it".length);
});

test("a summarized call is not pending until its transcript changes; the old notes stay visible meanwhile", async () => {
  const db = seeded();
  await summarize(db, {}, deps(okSummarizer()));
  expect((await summarize(db, {}, deps(okSummarizer()))).total).toBe(0);
  upsertTranscript(db, call("C1", "2026-05-27T09:00:00.000Z", `${LONG} and one more thing`), "2026-05-29T00:00:00.000Z");
  expect(getPendingCalls(db, { now: NOW })).toEqual(["C1"]);
  const detail = getCallDetail(db, "C1")!;
  expect(detail).toMatchObject({ summary_state: "updating", summary_stale: true, overview: "- **Billing**: the plan", summarized_at: NOW.toISOString() });
  expect((await summarize(db, { force: true }, deps(okSummarizer()))).total).toBe(1);
});

test("archived rows (summarized, both hashes NULL) are not pending", () => {
  const db = seeded();
  db.run("UPDATE calls SET summarized_at = '2026-01-01T00:00:00.000Z', transcript_hash = NULL, summary_hash = NULL WHERE id = 'C1'");
  expect(getPendingCalls(db, { now: NOW })).toEqual([]);
  expect(getCallDetail(db, "C1")!.summary_state).toBe("ready");
});

test("the save is conditional on the transcript it was made from: a re-finished call stays pending", async () => {
  const db = seeded();
  const racing: Summarizer = {
    run: async () => {
      // the recorder re-finishes the call while the model is thinking
      upsertTranscript(db, call("C1", "2026-05-27T09:00:00.000Z", `${LONG} (language switched)`), "2026-05-29T00:00:00.000Z");
      return { ok: true, summary: NOTES, model: "sonnet" };
    },
  };
  const report = await summarize(db, {}, deps(racing));
  expect(report).toMatchObject({ ok: 0, discarded: 1 });
  expect(row(db, "C1").summarized_at).toBeNull();
  expect(getPendingCalls(db, { now: NOW })).toEqual(["C1"]);
  expect(saveSummary(db, "C1", NOTES, "m", NOW.toISOString(), { transcriptHash: "stale-hash" })).toBe(false);
});

test("pending: hidden calls and calls without sentences are never pending; newest first", async () => {
  const db = seeded();
  upsertTranscript(db, call("C2", "2026-05-28T09:00:00.000Z"), "2026-05-28T00:00:00.000Z");
  upsertTranscript(db, call("H", "2026-05-28T10:00:00.000Z"), "2026-05-28T00:00:00.000Z");
  upsertTranscript(db, call("EMPTY", "2026-05-28T11:00:00.000Z", LONG, { turns: [] }), "2026-05-28T00:00:00.000Z");
  setHidden(db, "H", true, "duplicate");
  expect(getPendingCalls(db, { now: NOW })).toEqual(["C2", "C1"]);
  const seen: string[] = [];
  await summarize(db, {}, deps(okSummarizer((r) => seen.push(r.callId!))));
  expect(seen).toEqual(["C2", "C1"]);
  expect(row(db, "H").summarized_at).toBeNull();
});

test("a call hidden during the pass costs no model run and gets no notes, unless it is asked for by id", async () => {
  const db = seeded();
  upsertTranscript(db, call("B", "2026-05-26T09:00:00.000Z"), "2026-05-28T00:00:00.000Z");
  const seen: string[] = [];
  // a duplicate tab of B is ingested while C1's notes are being written: B is hidden meanwhile
  const hiding = okSummarizer((r) => { seen.push(r.callId!); if (r.callId === "C1") setHidden(db, "B", true, "duplicate"); });
  const report = await summarize(db, {}, deps(hiding));
  expect(report).toMatchObject({ total: 2, ok: 1, discarded: 1 });
  expect(seen).toEqual(["C1"]);
  expect(row(db, "B").summarized_at).toBeNull();
  // asked for by id, a hidden call still gets its notes
  expect(await summarize(db, { callId: "B" }, deps(okSummarizer((r) => seen.push(r.callId!))))).toMatchObject({ ok: 1 });
  expect(seen).toEqual(["C1", "B"]);
  expect(row(db, "B").summarized_at).toBe(NOW.toISOString());
});

test("a call hidden during its own model run is not saved, and gets no language retry", async () => {
  const db = seeded();
  let runs = 0;
  const english = { ...NOTES, overview: "- **Billing**: the migration plan for the payment provider", short_summary: "The team discussed moving billing." };
  const hidingSelf: Summarizer = {
    run: async () => { runs++; setHidden(db, "C1", true, "duplicate"); return { ok: true, summary: english, model: "sonnet" }; },
  };
  expect(await summarize(db, {}, deps(hidingSelf, { outputLanguage: "ru" }))).toMatchObject({ ok: 0, discarded: 1 });
  expect(runs).toBe(1); // the wrong language would have asked again: not for a hidden call
  expect(row(db, "C1").summarized_at).toBeNull();
  // the save itself is guarded: visibleOnly refuses a hidden call
  expect(saveSummary(db, "C1", NOTES, "m", NOW.toISOString(), { transcriptHash: row(db, "C1").transcript_hash, visibleOnly: true })).toBe(false);
  expect(saveSummary(db, "C1", NOTES, "m", NOW.toISOString(), { transcriptHash: row(db, "C1").transcript_hash })).toBe(true);
});

test("a failure of a run made from an older transcript is not charged to the re-ingested one", async () => {
  const db = seeded();
  let finishes = 0;
  const reingestThen = (f: SummaryResult): Summarizer => ({
    run: async () => {
      // the recorder re-finishes the call while the model runs: its attempts are reset for the new transcript
      upsertTranscript(db, call("C1", "2026-05-27T09:00:00.000Z", `${LONG} (re-finished ${++finishes})`), "2026-05-29T00:00:00.000Z");
      return f;
    },
  });
  const report = await summarize(db, {}, deps(reingestThen(summaryFailure("timed out after 180 s", "timeout"))));
  expect(report).toMatchObject({ failed: 1 });
  expect(row(db, "C1")).toMatchObject({ summary_attempts: 0, summary_next_at: null, summary_error: null, summary_error_kind: null });
  expect(getPendingCalls(db, { now: NOW })).toEqual(["C1"]);
  // not charged, not deferred either: a provider-level failure and an unproven call-level one leave it alone too
  await summarize(db, {}, deps(reingestThen(summaryFailure("overloaded", "overloaded"))));
  await summarize(db, {}, deps(reingestThen(summaryFailure("bad json", "output_invalid")), { evidence: () => false }));
  expect(row(db, "C1")).toMatchObject({ summary_attempts: 0, summary_next_at: null, summary_error: null });
  // the same failure for the transcript it was made from is charged as before
  await summarize(db, {}, deps({ run: async () => summaryFailure("timed out after 180 s", "timeout") }));
  expect(row(db, "C1")).toMatchObject({ summary_attempts: 1, summary_error_kind: "timeout" });
});

test("per-call failures back off 1 h, 6 h, 24 h and the call is failed after 3; `summarize <id>` resets it", async () => {
  const db = seeded();
  const bad: Summarizer = { run: async () => summaryFailure("bad json", "output_invalid") };
  let now = NOW;
  const d = () => deps(bad, { now: () => now });
  const report = await summarize(db, {}, d());
  expect(report).toMatchObject({ ok: 0, failed: 1, errors: [{ callId: "C1", error: "bad json", kind: "output_invalid", scope: "call" }] });
  expect(row(db, "C1")).toMatchObject({ summary_attempts: 1, summary_error_kind: "output_invalid", summary_error: "bad json", summary_next_at: "2026-05-29T11:00:00.000Z", summarized_at: null });
  expect(getPendingCalls(db, { now })).toEqual([]); // backing off
  now = new Date("2026-05-29T11:00:00.000Z");
  await summarize(db, {}, d());
  expect(row(db, "C1")).toMatchObject({ summary_attempts: 2, summary_next_at: "2026-05-29T17:00:00.000Z" });
  now = new Date("2026-05-29T17:00:00.000Z");
  await summarize(db, {}, d());
  expect(row(db, "C1")).toMatchObject({ summary_attempts: MAX_SUMMARY_ATTEMPTS, summary_next_at: "2026-05-30T17:00:00.000Z" });
  expect(getCallDetail(db, "C1")!.summary_state).toBe("failed");
  expect(getPendingCalls(db, { now: new Date("2026-06-10T00:00:00.000Z") })).toEqual([]); // failed for good
  const retried = await summarize(db, { callId: "C1" }, deps(okSummarizer(), { now: () => now }));
  expect(retried.ok).toBe(1);
  expect(row(db, "C1")).toMatchObject({ summary_attempts: 0, summary_next_at: null, summary_error_kind: null });
});

test("a provider-level failure stops the run and charges no call", async () => {
  const db = seeded();
  upsertTranscript(db, call("C2", "2026-05-28T09:00:00.000Z"), "2026-05-28T00:00:00.000Z");
  let runs = 0;
  let stoppedWith: string | null = null;
  const quota: Summarizer = { run: async () => { runs++; return summaryFailure("Usage limit reached", "quota"); } };
  const report = await summarize(db, {}, deps(quota, { onStop: (f) => { stoppedWith = f.kind; } }));
  expect(runs).toBe(1);
  expect(stoppedWith!).toBe("quota");
  expect(report.stopped).toMatchObject({ reason: "provider", failure: { kind: "quota", scope: "provider" } });
  expect(row(db, "C2")).toMatchObject({ summary_attempts: 0, summary_next_at: null, summary_error: "Usage limit reached", summary_error_kind: "quota" });
  expect(getPendingCalls(db, { now: NOW })).toEqual(["C2", "C1"]);
});

test("the evidence rule: before any success, a call-level failure defers the call without charging it and stops", async () => {
  const db = seeded();
  upsertTranscript(db, call("C2", "2026-05-28T09:00:00.000Z"), "2026-05-28T00:00:00.000Z");
  let stops = 0;
  const bad: Summarizer = { run: async () => summaryFailure("claude did not return structured_output", "output_invalid") };
  const report = await summarize(db, {}, deps(bad, { evidence: () => false, onStop: () => { stops++; } }));
  expect(report.stopped?.reason).toBe("provider");
  expect(stops).toBe(1);
  expect(row(db, "C2")).toMatchObject({ summary_attempts: 0, summary_next_at: "2026-05-29T11:00:00.000Z", summary_error_kind: "output_invalid" });
  expect(row(db, "C1").summary_error).toBeNull(); // never tried
});

test("two call-level failures in a row stop the run: a regression cannot charge (and run) every call of a backlog", async () => {
  const db = seeded();
  for (const [i, id] of ["C2", "C3", "C4", "C5"].entries()) upsertTranscript(db, call(id, `2026-05-28T0${i + 1}:00:00.000Z`), "2026-05-28T00:00:00.000Z");
  const seen: string[] = [];
  let beats = 0;
  let stoppedWith: string | null = null;
  // newest first: C5 fine, then everything fails alike
  const regressed: Summarizer = { run: async (req) => { seen.push(req.callId!); return seen.length === 1 ? okSummarizer().run(req) : summaryFailure("claude returned output that does not match the summary schema", "output_invalid"); } };
  const report = await summarize(db, {}, deps(regressed, { onCall: () => { beats++; }, onStop: (f) => { stoppedWith = f.kind; } }));
  expect(seen).toEqual(["C5", "C4", "C3"]);
  expect(beats).toBe(3);
  expect(report).toMatchObject({ total: 5, ok: 1, failed: 2, stopped: { reason: "provider", failure: { kind: "output_invalid", scope: "call" }, callFailuresInARow: 2 } });
  expect(stoppedWith!).toBe("output_invalid");
  expect(row(db, "C4").summary_attempts).toBe(1);
  expect(row(db, "C3").summary_attempts).toBe(1);
  expect(row(db, "C2").summary_error).toBeNull(); // never tried
  expect(row(db, "C1").summary_error).toBeNull();
  // one failure between successes goes on
  const db2 = seeded();
  for (const id of ["C2", "C3"]) upsertTranscript(db2, call(id, `2026-05-28T0${id === "C2" ? 1 : 2}:00:00.000Z`), "2026-05-28T00:00:00.000Z");
  let n = 0;
  const flaky: Summarizer = { run: async (req) => (n++ === 1 ? summaryFailure("timed out", "timeout") : okSummarizer().run(req)) };
  expect(await summarize(db2, {}, deps(flaky))).toMatchObject({ total: 3, ok: 2, failed: 1 });
});

test("the hourly budget stops the run before a model call; stubs do not count", async () => {
  const db = seeded();
  upsertTranscript(db, call("SHORT", "2026-05-28T09:00:00.000Z", "hello, can you hear me?"), "2026-05-28T00:00:00.000Z");
  let runs = 0;
  const report = await summarize(db, {}, deps(okSummarizer(() => runs++), { runsLeft: () => 0 }));
  expect(runs).toBe(0);
  expect(report).toMatchObject({ ok: 1, stubbed: 1, stopped: { reason: "budget" } });
});

test("a transcript under ~60 words gets a local stub: what was said, no model call", async () => {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, call("S", "2026-05-28T09:00:00.000Z", "wrong link, let us reschedule"), "2026-05-28T00:00:00.000Z");
  let runs = 0;
  const report = await summarize(db, {}, deps(okSummarizer(() => runs++)));
  expect(runs).toBe(0);
  expect(report).toMatchObject({ ok: 1, stubbed: 1 });
  const r = row(db, "S");
  expect(r.summary_model).toBe(STUB_MODEL);
  expect(r.overview).toBe("- **Test User**: wrong link, let us reschedule\n- **Alice Kim**: yes, agreed, let us do it");
  expect(JSON.parse(r.summary_json)).toMatchObject({ action_items: [], decisions: [], keywords: [] });
  expect(r.summary_hash).toBe(r.transcript_hash);
});

test("a summary in the wrong language is asked for once more with a stronger instruction", async () => {
  const db = seeded();
  const prompts: string[] = [];
  const russian = { ...NOTES, overview: "- **Биллинг**: план миграции платёжного провайдера", short_summary: "Команда обсудила перенос биллинга и сроки." };
  let n = 0;
  const flaky: Summarizer = { run: async (req) => { prompts.push(req.prompt); return { ok: true, summary: n++ === 0 ? { ...NOTES, overview: "- **Billing**: the migration plan for the payment provider", short_summary: "The team discussed moving billing." } : russian, model: "sonnet" }; } };
  const report = await summarize(db, {}, deps(flaky, { outputLanguage: "ru" }));
  expect(report.ok).toBe(1);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("IMPORTANT: the previous answer was not written in Russian");
  expect(row(db, "C1").overview).toBe(russian.overview);
  expect(JSON.parse(row(db, "C1").summary_usage ?? "{}").warning).toBeUndefined();
});

test("still the wrong language after the retry: stored, with a warning in the usage", async () => {
  const db = seeded();
  const english = { ...NOTES, overview: "- **Billing**: the migration plan for the payment provider", short_summary: "The team discussed moving billing." };
  const report = await summarize(db, {}, deps(okSummarizer(undefined, english), { outputLanguage: "ru" }));
  expect(report.ok).toBe(1);
  expect(JSON.parse(row(db, "C1").summary_usage).warning).toBe("language");
});

test("owners outside the participants become unassigned; impossible due dates become null", async () => {
  const db = seeded();
  const notes = { ...NOTES, action_items: [
    { owner: "test user", task: "keep", due: "2026-06-05" },
    { owner: "Bob Invented", task: "reassign", due: "2026-02-30" },
    { owner: "unassigned", task: "none", due: "next week" },
  ] };
  await summarize(db, {}, deps(okSummarizer(undefined, notes)));
  expect(JSON.parse(row(db, "C1").summary_json).action_items).toEqual([
    { owner: "Test User", task: "keep", due: "2026-06-05" },
    { owner: "unassigned", task: "reassign", due: null },
    { owner: "unassigned", task: "none", due: null },
  ]);
});

test("a voice nobody could name is not a participant in the prompt and never an owner in the saved notes", async () => {
  // Found in review 2026-09-29 (names-languages#6): "Speaker 1" was listed with the participants, so an owner
  // "Speaker 1" passed validation and joined the tasks of unrelated people in get_action_items/list_owners.
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, call("S1", "2026-05-27T09:00:00.000Z", LONG, {
    speakers: [{ id: 1, name: "Test User" }, { id: 2, name: "Speaker 1" }],
    turns: [
      turn(0, LONG, { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2 }),
      turn(1, "I will write the customer guide", { speakerName: "Speaker 1", speakerId: 2, startTime: 2, endTime: 4 }),
    ],
  }), "2026-05-28T00:00:00.000Z");
  let prompt = "";
  const notes = { ...NOTES, action_items: [{ owner: "Speaker 1", task: "write the customer guide", due: null }, { owner: "Test User", task: "plan", due: null }] };
  const logs: string[] = [];
  expect((await summarize(db, {}, deps(okSummarizer((r) => { prompt = r.prompt; }, notes), { log: (l) => logs.push(l) }))).ok).toBe(1);
  expect(prompt).toContain("PARTICIPANTS:\n- Test User\n\nUNIDENTIFIED VOICES: Speaker 1.");
  expect(prompt).toContain("Speaker 1: I will write the customer guide"); // the transcript still reads
  expect(JSON.parse(row(db, "S1").summary_json).action_items).toEqual([
    { owner: "unassigned", task: "write the customer guide", due: null },
    { owner: "Test User", task: "plan", due: null },
  ]);
  expect(logs).toContain('summarize S1: owner "Speaker 1" is an unidentified voice, not a person');
});

test("a call that timed out twice is tried once more at low effort", async () => {
  const db = seeded();
  db.run("UPDATE calls SET summary_attempts = 2, summary_error_kind = 'timeout' WHERE id = 'C1'");
  let effort: string | undefined = "unset";
  await summarize(db, {}, deps(okSummarizer((r) => { effort = r.effort; })));
  expect(effort!).toBe("low");
});

test("the automatic window: calls older than 7 days wait for --backlog", async () => {
  const db = seeded();
  upsertTranscript(db, call("OLD", "2026-05-01T09:00:00.000Z"), "2026-05-02T00:00:00.000Z");
  const cutoff = backlogCutoff(NOW);
  expect(cutoff).toBe("2026-05-22T10:00:00.000Z");
  expect(getPendingCalls(db, { now: NOW, since: cutoff })).toEqual(["C1"]);
  expect(getPendingCalls(db, { now: NOW })).toEqual(["C1", "OLD"]);
});

test("a short transcript's stub notes keep the chat label on a message", () => {
  const stub = stubSummary([
    { speaker_id: 1, speaker_name: "Test User", text: "Quick one.", start_time: 0, end_time: 1, kind: null },
    { speaker_id: 1, speaker_name: "Test User", text: "https://example.com/x", start_time: 2, end_time: 2, kind: "chat" },
    { speaker_id: 1, speaker_name: "Test User", text: "Plan:\n- item one\n- item two", start_time: 3, end_time: 3, kind: "chat" },
  ]);
  // A multi-line message is one bullet: its "- item" lines are not bullets of their own.
  expect(stub.overview).toBe("- **Test User**: Quick one.\n- **Test User (chat)**: https://example.com/x\n- **Test User (chat)**: Plan: / - item one / - item two");
});

for (const slots of [1, 2]) {
  test(`fallback model attempts reserve individual slots (${slots} available)`, async () => {
    const db = seeded();
    const invoked: string[] = [];
    let charged = 0;
    const summarizer: Summarizer = {
      managesAttempts: true,
      run: req => runWithModelFallback({
        key: "test", primary: "primary", fallback: "fallback", beforeAttempt: req.beforeAttempt,
        run: async model => {
          invoked.push(model);
          return model === "primary" ? summaryFailure("Unavailable model", "model_unavailable")
            : { ok: true, summary: NOTES, model };
        },
      }),
    };
    try {
      const report = await summarize(db, {}, deps(summarizer, { runsLeft: () => slots - charged, onRun: () => charged++ }));
      expect(invoked).toEqual(slots === 1 ? ["primary"] : ["primary", "fallback"]);
      expect(charged).toBe(slots);
      expect(report).toMatchObject({ ok: slots === 1 ? 0 : 1, failed: 0 });
      expect(row(db, "C1").summary_attempts).toBe(0);
      if (slots === 1) {
        expect(report.stopped?.reason).toBe("budget");
        expect(getPendingCalls(db, { now: NOW })).toEqual(["C1"]);
      }
    } finally { db.close(); }
  });
}

test("a hidden recording is rechecked before a provider-managed fallback", async () => {
  const db = seeded();
  let runs = 0;
  const summarizer: Summarizer = {
    managesAttempts: true,
    run: req => runWithModelFallback({
      key: "test", primary: "primary", fallback: "fallback", beforeAttempt: req.beforeAttempt,
      run: async () => {
        runs++;
        setHidden(db, "C1", true, "test");
        return summaryFailure("Unavailable model", "model_unavailable");
      },
    }),
  };
  try {
    const report = await summarize(db, {}, deps(summarizer));
    expect(runs).toBe(1);
    expect(report).toMatchObject({ failed: 0, discarded: 1 });
    expect(row(db, "C1").summarized_at).toBeNull();
  } finally { db.close(); }
});
