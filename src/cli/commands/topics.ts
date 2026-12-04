import { listTopics } from "../../core/queries";
import { parseNumericFlag, stringFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const topics: Command = {
  name: "topics",
  usage: "topics [--since ISO] [--until ISO] [--limit N] [--json]",
  summary: "distinct summary topics with the number of calls",
  booleanFlags: ["json"],
  async run(args, deps) {
    const limit = parseNumericFlag(args.flags.limit, "limit");
    const db = openStore(deps, commandConfig(deps));
    const rows = listTopics(db, { since: stringFlag(args, "since"), until: stringFlag(args, "until"), limit });
    if (args.flags.json) {
      deps.io.out(JSON.stringify(rows, null, 2));
      return 0;
    }
    for (const t of rows) deps.io.out(`${t.call_count}\t${t.topic}`);
    return 0;
  },
};
