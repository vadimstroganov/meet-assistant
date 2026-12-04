import { setHidden } from "../../core/queries";
import { CliError, stringFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const hide: Command = {
  name: "hide",
  usage: "hide <call-id> [--reason TEXT]",
  summary: "hide a call from lists, search, aggregates and MCP (it stays readable by id)",
  async run(args, deps) {
    const id = args.positionals[0];
    if (!id) throw new CliError("hide requires a call id");
    const reason = stringFlag(args, "reason");
    if (args.flags.reason === true) throw new CliError("--reason requires a text");
    const db = openStore(deps, commandConfig(deps));
    if (!setHidden(db, id, true, reason ?? "user")) {
      deps.io.err(`not found: ${id}`);
      return 1;
    }
    deps.io.out(`hidden ${id}${reason ? ` (${reason})` : ""}; \`meet-assistant unhide ${id}\` shows it again`);
    return 0;
  },
};
