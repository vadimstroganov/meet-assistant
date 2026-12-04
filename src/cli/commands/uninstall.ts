import { booleanFlag } from "../args";
import type { Command } from "../command";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { runUninstall } from "../../install/uninstall";

// docs/design-v2.md §4: removes the program; keeps the calls and settings unless --purge --yes.
export function makeUninstallCommand(seams: LifecycleSeams): Command {
  return {
    name: "uninstall",
    usage: "uninstall [--purge] [--yes]",
    summary: "remove the service, the command, the extension and the installed versions (calls and settings stay unless --purge)",
    booleanFlags: ["purge", "yes"],
    async run(args, deps) {
      return runUninstall({ purge: booleanFlag(args, "purge"), yes: booleanFlag(args, "yes") }, { io: deps.io, env: deps.env, home: deps.home, seams });
    },
  };
}

export const uninstall = makeUninstallCommand(defaultSeams());
