// Runs an AI CLI child (claude, codex) the only safe way: in its own process group, with a hard timeout that kills the
// whole group (TERM, then KILL 5 s later), and with the stdout/stderr reads raced against a deadline, because a
// grandchild that still holds a pipe would otherwise block the read (and the `ai` lock) forever. While it runs, the
// child is listed in `<llm-work>/child.json` with the process that owns it, so a daemon that restarts (update, crash,
// kickstart) reaps an orphan that would keep spending quota (review providers-ai finding 9), and leaves alone the child
// of a CLI `summarize` that is still running. The daemon's stop hook kills every running group; a CLI command that runs
// AI children installs exitOnInterrupt, because its detached children never see the terminal's Ctrl-C.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export interface ChildSpec {
  cmd: string;
  args: string[];
  stdin?: string;
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** How long the pipes may stay open after the child exited (a grandchild holding them); default 3 s. */
  drainMs?: number;
  /** Recorded in `<workDir>/child.json` while running. */
  track?: { workDir: string; callId: string | null };
}

export interface ChildResult {
  /** Exit code; null when a signal ended it. */
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The spawn itself failed (ENOENT: not installed, EACCES: not executable). */
  spawnError?: { code: string; message: string };
  durationMs: number;
}

export type RunChild = (spec: ChildSpec) => Promise<ChildResult>;

/** A child that must be killed on stop. */
interface Active { pgid: number; callId: string | null; workDir: string | null }
const active = new Map<number, Active>();

export const KILL_GRACE_MS = 5_000;
/** How long the reads may lag behind the exit before the pipes are abandoned. */
const DRAIN_MS = 3_000;
const MAX_CAPTURE = 32 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false; // ESRCH: the group is gone
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

interface Collector { done: Promise<void>; text(): string; cancel(): void }

function collect(stream: ReadableStream<Uint8Array> | null | undefined): Collector {
  if (!stream) return { done: Promise.resolve(), text: () => "", cancel: () => {} };
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  const done = (async () => {
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        if (size < MAX_CAPTURE) {
          chunks.push(value);
          size += value.byteLength;
        }
      }
    } catch {
      // cancelled or broken pipe: what was read stays
    }
  })();
  return {
    done,
    text: () => Buffer.concat(chunks).toString("utf8"),
    cancel: () => { reader.cancel().catch(() => {}); },
  };
}

export const CHILD_FILE = "child.json";

export interface ChildRecord {
  pid: number;
  pgid: number;
  callId: string | null;
  startedAt: string;
  cmd: string;
  /** The process that started the child (the daemon or a CLI command); absent in records of older versions. */
  ownerPid?: number;
  /** A word of the owner's command line (its executable's name), to tell it from a process that reused its pid. */
  ownerCmd?: string;
}

/** The executable name recorded as ownerCmd. */
export function ownCommandName(): string {
  return basename(process.execPath) || "bun";
}

function writeChildRecord(workDir: string, record: ChildRecord): void {
  try {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const temp = join(workDir, `.${CHILD_FILE}.${process.pid}.tmp`);
    writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    renameSync(temp, join(workDir, CHILD_FILE));
  } catch {
    // bookkeeping only: the run itself must not fail on it
  }
}

function clearChildRecord(workDir: string, pid: number): void {
  try {
    const current = JSON.parse(readFileSync(join(workDir, CHILD_FILE), "utf8")) as ChildRecord;
    if (current.pid === pid) rmSync(join(workDir, CHILD_FILE), { force: true });
  } catch {
    // already gone
  }
}

/** The default RunChild on Bun.spawn. */
export const runChild: RunChild = async (spec) => {
  const started = Date.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    if (spec.cwd) mkdirSync(spec.cwd, { recursive: true, mode: 0o700 });
    proc = Bun.spawn([spec.cmd, ...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      stdin: spec.stdin === undefined ? "ignore" : new TextEncoder().encode(spec.stdin),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error) {
    const code = String((error as { code?: string }).code ?? "ESPAWN");
    const message = error instanceof Error ? error.message : String(error);
    return { code: null, signal: null, stdout: "", stderr: "", timedOut: false, spawnError: { code, message }, durationMs: Date.now() - started };
  }
  const pid = proc.pid;
  active.set(pid, { pgid: pid, callId: spec.track?.callId ?? null, workDir: spec.track?.workDir ?? null });
  if (spec.track) {
    writeChildRecord(spec.track.workDir, {
      pid, pgid: pid, callId: spec.track.callId, startedAt: new Date(started).toISOString(), cmd: spec.cmd,
      ownerPid: process.pid, ownerCmd: ownCommandName(),
    });
  }
  const out = collect(proc.stdout as ReadableStream<Uint8Array>);
  const err = collect(proc.stderr as ReadableStream<Uint8Array>);
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(pid, "SIGTERM");
    killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), KILL_GRACE_MS);
  }, Math.max(1, spec.timeoutMs));
  try {
    await proc.exited;
    const drained = await Promise.race([Promise.all([out.done, err.done]).then(() => true), sleep(spec.drainMs ?? DRAIN_MS).then(() => false)]);
    if (!drained) {
      // A grandchild still holds a pipe: end the group and stop reading.
      killGroup(pid, "SIGKILL");
      out.cancel();
      err.cancel();
    } else if (groupAlive(pid)) {
      killGroup(pid, "SIGTERM"); // leftovers of a finished run
    }
  } finally {
    clearTimeout(timer);
    if (killTimer !== null) clearTimeout(killTimer);
    active.delete(pid);
    if (spec.track) clearChildRecord(spec.track.workDir, pid);
  }
  return {
    code: proc.exitCode,
    signal: proc.signalCode ?? null,
    stdout: out.text(),
    stderr: err.text(),
    timedOut,
    durationMs: Date.now() - started,
  };
};

/** The AI children running now (for the stop hook and tests). */
export function activeChildren(): { pid: number; callId: string | null }[] {
  return [...active.entries()].map(([pid, a]) => ({ pid, callId: a.callId }));
}

/** Kills every running AI child group: TERM, then KILL after the grace period; their child.json goes with them. */
export async function killActiveChildren(graceMs = KILL_GRACE_MS): Promise<void> {
  const children = [...active.entries()];
  if (children.length === 0) return;
  const groups = children.map(([, a]) => a.pgid);
  for (const pgid of groups) killGroup(pgid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && groups.some(groupAlive)) await sleep(100);
  for (const pgid of groups) if (groupAlive(pgid)) killGroup(pgid, "SIGKILL");
  // The caller may exit right away (a CLI interrupted by Ctrl-C), before runChild's own cleanup gets to run.
  for (const [pid, a] of children) if (a.workDir !== null) clearChildRecord(a.workDir, pid);
}

/** Exit codes of a process ended by these signals (128 + the signal number). */
export const INTERRUPT_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

export interface InterruptDeps {
  on(signal: NodeJS.Signals, handler: () => void): void;
  off(signal: NodeJS.Signals, handler: () => void): void;
  exit(code: number): void;
  killChildren(graceMs?: number): Promise<void>;
}

const processInterruptDeps: InterruptDeps = {
  on: (signal, handler) => { process.on(signal, handler); },
  off: (signal, handler) => { process.off(signal, handler); },
  exit: (code) => process.exit(code),
  killChildren: (graceMs) => killActiveChildren(graceMs),
};

/**
 * For a CLI command that runs AI children: on Ctrl-C (SIGINT), SIGTERM or SIGHUP, kill the running child groups (they
 * are detached, so the terminal's signal never reaches them, and their hard timeout dies with this process), run
 * `cleanup` (release the `ai` lock), then exit 130/143/129. A second signal while that runs kills the groups at once.
 * Returns the function that removes the handlers.
 */
export function exitOnInterrupt(cleanup: () => void | Promise<void>, deps: InterruptDeps = processInterruptDeps): () => void {
  let firing = false;
  const handlers: [NodeJS.Signals, () => void][] = [];
  for (const [signal, code] of Object.entries(INTERRUPT_EXIT_CODES) as [NodeJS.Signals, number][]) {
    const handler = () => {
      if (firing) {
        void deps.killChildren(0);
        return;
      }
      firing = true;
      void (async () => {
        try {
          await deps.killChildren();
        } catch {
          // exiting anyway
        }
        try {
          await cleanup();
        } catch {
          // exiting anyway
        }
        deps.exit(code);
      })();
    };
    handlers.push([signal, handler]);
    deps.on(signal, handler);
  }
  return () => {
    for (const [signal, handler] of handlers) deps.off(signal, handler);
  };
}

export interface ReapDeps {
  /** `ps -o pgid=,command= -p <pid>`: the process's group and command line, or null when it does not exist. */
  describe(pid: number): { pgid: number; command: string } | null;
  kill(pgid: number, signal: NodeJS.Signals): boolean;
  alive(pgid: number): boolean;
  sleep(ms: number): Promise<void>;
}

export const defaultReapDeps: ReapDeps = {
  describe(pid) {
    // Linux without procps (minimal containers) has no `ps`: /proc tells the same.
    const proc = describeFromProc(pid);
    if (proc !== undefined) return proc;
    try {
      const ps = Bun.spawnSync(["ps", "-o", "pgid=,command=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
      if (ps.exitCode !== 0) return null;
      const line = ps.stdout.toString().trim();
      const match = /^(\d+)\s+(.*)$/s.exec(line);
      return match ? { pgid: Number(match[1]), command: match[2]! } : null;
    } catch {
      return null;
    }
  },
  kill: killGroup,
  alive: groupAlive,
  sleep,
};

/**
 * A process's group and command line from /proc (Linux), null when it is gone, undefined where /proc does not exist.
 * /proc/<pid>/stat: "pid (comm) state ppid pgrp …"; comm may hold spaces and parentheses, so fields count from the last ")".
 */
function describeFromProc(pid: number): { pgid: number; command: string } | null | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const pgid = Number(fields[2]);
    const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter((part) => part !== "").join(" ");
    return Number.isInteger(pgid) ? { pgid, command } : null;
  } catch {
    return null;
  }
}

/** Whether the process that started the recorded child still runs (then the child is its business, not an orphan). */
function ownerRunning(record: ChildRecord, deps: ReapDeps): boolean {
  const owner = record.ownerPid;
  if (typeof owner !== "number" || !Number.isInteger(owner) || owner <= 1 || owner === process.pid) return false;
  const seen = deps.describe(owner);
  if (seen === null) return false;
  return typeof record.ownerCmd !== "string" || record.ownerCmd === "" || seen.command.includes(record.ownerCmd);
}

/**
 * Kills the AI child a previous daemon (or an interrupted CLI) left behind (`child.json`), when that process still
 * exists, still leads the recorded group and still runs the recorded command (a reused pid is left alone), and the
 * process that started it is gone: the child of a running `meet-assistant summarize` is left alone ("owned").
 * Returns what it did.
 */
export async function reapStaleChild(workDir: string, deps: ReapDeps = defaultReapDeps): Promise<"none" | "gone" | "reaped" | "foreign" | "owned"> {
  const file = join(workDir, CHILD_FILE);
  let record: ChildRecord;
  try {
    record = JSON.parse(readFileSync(file, "utf8")) as ChildRecord;
  } catch {
    return "none";
  }
  const clear = () => rmSync(file, { force: true });
  if (!Number.isInteger(record.pid) || record.pid <= 1 || record.pid === process.pid) {
    clear();
    return "gone";
  }
  if (ownerRunning(record, deps)) return "owned";
  const seen = deps.describe(record.pid);
  if (seen === null) {
    clear();
    return "gone";
  }
  if (seen.pgid !== record.pgid || !seen.command.includes(basename(record.cmd))) {
    clear();
    return "foreign";
  }
  deps.kill(record.pgid, "SIGTERM");
  for (let waited = 0; waited < KILL_GRACE_MS && deps.alive(record.pgid); waited += 100) await deps.sleep(100);
  if (deps.alive(record.pgid)) deps.kill(record.pgid, "SIGKILL");
  clear();
  return "reaped";
}
