// The command registry: every CLI command, in the order `help` lists them. The process entry (src/cli/main.ts)
// routes `mcp`, `daemon` and `__finish-child` itself, because those keep the process alive instead of returning an
// exit code; everything else comes here.

import { resolve } from "node:path";
import { CliError, parseArgs } from "./args";
import type { Command } from "./command";
import { defaultDeps, type CliDeps } from "./deps";
import { actionItems } from "./commands/action-items";
import { config } from "./commands/config";
import { doctor } from "./commands/doctor";
import { extension } from "./commands/extension";
import { hide } from "./commands/hide";
import { importDb } from "./commands/import-db";
import { index } from "./commands/index-calls";
import { install } from "./commands/install";
import { list } from "./commands/list";
import { logs } from "./commands/logs";
import { restart } from "./commands/restart";
import { retry } from "./commands/retry";
import { rollback } from "./commands/rollback";
import { search } from "./commands/search";
import { show } from "./commands/show";
import { speakers } from "./commands/speakers";
import { start } from "./commands/start";
import { stats } from "./commands/stats";
import { status } from "./commands/status";
import { stop } from "./commands/stop";
import { summarize } from "./commands/summarize";
import { topics } from "./commands/topics";
import { transcript } from "./commands/transcript";
import { unhide } from "./commands/unhide";
import { uninstall } from "./commands/uninstall";
import { update } from "./commands/update";
import { version } from "./commands/version";

export const COMMANDS: readonly Command[] = [
  // the archive
  list, show, transcript, search, actionItems, speakers, topics, stats, hide, unhide,
  // AI notes and the search index
  summarize, index,
  // the service and the installation
  status, start, stop, restart, retry, logs, config, extension, doctor, version,
  install, update, rollback, uninstall, importDb,
];

/** Started by src/cli/main.ts rather than the registry; listed in `help` all the same. */
export const ENTRY_POINTS: readonly { usage: string; summary: string }[] = [
  { usage: "mcp", summary: "run the MCP server on stdio (started by Claude Code or Codex)" },
  { usage: "daemon", summary: "run the background service (started by launchd or systemd)" },
];

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((command) => command.name === name);
}

export function helpText(): string {
  const rows = [...COMMANDS.map((c) => ({ usage: c.usage, summary: c.summary })), ...ENTRY_POINTS];
  const width = Math.min(52, Math.max(...rows.map((row) => row.usage.length)));
  const lines = rows.map((row) => row.usage.length > width
    ? `  ${row.usage}\n  ${" ".repeat(width)}  ${row.summary}`
    : `  ${row.usage.padEnd(width)}  ${row.summary}`);
  return `meet-assistant <command>\n\n${lines.join("\n")}`;
}

const HELP_WORDS = new Set(["help", "--help", "-h"]);

/** Runs one CLI command and returns its exit code; errors become `error: <message>` and exit code 1. */
export async function runCli(argv: readonly string[], deps: CliDeps = defaultDeps()): Promise<number> {
  const name = argv[0] ?? "help";
  if (HELP_WORDS.has(name)) {
    deps.io.out(helpText());
    return 0;
  }
  const command = findCommand(name);
  if (command === undefined) {
    deps.io.err(`unknown command: ${name}\n\n${helpText()}`);
    return 1;
  }
  const args = parseArgs(argv, ["help", ...(command.booleanFlags ?? [])]);
  if (args.flags.help === true) {
    deps.io.out(`meet-assistant ${command.usage}\n\n${command.summary}`);
    return 0;
  }
  // `--config <file>` works for every command, like MEET_ASSISTANT_CONFIG; a path typed on the command line is
  // relative to where it was typed.
  const configFlag = args.flags.config;
  const run = typeof configFlag === "string"
    ? { ...deps, loadConfig: () => deps.loadConfig({ configPath: resolve(configFlag) }) }
    : deps;
  try {
    return await command.run(args, run);
  } catch (error) {
    const message = error instanceof CliError || error instanceof Error ? error.message : String(error);
    deps.io.err(`error: ${message}`);
    return 1;
  }
}
