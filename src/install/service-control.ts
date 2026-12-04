// start / stop / restart from a terminal: launchctl bootstrap/kickstart/bootout, systemctl --user start/stop/restart,
// always with the unit file on disk (a release may have changed it). The service kind comes from install.json (what
// install set up), else the platform's default. After a start the daemon is looked for on the port it binds: the
// configuration's, so `config set port N` + restart finds it there.

import type { Output } from "../cli/output";
import type { Env } from "../paths";
import { resolvePaths } from "../paths";
import { defaultServiceKind, restartService, startService, stopService, type ServiceKind } from "../platform/service";
import { hello } from "./daemon-client";
import { installRecordOrNull, servicePort } from "./record";
import type { LifecycleSeams } from "./seams";
import { loadSecret } from "../recorder/secret";
import { loadConfig } from "../config";

export type ServiceAction = "start" | "stop" | "restart";

export async function controlService(action: ServiceAction, deps: { io: Output; env: Env; home: string; seams: LifecycleSeams }): Promise<number> {
  const { io, env, home, seams } = deps;
  const paths = resolvePaths(env, home);
  const install = installRecordOrNull(paths.installJson);
  const kind: ServiceKind = install?.serviceKind ?? defaultServiceKind(seams.platform);
  if (install === null) {
    io.err("Meet Assistant is not installed: run ./install.sh from a clone.");
    return 1;
  }
  const service = { run: seams.run, uid: seams.uid, sleep: seams.sleep };
  try {
    if (action === "start") await startService(kind, service, home);
    else if (action === "stop") await stopService(kind, service);
    else await restartService(kind, service, home);
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (action === "stop") {
    io.out("Stopped: calls are not recorded until it runs again (at your next login, or: meet-assistant start).");
    return 0;
  }
  const address = { port: servicePort(loadConfig({ env, home }), install), secret: loadSecret(paths.secretFile), fetch: seams.fetch };
  for (let i = 0; i < 40; i++) {
    if (await hello(address) === "ours") {
      io.out(`${action === "start" ? "Started" : "Restarted"}: the service answers on 127.0.0.1:${address.port}.`);
      return 0;
    }
    await seams.sleep(250);
  }
  io.err(`The service was ${action}ed but does not answer on 127.0.0.1:${address.port} yet: see meet-assistant status and meet-assistant logs.`);
  return 1;
}
