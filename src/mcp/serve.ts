// `meet-assistant mcp`: the stdio MCP server over the configured database. Any opener may migrate the schema, so a
// client started right after an update never reads an older schema than its code expects. Only stderr is written
// here besides the protocol: stdout belongs to JSON-RPC.

import { loadConfig } from "../config";
import { migrate, openDb } from "../db";
import { makeEmbedder } from "../embed";
import { startMcpServer } from "./index";

export async function serveMcp(): Promise<void> {
  const cfg = loadConfig();
  if (cfg.error !== null) throw new Error(cfg.error);
  for (const warning of cfg.warnings) console.error(`config: ${warning}`);
  const db = openDb(cfg.dbPath);
  migrate(db);
  const embedder = makeEmbedder({
    embedProvider: cfg.embedProvider,
    embedBaseUrl: cfg.embedBaseUrl,
    embedModel: cfg.embedModel,
    embedDim: cfg.embedDim,
    voyageApiKey: cfg.voyageApiKey,
    embedApiKey: cfg.embedApiKey,
  });
  // What is off on purpose is reported as off, not as pending notes or a degraded search.
  const options = { semanticOff: cfg.embedProvider === "none", notesOff: cfg.llmProvider === "none" };
  await startMcpServer(db, embedder, options); // keeps the process alive on stdio
}
