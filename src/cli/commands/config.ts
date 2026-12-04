// `meet-assistant config [list] | get <key> [--reveal] | set <key> <value> | unset <key> | path | edit` on top of
// src/config.ts (docs/design-v2.md §5). Every write goes through saveConfig (validated, 0600, atomic). A running daemon
// is told to re-read the file (POST /v2/config/reload); the command says what a change needs to take effect: nothing
// (live), a restart, or a restart plus reloading the extension in Chrome (port, extension_dir, extension_key).

import { readFileSync } from "node:fs";
import { CliError } from "../args";
import type { Command } from "../command";
import type { CliDeps } from "../deps";
import { CONFIG_KEYS, loadConfig, parseConfigValue, saveConfig, type Config, type ConfigKey } from "../../config";
import { callDaemon } from "../../install/daemon-client";
import { installRecordOrNull, servicePort } from "../../install/record";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";
import { loadSecret } from "../../recorder/secret";
import { ROUTES } from "../../recorder/wire-contract";

const KEY_BY_NAME = new Map(CONFIG_KEYS.map((spec) => [spec.key, spec]));

export function maskSecret(value: string): string {
  return value.length <= 8 ? "********" : `${"*".repeat(8)}${value.slice(-4)}`;
}

function display(spec: ConfigKey, cfg: Config, reveal: boolean): string {
  const value = cfg[spec.field];
  if (value === null || value === undefined) return "(not set)";
  if (spec.secret && typeof value === "string" && !reveal) return maskSecret(value);
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function source(spec: ConfigKey, deps: CliDeps, file: Record<string, unknown>): string {
  if (deps.env[spec.env]?.trim()) return `env ${spec.env}`;
  if (spec.key in file && file[spec.key] !== null) return "file";
  return "default";
}

const APPLIES: Record<ConfigKey["applies"], string> = {
  live: "Applies at once.",
  restart: "Applies after `meet-assistant restart`.",
  extension: "Applies after `meet-assistant restart`; then reload Meet Assistant in chrome://extensions (the extension is rebuilt for it).",
};

/** Tells the running daemon to re-read the file. `before` is the configuration it runs with: its port, not a new one. */
async function notifyDaemon(deps: CliDeps, seams: LifecycleSeams, before: Config): Promise<void> {
  const paths = resolvePaths(deps.env, deps.home);
  const reply = await callDaemon(
    { port: servicePort(before, installRecordOrNull(paths.installJson)), secret: loadSecret(paths.secretFile), fetch: seams.fetch },
    "POST", ROUTES.configReload, {}, 3_000,
  );
  if (reply.ok && reply.status >= 400) deps.io.err(`The service did not reload the settings (HTTP ${reply.status}); it picks up most changes by itself.`);
}

function readFileKeys(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function makeConfigCommand(seams: LifecycleSeams): Command {
  return {
    name: "config",
    usage: "config [list] | get <key> [--reveal] | set <key> <value> | unset <key> | path | edit",
    summary: "read or change settings (keys are validated; secrets are masked)",
    booleanFlags: ["reveal"],
    async run(args, deps) {
      const [action = "list", key, ...rest] = args.positionals;
      const cfg = deps.loadConfig();
      if (action === "path") {
        deps.io.out(cfg.configPath);
        return 0;
      }
      if (action === "edit") {
        const editor = deps.env.VISUAL?.trim() || deps.env.EDITOR?.trim() || "vi";
        const code = await seams.runOnTerminal([...editor.split(/\s+/), cfg.configPath], deps.env);
        const after = loadConfig({ env: deps.env, home: deps.home, configPath: cfg.configPath });
        if (after.error !== null) {
          deps.io.err(`error: ${after.error} Run \`meet-assistant config edit\` again to fix it.`);
          return 1;
        }
        for (const warning of after.warnings) deps.io.err(`warning: ${warning}`);
        await notifyDaemon(deps, seams, cfg);
        return code === 0 ? 0 : 1;
      }
      if (cfg.error !== null) throw new CliError(`${cfg.error} Fix it with \`meet-assistant config edit\`.`);
      if (action === "list") {
        const file = readFileKeys(cfg.configPath);
        const width = Math.max(...CONFIG_KEYS.map((spec) => spec.key.length));
        for (const spec of CONFIG_KEYS) {
          deps.io.out(`${spec.key.padEnd(width)}  ${display(spec, cfg, false)}  (${source(spec, deps, file)})`);
        }
        for (const warning of cfg.warnings) deps.io.err(`warning: ${warning}`);
        return 0;
      }
      if (key === undefined) throw new CliError("usage: meet-assistant config get|set|unset <key> [value]");
      const spec = KEY_BY_NAME.get(key);
      if (spec === undefined) throw new CliError(`unknown key ${key}; \`meet-assistant config\` lists them`);
      if (action === "get") {
        deps.io.out(display(spec, cfg, args.flags.reveal === true));
        return 0;
      }
      if (action === "set" || action === "unset") {
        if (action === "set" && rest.length === 0) throw new CliError(`usage: meet-assistant config set ${key} <value>`);
        const value = action === "unset" ? null : parseConfigValue(key, rest.join(" "));
        const saved = saveConfig(cfg.configPath, { [key]: value });
        for (const warning of saved.warnings) deps.io.err(`warning: ${warning}`);
        const next = loadConfig({ env: deps.env, home: deps.home, configPath: cfg.configPath });
        deps.io.out(`${key} = ${display(spec, next, false)}. ${APPLIES[spec.applies]}`);
        if (deps.env[spec.env]?.trim()) deps.io.err(`note: ${spec.env} is set in this environment and wins over the file here.`);
        await notifyDaemon(deps, seams, cfg);
        return 0;
      }
      throw new CliError(`unknown action "${action}": list, get, set, unset, path or edit`);
    },
  };
}

export const config = makeConfigCommand(defaultSeams());
