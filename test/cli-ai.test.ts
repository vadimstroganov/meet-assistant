import { afterAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../src/cli/deps";
import { runCli } from "../src/cli/registry";
import { CONFIG_KEYS, loadConfig, type Config } from "../src/config";
import { CALL_DETAIL_FIELDS, saveSummary } from "../src/core/queries";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { embedKeyFingerprint, type Embedder } from "../src/embed";
import { indexSkipKey } from "../src/indexer";
import { acquireAiLock } from "../src/summarize/ai-lock";
import type { Summarizer, SummaryRequest } from "../src/summarize/schema";
import { FakeEmbedder, testConfig, transcript, turn } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-cli-ai-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const WORDS = Array.from({ length: 70 }, (_, i) => `item${i}`).join(" ");
const NOW = new Date("2026-09-26T12:00:00.000Z");

function seeded(): Database {
  const db = openDb(":memory:");
  migrate(db);
  const add = (id: string, date: string) => upsertTranscript(db, transcript({
    id, title: `Call ${id}`, meetingDate: date, duration: 10, speakers: [{ id: 1, name: "Test User" }],
    turns: [turn(0, `billing ${WORDS}`, { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 5 })],
  }), "2026-09-26T00:00:00.000Z");
  add("NEW", "2026-09-25T09:00:00.000Z");
  add("OLD", "2026-09-01T09:00:00.000Z");
  return db;
}

let seq = 0;
function harness(opts: {
  config?: Partial<Config>; summarizer?: Summarizer; lockDir?: string; env?: Record<string, string>;
  loadConfig?: () => Config; embedder?: (cfg: Config) => Embedder | null;
} = {}) {
  const db = seeded();
  const out: string[] = [];
  const err: string[] = [];
  const seen: SummaryRequest[] = [];
  const locks = opts.lockDir ?? join(root, `locks-${seq++}`);
  const deps = {
    io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
    env: opts.env ?? {}, home: "/home/u", now: () => NOW,
    loadConfig: opts.loadConfig ?? (() => testConfig({ outputLanguage: "en", ...opts.config })),
    openDb: () => db, openDbReadonly: () => db, migrate: () => {},
    makeSummarizer: () => opts.summarizer ?? ({
      run: async (req: SummaryRequest) => {
        seen.push(req);
        return { ok: true, summary: { overview: "- **Billing**: planned the migration of the billing system", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: ["billing"] }, model: "m" };
      },
    }),
    makeEmbedder: opts.embedder ?? (() => new FakeEmbedder("fake-1", 64)),
    readPrompt: () => "TEMPLATE",
    aiLock: () => acquireAiLock(locks),
  } as unknown as CliDeps;
  return { db, out, err, seen, deps, locks };
}

test("hide and unhide: a hidden call leaves list, search and stats; list --all shows it marked", async () => {
  const h = harness();
  expect(await runCli(["hide", "OLD", "--reason", "test"], h.deps)).toBe(0);
  expect(h.out.pop()).toBe("hidden OLD (test); `meet-assistant unhide OLD` shows it again");
  expect((h.db.query("SELECT hidden, hidden_reason FROM calls WHERE id = 'OLD'").get())).toEqual({ hidden: 1, hidden_reason: "test" });
  await runCli(["list"], h.deps);
  expect(h.out.join("\n")).not.toContain("OLD");
  h.out.length = 0;
  await runCli(["list", "--all"], h.deps);
  expect(h.out.find((l) => l.includes("OLD"))).toBe("2026-09-01T09:00:00.000Z  ·h OLD  Call OLD");
  h.out.length = 0;
  await runCli(["list", "--all", "--json"], h.deps);
  expect(JSON.parse(h.out.join("\n")).map((r: { id: string; hidden: boolean }) => [r.id, r.hidden])).toEqual([["NEW", false], ["OLD", true]]);
  h.out.length = 0;
  await runCli(["search", "--json", "billing"], h.deps);
  expect(JSON.parse(h.out.join("\n")).map((hit: { call_id: string }) => hit.call_id)).toEqual(["NEW"]);
  h.out.length = 0;
  await runCli(["stats", "--json"], h.deps);
  expect(JSON.parse(h.out.join("\n"))).toMatchObject({ calls: 1, hidden: 1 });
  h.out.length = 0;
  await runCli(["show", "OLD"], h.deps);
  expect(h.out.join("\n")).toContain("(hidden: test)");
  expect(await runCli(["unhide", "OLD"], h.deps)).toBe(0);
  expect((h.db.query("SELECT hidden, hidden_reason FROM calls WHERE id = 'OLD'").get())).toEqual({ hidden: 0, hidden_reason: null });
  h.out.length = 0;
  await runCli(["list"], h.deps);
  expect(h.out.join("\n")).toContain("OLD");
});

test("hide defaults the reason to user; unknown ids and a missing id are errors", async () => {
  const h = harness();
  expect(await runCli(["hide", "NEW"], h.deps)).toBe(0);
  expect(h.db.query("SELECT hidden_reason FROM calls WHERE id = 'NEW'").get()).toEqual({ hidden_reason: "user" });
  expect(await runCli(["hide", "NOPE"], h.deps)).toBe(1);
  expect(h.err).toContain("not found: NOPE");
  expect(await runCli(["unhide", "NOPE"], h.deps)).toBe(1);
  expect(await runCli(["hide"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("error: hide requires a call id");
});

test("show --json is the same allowlisted view as MCP get_call", async () => {
  const h = harness();
  saveSummary(h.db, "NEW", { overview: "o", short_summary: "s", action_items: [], decisions: [], open_questions: [], keywords: [] }, "m", NOW.toISOString(), { transcriptHash: (h.db.query("SELECT transcript_hash t FROM calls WHERE id='NEW'").get() as { t: string }).t, usage: { inputTokens: 5 } });
  expect(await runCli(["show", "NEW", "--json"], h.deps)).toBe(0);
  const view = JSON.parse(h.out.join("\n"));
  expect(Object.keys(view)).toEqual([...CALL_DETAIL_FIELDS]);
  expect(view).toMatchObject({ summary_state: "ready", hidden: false });
});

test("summarize writes notes for the last 7 days and names the backlog; --backlog takes the older ones", async () => {
  const h = harness();
  expect(await runCli(["summarize", "--status"], h.deps)).toBe(0);
  expect(h.out).toEqual(["1 pending, 1 older (summarize --backlog)"]);
  h.out.length = 0;
  expect(await runCli(["summarize"], h.deps)).toBe(0);
  expect(h.seen.map((r) => r.callId)).toEqual(["NEW"]);
  expect(h.out).toEqual(["summarized 1/1 (failed: 0)"]);
  expect(h.err).toEqual(["1 older call(s) have no notes: run `meet-assistant summarize --backlog`"]);
  h.out.length = 0;
  h.err.length = 0;
  expect(await runCli(["summarize", "--backlog"], h.deps)).toBe(0);
  expect(h.seen.map((r) => r.callId)).toEqual(["NEW", "OLD"]);
  expect(h.err).toEqual([]);
});

test("summarize <id> retries a failed call: its attempts are reset", async () => {
  const h = harness();
  h.db.run("UPDATE calls SET summary_attempts = 3, summary_error_kind = 'output_invalid', summary_error = 'bad' WHERE id = 'OLD'");
  expect(await runCli(["summarize", "OLD"], h.deps)).toBe(0);
  expect(h.db.query("SELECT summary_attempts, summary_error, summarized_at IS NOT NULL AS done FROM calls WHERE id = 'OLD'").get())
    .toEqual({ summary_attempts: 0, summary_error: null, done: 1 });
});

test("summarize and index wait their turn: the ai lock is shared with the daemon's AI worker", async () => {
  const lockDir = join(root, "shared-locks");
  const held = acquireAiLock(lockDir);
  expect(held.ok).toBe(true);
  const h = harness({ lockDir });
  expect(await runCli(["summarize"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain(`AI notes are being written by another process (pid ${process.pid})`);
  expect(await runCli(["index"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("the index is being built by another process");
  if (held.ok) held.handle.release();
  h.err.length = 0;
  expect(await runCli(["index"], h.deps)).toBe(0);
  expect(h.out.pop()).toBe("indexed 2/2 (failed: 0)");
  // released after the run: the next one gets the lock
  expect(await runCli(["summarize"], h.deps)).toBe(0);
});

test("transcript works on a hidden call and says it is hidden; an unknown id is an error", async () => {
  const h = harness();
  h.db.run("UPDATE calls SET hidden = 1, hidden_reason = 'duplicate', duplicate_of = 'NEW' WHERE id = 'OLD'");
  expect(await runCli(["transcript", "OLD"], h.deps)).toBe(0);
  expect(h.err).toEqual(["note: this call is hidden (duplicate, duplicate of NEW)"]);
  expect(h.out[0]).toStartWith("Test User: billing item0");
  expect(await runCli(["transcript", "NOPE"], h.deps)).toBe(1);
  expect(h.err).toContain("not found: NOPE");
});

test("summarize and index guard Ctrl-C while they run: the cleanup releases the ai lock; the guard is removed after", async () => {
  const lockDir = join(root, "guard-locks");
  const h = harness({ lockDir });
  const guards: { cleanup: () => void; removed: boolean }[] = [];
  let heldDuringRun: boolean | null = null;
  (h.deps as { guardInterrupt?: CliDeps["guardInterrupt"] }).guardInterrupt = (cleanup) => {
    const guard = { cleanup, removed: false };
    guards.push(guard);
    return () => { guard.removed = true; };
  };
  const inner = h.deps.makeSummarizer;
  h.deps.makeSummarizer = (cfg) => {
    const s = inner(cfg);
    return {
      run: async (req) => {
        heldDuringRun = !acquireAiLock(lockDir).ok; // the CLI holds the lock while the model runs
        return s.run(req);
      },
    };
  };
  expect(await runCli(["summarize"], h.deps)).toBe(0);
  expect(heldDuringRun!).toBe(true);
  expect(guards).toHaveLength(1);
  expect(guards[0]!.removed).toBe(true);
  expect(await runCli(["index"], h.deps)).toBe(0);
  expect(guards).toHaveLength(2);
  expect(guards[1]!.removed).toBe(true);

  // what a Ctrl-C does: the guard's cleanup releases the lock (then the process exits 130)
  const release = { ran: false };
  (h.deps as { guardInterrupt?: CliDeps["guardInterrupt"] }).guardInterrupt = (cleanup) => {
    cleanup();
    release.ran = true;
    return () => {};
  };
  h.db.run("UPDATE calls SET summarized_at = NULL, summary_hash = NULL");
  h.deps.makeSummarizer = (cfg) => {
    const s = inner(cfg);
    return {
      run: async (req) => {
        const other = acquireAiLock(lockDir); // released by the cleanup: another process may take it
        expect(other.ok).toBe(true);
        if (other.ok) other.handle.release();
        return s.run(req);
      },
    };
  };
  expect(await runCli(["summarize"], h.deps)).toBe(0);
  expect(release.ran).toBe(true);
});

test("summarize --backlog stops after two calls in a row fail alike, and says why", async () => {
  const h = harness({
    summarizer: { run: async () => ({ ok: false, message: "claude returned output that does not match the summary schema", kind: "output_invalid", scope: "call" }) },
  });
  const add = (id: string, date: string) => upsertTranscript(h.db, transcript({
    id, title: `Call ${id}`, meetingDate: date, duration: 10, speakers: [{ id: 1, name: "Test User" }],
    turns: [turn(0, `billing ${WORDS}`, { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 5 })],
  }), "2026-09-26T00:00:00.000Z");
  add("X1", "2026-08-01T09:00:00.000Z");
  add("X2", "2026-07-01T09:00:00.000Z");
  expect(await runCli(["summarize", "--backlog"], h.deps)).toBe(1);
  expect(h.out).toEqual(["summarized 0/4 (failed: 2)"]);
  expect(h.err.at(-1)).toBe("stopped: 2 calls in a row failed (output_invalid); the other calls were left for later");
});

test("index --status leaves a call refused under this configuration out of the pending count", async () => {
  const h = harness();
  expect(await runCli(["index"], h.deps)).toBe(0);
  const cfg = testConfig({ outputLanguage: "en" });
  h.db.run("UPDATE calls SET indexed_hash = ? WHERE id = 'OLD'", [indexSkipKey(embedKeyFingerprint(cfg), cfg.embedMaxBatch)]);
  h.out.length = 0;
  expect(await runCli(["index", "--status"], h.deps)).toBe(0);
  expect(h.out).toEqual(["0 pending"]);
  h.db.run("UPDATE calls SET indexed_hash = 'skipped:under-another-configuration' WHERE id = 'OLD'");
  expect(await runCli(["index", "--status"], h.deps)).toBe(0);
  expect(h.out).toEqual(["0 pending", "1 pending"]);
});

test("summarize --force: one call as asked; every call only with --backlog --yes, under the hourly cap unless --no-cap", async () => {
  let version = 1;
  const runs: string[] = [];
  const summarizer: Summarizer = {
    run: async (req) => {
      runs.push(req.callId!);
      return { ok: true, summary: { overview: `- **Billing**: planned the migration of the billing system, version ${version}`, short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] }, model: "m" };
    },
  };
  const env = { MEET_ASSISTANT_HOME: join(root, `force-${seq}`) }; // the hourly count lives in <data>/state/llm-status.json
  const h = harness({ summarizer, env, config: { aiMaxSummariesPerHour: 1 } });
  const overview = (id: string) => (h.db.query("SELECT overview FROM calls WHERE id = ?").get(id) as { overview: string }).overview;
  expect(await runCli(["summarize", "--backlog"], h.deps)).toBe(0); // the existing notes (not capped: nothing to overwrite)
  expect(runs).toEqual(["NEW", "OLD"]);
  version = 2;
  runs.length = 0;
  for (const argv of [["summarize", "--force"], ["summarize", "--force", "--backlog"], ["summarize", "--force", "--yes"]]) {
    h.err.length = 0;
    expect(await runCli(argv, h.deps)).toBe(1);
    expect(h.err).toEqual(["error: --force without a call id rewrites the notes of every call, overwriting the ones there are: pass --backlog --yes to do that, or give a call id"]);
  }
  expect(runs).toEqual([]);
  expect(overview("OLD")).toEndWith("version 1");
  // one call, asked for by id: no confirmation, no cap
  expect(await runCli(["summarize", "OLD", "--force"], h.deps)).toBe(0);
  expect(overview("OLD")).toEndWith("version 2");
  // the mass rewrite: one model run an hour here
  version = 3;
  runs.length = 0;
  h.out.length = 0;
  h.err.length = 0;
  expect(await runCli(["summarize", "--backlog", "--force", "--yes"], h.deps)).toBe(0);
  expect(runs).toEqual(["NEW"]);
  expect(h.out).toEqual(["summarized 1/2 (failed: 0)"]);
  expect(h.err).toEqual(["stopped: the hourly limit of 1 model run (ai_max_summaries_per_hour) is reached; run it again later for the rest, or pass --no-cap"]);
  expect(overview("OLD")).toEndWith("version 2");
  // the count is the daemon's too, and it survives the process
  expect(await runCli(["summarize", "--backlog", "--force", "--yes"], h.deps)).toBe(0);
  expect(runs).toEqual(["NEW"]);
  expect(await runCli(["summarize", "--backlog", "--force", "--yes", "--no-cap"], h.deps)).toBe(0);
  expect(runs).toEqual(["NEW", "NEW", "OLD"]);
  expect(overview("OLD")).toEndWith("version 3");
});

test("summarize and index usage name the confirmation, the cap and --reindex", async () => {
  const h = harness();
  expect(await runCli(["summarize", "--help"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("--backlog --yes");
  expect(h.out.join("\n")).toContain("--no-cap");
  h.out.length = 0;
  expect(await runCli(["index", "--help"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("--reindex");
});

/** The environment variable that sets embed_dim (whatever its name: it comes from CONFIG_KEYS). */
const EMBED_DIM_ENV = CONFIG_KEYS.find((spec) => spec.key === "embed_dim")!.env;

test("index refuses a changed embedding identity unless --reindex: an embed_dim variable in the shell leaves the index untouched", async () => {
  // the config file says voyage-4/64; a shell sets the embed_dim variable to 32 (the provider would accept it)
  const file = JSON.stringify({ voyage_api_key: "vk", embed_model: "voyage-4", embed_dim: 64, output_language: "en" });
  const load = (env: Record<string, string>) => () => ({ ...loadConfig({ env, home: "/home/u", readFile: () => file }), dbPath: ":memory:" });
  let requests = 0;
  const embedder = (cfg: Config): Embedder => ({
    model: cfg.embedModel, dim: cfg.embedDim, provider: "voyage",
    embed: async (t, k) => { requests++; return new FakeEmbedder(cfg.embedModel, cfg.embedDim).embed(t, k); },
  });
  const h = harness({ loadConfig: load({}), embedder });
  expect(await runCli(["index"], h.deps)).toBe(0);
  const chunks = h.db.query("SELECT call_id, hex(embedding) e FROM chunks ORDER BY call_id, idx_from").all();
  expect(chunks.length).toBeGreaterThan(0);
  const before = requests;

  const shellEnv = { [EMBED_DIM_ENV]: "32" };
  const shell = { ...h.deps, env: shellEnv, loadConfig: load(shellEnv) } as CliDeps;
  for (const argv of [["index"], ["index", "--limit", "1"], ["index", "NEW"], ["index", "--force"]]) {
    h.out.length = 0;
    h.err.length = 0;
    expect(await runCli(argv, shell)).toBe(1);
    expect(h.err).toEqual([
      "stopped: the index was built with voyage voyage-4/64, the configuration asks for voyage voyage-4/32: the index was kept",
      `note: ${EMBED_DIM_ENV} is set in this environment and overrides the config file`,
      "rebuilding re-embeds every call (paid): run `meet-assistant index --reindex` to do it on purpose",
    ]);
  }
  for (const argv of [["index", "NEW", "--reindex"], ["index", "--reindex", "--limit", "1"]]) {
    h.err.length = 0;
    expect(await runCli(argv, shell)).toBe(1);
    expect(h.err).toEqual(["error: --reindex rebuilds the whole index: it takes no call id and no --limit"]);
  }
  expect(requests).toBe(before);
  expect(h.db.query("SELECT call_id, hex(embedding) e FROM chunks ORDER BY call_id, idx_from").all()).toEqual(chunks);
  expect(h.db.query("SELECT model, dim, provider FROM embed_meta").get()).toEqual({ model: "voyage-4", dim: 64, provider: "voyage" });

  h.out.length = 0;
  h.err.length = 0;
  expect(await runCli(["index", "--status"], shell)).toBe(0);
  expect(h.out).toEqual(["0 pending"]);
  expect(h.err[0]).toBe("the index was built with voyage voyage-4/64, the configuration asks for voyage voyage-4/32");

  // on purpose: probe, wipe, rebuild
  h.out.length = 0;
  expect(await runCli(["index", "--reindex"], shell)).toBe(0);
  expect(h.out).toEqual(["indexed 2/2 (failed: 0)"]);
  expect(h.db.query("SELECT model, dim, provider FROM embed_meta").get()).toEqual({ model: "voyage-4", dim: 32, provider: "voyage" });
});
