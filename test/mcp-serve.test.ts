import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVER_INSTRUCTIONS } from "../src/mcp";
import { VERSION } from "../src/version";
import { REPO_ROOT } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-mcp-serve-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("`main.ts mcp` answers initialize over stdio with the package version, on a private database", async () => {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    MEET_ASSISTANT_HOME: join(root, "data"),
    MEET_ASSISTANT_CONFIG_DIR: join(root, "config"),
  };
  const child = Bun.spawn([process.execPath, join(REPO_ROOT, "src", "cli", "main.ts"), "mcp"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    })}\n`);
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const reply = JSON.parse(text.split("\n")[0]!) as { id: number; result: { serverInfo: { name: string; version: string }; instructions?: string } };
    expect(reply.id).toBe(1);
    expect(reply.result.serverInfo).toEqual({ name: "meet-assistant", version: VERSION });
    expect(reply.result.instructions).toBe(SERVER_INSTRUCTIONS);
    expect(await Bun.file(join(root, "data", "calls.db")).exists()).toBe(true); // migrated on open
  } finally {
    child.kill();
    await child.exited;
  }
}, 30_000);
