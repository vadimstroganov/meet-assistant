import { booleanFlag } from "../args";
import type { Command } from "../command";
import { commandConfig } from "../deps";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";
import { collectStatus, formatStatus } from "../../status";

// docs/design-v2.md §9: what the service, extension, recorder, AI and search are doing, from the daemon when it runs.
export function makeStatusCommand(seams: LifecycleSeams): Command {
  return {
    name: "status",
    usage: "status [--json]",
    summary: "what the service, extension, recorder, AI and search are doing",
    booleanFlags: ["json"],
    async run(args, deps) {
      const cfg = commandConfig(deps);
      const report = await collectStatus({
        paths: resolvePaths(deps.env, deps.home),
        config: cfg,
        home: deps.home,
        run: seams.run,
        fetch: seams.fetch,
        uid: seams.uid,
        platform: seams.platform,
        now: deps.now,
        version: seams.version,
        openDbReadonly: deps.openDbReadonly,
      });
      deps.io.out(booleanFlag(args, "json") ? JSON.stringify(report, null, 2) : formatStatus(report));
      return 0;
    },
  };
}

export const status = makeStatusCommand(defaultSeams());
