import type { Command } from "../command";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { controlService } from "../../install/service-control";

export function makeStopCommand(seams: LifecycleSeams): Command {
  return {
    name: "stop",
    usage: "stop",
    summary: "stop the background service until the next login or `start`",
    async run(_args, deps) {
      return controlService("stop", { io: deps.io, env: deps.env, home: deps.home, seams });
    },
  };
}

export const stop = makeStopCommand(defaultSeams());
