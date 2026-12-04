// `meet-assistant install` (docs/design-v2.md §4): ./install.sh runs it from the release it extracted; later, `install
// --repair` from the installed command puts everything back in place. Every answer the wizard asks for is also a
// flag, so it runs unattended with --yes.

import { booleanFlag, CliError, parseNumericFlag, stringFlag, type ParsedArgs } from "../args";
import type { Command } from "../command";
import type { CliDeps } from "../deps";
import { runInstall, type InstallOptions } from "../../install/install";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";

export const INSTALL_BOOLEAN_FLAGS = [
  "repair", "yes", "no-service", "no-mcp", "skip-chrome", "no-verify", "no-extension-key", "no-voyage", "add-to-path", "no-path",
  "allow-blocked",
] as const;

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new CliError(`--${flag} must be one of ${allowed.join(", ")}`);
  return value as T;
}

export function installOptions(args: ParsedArgs): InstallOptions {
  const port = parseNumericFlag(args.flags.port, "port");
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new CliError("--port must be 1-65535");
  if (booleanFlag(args, "add-to-path") && booleanFlag(args, "no-path")) throw new CliError("--add-to-path and --no-path contradict each other");
  return {
    source: stringFlag(args, "source"),
    channel: oneOf(stringFlag(args, "channel"), ["stable", "main"] as const, "channel") ?? "stable",
    repair: booleanFlag(args, "repair"),
    yes: booleanFlag(args, "yes"),
    noService: booleanFlag(args, "no-service"),
    noMcp: booleanFlag(args, "no-mcp"),
    skipChrome: booleanFlag(args, "skip-chrome"),
    noVerify: booleanFlag(args, "no-verify"),
    secretFile: stringFlag(args, "secret-file"),
    port,
    extensionDir: stringFlag(args, "extension-dir"),
    noExtensionKey: booleanFlag(args, "no-extension-key"),
    deepinfraKey: stringFlag(args, "deepinfra-key"),
    ai: oneOf(stringFlag(args, "ai"), ["claude", "codex", "none"] as const, "ai"),
    claudeModel: stringFlag(args, "claude-model"),
    codexModel: stringFlag(args, "codex-model"),
    voyageKey: stringFlag(args, "voyage-key"),
    noVoyage: booleanFlag(args, "no-voyage"),
    language: stringFlag(args, "language"),
    summaryLanguage: stringFlag(args, "summary-language"),
    selfName: stringFlag(args, "self-name"),
    updateToken: stringFlag(args, "update-token"),
    addToPath: booleanFlag(args, "add-to-path") ? true : booleanFlag(args, "no-path") ? false : undefined,
    allowBlocked: booleanFlag(args, "allow-blocked"),
  };
}

export function makeInstallCommand(seams: LifecycleSeams): Command {
  return {
    name: "install",
    usage: "install [--repair] [--yes] [--no-service] [--no-mcp] [--skip-chrome] [--secret-file F] [--port N] [--extension-dir D] "
      + "[--no-extension-key] [--deepinfra-key K] [--ai claude|codex|none] [--claude-model M] [--codex-model M] [--voyage-key K | --no-voyage] "
      + "[--language ru|en] [--summary-language ru|en] [--self-name NAME] [--update-token T] [--add-to-path | --no-path] [--no-verify] [--allow-blocked] [--source CLONE] [--channel stable|main]",
    summary: "set up (or repair) the service, the Chrome extension and the MCP entries; keeps earlier answers",
    booleanFlags: INSTALL_BOOLEAN_FLAGS,
    async run(args, deps: CliDeps) {
      return runInstall(installOptions(args), { io: deps.io, env: deps.env, home: deps.home, now: deps.now, seams });
    },
  };
}

export const install = makeInstallCommand(defaultSeams());
