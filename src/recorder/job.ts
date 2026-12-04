// The post-call pipeline runs in a child process. It is CPU-bound for seconds to tens of seconds (VAD over every
// channel, all of it synchronous once STT responses are cached), and in the service itself it stalled the ingest of a
// call going on in another tab for over 30 s. A child can also be killed outright, and gives its memory back.
//
// The child is this same program (src/cli/main.ts, one bundled file in a release) started as `<entry> __finish-child`
// (FINISH_CHILD_FLAG). It says
// "ready", gets the call directory and the options (the API key included: over the IPC channel, never argv, which
// `ps` shows), runs processCall, replies with the result and exits once the service has acknowledged it: a large
// message is lost when a child exits right after sending it (measured on Bun 1.3.14). It exits too when the service
// goes away. Its log lines travel over the same channel into the service's log (logs/daemon.log), not to its stdout,
// which launchd and systemd keep in the unrotated logs/service.out. Everything else (queue, retries, transcript files,
// publishing) stays in the service (finish.ts).

import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { log, type Log } from "./files";
import { processCall, SttIncomplete, type PipelineOptions, type PipelineResult } from "./pipeline";
import type { SttSettings } from "./stt/provider";

/** The child's route in src/cli/main.ts: `[bun, entry, FINISH_CHILD_FLAG]`. */
export const FINISH_CHILD_FLAG = "__finish-child";

/** Set by boot.js to the resolved path of the release bundle it imports (the running version's own code). */
export const ENTRY_ENV = "MEET_ASSISTANT_ENTRY";

/**
 * The program the pipeline child runs: the parent's own code. Under boot.js that is the bundle boot.js imported
 * (MEET_ASSISTANT_ENTRY), not process.argv[1], which is boot.js itself and would start whatever `current` points to by
 * then (another version, after an install switch or a rollback that happened before this daemon restarted). Without
 * it (a checkout, or the bundle run directly): process.argv[1], symlinks resolved.
 */
export function defaultChildEntry(env: Record<string, string | undefined> = process.env, script: string = process.argv[1] ?? Bun.main): string {
  const entry = env[ENTRY_ENV]?.trim();
  if (entry && isAbsolute(entry) && existsSync(entry)) return entry;
  try {
    return realpathSync(script);
  } catch {
    return script;
  }
}

// A run is seconds to minutes. Its worst case is a provider that takes requests and never answers: each request goes
// through its whole timeout ladder in the pass and again in the retry, 8 at a time, about 40-50 minutes for up to 8
// long requests and twice that for 16. Past this the child is stuck, not slow (a kill is one more failed attempt).
export const FINISH_TIMEOUT_MS = 2 * 3600_000;
const EXIT_GRACE_MS = 10_000; // after its reply the child has this long to exit before it is killed

/** One finish: the key of the configured STT provider only (over IPC, never argv), and which provider it is. */
export interface JobOptions { apiKey: string; selfName: string; language: string; part: number; meetingPart?: number; allowGaps: boolean; stt?: SttSettings }
export type RunPipeline = (dir: string, options: JobOptions) => Promise<PipelineResult>;

type ToChild = { type: "run"; dir: string; options: JobOptions } | { type: "ack" };
/** One log line of the child, for the service's log. */
type ChildLog = { type: "log"; line: string };
export type ChildReply =
  | { type: "result"; ok: true; result: PipelineResult }
  | { type: "result"; ok: false; error: string; stt: boolean; failed: number; reason: string | null; unreachable?: boolean };

/** How a child ended: its reply if one arrived, and how the process went away. */
export interface JobExit { reply: ChildReply | null; exitCode: number | null; signalCode: string | null; timedOut: boolean }

/** A pipeline error from the child, carried as its text, so attempts.json and done.json read exactly as before. */
export class PipelineFailure extends Error {
  constructor(readonly text: string) {
    super(text);
  }

  override toString(): string {
    return this.text;
  }
}

const duration = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${ms} ms`);

/**
 * The child's reply as the result or error an in-process processCall would have given. A crash or a timeout is an
 * error like any other: the call goes through the retry schedule, and the STT cache keeps what was already paid for.
 */
export function outcomeOf(exit: JobExit, timeoutMs: number): { result: PipelineResult } | { error: Error } {
  const reply = exit.reply;
  if (reply?.ok === true) return { result: reply.result };
  if (reply?.ok === false) return { error: reply.stt ? new SttIncomplete(reply.failed, reply.reason ?? null, reply.unreachable === true) : new PipelineFailure(reply.error) };
  if (exit.timedOut) return { error: new Error(`pipeline process timed out after ${duration(timeoutMs)} and was killed`) };
  const how = exit.signalCode !== null ? `was killed by ${exit.signalCode}` : `exited with code ${exit.exitCode}`;
  return { error: new Error(`pipeline process ${how} without a result`) };
}

/**
 * Starts a child for one call; its log lines go to `log` (else they are dropped, as a probe wants). Throws right away
 * when the process cannot be started at all.
 */
export function startJob(dir: string, options: JobOptions, o: { entry: string; execPath: string; timeoutMs: number; env?: Record<string, string | undefined>; log?: Log }): Promise<JobExit> {
  let reply: ChildReply | null = null;
  let timedOut = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const child = Bun.spawn([o.execPath, o.entry, FINISH_CHILD_FLAG], {
    env: o.env ?? process.env,
    stdin: "ignore",
    stdout: "inherit", // what reaches it anyway (a crash before the channel is up): where the service's own output goes
    stderr: "inherit",
    ipc(message: unknown, sub) {
      const m = message as { type?: unknown } | null;
      try {
        if (m?.type === "ready") sub.send({ type: "run", dir, options } satisfies ToChild);
        else if (m?.type === "log") {
          const line = (m as Partial<ChildLog>).line;
          if (typeof line === "string") o.log?.(line);
        } else if (m?.type === "result" && reply === null) {
          reply = m as ChildReply;
          sub.send({ type: "ack" } satisfies ToChild);
          grace = setTimeout(() => sub.kill("SIGKILL"), EXIT_GRACE_MS);
        }
      } catch {
        // the child is already gone; its exit says the rest
      }
    },
  });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, o.timeoutMs);
  return child.exited.then(() => {
    clearTimeout(timer);
    clearTimeout(grace);
    return { reply, exitCode: child.exitCode, signalCode: child.signalCode, timedOut: timedOut && reply === null };
  });
}

/**
 * processCall in a child process of this program. When no process can be started (the Bun binary the service runs
 * from was garbage-collected from the nix store since it started, say) the call is finished in the service itself,
 * as it was before: slower for the calls being recorded, but finished.
 */
export function pipelineRunner(o: {
  log: Log;
  entry?: string;
  execPath?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  /**
   * Added to `env` for every child, read when it starts: the proxy and CA settings of the current configuration (Bun
   * reads NODE_EXTRA_CA_CERTS and SSL_CERT_FILE only at startup, so the child must have them in its environment).
   */
  childEnv?: () => Record<string, string | undefined>;
  inProcess?: RunPipeline;
}): RunPipeline {
  const timeoutMs = o.timeoutMs ?? FINISH_TIMEOUT_MS;
  const inProcess = o.inProcess ?? ((dir: string, options: JobOptions) => processCall(dir, { ...options, log: o.log }));
  return async (dir, options) => {
    let job: Promise<JobExit>;
    try {
      const base = o.env ?? process.env;
      const env = o.childEnv === undefined ? o.env : { ...base, ...o.childEnv() };
      job = startJob(dir, options, { entry: o.entry ?? defaultChildEntry(base), execPath: o.execPath ?? process.execPath, timeoutMs, env, log: o.log });
    } catch (error) {
      o.log(`could not start the pipeline process (${String(error)}); finishing ${basename(dir)} in the service itself`);
      return inProcess(dir, options);
    }
    const outcome = outcomeOf(await job, timeoutMs);
    if ("error" in outcome) throw outcome.error;
    return outcome.result;
  };
}

/** Whether `entry` runs as a pipeline process: it answers a job (for a directory that does not exist) with a reply. */
export async function probeFinishChild(entry: string, execPath: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const exit = await startJob(`/nonexistent/gmc2-probe-${process.pid}`, { apiKey: "probe", selfName: "", language: "ru", part: 1, allowGaps: false }, { entry, execPath, timeoutMs: 30_000 });
    if (exit.reply !== null) return { ok: true, detail: exit.reply.ok ? "replied with a result" : `replied: ${exit.reply.error}` };
    const outcome = outcomeOf(exit, 30_000);
    return { ok: false, detail: "error" in outcome ? String(outcome.error) : "no reply" };
  } catch (error) {
    return { ok: false, detail: String(error) };
  }
}

/** The child side: runs one job for the service that started it, then exits. */
export function runFinishChild(run: (dir: string, options: PipelineOptions) => Promise<PipelineResult> = processCall): void {
  const send = process.send?.bind(process);
  if (send === undefined) {
    console.error(`${FINISH_CHILD_FLAG}: started without the service's IPC channel`);
    process.exit(2);
  }
  let started = false;
  let replied = false;
  // Into the service's log; its own stdout only if the channel is gone (the service is going away anyway).
  const childLog: Log = (line) => {
    try {
      send({ type: "log", line } satisfies ChildLog);
    } catch {
      log(line);
    }
  };
  // The service went away (restart, crash): nobody is left to take the result.
  process.on("disconnect", () => process.exit(replied ? 0 : 3));
  process.on("message", (message: unknown) => {
    const m = message as ToChild | null;
    if (m?.type === "ack") process.exit(0);
    if (m?.type !== "run" || started) return;
    started = true;
    void (async () => {
      childLog(`pipeline process ${process.pid} finishing ${basename(m.dir)}`);
      let reply: ChildReply;
      try {
        reply = { type: "result", ok: true, result: await run(m.dir, { ...m.options, log: childLog }) };
      } catch (error) {
        const stt = error instanceof SttIncomplete;
        reply = { type: "result", ok: false, error: String(error), stt, failed: stt ? error.failed : 0, reason: stt ? error.reason : null, unreachable: stt && error.unreachable };
      }
      try {
        send(reply);
      } catch (error) {
        send({ type: "result", ok: false, error: `pipeline result could not be sent: ${String(error)}`, stt: false, failed: 0, reason: null } satisfies ChildReply);
      }
      replied = true;
      setTimeout(() => process.exit(0), EXIT_GRACE_MS * 3).unref(); // no ack: the service kills it before this anyway
    })();
  });
  send({ type: "ready" });
}
