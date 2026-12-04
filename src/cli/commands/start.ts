import type { Command } from "../command";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { controlService } from "../../install/service-control";

export function makeStartCommand(seams: LifecycleSeams): Command {
  return {
    name: "start",
    usage: "start",
    summary: "start the background service (launchd / systemd --user)",
    async run(_args, deps) {
      return controlService("start", { io: deps.io, env: deps.env, home: deps.home, seams });
    },
  };
}

export const start = makeStartCommand(defaultSeams());
