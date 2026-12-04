// Argument parsing shared by every command: positionals, `--flag value` and boolean `--flag`.

import { isPlaceholderSpeaker, PLACEHOLDER_FILTER_NOTE, PLACEHOLDER_OWNER_NOTE } from "../core/speakers";

export interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

/** A user error: printed as `error: <message>` with exit code 1, never with a stack. */
export class CliError extends Error {}

/**
 * `--flag value` takes the next token as its value unless that token starts with `--` or the flag is listed in
 * `booleanFlags` (then `search --json foo` searches for "foo" instead of setting json to "foo").
 */
export function parseArgs(argv: readonly string[], booleanFlags: Iterable<string> = []): ParsedArgs {
  const booleans = new Set(booleanFlags);
  const [command = "help", ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (!booleans.has(key) && next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { command, positionals, flags };
}

export function parseNumericFlag(value: string | boolean | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") throw new CliError(`--${name} requires a numeric value`);
  const n = Number(value);
  if (!Number.isFinite(n)) throw new CliError(`--${name} must be a number, got "${value}"`);
  return n;
}

/** The flag's value when it was given one; undefined for an absent or bare flag. */
export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * A `--speaker`/`--owner` value, refused when it is a placeholder ("Speaker 1"): the label is a different unnamed voice
 * in every call, so an empty result would read as "that person said nothing".
 */
export function personFlag(args: ParsedArgs, name: string): string | undefined {
  const value = stringFlag(args, name);
  if (isPlaceholderSpeaker(value?.trim())) throw new CliError(`--${name} "${value}": ${name === "owner" ? PLACEHOLDER_OWNER_NOTE : PLACEHOLDER_FILTER_NOTE}`);
  return value;
}

export function booleanFlag(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true;
}
