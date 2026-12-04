import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyIndexReport, embedGate, EMBED_BACKOFF_MS, FRESH_EMBED_STATE, loadEmbedBreaker, saveEmbedBreaker, searchStatus } from "../src/embed/breaker";
import {
  aiStatus, AUTH_PROBE_MS, checkFingerprint, CONFIG_ERROR_MS, failure, FRESH_AI_STATE, gate, hasEvidence, llmStatusFile, loadAiBreaker, noteRun,
  observe, QUOTA_DEFAULT_MS, resume, runsInLastHour, saveAiBreaker, success, TRANSIENT_BACKOFF_MS, type AiBreakerState,
} from "../src/summarize/breaker";
import { summaryFailure } from "../src/summarize/schema";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-breaker-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const T = Date.parse("2026-09-26T10:00:00.000Z");
const MIN = 60_000;
const fresh = (): AiBreakerState => observe({ ...FRESH_AI_STATE, runs: [] }, "claude|claude|sonnet|medium||2.1.280|a@b.c (pro)", "claude", "a@b.c (pro)");

test("auth: paused with the fix; a tiny probe is due every 30 minutes", () => {
  const s = failure(fresh(), summaryFailure("Failed to authenticate: OAuth session expired and could not be refreshed", "auth"), T);
  expect(s).toMatchObject({ kind: "auth", retryAt: T + AUTH_PROBE_MS, message: "Claude login expired: run `claude` in a terminal and log in" });
  expect(gate(s, T + 29 * MIN)).toBe("blocked");
  expect(gate(s, T + 30 * MIN)).toBe("probe");
  expect(aiStatus(s, T)).toEqual({ provider: "claude", identity: "a@b.c (pro)", state: "paused", message: "Claude login expired: run `claude` in a terminal and log in", retryAt: T + AUTH_PROBE_MS });
  const codex = failure(observe(fresh(), "codex", "codex", "ChatGPT"), summaryFailure("401", "auth"), T);
  expect(codex.message).toBe("Codex login expired: run `codex login` in a terminal");
});

test("quota: until the parsed reset, else 1 h; an absurd reset time is not believed", () => {
  const reset = T + 2.5 * 60 * MIN;
  expect(failure(fresh(), summaryFailure("limit", "quota", "provider", reset), T)).toMatchObject({ kind: "quota", retryAt: reset });
  expect(failure(fresh(), summaryFailure("limit", "quota"), T).retryAt).toBe(T + QUOTA_DEFAULT_MS);
  expect(failure(fresh(), summaryFailure("limit", "quota", "provider", T + 30 * 86_400_000), T).retryAt).toBe(T + QUOTA_DEFAULT_MS);
  const s = failure(fresh(), summaryFailure("limit", "quota", "provider", reset), T);
  expect(gate(s, reset - 1)).toBe("blocked");
  expect(gate(s, reset)).toBe("run");
  expect(aiStatus(s, T).state).toBe("paused");
});

test("transient failures back off 5 min, 15 min, 1 h, 3 h; a success resets the ladder", () => {
  let s = fresh();
  const waits: number[] = [];
  for (let i = 0; i < 5; i++) {
    s = failure(s, summaryFailure("overloaded", "overloaded"), T);
    waits.push(s.retryAt! - T);
  }
  expect(waits).toEqual([...TRANSIENT_BACKOFF_MS, TRANSIENT_BACKOFF_MS[3]]);
  expect(aiStatus(s, T).state).toBe("error");
  s = success(s, T);
  expect(s).toMatchObject({ kind: null, retryAt: null, level: 0, lastSuccessAt: T });
  expect(failure(s, summaryFailure("x", "unknown"), T).retryAt).toBe(T + TRANSIENT_BACKOFF_MS[0]);
  // a longer Retry-After wins over the ladder
  expect(failure(fresh(), summaryFailure("429", "rate_limited", "provider", T + 40 * MIN), T).retryAt).toBe(T + 40 * MIN);
  // an early transient failure keeps the status ok, with the message and the retry time
  expect(aiStatus(failure(fresh(), summaryFailure("overloaded", "overloaded"), T), T)).toMatchObject({ state: "ok", retryAt: T + 5 * MIN });
  // so do call-level failures that stopped a run by coming in a row
  for (const kind of ["output_invalid", "timeout", "prompt_too_long", "structured_output_exhausted"] as const) {
    expect(aiStatus(failure(fresh(), summaryFailure("x", kind), T), T)).toMatchObject({ state: "ok", retryAt: T + 5 * MIN });
  }
});

test("configuration failures (old CLI, rejected schema, model, not installed) wait 6 h or a settings change", () => {
  for (const kind of ["cli_error", "schema_rejected", "model_unavailable", "not_installed"] as const) {
    const s = failure(fresh(), summaryFailure(`Claude Code 2.0.1 lacks --safe-mode: update Claude Code (run \`claude update\`)`, kind), T);
    expect(s.retryAt).toBe(T + CONFIG_ERROR_MS);
    expect(aiStatus(s, T).state).toBe("error");
  }
  const s = failure(fresh(), summaryFailure("Claude Code 2.0.1 lacks --safe-mode: update Claude Code (run `claude update`)", "cli_error"), T);
  expect(s.message).toContain("update Claude Code");
  // a new CLI version (or model, account, config dir) is a new fingerprint: everything starts over
  const updated = observe(s, "claude|claude|sonnet|medium||2.1.300|a@b.c (pro)", "claude", "a@b.c (pro)");
  expect(updated).toMatchObject({ kind: null, retryAt: null, level: 0, lastSuccessAt: null });
  expect(gate(updated, T)).toBe("run");
});

test("the evidence rule resets with the fingerprint; the run counter does not", () => {
  let s = success(fresh(), T);
  expect(hasEvidence(s)).toBe(true);
  s = noteRun(noteRun(s, T), T + MIN);
  s = observe(s, "another", "claude", null);
  expect(hasEvidence(s)).toBe(false);
  expect(runsInLastHour(s, T + 2 * MIN)).toBe(2);
  expect(runsInLastHour(s, T + 60 * MIN + 30_000)).toBe(1);
  expect(noteRun(s, T + 2 * 60 * MIN).runs).toEqual([T + 2 * 60 * MIN]); // older runs are dropped
});

test("resume clears the pause at once; off and check failures show in the status", () => {
  const paused = failure(fresh(), summaryFailure("x", "auth"), T);
  expect(gate(resume(paused), T)).toBe("run");
  expect(aiStatus({ ...fresh(), off: "No logged-in Claude Code or Codex found: log in" }, T)).toMatchObject({ state: "off", message: "No logged-in Claude Code or Codex found: log in" });
  expect(aiStatus({ ...fresh(), check: { kind: "auth", message: "Claude is not logged in: run `claude` in a terminal and log in" } }, T))
    .toMatchObject({ state: "paused", message: "Claude is not logged in: run `claude` in a terminal and log in" });
  expect(aiStatus({ ...fresh(), check: { kind: "cli_error", message: "update" } }, T).state).toBe("error");
  expect(aiStatus(fresh(), T, { backlog: 12 })).toEqual({ provider: "claude", identity: "a@b.c (pro)", state: "ok", message: "12 older call(s) have no notes: run `meet-assistant summarize --backlog`" });
});

test("llm-status.json round-trips; a missing or foreign file is a fresh state", () => {
  const file = llmStatusFile(join(root, "state"));
  expect(loadAiBreaker(file)).toEqual({ ...FRESH_AI_STATE, runs: [] });
  const s = failure(fresh(), summaryFailure("x", "quota"), T);
  saveAiBreaker(file, s);
  expect(loadAiBreaker(file)).toEqual(s);
  writeFileSync(file, JSON.stringify({ version: 99, kind: "auth" }));
  expect(loadAiBreaker(file)).toEqual({ ...FRESH_AI_STATE, runs: [] });
});

test("the embed breaker: a rejected key waits for a new key, busy services back off 5 min to 1 h honouring Retry-After", () => {
  const fp = "fp-1";
  let s = embedGate({ ...FRESH_EMBED_STATE }, fp, T).state;
  s = applyIndexReport(s, { ok: 0, total: 3, failed: 1, errors: [], stopped: { kind: "key_rejected", message: "Voyage API 401: invalid key" } }, T);
  expect(s.state).toBe("key_rejected");
  expect(embedGate(s, fp, T + 86_400_000).blocked).toBe(true);
  expect(embedGate(s, "fp-new-key", T).blocked).toBe(false);

  let b = embedGate({ ...FRESH_EMBED_STATE }, fp, T).state;
  const waits: number[] = [];
  for (let i = 0; i < 5; i++) {
    b = applyIndexReport(b, { ok: 0, total: 1, failed: 1, errors: [], stopped: { kind: "rate_limited", message: "429" } }, T);
    waits.push(b.retryAt! - T);
  }
  expect(waits).toEqual([...EMBED_BACKOFF_MS, EMBED_BACKOFF_MS[3]]);
  const long = applyIndexReport(embedGate({ ...FRESH_EMBED_STATE }, fp, T).state, { ok: 0, total: 1, failed: 1, errors: [], stopped: { kind: "rate_limited", message: "429", retryAfterMs: 2 * 3_600_000 } }, T);
  expect(long.retryAt).toBe(T + 2 * 3_600_000);
  expect(embedGate(long, fp, T + 3_600_000).blocked).toBe(true);
  expect(embedGate(long, fp, T + 2 * 3_600_000).blocked).toBe(false);
  expect(applyIndexReport(long, { ok: 2, total: 2, failed: 0, errors: [] }, T)).toMatchObject({ state: "ok", level: 0, retryAt: null });
  const file = join(root, "state", "embed-status.json");
  saveEmbedBreaker(file, long);
  expect(loadEmbedBreaker(file)).toEqual(long);
});

test("observe: the settings and CLI version make the fingerprint; another known account starts over too", () => {
  const fp = checkFingerprint("claude|claude|sonnet|medium||", "2.1.280");
  expect(fp).toBe("claude|claude|sonnet|medium|||2.1.280");
  const paused = failure(success(observe({ ...FRESH_AI_STATE, runs: [] }, fp, "claude", "a@b.c (pro)"), T), summaryFailure("limit", "quota", "provider", T + 60 * MIN), T);
  // the same check again (or one without an account, e.g. a non-JSON auth status) keeps everything
  expect(observe(paused, fp, "claude", "a@b.c (pro)")).toEqual(paused);
  expect(observe(paused, fp, "claude", null)).toEqual(paused);
  // another account or CLI version: a fresh start
  expect(observe(paused, fp, "claude", "b@b.c (max)")).toMatchObject({ kind: null, retryAt: null, lastSuccessAt: null, identity: "b@b.c (max)" });
  expect(observe(paused, checkFingerprint("claude|claude|sonnet|medium||", "2.1.300"), "claude", "a@b.c (pro)")).toMatchObject({ kind: null, retryAt: null });
});

test("the embed breaker: a cancelled run changes nothing; the search status names the fix", () => {
  const fp = "fp-1";
  const backoff = applyIndexReport(embedGate({ ...FRESH_EMBED_STATE }, fp, T).state, { ok: 0, total: 1, failed: 0, errors: [], stopped: { kind: "rate_limited", message: "429" } }, T);
  expect(applyIndexReport(backoff, { ok: 1, total: 3, failed: 0, errors: [], interrupted: true }, T)).toEqual(backoff);
  const current = { provider: "voyage", fingerprint: fp, off: null };
  expect(searchStatus(backoff, current, T)).toMatchObject({ provider: "voyage", state: "ok", retryAt: T + EMBED_BACKOFF_MS[0], message: expect.stringContaining("429") });
  const typo = applyIndexReport(embedGate({ ...FRESH_EMBED_STATE }, fp, T).state, { ok: 0, total: 1, failed: 0, errors: [], stopped: { kind: "probe_failed", message: "voyage voyage-44/1024 failed a probe embed" } }, T);
  expect(typo).toMatchObject({ state: "backoff", kind: "probe_failed" });
  expect(searchStatus(typo, current, T)).toMatchObject({ state: "error", message: expect.stringContaining("embed_model") });
  const rejected = applyIndexReport(embedGate({ ...FRESH_EMBED_STATE }, fp, T).state, { ok: 0, total: 1, failed: 0, errors: [], stopped: { kind: "key_rejected", message: "401" } }, T);
  expect(searchStatus(rejected, current, T)).toEqual({ provider: "voyage", state: "error", message: "the embedding key was rejected: 401; fix the key to resume indexing" });
  expect(searchStatus(rejected, { ...current, fingerprint: "fp-new-key" }, T)).toEqual({ provider: "voyage", state: "ok" });
  expect(searchStatus(rejected, { ...current, off: "search index is off" }, T)).toEqual({ provider: "voyage", state: "off", message: "search index is off" });
  // a file written before `kind` existed still loads
  mkdirSync(join(root, "state"), { recursive: true });
  const file = join(root, "state", "embed-status-old.json");
  writeFileSync(file, JSON.stringify({ version: 1, fingerprint: fp, state: "key_rejected", retryAt: null, level: 0, message: "m" }));
  expect(loadEmbedBreaker(file)).toMatchObject({ state: "key_rejected", kind: null });
});
