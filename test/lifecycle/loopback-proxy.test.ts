// A terminal with HTTP_PROXY exported must still reach the local daemon: Bun's fetch sends http://127.0.0.1:<port>
// through the proxy unless NO_PROXY lists the loopback host, and a corporate proxy answers 502 for it. The process
// entry (src/cli/main.ts) adds the loopback names to NO_PROXY and no_proxy before anything is fetched.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bypassProxyForLoopback } from "../../src/cli/main";
import { serviceProof } from "../../src/recorder/secret";
import { REPO_ROOT } from "../helpers";

const dirs: string[] = [];
const servers: { stop: (force?: boolean) => void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the loopback names are added to both NO_PROXY spellings, keeping what was there", () => {
  const env: Record<string, string | undefined> = { NO_PROXY: "corp.internal, .example.com", HTTP_PROXY: "http://proxy:3128" };
  bypassProxyForLoopback(env);
  expect(env.NO_PROXY).toBe("corp.internal,.example.com,127.0.0.1,localhost,::1");
  // The lowercase one (which some clients prefer) gets the same list, never only the loopback names.
  expect(env.no_proxy).toBe(env.NO_PROXY);
  bypassProxyForLoopback(env);
  expect(env.NO_PROXY).toBe("corp.internal,.example.com,127.0.0.1,localhost,::1");
  const empty: Record<string, string | undefined> = {};
  bypassProxyForLoopback(empty);
  expect(empty).toEqual({ NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" });
});

test("status reaches the daemon on 127.0.0.1 although HTTP_PROXY points at a proxy that answers 502", async () => {
  const home = mkdtempSync(join(tmpdir(), "ma-proxy-"));
  dirs.push(home);
  const secret = "ab".repeat(32);
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "secret"), `${secret}\n`, { mode: 0o600 });
  let proxied = 0;
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { proxied++; return new Response("bad gateway", { status: 502 }); } });
  servers.push(proxy);
  const daemon = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v2/hello") return Response.json({ proof: serviceProof(secret, url.searchParams.get("nonce") ?? "") });
      if (req.headers.get("authorization") !== `Bearer ${secret}`) return new Response("unauthorized", { status: 401 });
      if (url.pathname === "/v2/status") return Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version: "0.9.1" });
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(daemon);
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  const child = Bun.spawn([process.execPath, join(REPO_ROOT, "src", "cli", "main.ts"), "status", "--json"], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      MEET_ASSISTANT_HOME: join(home, "data"),
      MEET_ASSISTANT_CONFIG_DIR: join(home, "config"),
      MEET_ASSISTANT_PORT: String(daemon.port),
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      HTTPS_PROXY: "http://127.0.0.1:9",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(err).toBe("");
  expect(code).toBe(0);
  const report = JSON.parse(out) as { service: { daemon: string; text: string } };
  expect(report.service.daemon).toBe("ours");
  expect(report.service.text).toContain(`running on 127.0.0.1:${daemon.port}`);
  expect(proxied).toBe(0);
});
