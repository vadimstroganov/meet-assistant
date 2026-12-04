// doctor's checks of the configuration, the runtime, the database and the queues: synchronous, read-only, with every
// file-system touch behind DoctorDeps. The installation checks (service, launcher, runtime Bun, port owner, extension
// build, codec, updates, `--deep` probes) are asynchronous and live in src/install/checks.ts; the `doctor` command
// puts both into one report (config first).

import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { sttApiKey, summaryPromptFile, type Config, type ConfigSource } from "./config";
import { CURRENT_SCHEMA_VERSION } from "./db";
import { readCounts, schemaProblems } from "./db/import";
import type { DbCounts } from "./db/import";
import { getPendingCalls } from "./core/queries";
import { languageName } from "./core/prompt";
import { readEmbedMeta } from "./core/vectors";
import { embedKeyFingerprint } from "./embed";
import { getPendingIndex, indexSkipKey } from "./indexer";


export type DirectoryStatus = "readable" | "missing" | "not-directory" | "unreadable";

export interface DoctorDeps {
  platform: string;
  bunVersion: string;
  home: string;
  env: Record<string, string | undefined>;
  projectRoot: string;
  realpath: (path: string) => string;
  which: (bin: string) => string | null;
  readTextFile: (path: string) => string | null;
  statFile: (path: string) => "missing" | "unreadable" | "not-executable" | "executable";
  inspectDirectory: (path: string) => DirectoryStatus;
  directoryMtimeMs: (path: string) => number | null;
  now: () => Date;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  fatal: boolean;
  detail: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  fatalCount: number;
}

export function buildReport(checks: DoctorCheck[]): DoctorReport {
  return {
    checks,
    fatalCount: checks.reduce((count, candidate) => count + (candidate.fatal ? 1 : 0), 0),
  };
}

/** Read-only installation diagnostics. Network clients and subprocess runners are
 * deliberately absent from the dependency surface. `db` is null when the database
 * could not be opened at all (missing/unreadable) — that is a diagnosis, not a
 * reason to create or migrate it. */
export function runDoctor(db: Database | null, cfg: Config, deps: DoctorDeps, dbError?: string): DoctorReport {
  const checks: DoctorCheck[] = [];

  const configDetails: Record<ConfigSource, string> = {
    explicit: `${cfg.configPath} (explicit)`,
    file: cfg.configPath,
    none: `no config file (${cfg.configPath}): defaults and env only`,
  };
  const configProblems = [...(cfg.error === null ? [] : [cfg.error]), ...cfg.warnings];
  checks.push({
    name: "config",
    ok: configProblems.length === 0,
    // A file that cannot be parsed stops every command but this one; unknown keys and bad values never do.
    fatal: cfg.error !== null,
    detail: configProblems.length === 0
      ? configDetails[cfg.configSource]
      : `${configDetails[cfg.configSource]}; ${configProblems.join("; ")}`,
  });

  if (db === null) {
    checks.push({
      name: "database",
      ok: false,
      fatal: true,
      detail: `${cfg.dbPath}: cannot be opened — ${dbError ?? "not found"}`,
    });
    return buildReport(checks);
  }

  try {
    const sqliteRow = db.query("SELECT sqlite_version() AS version").get() as { version: string } | null;
    if (sqliteRow === null) throw new Error("SQLite version query returned no row");
    checks.push({
      name: "runtime",
      ok: true,
      fatal: false,
      detail: `${deps.platform}, bun ${deps.bunVersion}, sqlite ${sqliteRow.version}`,
    });
  } catch (error) {
    checks.push({
      name: "runtime",
      ok: false,
      fatal: true,
      detail: `SQLite runtime unavailable: ${error instanceof Error ? error.message : String(error)}`,
    });
    return buildReport(checks);
  }

  let counts: DbCounts;
  let queueDetail: string;
  let newerNote = "";
  try {
    const versionRow = db.query("PRAGMA user_version").get() as { user_version: number } | null;
    if (versionRow === null) throw new Error("PRAGMA user_version returned no row");
    const version = Number(versionRow.user_version);
    if (version < CURRENT_SCHEMA_VERSION) {
      checks.push({
        name: "database",
        ok: false,
        fatal: true,
        detail: `${cfg.dbPath}: user_version=${version}, supported ${CURRENT_SCHEMA_VERSION} — database is outdated`
          + " (any other meet-assistant command migrates it)",
      });
      return buildReport(checks);
    }
    // A newer schema is fine to read (migrations only ever add): this build just does not know what was added.
    if (version > CURRENT_SCHEMA_VERSION) {
      newerNote = ` — newer than this build (${CURRENT_SCHEMA_VERSION}): update meet-assistant`;
    }

    // Tables and columns by name; extra ones (from a newer release) are fine.
    const problems = schemaProblems(db);
    if (problems.length > 0) throw new Error(problems.join("; "));

    counts = readCounts(db);
    // The same count as `index --status`: calls refused under another embedding configuration are pending again.
    const skipKey = indexSkipKey(embedKeyFingerprint(cfg), cfg.embedMaxBatch);
    queueDetail = `summarize ${getPendingCalls(db, {}).length}, index ${getPendingIndex(db, { skipKey }).length}`;
  } catch (error) {
    checks.push({
      name: "database",
      ok: false,
      fatal: true,
      detail: `${cfg.dbPath}: current schema is unreadable — ${error instanceof Error ? error.message : String(error)}`,
    });
    return buildReport(checks);
  }

  checks.push({
    name: "database",
    ok: newerNote === "",
    fatal: false,
    detail: `${cfg.dbPath}: user_version=${counts.userVersion}${newerNote}, ${counts.calls} calls, ${counts.summarized} summarized, ${counts.sentences} sentences, ${counts.chunks} chunks, ${counts.summaryBullets} bullets, ${counts.headlineVectors} headlines`,
  });


  const artifactCounts = [
    `chunks ${counts.chunks}`,
    `summary_vectors ${counts.summaryVectors}`,
    `summary_bullets ${counts.summaryBullets}`,
    `headline_vectors ${counts.headlineVectors}`,
    `query_cache ${counts.queryCache}`,
  ];
  const artifactRows =
    counts.chunks +
    counts.summaryVectors +
    counts.summaryBullets +
    counts.headlineVectors +
    counts.queryCache;
  const metadataComplete =
    Boolean(counts.embedModel) &&
    counts.embedDim !== null &&
    counts.vecVersion !== null;

  let metadataOk: boolean;
  let metadataFatal: boolean;
  let metadataDetail: string;
  if (artifactRows === 0 && counts.embedModel === null && counts.embedDim === null && counts.vecVersion === null) {
    metadataOk = true;
    metadataFatal = false;
    metadataDetail = `not indexed yet (config: ${cfg.embedModel}/${cfg.embedDim})`;
  } else if (!metadataComplete) {
    metadataOk = false;
    metadataFatal = true;
    metadataDetail = artifactRows > 0
      ? `orphan embedding data without complete model/dim/vec_version metadata (${artifactCounts.join(", ")})`
      : "embed_meta is incomplete: model, dim and vec_version are all required";
  } else {
    const metaMatches = counts.embedModel === cfg.embedModel && counts.embedDim === cfg.embedDim;
    // The index provider is known only since schema 8; NULL = legacy row that
    // cannot be considered incompatible (otherwise doctor would demand an unnecessary reindex).
    const storedProvider = readEmbedMeta(db)?.provider ?? null;
    const providerMatches = storedProvider === null || storedProvider === cfg.embedProvider;
    metadataOk = metaMatches && providerMatches;
    metadataFatal = !metadataOk;
    metadataDetail = !metaMatches
      ? `database has ${counts.embedModel}/${counts.embedDim}, config wants ${cfg.embedModel}/${cfg.embedDim} — the next index run would wipe every vector and re-embed the whole corpus`
      : !providerMatches
        ? `vectors were built by provider ${storedProvider}, config wants ${cfg.embedProvider} — same model/dim is NOT the same vector space; the next index run would wipe every vector and re-embed the whole corpus`
        : `${counts.embedModel}/${counts.embedDim}${storedProvider === null ? " (provider unknown: indexed before schema 8)" : `, provider ${storedProvider}`}, vec_version=${counts.vecVersion}`;
  }

  const embedOff = cfg.embedProvider === "none";
  const embedProviderKnown = embedOff || cfg.embedProvider === "voyage" || cfg.embedProvider === "openai";
  const embedKey = cfg.embedProvider === "voyage"
    ? cfg.voyageApiKey
    : cfg.embedProvider === "openai"
      ? cfg.embedApiKey
      : null;
  const embedKeyMissing = !embedOff && embedProviderKnown && !embedKey?.trim();
  const embedProviderDetail = embedOff
    ? "off (embed_provider none): search is lexical only"
    : !embedProviderKnown
      ? `provider ${cfg.embedProvider}: unknown — indexing cannot run`
      : embedKeyMissing
        ? `provider ${cfg.embedProvider}: ${cfg.embedProvider === "voyage" ? "voyage_api_key" : "embed_api_key"} missing — semantic search degrades to lexical`
        : `provider ${cfg.embedProvider}: API key configured`;
  checks.push({
    name: "embeddings",
    // With search off, a stored index is simply unused: nothing would wipe it.
    ok: embedOff || (metadataOk && embedProviderKnown && !embedKeyMissing),
    fatal: !embedOff && (metadataFatal || !embedProviderKnown),
    detail: `${embedProviderDetail}; ${metadataDetail}`,
  });

  // Speech to text: without a key the recorder keeps every call's audio and waits; nothing is lost.
  const sttKey = sttApiKey(cfg);
  const sttKeyName = cfg.sttProvider === "deepinfra" ? "deepinfra_api_key" : "stt_api_key";
  checks.push({
    name: "stt",
    ok: sttKey !== null,
    fatal: false,
    detail: sttKey !== null
      ? `provider ${cfg.sttProvider}, model ${cfg.sttModel}: API key configured (presence only)`
      : `provider ${cfg.sttProvider}: ${sttKeyName} missing — recorded calls wait with their audio until it is set`,
  });

  checks.push(llmCheck(cfg, deps));

  const summaryPromptPath = resolve(summaryPromptFile(cfg));
  const promptProblems: string[] = [];
  let promptsFatal = false;
  try {
    const prompt = deps.readTextFile(summaryPromptPath);
    if (prompt === null || prompt.trim().length === 0) {
      promptProblems.push(`summary_prompt_path "${summaryPromptPath}" is unreadable or blank (summarize cannot run)`);
      promptsFatal = true;
    }
  } catch (error) {
    promptProblems.push(
      `cannot resolve summary_prompt_path "${summaryPromptPath}": ${error instanceof Error ? error.message : String(error)}`
    );
    promptsFatal = true;
  }
  checks.push({
    name: "prompts",
    ok: promptProblems.length === 0,
    fatal: promptsFatal,
    detail: promptProblems.length === 0
      ? `summary_prompt_path: ${summaryPromptPath}; output_language: ${cfg.outputLanguage} (${languageName(cfg.outputLanguage)})`
      : `invalid: ${promptProblems.join("; ")}`,
  });


  checks.push({
    name: "queues",
    ok: true,
    fatal: false,
    detail: queueDetail,
  });

  return buildReport(checks);
}

/** Presence checks only: authorization is not verified without a paid call (see `doctor --deep`, planned). */
function llmCheck(cfg: Config, deps: DoctorDeps): DoctorCheck {
  const binary = (provider: string, path: string, note: string): DoctorCheck => {
    try {
      const found = deps.which(path);
      return {
        name: "llm",
        ok: found !== null,
        fatal: found === null,
        detail: found !== null
          ? `provider ${provider}: ${found} (presence only; CLI authorization not verified)${note}`
          : `provider ${provider}: "${path}" not found in PATH — summarize cannot run`,
      };
    } catch (error) {
      return {
        name: "llm",
        ok: false,
        fatal: true,
        detail: `provider ${provider}: cannot resolve "${path}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
  switch (cfg.llmProvider) {
    case "none":
      return { name: "llm", ok: true, fatal: false, detail: "off (llm_provider none): calls get no AI notes" };
    case "openai": {
      const missing: string[] = [];
      if (!cfg.llmApiKey?.trim()) missing.push("llm_api_key");
      if (!cfg.llmModel?.trim()) missing.push("llm_model");
      return {
        name: "llm",
        ok: missing.length === 0,
        fatal: missing.length > 0,
        detail: missing.length === 0
          ? `provider openai: model ${cfg.llmModel}, API key configured`
          : `provider openai: missing ${missing.join(", ")} — summarize cannot run`,
      };
    }
    case "codex":
      return binary("codex", cfg.codexPath, "");
    case "auto":
      // Until provider detection lands, auto runs claude.
      return binary("auto → claude", cfg.claudePath, "");
    case "claude":
      return binary("claude", cfg.claudePath, "");
  }
}

export function formatDoctor(report: DoctorReport): string {
  const width = Math.max(0, ...report.checks.map((candidate) => candidate.name.length));
  const body = report.checks
    .map((candidate) =>
      `${candidate.ok ? "ok  " : candidate.fatal ? "FAIL" : "warn"} ${candidate.name.padEnd(width)}  ${candidate.detail}`
    )
    .join("\n");
  const verdict = report.fatalCount === 0
    ? "no fatal problems"
    : `${report.fatalCount} fatal problem(s)`;
  return `${body}\n\n${verdict}`;
}
