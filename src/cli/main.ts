#!/usr/bin/env bun
// The single process entry of Meet Assistant (and of the release bundle): the `meet-assistant` command, the MCP
// server, the background service and the recorder's pipeline child all start here.
//
//   daemon           the background service (src/daemon/main.ts); runs until stopped
//   mcp              stdio MCP server; runs until the client closes stdin
//   __finish-child   one recorder pipeline job for the service that spawned it (IPC; src/recorder/job.ts)
//   __selftest       what a prepared release proves before an update switches to it (src/install/selftest.ts)
//   anything else    a CLI command from src/cli/registry.ts; the process exits with its code
//
// Routes load their modules lazily, so the pipeline child and a quick `list` do not pay for the MCP SDK.

export type EntryResult = { exitCode: number } | { keepAlive: true };

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

/**
 * Keeps loopback requests off any proxy: Bun's fetch sends http://127.0.0.1:<port> through HTTP_PROXY/http_proxy
 * unless NO_PROXY lists the host, and a corporate proxy answers 502 for it, so the CLI and the installer took our own
 * daemon for another program. Both spellings get the union of what they held plus the loopback names (a client that
 * prefers one of them must not lose the other's entries). Bun reads them per request, so setting them here, before
 * anything is fetched, is enough; children inherit them.
 */
export function bypassProxyForLoopback(env: Record<string, string | undefined> = process.env): void {
  const entries: string[] = [];
  for (const name of ["NO_PROXY", "no_proxy"]) {
    for (const entry of (env[name] ?? "").split(",").map((part) => part.trim())) {
      if (entry !== "" && !entries.includes(entry)) entries.push(entry);
    }
  }
  for (const host of LOOPBACK_HOSTS) if (!entries.includes(host)) entries.push(host);
  env.NO_PROXY = entries.join(",");
  env.no_proxy = env.NO_PROXY;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<EntryResult> {
  bypassProxyForLoopback();
  switch (argv[0]) {
    case "daemon": {
      const { runDaemon } = await import("../daemon/main");
      await runDaemon();
      return { keepAlive: true };
    }
    case "__finish-child": {
      const { runFinishChild } = await import("../recorder/job");
      runFinishChild();
      return { keepAlive: true };
    }
    case "__selftest": {
      const { runSelftest } = await import("../install/selftest");
      return { exitCode: await runSelftest(argv.slice(1)) };
    }
    case "mcp": {
      const { serveMcp } = await import("../mcp/serve");
      await serveMcp();
      return { keepAlive: true };
    }
    default: {
      const { runCli } = await import("./registry");
      return { exitCode: await runCli(argv) };
    }
  }
}

if (import.meta.main) {
  main().then(
    (result) => {
      if ("exitCode" in result) process.exit(result.exitCode);
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
