// `meet-assistant doctor [--deep] [--report]` (docs/design-v2.md §9): the configuration, database and queue checks
// (src/doctor.ts, read-only: never creates or migrates the database) plus the installation checks (src/install/
// checks.ts). `--deep` also makes one tiny STT request and one tiny LLM request; `--report` writes status, doctor,
// versions and the last log lines, keys masked, into a file to send when asking for help.

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { booleanFlag } from "../args";
import type { Command } from "../command";
import type { CliDeps } from "../deps";
import { bufferedOutput } from "../output";
import { buildReport, formatDoctor, runDoctor } from "../../doctor";
import { runInstallChecks } from "../../install/checks";
import { writeFileAtomic } from "../../install/fsutil";
import { buildDiagnosticReport, installedVersions, knownSecrets, REPORT_LOG_LINES } from "../../install/report";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";
import { groupActivationWarning } from "../../recorder/group-notes";
import { loadSecret } from "../../recorder/secret";
import { collectStatus, formatStatus } from "../../status";
import { lastLines } from "./logs";
import { makeVersionCommand } from "./version";

export function makeDoctorCommand(seams: LifecycleSeams): Command {
  return {
    name: "doctor",
    usage: "doctor [--deep] [--report]",
    summary: "check the setup: config, service, extension, runtime, database, queues (read-only; --deep makes two tiny paid requests)",
    booleanFlags: ["deep", "report"],
    async run(args, deps: CliDeps) {
      const cfg = deps.loadConfig();
      // Read-only on purpose: diagnostics must not create the database directory or file, nor run DDL and one-time
      // backfills on a database they were asked only to inspect.
      let db: Database | null = null;
      let dbError: string | undefined;
      try {
        db = deps.openDbReadonly(cfg.dbPath);
      } catch (error) {
        dbError = error instanceof Error ? error.message : String(error);
      }
      const base = runDoctor(db, cfg, deps.makeDoctorDeps(), dbError);
      const paths = resolvePaths(deps.env, deps.home);
      const install = await runInstallChecks({
        paths, config: cfg, home: deps.home, env: deps.env, run: seams.run, fetch: seams.fetch, uid: seams.uid,
        now: deps.now, deep: booleanFlag(args, "deep"), db,
      });
      const activationWarning = groupActivationWarning(paths.stateDir);
      if (activationWarning && !install.some(check => check.name === "whole-meeting notes")) {
        install.push({ name: "whole-meeting notes", ok: false, fatal: false, detail: activationWarning });
      }
      // What the running daemon reports of its STT key and AI provider (`stt`, `llm`) replaces the configuration's
      // presence-only lines of the same name: a key that is set can still be refused, a CLI that is found signed out.
      const fromDaemon = new Set(install.map((check) => check.name));
      const report = buildReport([...base.checks.slice(0, 1), ...install, ...base.checks.slice(1).filter((check) => !fromDaemon.has(check.name))]);
      const text = formatDoctor(report);
      deps.io.out(text);

      if (booleanFlag(args, "report")) {
        let statusText: string;
        try {
          statusText = formatStatus(await collectStatus({
            paths, config: cfg, home: deps.home, run: seams.run, fetch: seams.fetch, uid: seams.uid, platform: seams.platform,
            now: deps.now, version: seams.version, openDbReadonly: deps.openDbReadonly,
          }));
        } catch (error) {
          statusText = `status failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        const version = bufferedOutput();
        await makeVersionCommand(seams).run({ command: "version", positionals: [], flags: {} }, { ...deps, io: version });
        const file = join(paths.logsDir, `report-${deps.now().toISOString().replaceAll(":", "").replace(/\.\d+Z$/, "Z")}.txt`);
        writeFileAtomic(file, buildDiagnosticReport({
          now: deps.now(),
          statusText,
          doctorText: text,
          versionText: version.lines.join("\n"),
          versions: installedVersions(paths.versionsDir),
          logLines: lastLines(join(paths.logsDir, "daemon.log"), REPORT_LOG_LINES),
          secrets: knownSecrets(cfg, loadSecret(paths.secretFile)),
        }), 0o600);
        deps.io.out(`\nReport written to ${file} (keys and tokens are masked; read it before you send it).`);
      }
      return report.fatalCount > 0 ? 1 : 0;
    },
  };
}

export const doctor = makeDoctorCommand(defaultSeams());
