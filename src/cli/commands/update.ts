// `meet-assistant update [--check] [--now] [--allow-blocked] [--yes]` (docs/design-v2.md §3). The same code path as the
// daemon's timer, run from the terminal (with the user's own git credentials): check, prepare the release (extract,
// pinned Bun, selftest), then ask the daemon to activate it, because only the daemon knows when no call is recorded.
// `--now` switches even during a call; `--check` only reports, and asks the daemon first so it shows what the
// service itself can reach. Without a service (`--no-service`) the daemon cannot restart itself: with the daemon
// stopped this command switches by itself; with it running it prepares and says to stop it first.

import { existsSync } from "node:fs";
import { booleanFlag, CliError } from "../args";
import type { Command } from "../command";
import { commandConfig, type CliDeps } from "../deps";
import { callDaemon, hello } from "../../install/daemon-client";
import { errorText } from "../../install/fsutil";
import { withLock } from "../../install/locks";
import { installRecordOrNull } from "../../install/record";
import { bunForRelease } from "../../install/runtime";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import {
  activateRelease, activeVersion, checkForUpdate, prepareRelease, type CheckOutcome, type UpdaterEnv,
} from "../../install/update";
import {
  patchUpdateState, readActivation, readUpdateState, settledNotes, unblockVersions, writeActivation,
} from "../../install/update-state";
import { resolvePaths } from "../../paths";
import { loadSecret } from "../../recorder/secret";
import { ROUTES } from "../../recorder/wire-contract";

export const CHECK_TIMEOUT_MS = 120_000;

function describe(outcome: CheckOutcome, current: string): string {
  switch (outcome.kind) {
    case "off": return `Updates are off: ${outcome.reason}.`;
    case "up_to_date": return `Meet Assistant ${current} is up to date.`;
    case "needs_manual": return `${outcome.candidate.version} is available; ${outcome.reason}.`;
    case "failed": return `The update check failed (${outcome.failure}): ${outcome.error}`;
    case "available": {
      const tagged = new Date(outcome.candidate.taggedAt).toISOString().slice(0, 16).replace("T", " ");
      const index = outcome.candidate.indexChange ? " It rebuilds the search index: every call is embedded again (paid)." : "";
      return `${outcome.candidate.version} is available (tagged ${tagged} UTC; installed ${current}).${index}`;
    }
  }
}

export function makeUpdateCommand(seams: LifecycleSeams): Command {
  return {
    name: "update",
    usage: "update [--check] [--now] [--allow-blocked] [--yes]",
    summary: "check for a new release and switch to it (never during a call unless --now)",
    booleanFlags: ["check", "now", "allow-blocked", "yes"],
    async run(args, deps: CliDeps) {
      const cfg = commandConfig(deps);
      const paths = resolvePaths(deps.env, deps.home);
      const install = installRecordOrNull(paths.installJson);
      const address = { port: cfg.port, secret: loadSecret(paths.secretFile), fetch: seams.fetch };
      const u: UpdaterEnv = {
        paths, config: cfg, run: seams.run, env: { ...deps.env, ...cfg.aiEnv }, now: deps.now,
        log: (line) => deps.io.out(line), currentVersion: activeVersion(paths) ?? seams.version, install,
      };

      if (booleanFlag(args, "check")) {
        const reply = await callDaemon<{ current: string; state: string; available: string | null; error: string | null }>(address, "POST", ROUTES.updateCheck, {}, CHECK_TIMEOUT_MS);
        if (reply.ok && reply.status === 200) {
          const body = reply.body;
          deps.io.out(`service ${body.current}: ${body.state}${body.available ? `, ${body.available} available` : ""}${body.error ? ` (${body.error})` : ""}`);
        } else if (!reply.ok && !reply.down) {
          deps.io.err(`service: ${reply.error}`);
        }
        const outcome = await checkForUpdate(u, { manual: true, allowBlocked: booleanFlag(args, "allow-blocked") });
        deps.io.out(describe(outcome, u.currentVersion));
        return outcome.kind === "failed" ? 1 : 0;
      }

      const outcome = await checkForUpdate(u, { manual: true, allowBlocked: booleanFlag(args, "allow-blocked") });
      deps.io.out(describe(outcome, u.currentVersion));
      if (outcome.kind === "up_to_date") return 0;
      if (outcome.kind !== "available") return 1;
      const candidate = outcome.candidate;
      if (candidate.indexChange && !booleanFlag(args, "yes")) {
        if (!seams.interactive) throw new CliError(`${candidate.version} rebuilds the search index; run \`meet-assistant update --yes\` to accept`);
        const answer = await seams.prompt(`Switch to ${candidate.version} and re-embed every call? (y/N)`, { default: "n" });
        if (!/^y(es)?$/i.test(answer.trim())) return 1;
      }

      const bunFor = bunForRelease({
        runtimeDir: paths.runtimeDir, fetch: seams.fetch, run: seams.run, log: (line) => deps.io.out(line),
        override: install?.bunOverride ?? null, platform: seams.platform, arch: seams.arch, readFile: seams.readFile, exists: seams.exists,
      });
      deps.io.out(`Preparing ${candidate.version} (download, selftest on a copy of your database)...`);
      const prepared = await withLock(paths.locksDir, "update", "update", () => prepareRelease(u, candidate, { bunFor }))
        .catch((error: unknown) => ({ ok: false as const, error: errorText(error) }));
      if (!prepared.ok) {
        deps.io.err(`error: ${prepared.error}`);
        return 1;
      }
      patchUpdateState(paths.stateDir, { pending: { version: candidate.version, preparedAt: deps.now().toISOString(), now: booleanFlag(args, "now") } });

      if (install === null) {
        deps.io.err(`error: ${paths.installJson} is missing or invalid, so nothing says what restarts the service: run \`meet-assistant install --repair\`, then update again (${candidate.version} stays prepared).`);
        return 1;
      }
      if (install.serviceKind === "none") {
        // Nothing would start the daemon again after an activation: switch here, but only while it is stopped.
        if (await hello(address) === "ours") {
          deps.io.out(`${candidate.version} is ready. The daemon runs without a service, so it does not restart itself: stop \`meet-assistant daemon\`, run \`meet-assistant update\` again to switch, then start the daemon.`);
          return 0;
        }
        return activateWithoutService(seams, deps, paths, candidate.version);
      }

      const activate: Record<string, unknown> = { version: candidate.version, now: booleanFlag(args, "now") };
      if (booleanFlag(args, "allow-blocked")) activate.allowBlocked = true;
      const reply = await callDaemon<{ state?: string; reason?: string | null; error?: string }>(address, "POST", ROUTES.updateActivate, activate);
      if (reply.ok && reply.status === 202) {
        deps.io.out(reply.body.state === "activating"
          ? `Switching to ${candidate.version} now; the service restarts in a few seconds.`
          : `${candidate.version} is ready. The service switches to it as soon as no call is recorded (${reply.body.reason}); \`meet-assistant update --now\` switches at once.`);
        return 0;
      }
      if (reply.ok) {
        deps.io.err(`error: the service refused: ${reply.body.error ?? `HTTP ${reply.status}`}`);
        return 1;
      }
      deps.io.out(`${candidate.version} is ready, but the service does not answer (${reply.error}). Start it (meet-assistant start): it switches when no call is recorded.`);
      return 0;
    },
  };
}

/** No service (installed with --no-service): nothing records, so switch here and let the new code repair itself. */
async function activateWithoutService(seams: LifecycleSeams, deps: CliDeps, paths: ReturnType<typeof resolvePaths>, version: string): Promise<number> {
  const cfg = commandConfig(deps);
  const install = installRecordOrNull(paths.installJson);
  const activated = await withLock(paths.locksDir, "update", "update", async () => activateRelease({ paths, config: cfg, install, now: deps.now, log: (line) => deps.io.out(line) }, version));
  if (!activated.ok) {
    deps.io.err(`error: ${activated.error}`);
    return 1;
  }
  if (!existsSync(paths.bootJs)) {
    deps.io.err(`error: ${paths.bootJs} is missing: run ./install.sh again`);
    return 1;
  }
  const repair = await seams.run([paths.runtimeBun, paths.bootJs, "install", "--repair", "--yes", "--no-service", "--skip-chrome", "--no-mcp"], { env: deps.env, timeoutMs: 10 * 60_000 });
  if (repair.code !== 0) {
    deps.io.err(repair.stderr.trim() || repair.stdout.trim());
    const back = await seams.run([paths.runtimeBun, paths.bootJs, "rollback"], { env: deps.env, timeoutMs: 120_000 });
    deps.io.err(`error: ${version} could not finish its setup; ${back.code === 0 ? "rolled back" : "rollback failed too: run meet-assistant rollback"}`);
    return 1;
  }
  const activation = readActivation(paths.stateDir);
  if (activation !== null && activation.to === version) {
    // The same as the daemon's confirm: a version that runs, and the one it came from, are not blocked.
    const unblocked = unblockVersions(paths.stateDir, [version, ...(activation.from === null ? [] : [activation.from])]);
    writeActivation(paths.stateDir, { ...activation, confirmedAt: deps.now().toISOString(), ...(unblocked.length > 0 ? { unblocked } : {}) });
    patchUpdateState(paths.stateDir, settledNotes(readUpdateState(paths.stateDir), version));
  }
  deps.io.out(`Switched to ${version}.`);
  return 0;
}

export const update = makeUpdateCommand(defaultSeams());
