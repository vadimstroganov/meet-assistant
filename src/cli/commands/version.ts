// `meet-assistant version [--json]`: the running code's version and where it came from (release.json / source.json in
// a release, git in a checkout), the data root, the Bun, the schema the code and the database are at, and install.json.
// Works with a broken config file too: the version is what one asks for first when something is wrong.

import { booleanFlag } from "../args";
import type { Command } from "../command";
import { CURRENT_SCHEMA_VERSION } from "../../db";
import { installRecordOrNull } from "../../install/record";
import { readReleaseInfo, readSourceInfo } from "../../install/release-info";
import { runtimeLinkTarget } from "../../install/runtime";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";
import { firstLine } from "../../platform/process";

export interface VersionReport {
  version: string;
  commit: string | null;
  channel: string;
  code: string;
  data_root: string;
  config: string;
  bun: string;
  runtime_bun: string | null;
  schema: { code: number; database: number | null };
  installed: { version: string; previous: string | null; service: string } | null;
}

export function formatVersionReport(r: VersionReport): string {
  const rows: [string, string][] = [
    ["version", r.version],
    ["commit", r.commit ?? "unknown"],
    ["channel", r.channel],
    ["code", r.code],
    ["data", r.data_root],
    ["config", r.config],
    ["bun", `${r.bun}${r.runtime_bun === null ? "" : ` (runtime/bun → ${r.runtime_bun})`}`],
    ["schema", `code ${r.schema.code}, database ${r.schema.database ?? "none"}`],
    ["install", r.installed === null ? "not installed" : `${r.installed.version}${r.installed.previous ? ` (previous ${r.installed.previous})` : ""}, service ${r.installed.service}`],
  ];
  return rows.map(([key, value]) => `${key.padEnd(8)} ${value}`).join("\n");
}

export function makeVersionCommand(seams: LifecycleSeams): Command {
  return {
    name: "version",
    usage: "version [--json]",
    summary: "installed version, commit, data root, Bun and database schema",
    booleanFlags: ["json"],
    async run(args, deps) {
      const cfg = deps.loadConfig();
      const paths = resolvePaths(deps.env, deps.home);
      const release = readReleaseInfo(seams.releaseDir);
      const source = readSourceInfo(seams.releaseDir);
      let commit = release?.commit ?? source?.commit ?? null;
      let channel = source?.channel ?? (release === null ? "checkout" : "stable");
      if (release === null) {
        const head = await seams.run(["git", "-C", seams.releaseDir, "describe", "--tags", "--always", "--dirty"], { timeoutMs: 10_000 });
        commit = head.code === 0 ? firstLine(head.stdout) : null;
        channel = "checkout";
      }
      let database: number | null = null;
      try {
        const db = deps.openDbReadonly(cfg.dbPath);
        try {
          database = Number((db.query("PRAGMA user_version").get() as { user_version: number }).user_version);
        } finally {
          db.close();
        }
      } catch {
        // no database yet
      }
      const install = installRecordOrNull(paths.installJson);
      const report: VersionReport = {
        version: seams.version,
        commit,
        channel,
        code: seams.releaseDir,
        data_root: paths.dataRoot,
        config: cfg.configPath,
        bun: seams.bunVersion,
        runtime_bun: runtimeLinkTarget(paths.runtimeDir),
        schema: { code: CURRENT_SCHEMA_VERSION, database },
        installed: install === null ? null : { version: install.version, previous: install.previousVersion, service: install.serviceKind },
      };
      deps.io.out(booleanFlag(args, "json") ? JSON.stringify(report, null, 2) : formatVersionReport(report));
      return 0;
    },
  };
}

export const version = makeVersionCommand(defaultSeams());
