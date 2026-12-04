import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  chmodSync, mkdirSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "../src/cli/args";
import { makeDoctorCommand } from "../src/cli/commands/doctor";
import { daemonChecks } from "../src/install/checks";
import { resolvePaths } from "../src/paths";
import { activateGroupNotes } from "../src/recorder/group-notes";
import { cliDeps, noDaemon, seams } from "./lifecycle/cli-helpers";
import { OWNER_FILE } from "../src/install/lock";
import type { Config } from "../src/config";
import { CURRENT_SCHEMA_VERSION, migrate, openDb } from "../src/db";
import { formatDoctor, runDoctor } from "../src/doctor";
import { embedKeyFingerprint } from "../src/embed";
import { indexSkipKey, SKIPPED_PREFIX } from "../src/indexer";
import type { DoctorDeps, DoctorReport } from "../src/doctor";
import { defaultDeps } from "../src/cli/deps";
import { testConfig } from "./helpers";

/** A configured install: claude for notes, a Voyage key for search, a DeepInfra key for the recorder. */
const cfg: Config = testConfig({
  dbPath: "/home/u/.local/share/meet-assistant/calls.db",
  configPath: "/home/u/.config/meet-assistant/config.json",
  configSource: "file",
  llmProvider: "claude",
  summaryPromptPath: "prompts/summary.md",
  voyageApiKey: "voyage-secret",
  deepinfraApiKey: "di-secret",
});

const deps: DoctorDeps = {
  platform: "darwin",
  bunVersion: "1.3.14",
  home: "/home/u",
  env: {},
  projectRoot: "/data/app",
  realpath: (path) => resolve(path),
  which: () => "/usr/local/bin/claude",
  readTextFile: (path) =>
    path.endsWith("/install.json") || path.endsWith(`/pipeline.lock/${OWNER_FILE}`)
      ? null
      : "prompt",
  statFile: () => "executable",
  inspectDirectory: (path) =>
    path.endsWith("/pipeline.lock") || path.endsWith("/pipeline.lock.guard")
      ? "missing"
      : "readable",
  directoryMtimeMs: () => null,
  now: () => new Date("2026-05-04T01:00:00.000Z"),
};

function healthyDb(): Database {
  const db = openDb(":memory:");
  migrate(db);
  db.exec(`INSERT INTO calls (id, title, meeting_date, synced_at, summarized_at, indexed_at, indexed_hash)
           VALUES ('C1', 'First', '2026-05-01T10:00:00.000Z', '2026-05-04T00:00:00.000Z', '2026-05-04T00:00:00.000Z', '2026-05-04T00:00:00.000Z', 'h')`);
  db.prepare("INSERT OR REPLACE INTO embed_meta (id, model, dim, vec_version) VALUES (1, ?, ?, 1)").run("voyage-4", 1024);
  db.exec("UPDATE sync_state SET last_synced_at = '2026-05-04T00:00:00.000Z' WHERE id = 1");
  return db;
}

function migratedDb(): Database {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

function withDb<T>(makeDb: () => Database, fn: (db: Database) => T): T {
  const db = makeDb();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function check(report: DoctorReport, name: string) {
  const found = report.checks.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no check named ${name}; got ${report.checks.map((candidate) => candidate.name).join(", ")}`);
  return found;
}

test("runDoctor reports no fatal problems on a healthy install", () =>
  withDb(healthyDb, (db) => {
    const report = runDoctor(db, cfg, deps);
    expect(report.fatalCount).toBe(0);
    expect(check(report, "database").ok).toBe(true);
    expect(check(report, "embeddings").ok).toBe(true);
    expect(check(report, "llm")).toEqual({
      name: "llm",
      ok: true,
      fatal: false,
      detail: "provider claude: /usr/local/bin/claude (presence only; CLI authorization not verified)",
    });
  }));

// Doctor cannot verify CLI authorization without a paid call, so it must
// say so itself: otherwise an expired session produces a clean `doctor` while every
// `summarize` fails. This exact incident occurred on a live installation on 2026-07-31.
test("healthy claude check discloses that authorization is not verified", () =>
  withDb(healthyDb, (db) => {
    const llm = check(runDoctor(db, cfg, deps), "llm");
    expect(llm.ok).toBe(true);
    expect(llm.detail).toContain("authorization not verified");
  }));

test("runtime includes injected platform and Bun plus the live SQLite version", () =>
  withDb(healthyDb, (db) => {
    const runtime = check(runDoctor(db, cfg, deps), "runtime");
    expect(runtime.detail).toContain("darwin");
    expect(runtime.detail).toContain("1.3.14");
    expect(runtime.detail).toMatch(/sqlite \d+\.\d+/);
  }));

test("config check is first and reports every source as non-fatal", () => {
  const cases: Array<{
    configPath: string;
    configSource: Config["configSource"];
    detail: string;
  }> = [
    {
      configPath: "/home/u/.config/meet-assistant/config.json",
      configSource: "file",
      detail: "/home/u/.config/meet-assistant/config.json",
    },
    {
      configPath: "/virtual/explicit.json",
      configSource: "explicit",
      detail: "/virtual/explicit.json (explicit)",
    },
    {
      configPath: "/home/u/.config/meet-assistant/config.json",
      configSource: "none",
      detail: "no config file (/home/u/.config/meet-assistant/config.json): defaults and env only",
    },
  ];

  for (const candidate of cases) {
    withDb(healthyDb, (db) => {
      const report = runDoctor(db, {
        ...cfg,
        configPath: candidate.configPath,
        configSource: candidate.configSource,
      }, deps);
      expect(report.checks[0]).toEqual({
        name: "config",
        ok: true,
        fatal: false,
        detail: candidate.detail,
      });
      const firstLine = formatDoctor(report).split("\n")[0]!;
      expect(firstLine.startsWith("ok   config")).toBe(true);
      expect(firstLine.endsWith(candidate.detail)).toBe(true);
    });
  }
});

test("config warnings are a non-fatal warning; an unparseable file is fatal, and the rest still runs", () =>
  withDb(healthyDb, (db) => {
    const warned = runDoctor(db, { ...cfg, warnings: ["fireflies_api_key is no longer used; remove it from /c.json"] }, deps);
    expect(warned.checks[0]).toEqual({
      name: "config",
      ok: false,
      fatal: false,
      detail: "/home/u/.config/meet-assistant/config.json; fireflies_api_key is no longer used; remove it from /c.json",
    });
    expect(warned.fatalCount).toBe(0);
    const broken = runDoctor(db, { ...cfg, error: "Config file at /c.json is not valid JSON (an object of settings)." }, deps);
    expect(broken.checks[0]).toMatchObject({ name: "config", ok: false, fatal: true });
    expect(broken.checks.map((c) => c.name)).toContain("queues");
    expect(broken.fatalCount).toBe(1);
  }));

test("stt reports the configured provider's key as a warning when missing, never fatal", () =>
  withDb(healthyDb, (db) => {
    expect(check(runDoctor(db, cfg, deps), "stt")).toEqual({
      name: "stt", ok: true, fatal: false,
      detail: "provider deepinfra, model openai/whisper-large-v3: API key configured (presence only)",
    });
    const missing = runDoctor(db, { ...cfg, deepinfraApiKey: null }, deps);
    expect(check(missing, "stt")).toEqual({
      name: "stt", ok: false, fatal: false,
      detail: "provider deepinfra: deepinfra_api_key missing — recorded calls wait with their audio until it is set",
    });
    expect(missing.fatalCount).toBe(0);
    expect(check(runDoctor(db, { ...cfg, sttProvider: "openai", sttApiKey: null }, deps), "stt").detail).toContain("stt_api_key missing");
  }));

test("llm: none is off, auto runs claude, codex needs its binary", () =>
  withDb(healthyDb, (db) => {
    expect(check(runDoctor(db, { ...cfg, llmProvider: "none" }, deps), "llm"))
      .toEqual({ name: "llm", ok: true, fatal: false, detail: "off (llm_provider none): calls get no AI notes" });
    expect(check(runDoctor(db, { ...cfg, llmProvider: "auto" }, deps), "llm").detail)
      .toBe("provider auto → claude: /usr/local/bin/claude (presence only; CLI authorization not verified)");
    const lookedUp: string[] = [];
    const codex = runDoctor(db, { ...cfg, llmProvider: "codex", codexPath: "codex-x" }, { ...deps, which: (bin) => (lookedUp.push(bin), null) });
    expect(lookedUp).toEqual(["codex-x"]);
    expect(check(codex, "llm")).toMatchObject({ ok: false, fatal: true });
  }));

test("embeddings: provider none is ok and never fatal, even over an index built by another provider", () =>
  withDb(healthyDb, (db) => {
    db.prepare("UPDATE embed_meta SET provider = 'voyage' WHERE id = 1").run();
    const report = runDoctor(db, { ...cfg, embedProvider: "none", embedModel: "other", embedDim: 8 }, deps);
    expect(check(report, "embeddings")).toMatchObject({ ok: true, fatal: false });
    expect(check(report, "embeddings").detail).toStartWith("off (embed_provider none): search is lexical only");
    expect(report.fatalCount).toBe(0);
  }));

test("with no summary_prompt_path the shipped prompt is checked", () =>
  withDb(healthyDb, (db) => {
    const read: string[] = [];
    runDoctor(db, { ...cfg, summaryPromptPath: null }, { ...deps, readTextFile: (path) => (read.push(path), "prompt") });
    expect(read.some((path) => path.endsWith("/prompts/summary.md") && path.startsWith("/"))).toBe(true);
  }));

test("config remains first when a fatal runtime check short-circuits the report", () => {
  const brokenDb = {
    query: () => ({
      get: () => {
        throw new Error("sqlite unavailable");
      },
    }),
  } as unknown as Database;

  const report = runDoctor(brokenDb, {
    ...cfg,
    configPath: "/virtual/explicit.json",
    configSource: "explicit",
  }, deps);

  expect(report.checks.map((candidate) => candidate.name)).toEqual([
    "config",
    "runtime",
  ]);
  expect(report.checks[0]).toEqual({
    name: "config",
    ok: true,
    fatal: false,
    detail: "/virtual/explicit.json (explicit)",
  });
  expect(report.checks[1]).toMatchObject({
    name: "runtime",
    ok: false,
    fatal: true,
  });
  expect(formatDoctor(report).split("\n")[0]!.endsWith("/virtual/explicit.json (explicit)"))
    .toBe(true);
  expect(report.fatalCount).toBe(1);
});

test("claude LLM provider requires the configured binary", () =>
  withDb(healthyDb, (db) => {
    const resolved: string[] = [];
    const report = runDoctor(db, { ...cfg, llmProvider: "claude", claudePath: "claude-custom" }, {
      ...deps,
      which: (bin) => {
        resolved.push(bin);
        return null;
      },
    });
    expect(resolved).toEqual(["claude-custom"]);
    expect(check(report, "llm")).toEqual({
      name: "llm",
      ok: false,
      fatal: true,
      detail: 'provider claude: "claude-custom" not found in PATH — summarize cannot run',
    });
    expect(report.fatalCount).toBe(1);
  }));

test("openai LLM provider requires no binary when key and model are configured", () =>
  withDb(healthyDb, (db) => {
    let binaryLookups = 0;
    const report = runDoctor(db, {
      ...cfg,
      llmProvider: "openai",
      llmApiKey: "openai-secret",
      llmModel: "gpt-4.1",
      claudePath: "must-never-be-mentioned",
    }, {
      ...deps,
      which: () => {
        binaryLookups++;
        throw new Error("binary lookup must not run for openai");
      },
    });
    expect(binaryLookups).toBe(0);
    expect(check(report, "llm")).toEqual({
      name: "llm",
      ok: true,
      fatal: false,
      detail: "provider openai: model gpt-4.1, API key configured",
    });
    expect(check(report, "llm").detail).not.toContain("must-never-be-mentioned");
    expect(report.fatalCount).toBe(0);
  }));

test("openai LLM provider reports every missing required field without resolving a binary", () =>
  withDb(healthyDb, (db) => {
    const cases: Array<{
      apiKey: string | null;
      model: string | null;
      missing: string;
    }> = [
      { apiKey: null, model: "gpt-4.1", missing: "llm_api_key" },
      { apiKey: "openai-secret", model: null, missing: "llm_model" },
      { apiKey: null, model: null, missing: "llm_api_key, llm_model" },
    ];
    for (const candidate of cases) {
      let binaryLookups = 0;
      const report = runDoctor(db, {
        ...cfg,
        llmProvider: "openai",
        llmApiKey: candidate.apiKey,
        llmModel: candidate.model,
        claudePath: "must-never-be-mentioned",
      }, {
        ...deps,
        which: () => {
          binaryLookups++;
          return null;
        },
      });
      expect(binaryLookups).toBe(0);
      expect(check(report, "llm")).toEqual({
        name: "llm",
        ok: false,
        fatal: true,
        detail: `provider openai: missing ${candidate.missing} — summarize cannot run`,
      });
      expect(check(report, "llm").detail).not.toContain("must-never-be-mentioned");
      expect(report.fatalCount).toBe(1);
    }
  }));

test("readable prompt files are reported with their resolved absolute paths", () =>
  withDb(healthyDb, (db) => {
    const resolvedPaths: string[] = [];
    const report = runDoctor(db, cfg, {
      ...deps,
      readTextFile: (path) => {
        resolvedPaths.push(path);
        return "usable prompt";
      },
    });
    const prompts = check(report, "prompts");
    const names = report.checks.map((candidate) => candidate.name);
    expect(prompts).toMatchObject({ ok: true, fatal: false });
    expect(prompts.detail).toContain(resolve(cfg.summaryPromptPath!));
    expect(resolvedPaths).toEqual([resolve(cfg.summaryPromptPath!)]);
    expect(names.indexOf("prompts")).toBe(names.indexOf("llm") + 1);
    expect(names.indexOf("queues")).toBe(names.indexOf("prompts") + 1);
  }));

test("a missing summary prompt is fatal and later checks still run", () =>
  withDb(healthyDb, (db) => {
    const report = runDoctor(db, cfg, {
      ...deps,
      readTextFile: (path) => path === resolve(cfg.summaryPromptPath!) ? null : "usable prompt",
    });
    const prompts = check(report, "prompts");
    expect(prompts).toMatchObject({ ok: false, fatal: true });
    expect(prompts.detail).toContain("summary_prompt_path");
    expect(prompts.detail).toContain(resolve(cfg.summaryPromptPath!));
    expect(report.fatalCount).toBeGreaterThan(0);
    expect(report.checks.map((candidate) => candidate.name)).toContain("queues");
  }));

test("a blank summary prompt is fatal", () =>
  withDb(healthyDb, (db) => {
    const report = runDoctor(db, cfg, {
      ...deps,
      readTextFile: (path) => path === resolve(cfg.summaryPromptPath!) ? " \n\t " : "usable prompt",
    });
    const prompts = check(report, "prompts");
    expect(prompts).toMatchObject({ ok: false, fatal: true });
    expect(prompts.detail).toContain("summary_prompt_path");
    expect(prompts.detail).toContain(resolve(cfg.summaryPromptPath!));
  }));

test("a throwing prompt reader is caught and reported as fatal for the summary prompt", () =>
  withDb(healthyDb, (db) => {
    let report: DoctorReport | undefined;
    expect(() => {
      report = runDoctor(db, cfg, {
        ...deps,
        readTextFile: () => {
          throw new Error("reader exploded");
        },
      });
    }).not.toThrow();
    const prompts = check(report!, "prompts");
    expect(prompts).toMatchObject({ ok: false, fatal: true });
    expect(prompts.detail).toContain("summary_prompt_path");
    expect(prompts.detail).toContain(resolve(cfg.summaryPromptPath!));
    expect(prompts.detail).toContain("reader exploded");
  }));

test("embedding model disagreement is fatal and warns about a full paid re-embed", () =>
  withDb(healthyDb, (db) => {
    db.exec("UPDATE embed_meta SET model = 'voyage-3' WHERE id = 1");
    const embedding = check(runDoctor(db, cfg, deps), "embeddings");
    expect(embedding).toMatchObject({ ok: false, fatal: true });
    expect(embedding.detail).toContain("voyage-3");
    expect(embedding.detail).toContain("re-embed");
  }));

test("embedding dimension disagreement is fatal", () =>
  withDb(healthyDb, (db) => {
    db.exec("UPDATE embed_meta SET dim = 512 WHERE id = 1");
    expect(check(runDoctor(db, cfg, deps), "embeddings")).toMatchObject({ ok: false, fatal: true });
  }));

test("an unmigrated database is fatal and stops the database checks", () =>
  withDb(() => openDb(":memory:"), (db) => {
    const report = runDoctor(db, cfg, deps);
    expect(check(report, "database")).toMatchObject({ ok: false, fatal: true });
    expect(report.checks.map((c) => c.name)).toEqual(["config", "runtime", "database"]);
  }));

test("an old schema version is fatal even when its tables look current", () =>
  withDb(healthyDb, (db) => {
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION - 1}`);
    const report = runDoctor(db, cfg, deps);
    expect(check(report, "database")).toMatchObject({ ok: false, fatal: true });
    expect(report.checks).toHaveLength(3);
  }));

test("a future schema version is only a warning: this build reads it, with any columns it added", () =>
  withDb(healthyDb, (db) => {
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    db.exec("ALTER TABLE calls ADD COLUMN added_by_a_newer_release TEXT");
    const report = runDoctor(db, cfg, deps);
    expect(check(report, "database")).toMatchObject({ ok: false, fatal: false });
    expect(check(report, "database").detail)
      .toContain(`user_version=${CURRENT_SCHEMA_VERSION + 1} — newer than this build (${CURRENT_SCHEMA_VERSION}): update meet-assistant`);
    expect(report.checks.map((c) => c.name)).toContain("queues");
    expect(report.fatalCount).toBe(0);
  }));

test("a current-version database missing a required table becomes a fatal database check", () =>
  withDb(healthyDb, (db) => {
    db.exec("DROP TABLE sync_state");
    const report = runDoctor(db, cfg, deps);
    expect(check(report, "database")).toMatchObject({ ok: false, fatal: true });
    expect(check(report, "database").detail).toContain("sync_state");
    expect(report.checks).toHaveLength(3);
  }));

test("a current-version database missing a required column becomes a fatal database check", () =>
  withDb(healthyDb, (db) => {
    db.exec("ALTER TABLE embed_meta DROP COLUMN vec_version");
    const report = runDoctor(db, cfg, deps);
    expect(check(report, "database")).toMatchObject({ ok: false, fatal: true });
    expect(check(report, "database").detail).toContain("vec_version");
    expect(report.checks).toHaveLength(3);
  }));

test("an empty unindexed corpus without embed_meta is healthy", () =>
  withDb(migratedDb, (db) => {
    const report = runDoctor(db, cfg, deps);
    expect(report.fatalCount).toBe(0);
    expect(check(report, "embeddings")).toMatchObject({ ok: true, fatal: false });
    expect(check(report, "embeddings").detail).toContain("not indexed yet");
  }));

test("orphan vector rows without embedding metadata are fatal", () =>
  withDb(migratedDb, (db) => {
    db.exec("INSERT INTO summary_vectors (call_id, embedding) VALUES ('orphan', X'0000')");
    const embedding = check(runDoctor(db, cfg, deps), "embeddings");
    expect(embedding).toMatchObject({ ok: false, fatal: true });
    expect(embedding.detail).toContain("orphan");
  }));

test("query-cache-only rows without embedding metadata are fatal", () =>
  withDb(migratedDb, (db) => {
    db.exec("INSERT INTO query_cache (query, model, embedding) VALUES ('q', 'voyage-4', X'0000')");
    const embedding = check(runDoctor(db, cfg, deps), "embeddings");
    expect(embedding).toMatchObject({ ok: false, fatal: true });
    expect(embedding.detail).toContain("query_cache");
  }));

test("default doctor filesystem deps classify reads, files, directories and missing paths", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-assistant-doctor-"));
  const executable = join(root, "meet-assistant");
  const nonExecutable = join(root, "config.json");
  const missing = join(root, "missing");
  const unreadable = join(root, "unreadable");
  const symlinkLoop = join(root, "loop");
  try {
    writeFileSync(executable, "#!/bin/sh\n");
    chmodSync(executable, 0o700);
    writeFileSync(nonExecutable, "{}");
    chmodSync(nonExecutable, 0o600);
    mkdirSync(unreadable);
    chmodSync(unreadable, 0o000);
    symlinkSync("loop", symlinkLoop);

    const doctorDeps = defaultDeps().makeDoctorDeps();
    expect(doctorDeps.readTextFile(nonExecutable)).toBe("{}");
    expect(doctorDeps.readTextFile(missing)).toBeNull();
    expect(() => doctorDeps.readTextFile(root)).toThrow();

    expect(doctorDeps.statFile(executable)).toBe("executable");
    expect(doctorDeps.statFile(nonExecutable)).toBe("not-executable");
    expect(doctorDeps.statFile(missing)).toBe("missing");
    expect(doctorDeps.statFile(symlinkLoop)).toBe("unreadable");
    expect(doctorDeps.statFile(root)).toBe("not-executable");

    expect(doctorDeps.inspectDirectory(root)).toBe("readable");
    expect(doctorDeps.inspectDirectory(nonExecutable)).toBe("not-directory");
    expect(doctorDeps.inspectDirectory(missing)).toBe("missing");
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (isRoot) {
      // Root bypasses DAC checks, so an unreadable directory is unreachable for it.
      console.log("Skipping unreadable-directory assertion: root bypasses DAC permission checks.");
    } else {
      expect(doctorDeps.inspectDirectory(unreadable)).toBe("unreadable");
    }
  } finally {
    try {
      chmodSync(unreadable, 0o700);
    } catch {
      // Cleanup remains best-effort if setup failed before creating the directory.
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("known embeddings provider without its key warns and preserves lexical search", () =>
  withDb(healthyDb, (db) => {
    const voyage = runDoctor(db, { ...cfg, embedProvider: "voyage", voyageApiKey: null }, deps);
    expect(check(voyage, "embeddings")).toMatchObject({ ok: false, fatal: false });
    expect(check(voyage, "embeddings").detail).toBe(
      "provider voyage: voyage_api_key missing — semantic search degrades to lexical; voyage-4/1024 (provider unknown: indexed before schema 8), vec_version=1"
    );
    expect(voyage.fatalCount).toBe(0);

    const openai = runDoctor(db, {
      ...cfg,
      embedProvider: "openai",
      embedApiKey: null,
      embedModel: "voyage-4",
      embedDim: 1024,
    }, deps);
    expect(check(openai, "embeddings")).toMatchObject({ ok: false, fatal: false });
    expect(check(openai, "embeddings").detail).toBe(
      "provider openai: embed_api_key missing — semantic search degrades to lexical; voyage-4/1024 (provider unknown: indexed before schema 8), vec_version=1"
    );
    expect(openai.fatalCount).toBe(0);
  }));

test("embeddings check is fatal when the stored provider differs from the config", () =>
  withDb(healthyDb, (db) => {
    db.prepare("UPDATE embed_meta SET provider = ? WHERE id = 1").run("openai");

    const mismatch = runDoctor(db, { ...cfg, embedProvider: "voyage" }, deps);
    expect(check(mismatch, "embeddings")).toMatchObject({ ok: false, fatal: true });
    expect(check(mismatch, "embeddings").detail).toContain("vectors were built by provider openai, config wants voyage");
    expect(check(mismatch, "embeddings").detail).toContain("NOT the same vector space");

    const match = runDoctor(db, { ...cfg, embedProvider: "openai", embedApiKey: "k" }, deps);
    expect(check(match, "embeddings")).toMatchObject({ ok: true, fatal: false });
    expect(check(match, "embeddings").detail).toContain("voyage-4/1024, provider openai, vec_version=1");
  }));

test("unknown embeddings provider is fatal even when embed_meta matches", () =>
  withDb(healthyDb, (db) => {
    const report = runDoctor(db, { ...cfg, embedProvider: "voygae" as Config["embedProvider"] }, deps);
    expect(check(report, "embeddings")).toEqual({
      name: "embeddings",
      ok: false,
      fatal: true,
      detail: "provider voygae: unknown — indexing cannot run; voyage-4/1024 (provider unknown: indexed before schema 8), vec_version=1",
    });
    expect(report.fatalCount).toBe(1);
  }));

test("doctor output never contains API key values", () =>
  withDb(healthyDb, (db) => {
    const secretConfig: Config = {
      ...cfg,
      llmProvider: "openai",
      llmApiKey: "llm-super-secret",
      llmModel: "gpt-4.1",
      embedProvider: "openai",
      embedApiKey: "embed-super-secret",
    };
    const output = formatDoctor(runDoctor(db, secretConfig, {
      ...deps,
      which: () => {
        throw new Error("openai must not resolve claude");
      },
    }));
    expect(output).not.toContain(secretConfig.llmApiKey!);
    expect(output).not.toContain(secretConfig.embedApiKey!);
  }));

test("queues report pending work per stage using existing query semantics", () =>
  withDb(healthyDb, (db) => {
    db.exec(`INSERT INTO calls (id, title, meeting_date, synced_at)
             VALUES ('C2', 'Second', '2026-05-02T10:00:00.000Z', '2026-05-04T00:00:00.000Z')`);
    db.prepare("INSERT INTO sentences (call_id, idx, speaker_name, text) VALUES (?, ?, ?, ?)").run("C2", 0, "Alice Kim", "text");
    db.prepare("INSERT INTO sentences (call_id, idx, speaker_name, text) VALUES (?, ?, ?, ?)").run("C1", 0, "Test User", "done");
    const queues = check(runDoctor(db, cfg, deps), "queues");
    expect(queues.detail).toContain("summarize 1");
    expect(queues.detail).toContain("index 1");
    expect(queues.detail).not.toContain("push");
  }));

test("the index queue counts what `index --status` counts: a call refused under another configuration is pending again", () =>
  withDb(healthyDb, (db) => {
    const current = indexSkipKey(embedKeyFingerprint(cfg), cfg.embedMaxBatch);
    db.exec(`INSERT INTO calls (id, title, meeting_date, synced_at, indexed_at, indexed_hash) VALUES
             ('R1', 'Refused now', '2026-05-02T10:00:00.000Z', '2026-05-04T00:00:00.000Z', '2026-05-04T01:00:00.000Z', '${current}'),
             ('R2', 'Refused before', '2026-05-02T11:00:00.000Z', '2026-05-04T00:00:00.000Z', '2026-05-04T01:00:00.000Z', '${SKIPPED_PREFIX}another-config')`);
    for (const id of ["R1", "R2"]) db.prepare("INSERT INTO sentences (call_id, idx, speaker_name, text) VALUES (?, ?, ?, ?)").run(id, 0, "Test User", "text");
    // R1 was refused under this very configuration (it stays out); R2 under another one (worth trying again).
    expect(check(runDoctor(db, cfg, deps), "queues").detail).toContain("index 1");
  }));

test("formatDoctor marks ok, warning and fatal checks and ends with a verdict", () =>
  withDb(healthyDb, (db) => {
    const healthy = formatDoctor(runDoctor(db, { ...cfg, voyageApiKey: null }, deps));
    expect(healthy).toContain("ok   database");
    expect(healthy).toContain("warn embeddings");
    expect(healthy).toContain("no fatal problems");

    const fatal = formatDoctor(runDoctor(db, cfg, { ...deps, which: () => null }));
    expect(fatal).toContain("FAIL llm");
    expect(fatal).toContain("1 fatal problem(s)");
  }));

test("runDoctor remains read-only and routes every new filesystem touch through injected deps", () =>
  withDb(healthyDb, (db) => {
    const inspectedDirectories: string[] = [];
    const before = (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    db.exec("PRAGMA query_only = ON");
    const report = runDoctor(db, cfg, {
      ...deps,
      inspectDirectory: (path) => {
        inspectedDirectories.push(path);
        return path.endsWith(".guard") ? "missing" : "readable";
      },
    });
    const after = (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    expect(report.checks.map((item) => item.name)).toEqual([
      "config",
      "runtime",
      "database",
      "embeddings",
      "stt",
      "llm",
      "prompts",
      "queues",
    ]);
    // The installation checks (service, runtime Bun, port, extension) live in src/install/checks.ts.
    expect(inspectedDirectories).toEqual([]);
    expect(after).toBe(before);
  }));

test("doctor reports the daemon's whole-meeting activation warning", () => {
  const checks = daemonChecks({ disk: null, apiKey: false, finishing: { current: null, queued: 0 },
    groupNotesActivationWarning: "The daemon repaired an invalid whole-meeting notes activation file." }, 0);
  expect(checks.find(check => check.name === "whole-meeting notes")).toMatchObject({
    ok: false, fatal: false, detail: expect.stringContaining("repaired"),
  });
});

test("offline doctor reports invalid and repaired activation markers without changing them", async () => {
  const home = mkdtempSync(join(tmpdir(), "meet-group-notes-doctor-"));
  const env = { MEET_ASSISTANT_HOME: join(home, "data"), MEET_ASSISTANT_CONFIG_DIR: join(home, "config") };
  const paths = resolvePaths(env, home);
  const now = () => new Date("2026-09-26T10:00:00Z");
  const db = openDb(":memory:");
  migrate(db);
  try {
    mkdirSync(paths.stateDir, { recursive: true });
    const marker = join(paths.stateDir, "group-notes-activation.json");
    writeFileSync(marker, "{broken");
    for (const repaired of [false, true]) {
      if (repaired) activateGroupNotes(paths.stateDir, now().getTime());
      const before = readFileSync(marker, "utf8");
      const c = cliDeps(env, home, { now, openDbReadonly: () => db });
      const command = makeDoctorCommand(seams({ fetch: noDaemon, run: async () => { throw new Error("Unexpected process invocation"); } }));
      await command.run(parseArgs(["doctor"], command.booleanFlags), c.deps);
      expect(c.out.join("\n")).toContain("whole-meeting notes");
      expect(c.out.join("\n")).toContain(repaired ? "repaired" : "unreadable or invalid");
      expect(readFileSync(marker, "utf8")).toBe(before);
    }
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
