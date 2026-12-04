import { afterAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_KEYS, type Config } from "../src/config";
import { getPendingCalls } from "../src/core/queries";
import type { MeetingTranscript } from "../src/core/transcript";
import type { DaemonContext, RouteHandler } from "../src/daemon/main";
import { AI_WORKER_HOOK, createAiWorker, launchAiWorker, type AiWorkerDeps } from "../src/daemon/ai-worker";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { EmbedError, type Embedder } from "../src/embed";
import { embedStatusFile, loadEmbedBreaker } from "../src/embed/breaker";
import { acquireAiLock } from "../src/summarize/ai-lock";
import { llmStatusFile, loadAiBreaker } from "../src/summarize/breaker";
import { summaryFailure, type AiProvider, type ProviderCheck, type SummaryFailure, type SummaryRequest, type SummaryResult } from "../src/summarize/schema";
import { resolvePaths } from "../src/paths";
import { resolveProvider } from "../src/llm/select";
import { FakeEmbedder, testConfig, transcript, turn } from "./helpers";
import { claudeHandler, cliDeps, fakeRun, SUMMARY } from "./ai-fakes";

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
