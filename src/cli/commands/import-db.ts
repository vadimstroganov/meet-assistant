import { formatImportReport } from "../../db/import";
import { resolvePaths } from "../../paths";
import { liveInstance } from "../../recorder/instance";
import { CliError } from "../args";
import type { Command } from "../command";
import { commandConfig } from "../deps";

export const importDb: Command = {
  name: "import-db",
  usage: "import-db <path> [--dry-run] [--force]",
  summary: "copy an existing database into db_path (the source stays read-only)",
  booleanFlags: ["dry-run", "force"],
  async run(args, deps) {
    const source = args.positionals[0];
    if (!source) throw new CliError("import-db requires a path to the source database");
    const cfg = commandConfig(deps);
    const force = args.flags.force === true;
    const dryRun = args.flags["dry-run"] === true;
    // Replacing the database under a running daemon loses what it writes next (its connection keeps the old file, or
    // fails on it), while its db.json markers say those calls are in: never with a live daemon on this data root.
    if (force && !dryRun) {
      const paths = resolvePaths(deps.env, deps.home);
      const held = liveInstance(paths.locksDir);
      if (held !== null) {
        const who = held.owner === null ? "a meet-assistant daemon (starting)" : `a meet-assistant daemon (pid ${held.owner.pid}, version ${held.owner.version})`;
        throw new CliError(`${who} runs on ${paths.dataRoot} and has the database open: stop it first (meet-assistant stop), run import-db again, then meet-assistant start`);
      }
    }
    // Never opens the target itself: openDb would create it, and import-db must be the one to write it.
    const report = deps.importDb({
      source,
      target: cfg.dbPath,
      expectModel: cfg.embedModel,
      expectDim: cfg.embedDim,
      force,
      dryRun,
    });
    deps.io.out(formatImportReport(report));
    return report.mismatches.length > 0 ? 1 : 0;
  },
};
