import { countBacklog, getPendingCalls } from "../../core/queries";
import { resolvePaths } from "../../paths";
import { backlogCutoff, summarize as summarizeCalls } from "../../summarize";
import { llmStatusFile, loadAiBreaker, noteRun, runsInLastHour, saveAiBreaker } from "../../summarize/breaker";
import { CliError, parseNumericFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const summarize: Command = {
  name: "summarize",
  usage: "summarize [<call-id>] [--backlog] [--force [--yes] [--no-cap]] [--limit N] [--status]",
  summary: "write per-recording AI notes for calls from the last 7 days that have none (--backlog: older ones too; <call-id>: retry one; "
    + "--force: rewrite notes that exist, for one call, or for every call with --backlog --yes, at most "
    + "ai_max_summaries_per_hour model runs an hour unless --no-cap)",
  booleanFlags: ["force", "status", "backlog", "yes", "no-cap"],
  async run(args, deps) {
    const cfg = commandConfig(deps);
    const limit = parseNumericFlag(args.flags.limit, "limit");
    const callId = args.positionals[0];
    const backlog = args.flags.backlog === true;
    const force = args.flags.force === true;
    const db = openStore(deps, cfg);
    const now = deps.now();
    const cutoff = backlogCutoff(now);
    if (args.flags.status) {
      const recent = getPendingCalls(db, { now, since: cutoff }).length;
      const older = countBacklog(db, cutoff, now);
      deps.io.out(`${recent} pending${older > 0 ? `, ${older} older (summarize --backlog)` : ""}`);
      return 0;
    }
    // Rewriting every call's notes overwrites notes nobody can get back (an archive's included): only on purpose.
    const massRewrite = force && !callId;
    if (massRewrite && !(backlog && args.flags.yes === true)) {
      throw new CliError("--force without a call id rewrites the notes of every call, overwriting the ones there are: "
        + "pass --backlog --yes to do that, or give a call id");
    }
    const summarizer = deps.makeSummarizer(cfg);
    const lock = deps.aiLock?.();
    if (lock && !lock.ok) {
      deps.io.err(`error: AI notes are being written by another process${lock.owner ? ` (pid ${lock.owner.pid})` : ""}; try again when it finishes`);
      return 1;
    }
    // A mass rewrite keeps the daemon's hourly cap: model runs are counted in the same state/llm-status.json (the ai
    // lock is held, so the daemon is not writing it meanwhile).
    const capped = massRewrite && args.flags["no-cap"] !== true;
    const statusFile = llmStatusFile(resolvePaths(deps.env, deps.home).stateDir);
    const runsLeft = () => cfg.aiMaxSummariesPerHour - runsInLastHour(loadAiBreaker(statusFile), deps.now().getTime());
    const noteModelRun = () => {
      try {
        saveAiBreaker(statusFile, noteRun(loadAiBreaker(statusFile), deps.now().getTime()));
      } catch (error) {
        deps.io.err(`warning: cannot count the model run in ${statusFile}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    // Ctrl-C must not leave a detached claude/codex child running (and spending quota) with no timeout.
    const unguard = deps.guardInterrupt?.(() => { if (lock?.ok) lock.handle.release(); }) ?? (() => {});
    try {
      const report = await summarizeCalls(
        db,
        { callId, force, limit, since: callId || backlog || force ? null : cutoff },
        {
          summarizer, now: deps.now, loadPrompt: () => deps.readPrompt(cfg), outputLanguage: cfg.outputLanguage,
          onCall: () => { if (lock?.ok) lock.handle.refresh(); },
          ...(capped ? { runsLeft, onRun: noteModelRun } : {}),
          log: (line) => deps.io.err(line),
        },
      );
      const extras = [report.stubbed ? `${report.stubbed} too short for a model call` : "", report.discarded ? `${report.discarded} changed or hidden meanwhile` : ""].filter(Boolean);
      deps.io.out(`summarized ${report.ok}/${report.total} (failed: ${report.failed})${extras.length ? `; ${extras.join(", ")}` : ""}`);
      for (const e of report.errors) deps.io.err(`  ${e.callId}: ${e.error}`);
      if (report.stopped?.reason === "provider" && report.total > report.ok + report.failed + report.discarded) {
        const { failure, callFailuresInARow } = report.stopped;
        deps.io.err(callFailuresInARow !== undefined
          ? `stopped: ${callFailuresInARow} calls in a row failed (${failure?.kind}); the other calls were left for later`
          : `stopped: the provider failed (${failure?.kind}); the other calls were left for later`);
      }
      if (report.stopped?.reason === "budget") {
        const cap = cfg.aiMaxSummariesPerHour;
        deps.io.err(`stopped: the hourly limit of ${cap} model run${cap === 1 ? "" : "s"} (ai_max_summaries_per_hour) is reached; `
          + "run it again later for the rest, or pass --no-cap");
      }
      if (!backlog && !callId) {
        const older = countBacklog(db, cutoff, now);
        if (older > 0) deps.io.err(`${older} older call(s) have no notes: run \`meet-assistant summarize --backlog\``);
      }
      return report.failed > 0 ? 1 : 0;
    } finally {
      unguard();
      if (lock?.ok) lock.handle.release();
    }
  },
};
