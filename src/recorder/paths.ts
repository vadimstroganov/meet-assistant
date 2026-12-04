// The recorder's view of the machine layout: a thin adapter over src/paths.ts and the unified config. Nothing is read
// at import time; tests and the daemon pass their own environment, so a test never touches the real archive.

import { homedir } from "node:os";
import { extensionDirOf, loadConfig, type ConfigValues } from "../config";
import { resolvePaths, type Env, type Paths } from "../paths";

export interface RecorderPaths {
  /** One directory per recorded page (`<page>[~n]`). */
  callsDir: string;
  /** Where the extension is built; the daemon reads its build.json once at start for `/v2/build`. */
  extensionDir: string;
  secretFile: string;
  port: number;
  /** The loopback origin the extension talks to. */
  serviceOrigin: string;
}

export const serviceOrigin = (port: number): string => `http://127.0.0.1:${port}`;

export function recorderPaths(paths: Paths, cfg: Pick<ConfigValues, "port" | "extensionDir">): RecorderPaths {
  return {
    callsDir: paths.recordingsDir,
    extensionDir: extensionDirOf(cfg, paths.defaultExtensionDir),
    secretFile: paths.secretFile,
    port: cfg.port,
    serviceOrigin: serviceOrigin(cfg.port),
  };
}

/** The recorder's paths for this process's environment and configuration (dev scripts, the extension build). */
export function currentRecorderPaths(env: Env = process.env as Env, home: string = env.HOME ?? homedir()): RecorderPaths {
  return recorderPaths(resolvePaths(env, home), loadConfig({ env, home }));
}
