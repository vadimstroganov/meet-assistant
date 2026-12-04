import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliError, parseArgs, parseNumericFlag } from "../src/cli/args";
import { defaultDeps, makeSummarizer, type CliDeps } from "../src/cli/deps";
import { COMMANDS, ENTRY_POINTS, findCommand, helpText, runCli } from "../src/cli/registry";
import { formatStats } from "../src/cli/commands/stats";
import type { Config } from "../src/config";
import { OUTPUT_LANGUAGE_PLACEHOLDER, UNASSIGNED_OWNER } from "../src/core/prompt";
import type { MeetingTranscript } from "../src/core/transcript";
import { migrate, openDb } from "../src/db";
import type { ImportOpts } from "../src/db/import";
import { upsertTranscript } from "../src/db/repository";
import { OWNER_FILE } from "../src/install/lock";
import type { VersionDeps } from "../src/install/version";
import { ClaudeCliProvider } from "../src/llm/claude-cli";
import { CodexCliProvider } from "../src/llm/codex-cli";
import { VERSION } from "../src/version";
import { OpenAiSummarizer } from "../src/llm/openai";
import { ResolvingSummarizer } from "../src/llm/select";
import { summaryFailure, type Summarizer } from "../src/summarize/schema";
import { REPO_ROOT, testConfig, transcript, turn } from "./helpers";

// ---- arguments -------------------------------------------------------------------------------------------------------

test("parseArgs reads the command, positionals and flags", () => {
  const p = parseArgs(["search", "billing", "plan", "--limit", "5", "--json"]);
  expect(p).toEqual({ command: "search", positionals: ["billing", "plan"], flags: { limit: "5", json: true } });
  expect(parseArgs([]).command).toBe("help");
});

test("a flag takes the next token as its value unless it is declared boolean", () => {
  expect(parseArgs(["search", "--json", "foo"]).flags.json).toBe("foo");
  const declared = parseArgs(["search", "--json", "foo"], ["json"]);
  expect(declared.flags.json).toBe(true);
  expect(declared.positionals).toEqual(["foo"]);
  expect(parseArgs(["list", "--since", "--json"]).flags).toEqual({ since: true, json: true });
});

test("parseNumericFlag: absent, numeric, bare and non-numeric", () => {
  expect(parseNumericFlag(undefined, "limit")).toBeUndefined();
  expect(parseNumericFlag("5", "limit")).toBe(5);
  expect(() => parseNumericFlag(true, "limit")).toThrow(CliError);
  expect(() => parseNumericFlag(true, "limit")).toThrow("--limit requires a numeric value");
  expect(() => parseNumericFlag("abc", "limit")).toThrow('--limit must be a number, got "abc"');
});

test("formatStats renders counts and the date range", () => {
  const out = formatStats({ calls: 3, sentences: 40, summarized: 2, pending: 1, notes: "on", failed: 0, hidden: 0, earliest: "2026-05-01", latest: "2026-05-28" });
  expect(out).toBe("3 calls, 40 sentences\nsummaries: 2 done, 1 pending\nrange: 2026-05-01 … 2026-05-28");
  expect(formatStats({ calls: 3, sentences: 40, summarized: 2, pending: 0, notes: "on", failed: 1, hidden: 2, earliest: null, latest: null }))
    .toBe("3 calls, 40 sentences\nsummaries: 2 done, 0 pending, 1 failed, 2 hidden call(s) not counted\nrange: - … -");
  // AI notes turned off (llm_provider none): nothing is pending.
  expect(formatStats({ calls: 3, sentences: 40, summarized: 0, pending: 0, notes: "off", failed: 0, hidden: 0, earliest: null, latest: null }))
    .toBe("3 calls, 40 sentences\nsummaries: 0 done, AI notes off\nrange: - … -");
});

// ---- the registry ---------------------------------------------------------------------------------------------------

const KEPT = ["list", "show", "transcript", "summarize", "index", "search", "action-items", "speakers", "topics", "stats", "import-db", "doctor", "version", "hide", "unhide"];
// The lifecycle commands (src/cli/commands/{install,update,...}.ts) are tested in test/lifecycle.
const LIFECYCLE = ["install", "update", "rollback", "uninstall", "start", "stop", "restart", "retry", "status", "logs", "config", "extension"];

test("the registry holds exactly the product's commands, each once, each from its own file", () => {
  const names = COMMANDS.map((c) => c.name);
  expect(new Set(names).size).toBe(names.length);
  expect([...names].sort()).toEqual([...KEPT, ...LIFECYCLE].sort());
  for (const removed of ["init", "sync", "push", "register", "unregister", "__target-finalize", "browse", "mcp", "daemon"]) {
    expect(findCommand(removed)).toBeUndefined();
  }
  for (const command of COMMANDS) {
    const file = command.name === "index" ? "index-calls" : command.name;
    expect(existsSync(join(REPO_ROOT, "src", "cli", "commands", `${file}.ts`))).toBe(true);
    expect(command.usage.startsWith(command.name)).toBe(true);
  }
});

test("help lists every command and the mcp/daemon entry points, and nothing removed", () => {
  const help = helpText();
  expect(help.startsWith("meet-assistant <command>\n")).toBe(true);
  for (const command of COMMANDS) expect(help).toContain(`  ${command.usage}`);
  for (const entry of ENTRY_POINTS) expect(help).toContain(`  ${entry.usage}`);
  for (const removed of ["sync", "push", "init", "register", "browse", "Fireflies", "webhook"]) {
    expect(help).not.toMatch(new RegExp(`\\b${removed}\\b`));
  }
});

// ---- the harness: an in-memory database, fakes for every effect -------------------------------------------------------

function call(id: string, date: string, turns: MeetingTranscript["turns"]): MeetingTranscript {
  return transcript({ id, title: `Call ${id}`, meetingDate: date, duration: 10, speakers: [{ id: 1, name: "Test User" }], turns });
}

/** Enough words for a model call (shorter transcripts get a local stub summary). */
const FILLER = Array.from({ length: 60 }, (_, i) => `point${i}`).join(" ");

function seededDb(): Database {
  const db = openDb(":memory:");
  migrate(db);
  // within the last 7 days of the harness clock: the automatic summary window
  upsertTranscript(db, call("C1", "2026-05-28T09:00:00.000Z", [
    turn(0, `we need to plan the billing migration ${FILLER}`, { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2 }),
  ]), "2026-05-29T00:00:00.000Z");
  return db;
}

const COUNTS = {
  userVersion: 7, calls: 2, summarized: 1, sentences: 3, chunks: 1, summaryVectors: 1, summaryBullets: 1,
  headlineVectors: 1, queryCache: 1, embedModel: "voyage-4", embedDim: 1024, vecVersion: 42,
  lastSyncedAt: "2026-05-04T00:00:00.000Z",
};

interface Harness {
  deps: CliDeps;
  db: Database;
  out: string[];
  err: string[];
  importCalls: ImportOpts[];
  opened: string[];
  configRequests: ({ configPath?: string } | undefined)[];
  readonly migrated: number;
}

function harness(opts: { db?: Database; config?: Partial<Config>; summarizer?: Summarizer; deps?: Partial<CliDeps> } = {}): Harness {
  const db = opts.db ?? seededDb();
  const out: string[] = [];
  const err: string[] = [];
  const importCalls: ImportOpts[] = [];
  const opened: string[] = [];
  const configRequests: ({ configPath?: string } | undefined)[] = [];
  let migrated = 0;
  const deps: CliDeps = {
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    env: {},
    home: "/home/u",
    now: () => new Date("2026-05-30T00:00:00.000Z"),
    loadConfig: (request) => {
      configRequests.push(request);
      return testConfig(opts.config);
    },
    openDb: (path) => { opened.push(`rw:${path}`); return db; },
    openDbReadonly: (path) => { opened.push(`ro:${path}`); return db; },
    migrate: () => { migrated++; },
    importDb: (importOpts) => {
      importCalls.push(importOpts);
      const mismatches = importOpts.source === "/mismatch.db" ? ["calls: source 2 → target 1"] : [];
      return { source: COUNTS, target: COUNTS, mismatches, dryRun: importOpts.dryRun === true };
    },
    makeDoctorDeps: () => ({
      platform: "linux",
      bunVersion: "1.3.14",
      home: "/home/u",
      env: {},
      projectRoot: REPO_ROOT,
      realpath: (path) => path,
      which: () => "/usr/bin/claude",
      readTextFile: (path) => path.endsWith("/install.json") || path.endsWith(`/pipeline.lock/${OWNER_FILE}`) ? null : "prompt",
      statFile: () => "executable",
      inspectDirectory: (path) => path.endsWith("/pipeline.lock") || path.endsWith("/pipeline.lock.guard") ? "missing" : "readable",
      directoryMtimeMs: () => null,
      now: () => new Date("2026-05-29T00:00:00.000Z"),
    }),
    makeSummarizer: () => opts.summarizer ?? ({
      run: async () => ({ ok: true, summary: { overview: "GEN-OV", short_summary: "GEN-SS", action_items: [], decisions: [], open_questions: [], keywords: ["k"] }, model: "sonnet" }),
    }),
    makeEmbedder: () => null,
    readPrompt: () => "TEMPLATE",
    versionSources: () => ({
      mode: { mode: "dev", manifest: null },
      git: async (args) => ({ code: 0, stdout: args[0] === "describe" ? "v0.1.0\n" : "abc123\n", stderr: "" }),
      projectRoot: "/repo",
      bunVersion: "1.3.14",
      packageVersion: "0.1.0",
      schemaVersion: 10,
      configPath: null,
    } satisfies VersionDeps),
    ...opts.deps,
  };
  return { deps, db, out, err, importCalls, opened, configRequests, get migrated() { return migrated; } };
}

// ---- dispatch ---------------------------------------------------------------------------------------------------------

test("help, --help, -h and a bare invocation print the command list and exit 0", async () => {
  for (const argv of [["help"], ["--help"], ["-h"], []]) {
    const h = harness();
    expect(await runCli(argv, h.deps)).toBe(0);
    expect(h.out.join("\n")).toBe(helpText());
    expect(h.configRequests).toEqual([]);
  }
});

test("<command> --help prints that command's usage without running it", async () => {
  const h = harness();
  expect(await runCli(["summarize", "--help"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toStartWith("meet-assistant summarize [<call-id>]");
  expect(h.opened).toEqual([]);
});

test("an unknown or removed command exits 1 and names it", async () => {
  for (const name of ["frobnicate", "browse", "sync", "push", "init", "register"]) {
    const h = harness();
    expect(await runCli([name], h.deps)).toBe(1);
    expect(h.err.join("\n")).toContain(`unknown command: ${name}`);
  }
});

test("a thrown error becomes `error: <message>` and exit 1", async () => {
  const h = harness({ deps: { loadConfig: () => { throw new Error("Config file at /x is not valid JSON."); } } });
  expect(await runCli(["list"], h.deps)).toBe(1);
  expect(h.err).toEqual(["error: Config file at /x is not valid JSON."]);
});

test("a non-numeric or bare numeric flag is an error before the database is opened", async () => {
  const h = harness();
  expect(await runCli(["list", "--limit", "abc"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("error: --limit must be a number");
  expect(await runCli(["list", "--limit"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("error: --limit requires a numeric value");
  expect(h.out).toEqual([]);
  expect(h.opened).toEqual([]);
});

test("--config <file> is resolved from where it was typed and handed to the config loader", async () => {
  const h = harness();
  expect(await runCli(["stats", "--config", "rel/config.json"], h.deps)).toBe(0);
  expect(h.configRequests).toEqual([{ configPath: resolve("rel/config.json") }]);
});

// ---- archive commands -------------------------------------------------------------------------------------------------

test("list prints calls and migrates the database it opened", async () => {
  const h = harness();
  expect(await runCli(["list"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("C1");
  expect(h.opened).toEqual(["rw::memory:"]);
  expect(h.migrated).toBe(1);
});

test("list --json emits parseable rows", async () => {
  const h = harness();
  expect(await runCli(["list", "--json"], h.deps)).toBe(0);
  const rows = JSON.parse(h.out.join("\n"));
  expect(rows[0].id).toBe("C1");
  expect(rows[0]).toHaveProperty("meeting_date");
  expect(rows[0]).toHaveProperty("has_summary");
});

test("show returns 1 for a missing call and requires an id", async () => {
  const h = harness();
  expect(await runCli(["show", "NOPE"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("not found");
  expect(await runCli(["show"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("error: show requires a call id");
});

test("show says when a summary has not been generated yet, with the last error", async () => {
  const h = harness();
  expect(await runCli(["show", "C1"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("summary has not been generated yet");
  h.db.run("UPDATE calls SET summary_error = 'quota' WHERE id = 'C1'");
  await runCli(["show", "C1"], h.deps);
  expect(h.out.join("\n")).toContain("(last error: quota)");
});

test("with AI notes off (llm_provider none), show and stats say so instead of pending", async () => {
  const h = harness({ config: { llmProvider: "none" } });
  expect(await runCli(["show", "C1"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("AI notes are off (llm_provider none): no summary is written");
  expect(h.out.join("\n")).not.toContain("has not been generated yet");
  h.out.length = 0;
  expect(await runCli(["show", "C1", "--json"], h.deps)).toBe(0);
  expect(JSON.parse(h.out.join("\n")).summary_state).toBe("off");
  h.out.length = 0;
  expect(await runCli(["stats"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("summaries: 0 done, AI notes off");
});

test("summarize writes notes and show prints them with short summary, keywords and the model", async () => {
  const h = harness();
  expect(await runCli(["summarize"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("summarized 1/1 (failed: 0)");
  const row = h.db.query("SELECT overview, summarized_at FROM calls WHERE id = 'C1'").get() as { overview: string; summarized_at: string };
  expect(row.overview).toBe("GEN-OV");
  expect(row.summarized_at).toBe("2026-05-30T00:00:00.000Z");
  h.out.length = 0;
  await runCli(["show", "C1"], h.deps);
  const printed = h.out.join("\n");
  for (const part of ["GEN-OV", "GEN-SS", "## Action items", "Keywords: k", "sonnet"]) expect(printed).toContain(part);
});

test("show renders decisions and open questions; show --json omits the raw summary_json", async () => {
  const h = harness();
  h.db.run("UPDATE calls SET summary_json = ?, summarized_at = ?, overview = ?, action_items = ? WHERE id = 'C1'",
    [JSON.stringify({ action_items: [], decisions: ["ship Friday"], open_questions: ["who owns infra?"], keywords: ["infra"] }), "2026-05-30T00:00:00.000Z", "OV", "AI"]);
  await runCli(["show", "C1"], h.deps);
  expect(h.out.join("\n")).toContain("ship Friday");
  expect(h.out.join("\n")).toContain("who owns infra?");
  h.out.length = 0;
  await runCli(["show", "C1", "--json"], h.deps);
  const view = JSON.parse(h.out.join("\n"));
  expect(view.id).toBe("C1");
  expect(view.keywords).toEqual(["infra"]);
  expect(view.summary_json).toBeUndefined();
});

test("summarize exits 1 when a call fails and reports it on stderr", async () => {
  const h = harness({ summarizer: { run: async () => summaryFailure("boom") } });
  expect(await runCli(["summarize"], h.deps)).toBe(1);
  expect(h.out.join("\n")).toContain("summarized 0/1");
  expect(h.err).toEqual(["  C1: boom"]);
});

test("summarize --status counts pending calls without building a summarizer", async () => {
  const h = harness({ deps: { makeSummarizer: () => { throw new Error("must not be built"); } } });
  expect(await runCli(["summarize", "--status"], h.deps)).toBe(0);
  expect(h.out).toEqual(["1 pending"]);
});

test("index without an embedder is a clean no-op: exit 0 and what to set", async () => {
  for (const sample of [{ provider: "voyage", key: "voyage_api_key" }, { provider: "openai", key: "embed_api_key" }] as const) {
    const h = harness({ config: { embedProvider: sample.provider } });
    expect(await runCli(["index"], h.deps)).toBe(0);
    expect(h.out).toEqual([`search index is off: set ${sample.key} to build it (search is keyword-only until then)`]);
    expect(h.err).toEqual([]);
  }
  const none = harness({ config: { embedProvider: "none" } });
  expect(await runCli(["index"], none.deps)).toBe(0);
  expect(none.out).toEqual(["search index is off (embed_provider is none): search is keyword-only"]);
});

test("transcript prints a chat message with its label, by sentence and by turn", async () => {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "T10", title: "t", meetingDate: "2026-05-20T09:00:00.000Z", duration: 1, speakers: [{ id: 1, name: "Test User" }],
    turns: [
      turn(0, "first line", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1 }),
      turn(1, "https://example.com/doc", { speakerName: "Test User", speakerId: 1, startTime: 2, endTime: 2, kind: "chat" }),
      turn(2, "second line", { speakerName: "Test User", speakerId: 1, startTime: 5, endTime: 6 }),
    ],
  }), "2026-05-29T00:00:00.000Z");
  const h = harness({ db });
  await runCli(["transcript", "T10"], h.deps);
  expect(h.out).toEqual(["Test User: first line", "Test User (chat): https://example.com/doc", "Test User: second line"]);
  h.out.length = 0;
  await runCli(["transcript", "T10", "--by-turn"], h.deps);
  expect(h.out).toEqual(["Test User: first line", "Test User (chat): https://example.com/doc", "Test User: second line"]);
});

test("transcript --from/--to slices by time; --by-turn groups", async () => {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "T9", title: "t", meetingDate: "2026-05-20T09:00:00.000Z", duration: 1, speakers: [{ id: 1, name: "Test User" }],
    turns: [
      turn(0, "first line", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 1 }),
      turn(1, "second line", { speakerName: "Test User", speakerId: 1, startTime: 5, endTime: 6 }),
    ],
  }), "2026-05-29T00:00:00.000Z");
  const h = harness({ db });
  await runCli(["transcript", "T9", "--from", "3"], h.deps);
  expect(h.out).toEqual(["Test User: second line"]);
  h.out.length = 0;
  await runCli(["transcript", "T9", "--by-turn"], h.deps);
  expect(h.out).toEqual(["Test User: first line second line"]);
});

test("search keeps its query when --json comes first", async () => {
  const h = harness();
  expect(await runCli(["search", "--json", "billing"], h.deps)).toBe(0);
  const hits = JSON.parse(h.out.join("\n"));
  expect(hits.map((hit: { call_id: string }) => hit.call_id)).toEqual(["C1"]);
  expect(await runCli(["search", "x", "--mode", "fuzzy"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain('--mode must be auto|lexical|semantic, got "fuzzy"');
});

test("stats, speakers, topics and action-items print and emit JSON", async () => {
  const h = harness();
  expect(await runCli(["stats"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("1 calls");
  h.out.length = 0;
  await runCli(["stats", "--json"], h.deps);
  expect(JSON.parse(h.out.join("\n"))).toHaveProperty("calls", 1);
  h.out.length = 0;
  await runCli(["speakers"], h.deps);
  expect(h.out).toEqual(["1\tTest User"]);
  h.db.run("UPDATE calls SET summary_json = ?, summarized_at = ? WHERE id = 'C1'",
    [JSON.stringify({ overview: "- **Billing**: plan", action_items: [{ owner: "Test User", task: "do", due: null }] }), "2026-05-30T00:00:00.000Z"]);
  h.out.length = 0;
  expect(await runCli(["action-items", "--json"], h.deps)).toBe(0);
  expect(JSON.parse(h.out.join("\n"))[0].task).toBe("do");
  h.out.length = 0;
  expect(await runCli(["topics", "--json"], h.deps)).toBe(0);
  expect(Array.isArray(JSON.parse(h.out.join("\n")))).toBe(true);
});

test("a 'Speaker N' placeholder is no speaker: left out of speakers, and refused as --speaker or --owner", async () => {
  const db = seededDb();
  upsertTranscript(db, call("C2", "2026-05-28T10:00:00.000Z", [
    turn(0, "billing again", { speakerName: "Test User", speakerId: 1, startTime: 0, endTime: 2 }),
    turn(1, "billing from someone nobody named", { speakerName: "Speaker 1", speakerId: 2, startTime: 2, endTime: 4 }),
  ]), "2026-05-29T00:00:00.000Z");
  const h = harness({ db });
  expect(await runCli(["speakers"], h.deps)).toBe(0);
  expect(h.out).toEqual(["2\tTest User"]);
  for (const argv of [["list", "--speaker", "Speaker 1"], ["search", "billing", "--speaker", "Speaker 1"], ["action-items", "--owner", "Speaker 1"]]) {
    h.err.length = 0;
    expect([argv, await runCli(argv, h.deps)]).toEqual([argv, 1]);
    const why = argv.at(-2) === "--owner"
      ? `tasks such a voice took on are listed under owner "unassigned"; use get_call for one call's tasks`
      : "it names nobody across calls, so it filters nothing; search by topic, title or participant instead";
    expect(h.err).toEqual([`error: --${argv.at(-2)!.slice(2)} "Speaker 1": "Speaker N" labels a voice the recorder could not name, numbered per call: ${why}`]);
  }
  h.out.length = 0;
  expect(await runCli(["list", "--speaker", "Test User"], h.deps)).toBe(0);
  expect(h.out.length).toBe(2);
});

// ---- import-db ----------------------------------------------------------------------------------------------------------

test("import-db targets the configured db_path and never opens it itself", async () => {
  const h = harness();
  expect(await runCli(["import-db", "/old/calls.db"], h.deps)).toBe(0);
  expect(h.importCalls).toEqual([{ source: "/old/calls.db", target: ":memory:", expectModel: "voyage-4", expectDim: 1024, force: false, dryRun: false }]);
  expect(h.out.join("\n")).toContain("OK: every count matches");
  expect(h.opened).toEqual([]);
  await runCli(["import-db", "/old/calls.db", "--force", "--dry-run"], h.deps);
  expect(h.importCalls[1]).toMatchObject({ force: true, dryRun: true });
});

test("import-db exits 1 on mismatches and without a source", async () => {
  const h = harness();
  expect(await runCli(["import-db", "/mismatch.db"], h.deps)).toBe(1);
  expect(h.out.join("\n")).toContain("MISMATCH");
  expect(await runCli(["import-db"], h.deps)).toBe(1);
  expect(h.err.join("\n")).toContain("requires a path");
});

// ---- doctor --------------------------------------------------------------------------------------------------------------

test("doctor inspects the database read-only (no create, no migrate) and exits 0 when healthy", async () => {
  const h = harness();
  expect(await runCli(["doctor"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain("no fatal problems");
  expect(h.out.join("\n")).toContain("linux");
  expect(h.opened).toEqual(["ro::memory:"]);
  expect(h.migrated).toBe(0);
});

test("doctor reports an unopenable database as fatal instead of creating one", async () => {
  const h = harness({ deps: { openDbReadonly: () => { throw new Error("unable to open database file"); } } });
  expect(await runCli(["doctor"], h.deps)).toBe(1);
  expect(h.out.join("\n")).toContain("FAIL database");
  expect(h.out.join("\n")).toContain("cannot be opened — unable to open database file");
  expect(h.opened).toEqual([]);
});

test("doctor exits 1 when a check is fatal", async () => {
  const base = harness();
  const h = harness({ deps: { makeDoctorDeps: () => ({ ...base.deps.makeDoctorDeps(), which: () => null }) } });
  expect(await runCli(["doctor"], h.deps)).toBe(1);
  expect(h.out.join("\n")).toContain("FAIL llm");
  expect(h.out.join("\n")).toContain("1 fatal problem(s)");
});

test("doctor exits 1 when the configured summary prompt cannot be read", async () => {
  const configured = "/does-not-exist/summary.md";
  const base = harness();
  const h = harness({
    config: { summaryPromptPath: configured },
    deps: { makeDoctorDeps: () => ({ ...base.deps.makeDoctorDeps(), readTextFile: (path) => path === configured ? null : "prompt" }) },
  });
  expect(await runCli(["doctor"], h.deps)).toBe(1);
  expect(h.out.join("\n")).toContain("FAIL prompts");
  expect(h.out.join("\n")).toContain(configured);
});

// ---- version -------------------------------------------------------------------------------------------------------------

// The lifecycle commands' own tests are in test/lifecycle; these pin the registry's wiring.
test("version prints the code's version, the schema and where it runs from, as text and as JSON", async () => {
  const h = harness();
  expect(await runCli(["version"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain(`version  ${VERSION}`);
  expect(h.out.join("\n")).toContain("channel  checkout");
  expect(h.out.join("\n")).toContain("schema   code 10, database 10");
  const json = harness();
  expect(await runCli(["version", "--json"], json.deps)).toBe(0);
  expect(JSON.parse(json.out.join("\n"))).toMatchObject({ version: VERSION, channel: "checkout", schema: { code: 10, database: 10 }, installed: null });
});

test("version still works when the config file is broken", async () => {
  const h = harness({ config: { error: "Config file at /x is not valid JSON." } });
  expect(await runCli(["version"], h.deps)).toBe(0);
  expect(h.out.join("\n")).toContain(`version  ${VERSION}`);
});

// ---- the default seams -----------------------------------------------------------------------------------------------------

test("the default prompt reader substitutes the configured output language", () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-assistant-cli-prompt-"));
  try {
    const path = join(dir, "summary.md");
    writeFileSync(path, `summary: write in ${OUTPUT_LANGUAGE_PLACEHOLDER}\n`);
    expect(defaultDeps().readPrompt(testConfig({ summaryPromptPath: path, outputLanguage: "ru" }))).toBe("summary: write in Russian\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("makeSummarizer picks the provider, resolves auto lazily and refuses openai without its key and model", () => {
  const env = { HOME: "/home/u" };
  expect(makeSummarizer(testConfig({ llmProvider: "claude" }), env, "/home/u")).toBeInstanceOf(ClaudeCliProvider);
  expect(makeSummarizer(testConfig({ llmProvider: "codex" }), env, "/home/u")).toBeInstanceOf(CodexCliProvider);
  expect(makeSummarizer(testConfig({ llmProvider: "auto" }), env, "/home/u")).toBeInstanceOf(ResolvingSummarizer);
  expect(makeSummarizer(testConfig({ llmProvider: "openai", llmApiKey: "k", llmModel: "gpt-test" }), env, "/home/u")).toBeInstanceOf(OpenAiSummarizer);
  expect(() => makeSummarizer(testConfig({ llmProvider: "openai", llmApiKey: null, llmModel: null }), env, "/home/u")).toThrow(CliError);
  expect(() => makeSummarizer(testConfig({ llmProvider: "none" }), env, "/home/u")).toThrow("AI notes are off (llm_provider is none)");
  const claude = makeSummarizer(testConfig({ llmProvider: "claude" }), env, "/home/u") as ClaudeCliProvider;
  expect(claude.opts.workDir).toBe("/home/u/.local/share/meet-assistant/state/llm-work");
});

test("the shipped summary prompt forbids inventing names and carries the language placeholder", () => {
  const tpl = readFileSync(join(REPO_ROOT, "prompts", "summary.md"), "utf8");
  for (const part of ["PARTICIPANTS", "decisions", "MEETING DATE", "ISO", OUTPUT_LANGUAGE_PLACEHOLDER, `"${UNASSIGNED_OWNER}"`]) {
    expect(tpl).toContain(part);
  }
});

// ---- the process entry ----------------------------------------------------------------------------------------------------

test("src/cli/main.ts routes a CLI command, an unknown command and the release selftest to their exit codes", () => {
  const home = mkdtempSync(join(tmpdir(), "meet-assistant-cli-main-"));
  try {
    const env = { PATH: process.env.PATH ?? "", HOME: home, MEET_ASSISTANT_HOME: join(home, "data"), MEET_ASSISTANT_CONFIG_DIR: join(home, "config") };
    const run = (...argv: string[]) => Bun.spawnSync([process.execPath, join(REPO_ROOT, "src", "cli", "main.ts"), ...argv], { env, stdout: "pipe", stderr: "pipe" });
    const help = run("help");
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("meet-assistant <command>");
    expect(run("frobnicate").exitCode).toBe(1);
    // A checkout is not a release (no release.json next to the code): the selftest runs and says so, it is not an
    // unknown command.
    const selftest = run("__selftest", "--db", join(home, "copy.db"), "--data", join(home, "data"));
    expect(selftest.stderr.toString()).not.toContain("unknown command");
    const report = JSON.parse(selftest.stdout.toString().trim().split("\n").at(-1)!) as { ok: boolean; checks: { name: string; ok: boolean }[] };
    expect(report.checks.find((check) => check.name === "release")?.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "database")?.ok).toBe(true);
    expect(selftest.exitCode).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
