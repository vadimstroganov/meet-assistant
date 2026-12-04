import { setHidden } from "../../core/queries";
import { CliError } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const unhide: Command = {
  name: "unhide",
  usage: "unhide <call-id>",
  summary: "show a hidden call again",
  async run(args, deps) {
    const id = args.positionals[0];
    if (!id) throw new CliError("unhide requires a call id");
    const db = openStore(deps, commandConfig(deps));
    if (!setHidden(db, id, false)) {
      deps.io.err(`not found: ${id}`);
      return 1;
    }
    deps.io.out(`visible again: ${id}`);
    return 0;
  },
};
