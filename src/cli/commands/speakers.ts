import { listSpeakers } from "../../core/queries";
import { stringFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const speakers: Command = {
  name: "speakers",
  usage: "speakers [--since ISO] [--until ISO] [--json]",
  summary: "distinct speakers with the number of calls they spoke in",
  booleanFlags: ["json"],
  async run(args, deps) {
    const db = openStore(deps, commandConfig(deps));
    const rows = listSpeakers(db, { since: stringFlag(args, "since"), until: stringFlag(args, "until") });
    if (args.flags.json) {
      deps.io.out(JSON.stringify(rows, null, 2));
      return 0;
    }
    for (const s of rows) deps.io.out(`${s.call_count}\t${s.name}`);
    return 0;
  },
};
