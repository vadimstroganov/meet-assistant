// Registering the MCP server with Claude Code and Codex through their own CLIs (never by editing their config files):
// `claude mcp add --scope user meet-assistant -- <shim> mcp` and `codex mcp add meet-assistant -- <shim> mcp`. An
// entry that already runs our shim is left alone; one that runs something else (an old checkout) is replaced; the
// uninstaller removes only ours.

import type { Env, Run } from "../platform/process";
import { failure } from "../platform/process";

export const MCP_NAME = "meet-assistant";

export type McpResult = "added" | "replaced" | "unchanged" | "removed" | "absent" | { error: string };

export interface McpClient {
  name: "claude" | "codex";
  path: string;
}

function getArgs(client: McpClient): string[] {
  return client.name === "claude" ? [client.path, "mcp", "get", MCP_NAME] : [client.path, "mcp", "get", MCP_NAME, "--json"];
}

function removeArgs(client: McpClient): string[] {
  return client.name === "claude" ? [client.path, "mcp", "remove", MCP_NAME, "--scope", "user"] : [client.path, "mcp", "remove", MCP_NAME];
}

function addArgs(client: McpClient, shim: string): string[] {
  return client.name === "claude"
    ? [client.path, "mcp", "add", "--scope", "user", MCP_NAME, "--", shim, "mcp"]
    : [client.path, "mcp", "add", MCP_NAME, "--", shim, "mcp"];
}

/** Whether the client has an entry, and whether it runs `shim`. */
export async function mcpEntry(run: Run, env: Env, client: McpClient, shim: string): Promise<"ours" | "other" | "none"> {
  const got = await run(getArgs(client), { env, timeoutMs: 30_000 });
  if (got.code !== 0) return "none";
  return got.stdout.includes(shim) ? "ours" : "other";
}

export async function registerMcp(run: Run, env: Env, client: McpClient, shim: string): Promise<McpResult> {
  const entry = await mcpEntry(run, env, client, shim);
  if (entry === "ours") return "unchanged";
  if (entry === "other") {
    const removed = await run(removeArgs(client), { env, timeoutMs: 30_000 });
    if (removed.code !== 0) return { error: failure(removed, `${client.name} mcp remove`) };
  }
  const added = await run(addArgs(client, shim), { env, timeoutMs: 30_000 });
  if (added.code !== 0) return { error: failure(added, `${client.name} mcp add`) };
  return entry === "other" ? "replaced" : "added";
}

/** Removes the entry only when it runs our shim. */
export async function unregisterMcp(run: Run, env: Env, client: McpClient, shim: string): Promise<McpResult> {
  const entry = await mcpEntry(run, env, client, shim);
  if (entry === "none") return "absent";
  if (entry === "other") return "unchanged";
  const removed = await run(removeArgs(client), { env, timeoutMs: 30_000 });
  return removed.code === 0 ? "removed" : { error: failure(removed, `${client.name} mcp remove`) };
}

export function describeMcp(client: McpClient, result: McpResult): string {
  if (typeof result === "object") return `${client.name}: ${result.error}`;
  const words: Record<Exclude<McpResult, { error: string }>, string> = {
    added: "added (restart Claude Code / Codex sessions to see it)",
    replaced: "replaced an entry that ran another copy",
    unchanged: "already set up",
    removed: "removed",
    absent: "not registered",
  };
  return `${client.name}: ${words[result]}`;
}
