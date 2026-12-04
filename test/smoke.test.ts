import { test, expect } from "bun:test";
import { CURRENT_SCHEMA_VERSION, migrate, openDb } from "../src/db";
import { buildTools } from "../src/mcp";

test("migrated in-memory database exposes the complete MCP tool registry", () => {
  const db = openDb(":memory:");
  migrate(db);

  const versionRow = db.query("PRAGMA user_version").get();
  if (!versionRow || typeof versionRow !== "object" || !("user_version" in versionRow)) {
    throw new Error("PRAGMA user_version returned no row");
  }
  expect(versionRow.user_version).toBe(CURRENT_SCHEMA_VERSION);
  expect(Object.keys(buildTools(db)).sort()).toEqual([
    "find_related_calls",
    "get_action_items",
    "get_call",
    "get_stats",
    "get_transcript",
    "list_calls",
    "list_decisions",
    "list_owners",
    "list_speakers",
    "list_topics",
    "search_calls",
    "search_within_call",
  ]);

  db.close();
});
