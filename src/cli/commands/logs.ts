// `meet-assistant logs [-f|--follow] [-n N|--lines N] [--service]`: the daemon's log (logs/daemon.log, rotated into
// .1 … .3), or with --service what launchd/systemd captured from the process (logs/service.out: crashes before the log
// existed, Bun's own errors).

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "../args";
import type { Command } from "../command";
import type { Output } from "../output";
import { defaultSeams, type LifecycleSeams } from "../../install/seams";
import { resolvePaths } from "../../paths";

export const DEFAULT_LINES = 100;

/** The last `n` lines of `file` and, when it has fewer, of its rotated predecessors. */
export function lastLines(file: string, n: number, rotated = 3): string[] {
  const lines: string[] = [];
  for (const path of [file, ...Array.from({ length: rotated }, (_, i) => `${file}.${i + 1}`)]) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const chunk = text.split("\n");
    if (chunk.at(-1) === "") chunk.pop();
    lines.unshift(...chunk);
    if (lines.length >= n) break;
  }
  return lines.slice(-n);
}

/** Prints what is appended to `file` until `stop()` says so; starts over when the file is rotated (it shrinks). */
export async function followLog(file: string, out: Output, o: { sleep: (ms: number) => Promise<void>; stop: () => boolean; from?: number }): Promise<void> {
  let offset = o.from ?? (() => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  })();
  let partial = "";
  while (!o.stop()) {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      size = 0;
    }
    if (size < offset) offset = 0;
    if (size > offset) {
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(size - offset);
        readSync(fd, buffer, 0, buffer.length, offset);
        offset = size;
        const text = partial + buffer.toString("utf8");
        const parts = text.split("\n");
        partial = parts.pop() ?? "";
        for (const line of parts) out.out(line);
      } finally {
        closeSync(fd);
      }
    }
    await o.sleep(500);
  }
}

export function makeLogsCommand(seams: LifecycleSeams, stop: () => boolean = () => false): Command {
  return {
    name: "logs",
    usage: "logs [-f|--follow] [-n N|--lines N] [--service]",
    summary: "show the service log (the last lines; -f keeps following it)",
    booleanFlags: ["follow", "service"],
    async run(args, deps) {
      const paths = resolvePaths(deps.env, deps.home);
      const follow = args.flags.follow === true || args.positionals.includes("-f");
      let lines = DEFAULT_LINES;
      const dashN = args.positionals.indexOf("-n");
      const raw = typeof args.flags.lines === "string" ? args.flags.lines : dashN === -1 ? undefined : args.positionals[dashN + 1];
      if (raw !== undefined) {
        lines = Number(raw);
        if (!Number.isInteger(lines) || lines < 0) throw new CliError(`-n must be a whole number, got "${raw}"`);
      }
      const file = join(paths.logsDir, args.flags.service === true ? "service.out" : "daemon.log");
      const shown = lastLines(file, lines);
      if (shown.length === 0 && !follow) {
        deps.io.err(`No log yet at ${file}.`);
        return 0;
      }
      for (const line of shown) deps.io.out(line);
      if (follow) await followLog(file, deps.io, { sleep: seams.sleep, stop });
      return 0;
    },
  };
}

export const logs = makeLogsCommand(defaultSeams());
