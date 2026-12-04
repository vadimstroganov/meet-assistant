import { getActionItems } from "../../core/queries";
import { parseNumericFlag, personFlag, stringFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const actionItems: Command = {
  name: "action-items",
  usage: "action-items [--owner NAME] [--since ISO] [--until ISO] [--limit N] [--offset N] [--json]",
  summary: "action items across calls",
  booleanFlags: ["json"],
  async run(args, deps) {
    const limit = parseNumericFlag(args.flags.limit, "limit");
    const offset = parseNumericFlag(args.flags.offset, "offset");
    const db = openStore(deps, commandConfig(deps));
    const items = getActionItems(db, {
      owner: personFlag(args, "owner"),
      since: stringFlag(args, "since"),
      until: stringFlag(args, "until"),
      limit,
      offset,
    });
    if (args.flags.json) {
      deps.io.out(JSON.stringify(items, null, 2));
      return 0;
    }
    for (const i of items) deps.io.out(`${i.meeting_date?.slice(0, 10) ?? "-"}  ${i.owner}: ${i.task}${i.due ? ` (${i.due})` : ""}`);
    return 0;
  },
};
