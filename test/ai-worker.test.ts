import { afterAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, renameSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_KEYS, type Config } from "../src/config";
import { getPendingCalls } from "../src/core/queries";
import type { MeetingTranscript } from "../src/core/transcript";
import type { DaemonContext, RouteHandler } from "../src/daemon/main";
import { AI_WORKER_HOOK, createAiWorker, launchAiWorker, type AiWorkerDeps } from "../src/daemon/ai-worker";
import { authorizeFinishedGroupNotes } from "../src/daemon/group-summaries";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { EmbedError, type Embedder } from "../src/embed";
import { embedStatusFile, loadEmbedBreaker } from "../src/embed/breaker";
import { acquireAiLock } from "../src/summarize/ai-lock";
import { llmStatusFile, loadAiBreaker } from "../src/summarize/breaker";
import { summaryFailure, type AiProvider, type ProviderCheck, type SummaryFailure, type SummaryRequest, type SummaryResult } from "../src/summarize/schema";
import { resolvePaths } from "../src/paths";
import { NO_AI_FOUND, resolveProvider } from "../src/llm/select";
import { OpenAiSummarizer } from "../src/llm/openai";
import { createApp } from "../src/recorder/app";
import { groupNotesFor, meetingSummary, type Runtime } from "../src/recorder/calls";
import { storedGroupNotes, requestGroupNotes, GROUP_NOTES_FILE } from "../src/recorder/group-notes";
import { hiddenCalls } from "../src/store/hidden";
import { FakeEmbedder, testConfig, transcript, turn } from "./helpers";
import { claudeEnvelope, claudeHandler, cliDeps, fakeRun, SUMMARY } from "./ai-fakes";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-ai-worker-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const WORDS = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
const T0 = Date.parse("2026-09-26T10:00:00.000Z");

function call(id: string, date: string): MeetingTranscript {
  return transcript({
    id, title: `Call ${id}`, meetingDate: date, duration: 30, speakers: [{ id: 1, name: "Test User" }],
    turns: [turn(0, `billing ${WORDS}`, { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 60 })],
  });
}

class FakeProvider implements AiProvider {
  readonly name = "claude" as const;
  configKey = "claude|claude|sonnet|medium";
  runs: SummaryRequest[] = [];
  probes = 0;
  check: () => Promise<ProviderCheck> = async () => ({ ok: true, identity: "a@b.c (max)", version: "2.1.280" });
  answer: (req: SummaryRequest) => SummaryResult = () => ({ ok: true, summary: SUMMARY, model: "claude-sonnet", usage: { provider: "claude", model: "claude-sonnet" } });
  probeAnswer: () => { ok: true } | SummaryFailure = () => ({ ok: true });
  async run(req: SummaryRequest): Promise<SummaryResult> {
    this.runs.push(req);
    return this.answer(req);
  }
  async probe() {
    this.probes++;
    return this.probeAnswer();
  }
}

interface Harness {
  ctx: DaemonContext;
  db: Database;
  provider: FakeProvider;
  logs: string[];
  routes: Map<string, RouteHandler>;
  statusParts: (() => unknown)[];
  stops: (() => void | Promise<void>)[];
  ingest(id: string): void;
  setDb(db: Database | null): void;
  clock: { now: number };
  embeds: { count: number };
  deps: Partial<AiWorkerDeps>;
  reaped: string[];
  killed: { count: number };
  config: { current: Partial<Config> };
}

let seq = 0;
function harness(opts: { config?: Partial<Config>; embedder?: () => Embedder | null; dbReady?: boolean } = {}): Harness {
  const dir = join(root, `h${seq++}`);
  const env = { MEET_ASSISTANT_HOME: join(dir, "data"), MEET_ASSISTANT_CONFIG_DIR: join(dir, "config") };
  const paths = resolvePaths(env, dir);
  const db = openDb(":memory:");
  migrate(db);
  let current: Database | null = opts.dbReady === false ? null : db;
  const listeners: ((id: string) => void)[] = [];
  const logs: string[] = [];
  const routes = new Map<string, RouteHandler>();
  const statusParts: (() => unknown)[] = [];
  const stops: (() => void | Promise<void>)[] = [];
  // outputLanguage en: the fake notes are English (ru would make the orchestrator ask again for Russian)
  const config = { current: { aiMaxSummariesPerHour: 6, voyageApiKey: "vk", outputLanguage: "en", ...opts.config } as Partial<Config> };
  const ctx = {
    env, home: dir, paths,
    config: () => testConfig(config.current),
    recorderPaths: {}, recorder: {},
    log: (line: string) => logs.push(line),
    store: { db: () => current, state: () => ({ state: current ? "ok" : "starting" }), onIngested: (l: (id: string) => void) => listeners.push(l) },
    addStatus: (part: () => unknown) => statusParts.push(part),
    addRoute: (method: string, path: string, handler: RouteHandler) => routes.set(`${method} ${path}`, handler),
    onStop: (cleanup: () => void | Promise<void>) => stops.push(cleanup),
  } as unknown as DaemonContext;
  const provider = new FakeProvider();
  const clock = { now: T0 };
  const embeds = { count: 0 };
  const reaped: string[] = [];
  const killed = { count: 0 };
  const counting = (): Embedder => {
    const inner = new FakeEmbedder("voyage-4", 64);
    return { model: "voyage-4", dim: 64, provider: "voyage", embed: async (t, k) => { embeds.count++; return inner.embed(t, k); } };
  };
  const deps: Partial<AiWorkerDeps> = {
    now: () => new Date(clock.now),
    resolve: async () => ({ kind: "ok", provider }),
    makeEmbedder: opts.embedder ?? (() => counting()),
    loadPrompt: () => "TEMPLATE",
    reap: async (workDir) => { reaped.push(workDir); return "none"; },
    killChildren: async () => { killed.count++; },
    intervalMs: 3_600_000,
    debounceMs: 0,
    dbPollMs: () => 5,
    timeZone: "UTC",
  };
  return {
    ctx, db, provider, logs, routes, statusParts, stops, clock, embeds, deps, reaped, killed, config,
    ingest: (id) => listeners.forEach((l) => l(id)),
    setDb: (next) => { current = next; },
  };
}

const row = (db: Database, id: string) => db.query("SELECT * FROM calls WHERE id = ?").get(id) as Record<string, any>;
function blockNotesWrite(h: Harness, dir: string): void {
  const state = groupNotes(h);
  writeFileSync(join(dir, GROUP_NOTES_FILE), JSON.stringify(state));
  const file = join(dir, `group-notes-${state.membership}.json`);
  rmSync(file);
  mkdirSync(file);
}

function runtime(h: Harness): Runtime {
  return { current: null, queued: [], selfName: h.ctx.config().selfName ?? "", now: h.clock.now,
    mergeGapMinutes: h.ctx.config().mergeGapMinutes };
}

function currentGroup(h: Harness, id = "first") {
  return meetingSummary(h.ctx.paths.recordingsDir, id, runtime(h), () => hiddenCalls(h.db))!;
}

function groupNotes(h: Harness, id = "first") {
  return groupNotesFor(h.ctx.paths.recordingsDir, currentGroup(h, id), runtime(h));
}

function savedNotes(h: Harness, dir: string) {
  return storedGroupNotes(dir, currentGroup(h).guard?.digest);
}

function requestNotes(h: Harness, dir: string): void {
  const state = groupNotes(h);
  requestGroupNotes(dir, state, state.membership);
}

function rejoin(h: Harness, id: string, minutes: number, finishedAt = h.clock.now, speech = id, speaker = "Test User"): string {
  const start = T0 + minutes * 60_000;
  const t = call("meet:" + id, new Date(start).toISOString());
  t.turns[0]!.text = `${speech} ${WORDS}`;
  t.turns[0]!.speakerName = speaker;
  t.speakers[0]!.name = speaker;
  upsertTranscript(h.db, t, new Date(finishedAt).toISOString());
  const dir = join(h.ctx.paths.recordingsDir, id);
  mkdirSync(dir, { recursive: true });
  const events = [
    { t: start, name: "call.joined", data: { code: "abc-defg-hij" } },
    { t: start + 60_000, name: "call.ended", data: {} },
  ];
  writeFileSync(join(dir, "events.jsonl"), events.map(event => JSON.stringify(event)).join("\n"));
  writeFileSync(join(dir, "transcript.json"), JSON.stringify({ ...t, schema: "google-meet-catcher/transcript@1", gaps: [] }));
  writeFileSync(join(dir, "db.json"), JSON.stringify({ id: t.id }));
  const done = join(dir, "done.json");
  writeFileSync(done, JSON.stringify({ status: "published", callStartMs: start }));
  utimesSync(done, finishedAt / 1000, finishedAt / 1000);
  if (finishedAt === h.clock.now) {
    authorizeFinishedGroupNotes(h.ctx.paths.recordingsDir, dir, runtime(h), () => hiddenCalls(h.db), finishedAt);
  }
  return dir;
}

test("whole-meeting and isolated notes share one hourly slot", async () => {
  const h = harness({ config: { aiMaxSummariesPerHour: 1 } });
  const first = rejoin(h, "first", -8);
  rejoin(h, "second", -6);
  const prompts: string[] = [];
  const provider = new OpenAiSummarizer({
    baseUrl: "https://api.openai.com/v1/chat/completions", apiKey: "fake", model: "gpt-5",
  }, async (_url, init) => {
    prompts.push(String(init?.body));
    return Response.json({
      choices: [{ message: { content: JSON.stringify(SUMMARY) } }],
    });
  }, () => new Date(h.clock.now));
  h.deps.resolve = async () => ({ kind: "ok", provider });
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    expect((await worker.runPass()).summaries).toMatchObject({ ok: 1, total: 3 });
    expect(prompts[0]).toContain("first word0");
    expect(prompts[0]).toContain("second word0");
    expect(savedNotes(h, first)).toMatchObject({ state: "ready", notes: SUMMARY });
    expect(row(h.db, "meet:first").summarized_at).toBeNull();
    expect(row(h.db, "meet:second").summarized_at).toBeNull();
    h.clock.now += 3_600_001;
    expect((await worker.runPass()).summaries).toMatchObject({ ok: 1, total: 2 });
    h.clock.now += 3_600_001;
    expect((await worker.runPass()).summaries).toMatchObject({ ok: 1, total: 1 });
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("second word0");
    expect(prompts[1]).not.toContain("first word0");
    expect(prompts[2]).toContain("first word0");
    expect(prompts[2]).not.toContain("second word0");
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("recent isolated notes predate activation and whole-meeting notes still require a request", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8, T0 - 5000);
  rejoin(h, "second", -6, T0 - 5000);
  upsertTranscript(h.db, call("legacy-import", new Date(T0 - 86_400_000).toISOString()), new Date(T0 - 5000).toISOString());
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    expect((await worker.runPass()).summaries).toMatchObject({ total: 3, ok: 3 });
    expect(row(h.db, "legacy-import").summarized_at).not.toBeNull();
    expect(savedNotes(h, first)).toBeNull();
    requestNotes(h, first);
    expect((await worker.runPass()).summaries).toMatchObject({ total: 1, ok: 1 });
    expect(savedNotes(h, first)).toMatchObject({ state: "ready", notes: SUMMARY });
    expect(row(h.db, "meet:first").summarized_at).not.toBeNull();
    expect(row(h.db, "meet:second").summarized_at).not.toBeNull();
    expect((await worker.runPass()).summaries).toMatchObject({ total: 0 });
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("switching the gap from zero cannot schedule yesterday's whole-meeting notes", async () => {
  const h = harness({ config: { mergeGapMinutes: 0 } });
  const first = rejoin(h, "first", -8);
  rejoin(h, "second", -6);
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    h.clock.now += 86_400_000;
    h.config.current.mergeGapMinutes = 20;
    expect((await worker.runPass()).summaries).toMatchObject({ total: 0 });
    expect(savedNotes(h, first)).toBeNull();
    expect(h.provider.runs.some(req => req.callId === "first")).toBe(false);
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("reconfiguring a nonzero gap restores the original notes without another model run", async () => {
  const h = harness();
  const first = rejoin(h, "first", -50);
  rejoin(h, "second", -45);
  rejoin(h, "third", -18);
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    expect(savedNotes(h, first)?.state).toBe("ready");
    h.config.current.mergeGapMinutes = 30;
    await worker.runPass();
    h.config.current.mergeGapMinutes = 20;
    await worker.runPass();
    expect(h.provider.runs.filter(req => req.callId === "first")).toHaveLength(1);
    expect(savedNotes(h, first)?.state).toBe("ready");
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("a requested historical group survives the second member's same-tab rename", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8, T0 - 5000);
  const second = rejoin(h, "second", -6, T0 - 5000);
  requestNotes(h, first);
  renameSync(second, second + "~1");
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    expect(h.provider.runs.filter(req => req.callId === "first")).toHaveLength(1);
    expect(savedNotes(h, first)?.state).toBe("ready");
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("an in-flight group run saves once when its first recording moves to a part directory", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8);
  rejoin(h, "second", -6);
  const initialAnswer = h.provider.answer;
  h.provider.answer = req => {
    if (req.callId === "first") renameSync(first, first + "~1");
    return initialAnswer(req);
  };
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    expect((await worker.runPass()).summaries).toMatchObject({ ok: 3 });
    expect(storedGroupNotes(first + "~1", currentGroup(h, "first~1").guard?.digest)?.state).toBe("ready");
    await worker.runPass();
    expect(h.provider.runs.filter(req => req.callId === "first")).toHaveLength(1);
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("skipped recording speech and names stay out of whole-meeting prompts", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8, T0, "private skipped", "Skipped Speaker");
  h.db.query("DELETE FROM calls WHERE id = 'meet:first'").run();
  writeFileSync(join(first, "db.json"), JSON.stringify({ skipped: true }));
  rejoin(h, "second", -6, T0, "eligible speech");
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    const request = h.provider.runs.find(req => req.callId === "first");
    expect(request?.prompt).toContain("eligible speech");
    expect(request?.prompt).not.toContain("private skipped");
    expect(request?.prompt).not.toContain("Skipped Speaker");
    expect(request?.prompt).not.toContain("Call meet:first");
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("an unloadable group does not cause the worker to resolve the provider", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8);
  const second = rejoin(h, "second", -6);
  requestNotes(h, first);
  h.db.query("DELETE FROM calls").run();
  rmSync(join(second, "transcript.json"));
  let resolutions = 0;
  h.deps.resolve = async () => { resolutions++; return { kind: "ok", provider: h.provider }; };
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    await worker.runPass();
    expect(resolutions).toBe(0);
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("a whole-meeting save failure defers its retry and does not starve isolated notes", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8);
  rejoin(h, "second", -6);
  const initialAnswer = h.provider.answer;
  h.provider.answer = req => {
    if (req.callId === "first") blockNotesWrite(h, first);
    return initialAnswer(req);
  };
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    expect(row(h.db, "meet:first").summarized_at).not.toBeNull();
    expect(row(h.db, "meet:second").summarized_at).not.toBeNull();
    await worker.stop();
    const restarted = createAiWorker(h.ctx, h.deps);
    try {
      await restarted.runPass();
      expect(h.provider.runs.filter(req => req.callId === "first")).toHaveLength(1);
    } finally {
      await restarted.stop();
    }
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("a persistently unwritable meeting cannot take every hourly slot from isolated notes", async () => {
  const h = harness({ config: { aiMaxSummariesPerHour: 1 } });
  const first = rejoin(h, "first", -8);
  rejoin(h, "second", -6);
  const initialAnswer = h.provider.answer;
  h.provider.answer = req => {
    if (req.callId === "first") blockNotesWrite(h, first);
    return initialAnswer(req);
  };
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    expect(h.provider.runs.map(req => req.callId)).toEqual(["first"]);
    for (let hour = 0; hour < 3; hour++) {
      h.clock.now += 3_600_001;
      await worker.runPass();
    }
    expect(row(h.db, "meet:first").summarized_at).not.toBeNull();
    expect(row(h.db, "meet:second").summarized_at).not.toBeNull();
    expect(h.provider.runs.filter(req => req.callId === "first")).toHaveLength(1);
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("one hourly slot defers the Claude model fallback to the next hour", async () => {
  const h = harness({ config: { llmProvider: "claude", claudeModel: "opus", aiMaxSummariesPerHour: 1 } });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const run = fakeRun(claudeHandler({ run: spec => spec.args.includes("opus")
    ? { code: 1, stdout: claudeEnvelope({ is_error: true, api_error_status: 404, result: "There's an issue with the selected model (opus)." }) }
    : { stdout: claudeEnvelope() } }));
  h.deps.resolve = resolveProvider;
  h.deps.providerDeps = { ...cliDeps(run), fetch: async () => new Response(""), workDir: h.ctx.paths.llmWorkDir, systemPromptFile: "/s" };
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    const modelCalls = run.specs.filter(spec => spec.args[0] === "-p");
    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0]?.args).not.toContain("--fallback-model");
    expect(loadAiBreaker(llmStatusFile(h.ctx.paths.stateDir)).runs).toHaveLength(1);
    h.clock.now += 3_600_001;
    expect((await worker.runPass()).summaries).toMatchObject({ ok: 1 });
    const models = run.specs.filter(spec => spec.args[0] === "-p").map(spec => spec.args[spec.args.indexOf("--model") + 1]);
    expect(models).toEqual(["opus", "sonnet"]);
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("one hourly slot defers the Codex model fallback to the next hour", async () => {
  const h = harness({ config: { llmProvider: "codex", codexModel: "gpt-6-luna", aiMaxSummariesPerHour: 1 } });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const run = fakeRun(spec => {
    if (spec.args[0] === "--version") return { stdout: "codex-cli 0.154.0" };
    if (spec.args[0] === "login") return { stdout: "Logged in using ChatGPT" };
    if (spec.args.includes("--help")) return { stdout: "--ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --sandbox --color --json --output-schema --output-last-message" };
    if (spec.args.includes("-m")) return { code: 1, stdout: JSON.stringify({ type: "turn.failed",
      error: { message: "The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account." } }) };
    writeFileSync(spec.args[spec.args.indexOf("-o") + 1]!, JSON.stringify(SUMMARY));
    return {};
  });
  h.deps.resolve = resolveProvider;
  h.deps.providerDeps = { ...cliDeps(run), fetch: async () => new Response(""), workDir: h.ctx.paths.llmWorkDir, systemPromptFile: "/s" };
  const worker = createAiWorker(h.ctx, h.deps);
  const modelCalls = () => run.specs.filter(spec => spec.args[0] === "exec" && !spec.args.includes("--help"));
  try {
    await worker.runPass();
    expect(modelCalls()).toHaveLength(1);
    expect(loadAiBreaker(llmStatusFile(h.ctx.paths.stateDir)).runs).toHaveLength(1);
    h.clock.now += 3_600_001;
    expect((await worker.runPass()).summaries).toMatchObject({ ok: 1 });
    expect(modelCalls()).toHaveLength(2);
    expect(modelCalls()[1]?.args).not.toContain("-m");
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("Write notes reports why auto is off before accepting a historical request", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8, T0 - 5000);
  rejoin(h, "second", -6, T0 - 5000);
  const run = fakeRun(() => ({ code: null, spawnError: { code: "ENOENT", message: "not found" } }));
  h.deps.resolve = resolveProvider;
  h.deps.providerDeps = { ...cliDeps(run), fetch: async () => new Response(""), workDir: h.ctx.paths.llmWorkDir, systemPromptFile: "/s" };
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    const secret = "synthetic-secret";
    const app = createApp({
      secret, callsDir: h.ctx.paths.recordingsDir, port: () => 27556, build: null,
      runtime: () => runtime(h), config: () => ({ apiKey: null, selfName: "" }),
      hidden: () => hiddenCalls(h.db),
      ingest: { handlePcm: () => new Response(), handleEvent: () => new Response(), recordEvent: () => new Response() },
      disk: { status: () => null, markFull: () => {} },
      finishing: () => ({ current: null, queued: [] }), log: h.ctx.log,
      checkGroupNotesOff: () => worker.checkGroupNotesOff(),
    });
    const response = await app(new Request("http://127.0.0.1:27556/v2/guarded/notes", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, host: "127.0.0.1:27556" },
      body: JSON.stringify({ id: "first", guard: currentGroup(h).guard }),
    }));
    expect(response.status).toBe(409);
    expect(await response.text()).toContain(NO_AI_FOUND);
    expect(savedNotes(h, first)).toBeNull();
    expect(worker.status().ai).toMatchObject({ provider: "auto", state: "off", message: NO_AI_FOUND });
    expect(run.specs).toHaveLength(2);
  } finally {
    await worker.stop();
    h.db.close();
  }
});

for (const changed of ["membership", "transcript"] as const) {
  test(`a whole-meeting run discards its result when the ${changed} changes`, async () => {
    const h = harness();
    const first = rejoin(h, "first", -8);
    rejoin(h, "second", -6);
    h.provider.answer = req => {
      if (req.callId === "first") {
        if (changed === "membership") rejoin(h, "third", -4);
        else rejoin(h, "second", -6, T0, "new transcript");
      }
      return { ok: true, summary: SUMMARY, model: "m" };
    };
    const worker = createAiWorker(h.ctx, h.deps);
    try {
      expect((await worker.runPass()).summaries).toMatchObject({ total: 3, ok: 2 });
      expect(savedNotes(h, first)?.state).not.toBe("ready");
    } finally {
      await worker.stop();
      h.db.close();
    }
  });
}

test("a whole-meeting provider failure leaves member notes pending under the same breaker", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8);
  rejoin(h, "second", -6);
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    h.provider.answer = () => summaryFailure("Provider is overloaded", "overloaded");
    expect((await worker.runPass()).summaries).toMatchObject({ total: 3, failed: 1, ok: 0 });
    expect(savedNotes(h, first)).toMatchObject({ attempts: 0, errorKind: "overloaded" });
    expect((await worker.runPass()).summaries).toEqual({ skipped: "paused: overloaded" });
    expect(h.provider.runs.map(req => req.callId)).toEqual(["first"]);
  } finally {
    await worker.stop();
    h.db.close();
  }
});

test("a whole-meeting failure backs off and an explicit retry can run outside the automatic window", async () => {
  const h = harness();
  const first = rejoin(h, "first", -8);
  rejoin(h, "second", -6);
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass(); // establish provider evidence and write all three jobs
    rejoin(h, "second", -6, T0, "changed");
    requestNotes(h, first);
    h.provider.answer = req => req.callId === "first" ? summaryFailure("timed out", "timeout")
      : { ok: true, summary: SUMMARY, model: "m" };
    for (const [attempts, delayHours] of [[1, 1], [2, 6], [3, 24]] as const) {
      expect((await worker.runPass()).summaries).toMatchObject({ failed: 1 });
      expect(savedNotes(h, first)).toMatchObject({ attempts, nextAt: h.clock.now + delayHours * 3_600_000 });
      expect((await worker.runPass()).summaries).toMatchObject({ total: 0 });
      h.clock.now += delayHours * 3_600_000;
    }
    expect(h.provider.runs.at(-1)).toMatchObject({ callId: "first", effort: "low" });
    expect(savedNotes(h, first)).toMatchObject({ state: "failed" });
    h.clock.now += 8 * 86_400_000;
    requestNotes(h, first);
    requestNotes(h, first);
    h.provider.answer = () => ({ ok: true, summary: SUMMARY, model: "m" });
    expect((await worker.runPass()).summaries).toMatchObject({ failed: 0, ok: 1, total: 1 });
    expect(savedNotes(h, first)).toMatchObject({ attempts: 0, state: "ready" });
    expect((await worker.runPass()).summaries).toMatchObject({ total: 0 });
  } finally {
    await worker.stop();
    h.db.close();
  }
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

test("waits for the store, then summarizes and indexes on ingest; reaps an orphan first", async () => {
  const h = harness({ dbReady: false });
  const worker = await launchAiWorker(h.ctx, h.deps);
  expect(h.reaped).toEqual([h.ctx.paths.llmWorkDir]);
  await Bun.sleep(30);
  expect(h.provider.runs).toHaveLength(0); // no store yet: nothing happened, nothing crashed
  upsertTranscript(h.db, call("meet:a", "2026-09-26T09:00:00.000Z"), "2026-09-26T09:30:00.000Z");
  h.setDb(h.db);
  await until(() => row(h.db, "meet:a").indexed_at !== null);
  expect(h.provider.runs.map((r) => r.callId)).toEqual(["meet:a"]);
  expect(row(h.db, "meet:a")).toMatchObject({ summary_model: "claude-sonnet", summary_hash: row(h.db, "meet:a").transcript_hash });
  // a new ingest wakes it again
  upsertTranscript(h.db, call("meet:b", "2026-09-26T09:40:00.000Z"), "2026-09-26T09:50:00.000Z");
  h.ingest("meet:b");
  await until(() => row(h.db, "meet:b").indexed_at !== null);
  expect(h.provider.runs.map((r) => r.callId)).toEqual(["meet:a", "meet:b"]);
  expect(h.statusParts).toHaveLength(1);
  expect(h.statusParts[0]!()).toMatchObject({ ai: { state: "ok" }, search: { provider: "voyage", state: "ok" } });
  expect(h.routes.has("POST /v2/ai/resume")).toBe(true);
  expect(h.stops).toHaveLength(1);
  await worker.stop();
});

test("ai_max_summaries_per_hour caps model runs, counted across passes in llm-status.json", async () => {
  const h = harness({ config: { aiMaxSummariesPerHour: 2 } });
  for (const [i, id] of ["x", "y", "z"].entries()) upsertTranscript(h.db, call(id, `2026-09-26T0${i + 1}:00:00.000Z`), "2026-09-26T09:00:00.000Z");
  const worker = createAiWorker(h.ctx, h.deps);
  await worker.runPass();
  expect(h.provider.runs.map((r) => r.callId)).toEqual(["z", "y"]);
  expect(loadAiBreaker(llmStatusFile(h.ctx.paths.stateDir)).runs).toHaveLength(2);
  await worker.runPass();
  expect(h.provider.runs).toHaveLength(2);
  h.clock.now += 61 * 60_000;
  await worker.runPass();
  expect(h.provider.runs.map((r) => r.callId)).toEqual(["z", "y", "x"]);
  await worker.stop();
});

test("calls older than 7 days are the backlog: not summarized automatically, named in the status", async () => {
  const h = harness();
  upsertTranscript(h.db, call("old", "2026-09-10T09:00:00.000Z"), "2026-09-10T10:00:00.000Z");
  upsertTranscript(h.db, call("new", "2026-09-25T09:00:00.000Z"), "2026-09-25T10:00:00.000Z");
  const worker = createAiWorker(h.ctx, h.deps);
  await worker.runPass();
  expect(h.provider.runs.map((r) => r.callId)).toEqual(["new"]);
  expect(worker.status()).toEqual({ ai: { provider: "claude", identity: "a@b.c (max)", state: "ok", message: "1 older call(s) have no notes: run `meet-assistant summarize --backlog`" } });
  await worker.stop();
});

test("an auth failure pauses the provider with the fix; the 30-minute probe resumes it", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  upsertTranscript(h.db, call("b", "2026-09-26T09:00:00.000Z"), "2026-09-26T09:30:00.000Z");
  h.provider.answer = () => summaryFailure("Failed to authenticate: OAuth session expired and could not be refreshed", "auth");
  const worker = createAiWorker(h.ctx, h.deps);
  await worker.runPass();
  expect(h.provider.runs).toHaveLength(1); // stopped at the first call: the second was not tried
  expect(row(h.db, "a").summary_attempts).toBe(0);
  expect(worker.status()).toEqual({ ai: { provider: "claude", identity: "a@b.c (max)", state: "paused", message: "Claude login expired: run `claude` in a terminal and log in", retryAt: T0 + 30 * 60_000 } });
  await worker.runPass();
  expect(h.provider.runs).toHaveLength(1);
  expect(h.provider.probes).toBe(0);
  h.clock.now += 30 * 60_000;
  h.provider.probeAnswer = () => summaryFailure("still expired", "auth");
  await worker.runPass();
  expect(h.provider.probes).toBe(1);
  expect(h.provider.runs).toHaveLength(1);
  h.clock.now += 30 * 60_000;
  h.provider.probeAnswer = () => ({ ok: true });
  h.provider.answer = () => ({ ok: true, summary: SUMMARY, model: "m" });
  await worker.runPass();
  expect(h.provider.probes).toBe(2);
  expect(h.provider.runs).toHaveLength(3);
  expect(worker.status()).toMatchObject({ ai: { state: "ok" } });
  await worker.stop();
});

test("POST /v2/ai/resume resets the breaker and runs at once", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  h.provider.answer = () => summaryFailure("You've hit your session limit", "quota");
  const worker = await launchAiWorker(h.ctx, h.deps);
  await until(() => h.provider.runs.length === 1);
  await until(() => !worker.busy());
  expect(worker.status()).toMatchObject({ ai: { state: "paused" } });
  h.provider.answer = () => ({ ok: true, summary: SUMMARY, model: "m" });
  const response = await h.routes.get("POST /v2/ai/resume")!(new Request("http://127.0.0.1/v2/ai/resume", { method: "POST" }), new URL("http://127.0.0.1/v2/ai/resume"));
  expect(await response.json()).toMatchObject({ ok: true, ai: { state: "ok" } });
  await until(() => row(h.db, "a").summarized_at !== null);
  await worker.stop();
});

test("POST /v2/ai/resume checks the login at once: a login still missing is in the answer, a fixed one runs the notes", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const loggedOut = "Claude is not logged in: run `claude` in a terminal and log in";
  h.provider.check = async () => ({ ok: false, failure: summaryFailure(loggedOut, "auth") });
  const worker = await launchAiWorker(h.ctx, h.deps);
  await until(() => !worker.busy() && worker.status().ai?.state === "paused");
  const resume = async () => (await h.routes.get("POST /v2/ai/resume")!(new Request("http://127.0.0.1/v2/ai/resume", { method: "POST" }), new URL("http://127.0.0.1/v2/ai/resume"))).json();
  // Not "ok" for the moment between the reset and the next pass: the page that asked would show the pause gone, then back.
  expect(await resume()).toMatchObject({ ok: true, ai: { state: "paused", message: loggedOut } });
  await until(() => !worker.busy());
  expect(h.provider.runs).toHaveLength(0);
  h.provider.check = async () => ({ ok: true, identity: "a@b.c (max)", version: "2.1.280" });
  expect(await resume()).toMatchObject({ ok: true, ai: { state: "ok" } });
  await until(() => row(h.db, "a").summarized_at !== null);
  await worker.stop();
});

test("a check slower than the caller can wait answers without it, and records what it finds when it ends", async () => {
  const h = harness();
  h.deps.resumeCheckMs = 20;
  let finish!: (check: ProviderCheck) => void;
  h.provider.check = () => new Promise((resolve) => { finish = resolve; });
  const worker = createAiWorker(h.ctx, h.deps);
  expect(await worker.resume()).toMatchObject({ ai: { state: "ok" } });
  finish({ ok: false, failure: summaryFailure("Claude is not logged in: run `claude` in a terminal and log in", "auth") });
  await until(() => worker.status().ai?.state === "paused");
  await worker.stop();
});

test("a check failure (logged out) is shown with its fix and re-checked every pass, at no cost", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  h.provider.check = async () => ({ ok: false, failure: summaryFailure("Claude is not logged in: run `claude` in a terminal and log in", "auth") });
  const worker = createAiWorker(h.ctx, h.deps);
  await worker.runPass();
  expect(h.provider.runs).toHaveLength(0);
  expect(worker.status()).toMatchObject({ ai: { state: "paused", message: "Claude is not logged in: run `claude` in a terminal and log in" } });
  h.provider.check = async () => ({ ok: true, identity: "a@b.c (max)", version: "2.1.280" });
  await worker.runPass();
  expect(h.provider.runs).toHaveLength(1);
  expect(worker.status()).toMatchObject({ ai: { state: "ok" } });
  await worker.stop();
});

test("llm_provider auto with an expired Claude login and no Codex: paused with the fix, never off", async () => {
  const h = harness(); // llm_provider auto (the default)
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const run = fakeRun((spec) => spec.cmd === "codex" ? { code: null, spawnError: { code: "ENOENT", message: "not found" } } : claudeHandler({ auth: null })(spec));
  h.deps.resolve = resolveProvider;
  h.deps.providerDeps = { ...cliDeps(run), fetch: (async () => new Response("")) as unknown as typeof fetch, workDir: "/w", systemPromptFile: "/s" };
  const worker = createAiWorker(h.ctx, h.deps);
  expect((await worker.runPass()).summaries).toEqual({ skipped: "check: auth" });
  expect(worker.status()).toEqual({ ai: { provider: "claude", state: "paused", message: "Claude is not logged in: run `claude` in a terminal and log in" } });
  expect(run.specs.some((spec) => spec.args.includes("-p"))).toBe(false); // no model run
  await worker.stop();
});

test("the evidence rule: output_invalid before any success defers the call and backs the provider off", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  h.provider.answer = () => summaryFailure("claude returned output that does not match the summary schema", "output_invalid");
  const worker = createAiWorker(h.ctx, h.deps);
  await worker.runPass();
  expect(row(h.db, "a")).toMatchObject({ summary_attempts: 0, summary_error_kind: "output_invalid" });
  expect(loadAiBreaker(llmStatusFile(h.ctx.paths.stateDir))).toMatchObject({ kind: "output_invalid", retryAt: T0 + 5 * 60_000, level: 1 });
  // once the provider has proven itself, the same failure is the call's
  h.clock.now += 2 * 60 * 60_000;
  upsertTranscript(h.db, call("b", "2026-09-26T09:30:00.000Z"), "2026-09-26T09:40:00.000Z");
  let n = 0;
  h.provider.answer = () => (n++ === 0 ? { ok: true, summary: SUMMARY, model: "m" } : summaryFailure("bad", "output_invalid"));
  await worker.runPass();
  expect(row(h.db, "b").summarized_at).not.toBeNull();
  expect(row(h.db, "a")).toMatchObject({ summary_attempts: 1, summary_error_kind: "output_invalid" });
  await worker.stop();
});

test("AI notes off: no provider runs, status says off, and the index is still built", async () => {
  const h = harness({ config: { llmProvider: "none" } });
  h.deps.resolve = async () => ({ kind: "off", provider: "none", reason: "AI notes are off (llm_provider is none)" });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const worker = createAiWorker(h.ctx, h.deps);
  expect(worker.status()).toEqual({ ai: { provider: "none", state: "off", message: "AI notes are off (llm_provider is none)" } });
  const report = await worker.runPass();
  expect(report.summaries).toEqual({ skipped: "off" });
  expect(report.index).toEqual({ ok: 1, failed: 0, total: 1 });
  expect(worker.status()).toMatchObject({ ai: { state: "off" } });
  await worker.stop();
});

test("no embedder is a clean no-op; a rejected embedding key stops indexing until the key changes", async () => {
  const off = harness({ embedder: () => null });
  upsertTranscript(off.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  expect((await createAiWorker(off.ctx, off.deps).runPass()).index).toEqual({ skipped: "off" });

  let rejected = true;
  const h = harness({
    embedder: () => ({ model: "voyage-4", dim: 64, provider: "voyage", embed: async (t, k) => {
      h.embeds.count++;
      if (rejected) throw new EmbedError("Voyage API 401: invalid key", "key_rejected", 401);
      return new FakeEmbedder("voyage-4", 64).embed(t, k);
    } }),
  });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const worker = createAiWorker(h.ctx, h.deps);
  expect((await worker.runPass()).index).toMatchObject({ ok: 0, failed: 0, total: 1 }); // the probe of a fresh index failed
  expect(loadEmbedBreaker(embedStatusFile(h.ctx.paths.stateDir)).state).toBe("key_rejected");
  h.clock.now += 24 * 3_600_000;
  expect((await worker.runPass()).index).toEqual({ skipped: "key_rejected" });
  expect(h.embeds.count).toBe(1);
  rejected = false;
  h.config.current = { ...h.config.current, voyageApiKey: "new-key" };
  expect((await worker.runPass()).index).toEqual({ ok: 1, failed: 0, total: 1 });
  await worker.stop();
});

test("retry (POST /v2/ai/resume) gives a rejected embedding key one more try; a key still refused blocks again", async () => {
  let rejected = true;
  const h = harness({
    embedder: () => ({ model: "voyage-4", dim: 64, provider: "voyage", embed: async (t, k) => {
      h.embeds.count++;
      if (rejected) throw new EmbedError("Voyage API 403: this region is not supported", "key_rejected", 403);
      return new FakeEmbedder("voyage-4", 64).embed(t, k);
    } }),
  });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const worker = await launchAiWorker(h.ctx, h.deps);
  const resume = () => h.routes.get("POST /v2/ai/resume")!(new Request("http://127.0.0.1/v2/ai/resume", { method: "POST" }), new URL("http://127.0.0.1/v2/ai/resume"));
  const embedState = () => loadEmbedBreaker(embedStatusFile(h.ctx.paths.stateDir)).state;
  await until(() => embedState() === "key_rejected" && !worker.busy());
  expect(h.embeds.count).toBe(1);
  // the same key, still refused: one request, blocked again
  await resume();
  await until(() => h.embeds.count === 2 && !worker.busy());
  expect(embedState()).toBe("key_rejected");
  // the refusal was fixed on the provider's side (the key string is the same): retry indexes
  rejected = false;
  await resume();
  await until(() => row(h.db, "a").indexed_at !== null);
  expect(embedState()).toBe("ok");
  await worker.stop();
});

test("an embedding identity from the daemon's environment never wipes the index; from config.json it is rebuilt", async () => {
  const embedDimEnv = CONFIG_KEYS.find((spec) => spec.key === "embed_dim")!.env;
  let dim = 64;
  const h = harness({
    embedder: () => ({ model: "voyage-4", dim, provider: "voyage", embed: async (t, k) => {
      h.embeds.count++;
      return new FakeEmbedder("voyage-4", dim).embed(t, k);
    } }),
  });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const worker = createAiWorker(h.ctx, h.deps);
  expect((await worker.runPass()).index).toEqual({ ok: 1, failed: 0, total: 1 });
  const chunks = h.db.query("SELECT hex(embedding) e FROM chunks").all();
  const spent = h.embeds.count;
  // a daemon started by hand in a shell that sets embed_dim
  (h.ctx.env as Record<string, string>)[embedDimEnv] = "32";
  dim = 32;
  expect((await worker.runPass()).index).toEqual({ ok: 0, failed: 0, total: 1 });
  expect(h.embeds.count).toBe(spent);
  expect(h.db.query("SELECT hex(embedding) e FROM chunks").all()).toEqual(chunks);
  expect(h.db.query("SELECT dim FROM embed_meta").get()).toEqual({ dim: 64 });
  const search = worker.searchStatus().search;
  expect(search.state).toBe("error");
  expect(search.message).toContain("the index was built with voyage voyage-4/64, the configuration asks for voyage voyage-4/32: the index was kept");
  expect(search.message).toContain(`${embedDimEnv} set in the service's environment`);
  // the same identity from config.json: probe, wipe, rebuild
  delete (h.ctx.env as Record<string, string>)[embedDimEnv];
  h.clock.now += 6 * 60_000; // past the breaker's first backoff
  expect((await worker.runPass()).index).toEqual({ ok: 1, failed: 0, total: 1 });
  expect(h.db.query("SELECT dim FROM embed_meta").get()).toEqual({ dim: 32 });
  await worker.stop();
});

test("a pass is skipped while the CLI holds the ai lock", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const worker = createAiWorker(h.ctx, h.deps);
  const held = acquireAiLock(h.ctx.paths.locksDir);
  expect(held.ok).toBe(true);
  expect(await worker.runPass()).toEqual({ skipped: "locked" });
  if (held.ok) held.handle.release();
  expect((await worker.runPass()).summaries).toMatchObject({ ok: 1 });
  expect(getPendingCalls(h.db, { now: new Date(h.clock.now) })).toEqual([]);
  await worker.stop();
});

test("stop kills running AI children, and a run killed by the stop does not pause the provider", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  let release: (r: SummaryResult) => void = () => {};
  h.provider.run = async (req) => {
    h.provider.runs.push(req);
    return new Promise<SummaryResult>((resolve) => { release = resolve; });
  };
  h.deps.killChildren = async () => { h.killed.count++; release(summaryFailure("claude exited SIGTERM", "unknown")); };
  const worker = createAiWorker(h.ctx, h.deps);
  const pass = worker.runPass();
  await until(() => h.provider.runs.length === 1);
  expect(worker.busy()).toBe(true);
  await worker.stop();
  await pass;
  expect(h.killed.count).toBe(1);
  expect(worker.busy()).toBe(false);
  expect(loadAiBreaker(llmStatusFile(h.ctx.paths.stateDir)).kind).toBeNull();
});

test("a store handle that startStore replaces later is listened to as well", async () => {
  const h = harness({ dbReady: false });
  const worker = await launchAiWorker(h.ctx, h.deps);
  const listeners: ((id: string) => void)[] = [];
  (h.ctx as { store: unknown }).store = { db: () => h.db, state: () => ({ state: "ok" }), onIngested: (l: (id: string) => void) => listeners.push(l) };
  await until(() => listeners.length === 1); // picked up by the poll that found the database
  upsertTranscript(h.db, call("late", "2026-09-26T09:00:00.000Z"), "2026-09-26T09:30:00.000Z");
  listeners[0]!("late");
  await until(() => row(h.db, "late").summarized_at !== null);
  await worker.stop();
});

test("nothing pending: no provider check at all; auto's check is not run twice", async () => {
  const h = harness();
  let resolves = 0;
  let checks = 0;
  const check = h.provider.check;
  h.provider.check = async () => { checks++; return check(); };
  h.deps.resolve = async () => { resolves++; return { kind: "ok", provider: h.provider, check: await h.provider.check() }; };
  const worker = createAiWorker(h.ctx, h.deps);
  expect((await worker.runPass()).summaries).toEqual({ ok: 0, failed: 0, stubbed: 0, total: 0 });
  expect({ resolves, checks }).toEqual({ resolves: 0, checks: 0 });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  expect((await worker.runPass()).summaries).toMatchObject({ ok: 1 });
  expect({ resolves, checks }).toEqual({ resolves: 1, checks: 1 }); // the resolution's check, reused
  await worker.stop();
});

test("a failed check (a locked keychain) keeps a quota pause, its reset time and the evidence", async () => {
  const h = harness();
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  upsertTranscript(h.db, call("b", "2026-09-26T09:00:00.000Z"), "2026-09-26T09:30:00.000Z");
  let n = 0;
  const reset = T0 + 3 * 60 * 60_000;
  h.provider.answer = () => (n++ === 0 ? { ok: true, summary: SUMMARY, model: "m" } : summaryFailure("You've hit your session limit", "quota", "provider", reset));
  const worker = createAiWorker(h.ctx, h.deps);
  await worker.runPass();
  const paused = loadAiBreaker(llmStatusFile(h.ctx.paths.stateDir));
  expect(paused).toMatchObject({ kind: "quota", retryAt: reset, lastSuccessAt: T0 });
  h.clock.now += 10 * 60_000;
  h.provider.check = async () => ({ ok: false, failure: summaryFailure("`claude --version` failed: keychain locked", "cli_error") });
  await worker.runPass();
  h.clock.now += 10 * 60_000;
  h.provider.check = async () => ({ ok: true, identity: "a@b.c (max)", version: "2.1.280" });
  expect((await worker.runPass()).summaries).toEqual({ skipped: "paused: quota" });
  expect(loadAiBreaker(llmStatusFile(h.ctx.paths.stateDir))).toMatchObject({ kind: "quota", retryAt: reset, lastSuccessAt: T0, check: null });
  expect(h.provider.runs).toHaveLength(2);
  // another account is a fresh start
  h.provider.check = async () => ({ ok: true, identity: "other@b.c (max)", version: "2.1.280" });
  h.provider.answer = () => ({ ok: true, summary: SUMMARY, model: "m" });
  expect((await worker.runPass()).summaries).toMatchObject({ ok: 1 });
  await worker.stop();
});

test("stop cancels the indexer between calls and requests; the breaker learns nothing from it", async () => {
  let worker: ReturnType<typeof createAiWorker> | null = null;
  let embeds = 0;
  const h = harness({
    config: { llmProvider: "none" },
    embedder: () => ({ model: "voyage-4", dim: 64, provider: "voyage", embed: async (t, k, o) => {
      embeds++;
      if (embeds === 3) {
        void worker!.stop();
        expect(o?.signal?.aborted).toBe(true);
      }
      return new FakeEmbedder("voyage-4", 64).embed(t, k);
    } }),
  });
  h.deps.resolve = async () => ({ kind: "off", provider: "none", reason: "off" });
  for (const id of ["a", "b", "c", "d"]) upsertTranscript(h.db, call(id, `2026-09-2${id.charCodeAt(0) - 96}T08:00:00.000Z`), "2026-09-26T09:00:00.000Z");
  worker = createAiWorker(h.ctx, h.deps);
  const report = await worker.runPass();
  expect(embeds).toBe(3); // the probe, the first call, the second call's request that saw the stop
  expect(report.index).toEqual({ ok: 1, failed: 0, total: 4 });
  expect(loadEmbedBreaker(embedStatusFile(h.ctx.paths.stateDir))).toMatchObject({ state: "ok", level: 0 });
});

test("the search part of /v2/status: off, a rejected key, a probe that failed", async () => {
  const off = harness({ embedder: () => null, config: { embedProvider: "none" } });
  expect(createAiWorker(off.ctx, off.deps).searchStatus()).toEqual({ search: { provider: "none", state: "off", message: "search index is off (embed_provider is none): search is keyword-only" } });

  let mode: "rejected" | "typo" | "ok" = "rejected";
  const h = harness({
    embedder: () => ({ model: "voyage-4", dim: 64, provider: "voyage", embed: async (t, k) => {
      if (mode === "rejected") throw new EmbedError("Voyage API 401: invalid key", "key_rejected", 401);
      if (mode === "typo") throw new EmbedError("Voyage API 400: model not found", "bad_request", 400);
      return new FakeEmbedder("voyage-4", 64).embed(t, k);
    } }),
  });
  upsertTranscript(h.db, call("a", "2026-09-26T08:00:00.000Z"), "2026-09-26T09:00:00.000Z");
  const worker = await launchAiWorker(h.ctx, { ...h.deps, intervalMs: 3_600_000 });
  await until(() => !worker.busy() && loadEmbedBreaker(embedStatusFile(h.ctx.paths.stateDir)).state !== "ok");
  expect(worker.searchStatus().search).toMatchObject({ provider: "voyage", state: "error", message: expect.stringContaining("fix the key") });
  expect((h.statusParts[0]!() as { search: unknown; ai: unknown }).search).toEqual(worker.searchStatus().search);
  mode = "typo";
  h.config.current = { ...h.config.current, voyageApiKey: "another-key" };
  expect(worker.searchStatus().search).toEqual({ provider: "voyage", state: "ok" }); // a new key: nothing known yet
  await worker.runPass();
  expect(worker.searchStatus().search).toMatchObject({ state: "error", message: expect.stringContaining("check embed_model"), retryAt: T0 + 5 * 60_000 });
  await worker.stop();
});

test("the hook has the DaemonHooks shape", () => {
  expect(typeof AI_WORKER_HOOK.startAiWorker).toBe("function");
});

test("isolated recordings without a meeting date keep their normal archive order", async () => {
  const h = harness({ config: { aiMaxSummariesPerHour: 1 } });
  upsertTranscript(h.db, call("dated", "2026-09-26T08:00:00Z"), "2026-09-26T08:30:00Z");
  upsertTranscript(h.db, call("undated", "2026-09-26T07:00:00Z"), "2026-09-26T09:30:00Z");
  h.db.query("UPDATE calls SET meeting_date = NULL WHERE id = 'undated'").run();
  const worker = createAiWorker(h.ctx, h.deps);
  try {
    await worker.runPass();
    expect(h.provider.runs.map(req => req.callId)).toEqual(["undated"]);
    expect(row(h.db, "undated").summarized_at).not.toBeNull();
    expect(row(h.db, "dated").summarized_at).toBeNull();
  } finally {
    await worker.stop();
    h.db.close();
  }
});
