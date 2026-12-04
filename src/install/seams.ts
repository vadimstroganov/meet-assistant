// The effects the lifecycle commands (install, update, rollback, uninstall, start/stop/restart, status, doctor, logs,
// config, extension, version) have beyond CliDeps: other programs, the network, the terminal, the clock, the machine.
// Each command is built by a factory over these seams (`makeInstallCommand(seams)`), and the registry uses the
// default ones, so tests run every command against fakes.

import { existsSync, readFileSync } from "node:fs";
import type { Prompt } from "../cli/prompt";
import { createStdinPrompt } from "../cli/prompt";
import { appRoot } from "../paths";
import { runProcess, type Run } from "../platform/process";
import { VERSION } from "../version";
import { freeBytesAt } from "./snapshot";

export interface LifecycleSeams {
  run: Run;
  fetch: typeof fetch;
  platform: string;
  arch: string;
  uid: number;
  sleep: (ms: number) => Promise<void>;
  /** The running code's version and its directory (a release: versions/<v>; a checkout: the repository). */
  version: string;
  releaseDir: string;
  /** The Bun running this process. */
  bunVersion: string;
  execPath: string;
  /** Whether stdin and stdout are a terminal (questions may be asked). */
  interactive: boolean;
  prompt: Prompt;
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
  /** Free bytes on the volume holding `path` (null: unknown). */
  freeBytes: (path: string) => number | null;
  /** Resolves when the user presses Enter (the Chrome wait's skip); never resolves without a terminal. */
  waitForEnter: () => Promise<void>;
  /** Runs a program on this terminal (an editor) and returns its exit code. */
  runOnTerminal: (cmd: readonly string[], env: Record<string, string | undefined>) => Promise<number>;
}

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function waitForEnter(): Promise<void> {
  if (!process.stdin.isTTY) return new Promise(() => {});
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      if (chunk.includes(10) || chunk.includes(13)) {
        process.stdin.off("data", onData);
        process.stdin.pause();
        resolve();
      }
    };
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

export function defaultSeams(): LifecycleSeams {
  return {
    run: runProcess,
    fetch,
    platform: process.platform,
    arch: process.arch,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    sleep: (ms) => Bun.sleep(ms),
    version: VERSION,
    releaseDir: appRoot(),
    bunVersion: Bun.version,
    execPath: process.execPath,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    prompt: createStdinPrompt(),
    readFile: readFileOrNull,
    exists: existsSync,
    freeBytes: freeBytesAt,
    waitForEnter,
    runOnTerminal: async (cmd, env) => {
      const clean: Record<string, string> = {};
      for (const [key, value] of Object.entries(env)) if (value !== undefined) clean[key] = value;
      const proc = Bun.spawn([...cmd], { env: clean, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      return proc.exited;
    },
  };
}
