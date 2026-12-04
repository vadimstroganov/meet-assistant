// Which calls the database hides (`meet-assistant hide`, or a duplicate recording hidden at ingest), for the recorder's
// meetings list: GET /v2/calls is built from the call directories and leaves these out, GET /v2/calls/:id says so.
// Best effort: with no open database, or one that cannot answer right now, nothing is known (null) and the list shows
// every directory, as it did before the database existed.

import type { Database } from "bun:sqlite";
import type { HiddenInfo } from "../recorder/calls";

export function hiddenCalls(db: Database | null): Map<string, HiddenInfo> | null {
  if (db === null) return null;
  try {
    const rows = db.query("SELECT id, hidden_reason, duplicate_of FROM calls WHERE hidden != 0").all() as { id: string; hidden_reason: string | null; duplicate_of: string | null }[];
    return new Map(rows.map((row) => [row.id, { reason: row.hidden_reason, duplicateOf: row.duplicate_of }]));
  } catch {
    return null;
  }
}
