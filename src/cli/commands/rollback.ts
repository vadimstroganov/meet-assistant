// `meet-assistant rollback [--to <version>]` (docs/design-v2.md §3.7). Through the installed command this never runs:
// boot.js handles `rollback` itself, before loading the release in `current`, so it works when that release is
// broken. This file covers a run from a checkout or a bundle directly: it hands over to the installed launcher.

import { existsSync } from "node:fs";
import { CliError, stringFlag } from "../args";
import type { Command } from "../command";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";

export function makeRollbackCommand(seams: LifecycleSeams): Command {
  return {
    name: "rollback",
    usage: "rollback [--to <version>]",
    summary: "go back to the previous release (works when the current one is broken)",
    async run(args, deps) {
      const paths = resolvePaths(deps.env, deps.home);
      if (!existsSync(paths.bootJs)) throw new CliError(`Meet Assistant is not installed here (${paths.bootJs} is missing)`);
      const to = stringFlag(args, "to");
      const result = await seams.run([paths.runtimeBun, paths.bootJs, "rollback", ...(to === undefined ? [] : ["--to", to])], { env: deps.env, timeoutMs: 120_000 });
      for (const line of result.stdout.trim().split("\n").filter(Boolean)) deps.io.out(line);
      for (const line of result.stderr.trim().split("\n").filter(Boolean)) deps.io.err(line);
      return result.code === 0 ? 0 : 1;
    },
  };
}

export const rollback = makeRollbackCommand(defaultSeams());
