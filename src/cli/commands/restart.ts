import type { Command } from "../command";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { controlService } from "../../install/service-control";

export function makeRestartCommand(seams: LifecycleSeams): Command {
  return {
    name: "restart",
    usage: "restart",
    summary: "restart the background service (applies port, extension_dir and service-file changes)",
    async run(_args, deps) {
      return controlService("restart", { io: deps.io, env: deps.env, home: deps.home, seams });
    },
  };
}

export const restart = makeRestartCommand(defaultSeams());
