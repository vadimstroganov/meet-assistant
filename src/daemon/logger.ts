// The daemon's log: <data>/logs/daemon.log, shared by the daemon, its pipeline children and boot.js (each appends
// whole lines; O_APPEND keeps concurrent lines intact). It rotates at 5 MB into daemon.log.1 … daemon.log.3, so the log
// never fills a disk and `meet-assistant logs` / `doctor --report` always have the recent past. Whoever writes when the
// file is past the limit rotates it; a lost race only means one rotation happens twice.
//
// launchd and systemd capture stdout/stderr into logs/service.out (crashes before the logger exists, Bun's own
// errors); that file is not rotated here and stays small.

import { appendFileSync, fstatSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Log } from "../recorder/files";

export const LOG_FILE = "daemon.log";
export const MAX_LOG_BYTES = 5 * 1024 * 1024;
export const KEPT_LOGS = 3;

export interface LoggerOptions {
  /** The log file (`<data>/logs/daemon.log`). */
  file: string;
  maxBytes?: number;
  keep?: number;
  now?: () => Date;
  /** Also print each line (the foreground `meet-assistant daemon` in a terminal). */
  echo?: (line: string) => void;
}

/** Moves file → file.1 → … → file.<keep>, dropping the oldest. */
export function rotateLog(file: string, keep = KEPT_LOGS): void {
  rmSync(`${file}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i--) {
    try {
      renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    } catch {
      // that generation does not exist yet
    }
  }
  try {
    renameSync(file, `${file}.1`);
  } catch {
    // nothing to rotate
  }
}

/** A Log that appends `<ISO time> <line>` to the file, rotating it past `maxBytes`. Never throws. */
export function createLogger(o: LoggerOptions): Log {
  const maxBytes = o.maxBytes ?? MAX_LOG_BYTES;
  const keep = o.keep ?? KEPT_LOGS;
  const now = o.now ?? (() => new Date());
  let ready = false;
  return (line: string) => {
    const text = `${now().toISOString()} ${line}\n`;
    o.echo?.(text.trimEnd());
    try {
      if (!ready) {
        mkdirSync(dirname(o.file), { recursive: true, mode: 0o700 });
        ready = true;
      }
      let size = 0;
      try {
        size = statSync(o.file).size;
      } catch {
        // a new file
      }
      if (size + text.length > maxBytes && size > 0) rotateLog(o.file, keep);
      appendFileSync(o.file, text, { mode: 0o600 });
    } catch {
      // the log must never stop the recorder (a full disk is reported by the recorder itself)
    }
  };
}

/**
 * Where the daemon echoes its log lines: stdout (a terminal running `meet-assistant daemon`, a test's pipe), unless
 * stdout is a regular file. That is launchd's and systemd's capture into logs/service.out, which is never rotated and
 * would otherwise repeat daemon.log line for line, forever.
 */
export function stdoutEcho(stdoutIsFile: () => boolean = () => fstatSync(1).isFile()): ((line: string) => void) | undefined {
  let file = false;
  try {
    file = stdoutIsFile();
  } catch {
    // no stdout at all: nothing to echo to
    return undefined;
  }
  return file ? undefined : (line) => console.log(line);
}

/** The daemon's logger for a data root's logs directory; `echo` is for a foreground run. */
export function daemonLogger(logsDir: string, echo?: (line: string) => void): Log {
  return createLogger({ file: join(logsDir, LOG_FILE), echo });
}
