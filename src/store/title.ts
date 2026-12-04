// A rename reaches the database at once when the call is already in it (transcript-file.ts setTitle tells the daemon);
// the outbox re-ingests the renamed transcript.json anyway, so a failure here only delays the new title.

import type { Database } from "bun:sqlite";

/** Sets the title of database row `id`. Returns whether a row was changed. */
export function updateTitle(db: Database, id: string, title: string): boolean {
  return db.prepare("UPDATE calls SET title = ? WHERE id = ?").run(title, id).changes > 0;
}
