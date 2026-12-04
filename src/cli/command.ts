// The shape of one CLI command. Each command lives in its own file under src/cli/commands/ and is listed once in
// src/cli/registry.ts, so commands can be added or rewritten without touching each other.

import type { ParsedArgs } from "./args";
import type { CliDeps } from "./deps";

export interface Command {
  name: string;
  /** Synopsis shown by `help`, starting with the command name: `list [--since ISO] [--json]`. */
  usage: string;
  /** One line: what it does. */
  summary: string;
  /** Flags that never take a value, so `--json foo` keeps `foo` as a positional. `help` is always boolean. */
  booleanFlags?: readonly string[];
  /** Exit code: 0 success, 1 failure. */
  run(args: ParsedArgs, deps: CliDeps): Promise<number>;
}
