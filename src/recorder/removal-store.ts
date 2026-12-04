import type { Database } from "bun:sqlite";
import { deleteCalls, duplicatesOf } from "../core/queries";

export interface RemovalRow {
  id: string;
  token: string;
  source: string | null;
  started: string | null;
  hash: string | null;
}

export interface CallStore {
  archive(): string;
  row(id: string): RemovalRow | null;
  duplicatesOf(id: string): string[];
  verifyRows(archive: string, rows: readonly RemovalRow[]): string[];
  deleteCalls(archive: string, rows: readonly RemovalRow[]): string[];
}

export function deletionStore(db: Database): CallStore {
  const archive = (): string => {
    const row = db.query<{ token: string }, []>("SELECT token FROM archive_identity WHERE id = 1").get();
    if (!row?.token) throw new Error("Cannot identify the archive");
    return row.token;
  };
  const row = (id: string): RemovalRow | null => db.query<RemovalRow, [string]>(
    "SELECT id, deletion_token AS token, source, meeting_date AS started, transcript_hash AS hash FROM calls WHERE id = ?",
  ).get(id);
  const verifyRows: CallStore["verifyRows"] = (identity, rows) => {
    if (archive() !== identity) throw new Error("Deletion journal belongs to a different archive");
    const ids: string[] = [];
    for (const expected of rows) {
      const current = row(expected.id);
      // A crash after the transaction committed can leave its directories staged.
      if (current === null) continue;
      if (current.token !== expected.token || current.source !== expected.source || current.started !== expected.started || current.hash !== expected.hash) {
        throw new Error(`Archive recording ${current.id} changed since deletion was staged`);
      }
      ids.push(current.id);
    }
    return ids;
  };
  return {
    archive,
    row,
    verifyRows,
    duplicatesOf: (id) => duplicatesOf(db, id),
    deleteCalls: (identity, rows) => db.transaction(() => {
      const ids = verifyRows(identity, rows);
      return ids.length ? deleteCalls(db, ids) : [];
    }).immediate(),
  };
}
