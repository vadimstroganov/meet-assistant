import { embedKeyFingerprint, identityEnvOverrides, searchIndexOff } from "../../embed";
import { getPendingIndex, identityMismatch, indexCalls, indexSkipKey } from "../../indexer";
import { CliError, parseNumericFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore, type CliDeps } from "../deps";

/** Why a changed identity is not rebuilt, and how to do it on purpose. */
function rebuildHint(deps: CliDeps): string[] {
  const fromEnv = identityEnvOverrides(deps.env);
  return [
    ...(fromEnv.length > 0
      ? [`note: ${fromEnv.join(", ")} ${fromEnv.length === 1 ? "is set in this environment and overrides" : "are set in this environment and override"} the config file`]
      : []),
    "rebuilding re-embeds every call (paid): run `meet-assistant index --reindex` to do it on purpose",
  ];
}

// The file is not called index.ts: that name would read as the directory's module entry.
export const index: Command = {
  name: "index",
  usage: "index [<call-id>] [--force] [--limit N] [--reindex] [--status]",
  summary: "build the semantic search vectors for calls (--reindex: rebuild the whole index after embed_provider, "
    + "embed_model or embed_dim changed; it re-embeds every call, and is refused with a call id or --limit)",
  booleanFlags: ["force", "status", "reindex"],
  async run(args, deps) {
    const cfg = commandConfig(deps);
    const limit = parseNumericFlag(args.flags.limit, "limit");
    const callId = args.positionals[0];
    const reindex = args.flags.reindex === true;
    if (reindex && (callId !== undefined || limit !== undefined)) {
      throw new CliError("--reindex rebuilds the whole index: it takes no call id and no --limit");
    }
    const db = openStore(deps, cfg);
    const fingerprint = embedKeyFingerprint(cfg);
    if (args.flags.status) {
      deps.io.out(`${getPendingIndex(db, { skipKey: indexSkipKey(fingerprint, cfg.embedMaxBatch) }).length} pending`);
      let mismatch: ReturnType<typeof identityMismatch> = null;
      try {
        const embedder = deps.makeEmbedder(cfg);
        mismatch = embedder ? identityMismatch(db, embedder) : null;
      } catch {
        // an unusable embed_provider: indexing reports it; the count above stands
      }
      if (mismatch) {
        deps.io.err(`the index was built with ${mismatch.recorded}, the configuration asks for ${mismatch.configured}`);
        for (const line of rebuildHint(deps)) deps.io.err(line);
      }
      return 0;
    }
    const embedder = deps.makeEmbedder(cfg);
    if (!embedder) {
      // Not an error: search works without the index (keyword-only), and this is what the settings ask for.
      deps.io.out(searchIndexOff(cfg) ?? "search index is off");
      return 0;
    }
    const lock = deps.aiLock?.();
    if (lock && !lock.ok) {
      deps.io.err(`error: the index is being built by another process${lock.owner ? ` (pid ${lock.owner.pid})` : ""}; try again when it finishes`);
      return 1;
    }
    const unguard = deps.guardInterrupt?.(() => { if (lock?.ok) lock.handle.release(); }) ?? (() => {});
    try {
      const report = await indexCalls(db, embedder, {
        callId, force: args.flags.force === true, limit, maxBatch: cfg.embedMaxBatch, fingerprint, reindex,
        onCall: () => { if (lock?.ok) lock.handle.refresh(); },
      }, deps.now);
      const discarded = report.discarded ? `; ${report.discarded} hidden or changed meanwhile` : "";
      deps.io.out(`indexed ${report.ok}/${report.total} (failed: ${report.failed})${discarded}`);
      for (const e of report.errors) deps.io.err(`  ${e.callId}: ${e.error}`);
      if (report.stopped) deps.io.err(`stopped: ${report.stopped.message}`);
      if (report.stopped?.kind === "identity_changed") for (const line of rebuildHint(deps)) deps.io.err(line);
      return report.failed > 0 || report.stopped ? 1 : 0;
    } finally {
      unguard();
      if (lock?.ok) lock.handle.release();
    }
  },
};
