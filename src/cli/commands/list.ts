import { listCallSummaries } from "../../core/queries";
import { parseNumericFlag, personFlag, stringFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const list: Command = {
  name: "list",
  usage: "list [--since ISO] [--until ISO] [--speaker NAME] [--participant NAME] [--title TEXT] [--topic TEXT] [--limit N] [--offset N] [--all] [--json]",
  summary: "list calls, newest first (✓ summarized, · transcript only, h hidden; --all includes hidden calls)",
  booleanFlags: ["json", "all"],
  async run(args, deps) {
    const cfg = commandConfig(deps);
    const limit = parseNumericFlag(args.flags.limit, "limit");
    const offset = parseNumericFlag(args.flags.offset, "offset");
    const db = openStore(deps, cfg);
    const rows = listCallSummaries(db, {
      since: stringFlag(args, "since"),
      until: stringFlag(args, "until"),
      speaker: personFlag(args, "speaker"),
      participant: stringFlag(args, "participant"),
      title: stringFlag(args, "title"),
      topic: stringFlag(args, "topic"),
      limit,
      offset,
      includeHidden: args.flags.all === true,
    });
    if (args.flags.json) {
      deps.io.out(JSON.stringify(rows, null, 2));
      return 0;
    }
    for (const c of rows) {
      const mark = c.has_summary ? "✓" : c.has_transcript ? "·" : " ";
      deps.io.out(`${c.meeting_date ?? "-"}  ${mark}${c.hidden ? "h" : " "} ${c.id}  ${c.title ?? ""}`);
    }
    return 0;
  },
};
