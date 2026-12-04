// Running other programs (git, launchctl, systemctl, claude, codex, a login shell) behind one seam, so every caller is
// tested with a fake and a real run always has a timeout: nothing the installer or the daemon starts may hang forever.

export type Env = Record<string, string | undefined>;

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The process was killed because it ran past its timeout. */
  timedOut?: boolean;
}

export interface RunOptions {
  env?: Env;
  cwd?: string;
  timeoutMs?: number;
  stdin?: string;
}

export type Run = (cmd: readonly string[], opts?: RunOptions) => Promise<ProcResult>;

const DEFAULT_TIMEOUT_MS = 60_000;

function cleanEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

/** The real runner: a missing program is exit code 127 with the reason on stderr, never a throw. */
export const runProcess: Run = async (cmd, opts = {}) => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...cmd], {
      cwd: opts.cwd,
      env: cleanEnv(opts.env ?? (process.env as Env)),
      stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return { code: 127, stdout: "", stderr: `${cmd[0]}: ${error instanceof Error ? error.message : String(error)}` };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const reads = Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
  ]);
  try {
    const code = await proc.exited;
    // A grandchild (ssh under git) can keep the pipes open after the child is gone: do not wait for it forever.
    const outputs = await Promise.race([reads, Bun.sleep(OUTPUT_GRACE_MS).then(() => ["", ""] as const)]);
    const [stdout, stderr] = outputs;
    return timedOut ? { code: code === 0 ? 124 : code, stdout, stderr, timedOut } : { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

const OUTPUT_GRACE_MS = 2_000;

/** The first non-empty line of a command's output, trimmed. */
export function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}

/** A short reason for a failed run: stderr, else stdout, else the exit code. */
export function failure(result: ProcResult, what: string): string {
  if (result.timedOut) return `${what} timed out`;
  const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-3).join(" ").trim();
  return detail === "" ? `${what} exited ${result.code}` : `${what}: ${detail}`;
}
