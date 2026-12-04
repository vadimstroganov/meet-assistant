// A CliDeps and LifecycleSeams pair for the lifecycle command tests: real files in a tmp home, fakes for every other
// effect, and a fake daemon (hello proof + routes) behind `fetch`.

import type { Database } from "bun:sqlite";
import { defaultDeps, type CliDeps } from "../../src/cli/deps";
import { loadConfig, type Config } from "../../src/config";
import { migrate, openDb, openDbReadonly } from "../../src/db";
import type { LifecycleSeams } from "../../src/install/seams";
import { runProcess, type Run } from "../../src/platform/process";
import { serviceProof } from "../../src/recorder/secret";

export interface Captured {
  deps: CliDeps;
  out: string[];
  err: string[];
}

export function cliDeps(env: Record<string, string>, home: string, over: Partial<CliDeps> = {}): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    env,
    home,
    now: () => new Date(),
    loadConfig: (opts) => loadConfig({ env, home, ...(opts?.configPath ? { configPath: opts.configPath } : {}) }),
    openDb: (path: string): Database => openDb(path),
    openDbReadonly: (path: string): Database => openDbReadonly(path),
    migrate: (db) => { migrate(db, { log: () => {} }); },
    importDb: () => { throw new Error("not in these tests"); },
    // The real file-system seams, but no PATH lookups: the machine's own claude must not change a test.
    makeDoctorDeps: () => ({ ...defaultDeps().makeDoctorDeps(), env, home, which: () => null }),
    makeSummarizer: () => { throw new Error("not in these tests"); },
    makeEmbedder: () => null,
    readPrompt: () => "",
    versionSources: () => { throw new Error("not in these tests"); },
    ...over,
  };
  return { deps, out, err };
}

export type DaemonRoute = (req: Request) => Response | Promise<Response>;

/** A fetch that is a daemon proving `secret` on 127.0.0.1:`port`, answering `routes` ("POST /v2/update/check"). */
export function fakeDaemon(port: number, secret: string, routes: Record<string, DaemonRoute>): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    calls.push(`${req.method} ${url.pathname}`);
    if (url.host !== `127.0.0.1:${port}`) throw new TypeError(`fetch failed: ${url.host} unreachable`);
    if (url.pathname === "/v2/hello") return Response.json({ proof: serviceProof(secret, url.searchParams.get("nonce") ?? "") });
    if (req.headers.get("authorization") !== `Bearer ${secret}`) return new Response("unauthorized", { status: 401 });
    const route = routes[`${req.method} ${url.pathname}`];
    return route === undefined ? new Response("not found", { status: 404 }) : route(req);
  }) as typeof fetch & { calls: string[] };
  fn.calls = calls;
  return fn;
}

/** A fetch where nothing listens. */
export const noDaemon = (async () => {
  throw new TypeError("fetch failed: connection refused");
}) as unknown as typeof fetch;

export function seams(over: Partial<LifecycleSeams> = {}): LifecycleSeams {
  return {
    run: runProcess,
    fetch: noDaemon,
    platform: "linux",
    arch: "x64",
    uid: 501,
    sleep: async () => {},
    version: "0.9.0",
    releaseDir: "/nonexistent-release",
    bunVersion: "1.3.14",
    execPath: process.execPath,
    interactive: false,
    prompt: async (_q, opts) => opts?.default ?? "",
    readFile: () => null,
    exists: () => false,
    freeBytes: () => 1e12,
    waitForEnter: () => new Promise(() => {}),
    runOnTerminal: async () => 0,
    ...over,
  };
}

/** A Run that answers `match`ing commands itself and passes the rest to the real runner. */
export function spyRun(match: (cmd: readonly string[]) => { code: number; stdout?: string; stderr?: string } | null): Run & { calls: string[][] } {
  const calls: string[][] = [];
  const fn = (async (cmd, opts) => {
    calls.push([...cmd]);
    const answer = match(cmd);
    if (answer !== null) return { code: answer.code, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    return runProcess(cmd, opts);
  }) as Run & { calls: string[][] };
  fn.calls = calls;
  return fn;
}

export function configOf(env: Record<string, string>, home: string): Config {
  return loadConfig({ env, home });
}
