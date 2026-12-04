import { searchCalls } from "../../core/queries";
import { CliError, parseNumericFlag, personFlag, stringFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

type Mode = "auto" | "lexical" | "semantic";

export const search: Command = {
  name: "search",
  usage: "search <query...> [--speaker NAME] [--since ISO] [--until ISO] [--limit N] [--offset N] [--mode auto|lexical|semantic] [--json]",
  summary: "hybrid (keyword + meaning) search across calls",
  booleanFlags: ["json"],
  async run(args, deps) {
    let mode: Mode | undefined;
    const rawMode = stringFlag(args, "mode");
    if (rawMode !== undefined) {
      if (rawMode !== "auto" && rawMode !== "lexical" && rawMode !== "semantic") {
        throw new CliError(`--mode must be auto|lexical|semantic, got "${rawMode}"`);
      }
      mode = rawMode;
    }
    const limit = parseNumericFlag(args.flags.limit, "limit");
    const offset = parseNumericFlag(args.flags.offset, "offset");
    const cfg = commandConfig(deps);
    const db = openStore(deps, cfg);
    const { hits } = await searchCalls(db, {
      query: args.positionals.join(" "),
      speaker: personFlag(args, "speaker"),
      since: stringFlag(args, "since"),
      until: stringFlag(args, "until"),
      limit,
      offset,
      mode,
    }, { embedder: deps.makeEmbedder(cfg) });
    if (args.flags.json) {
      deps.io.out(JSON.stringify(hits, null, 2));
      return 0;
    }
    for (const h of hits) {
      deps.io.out(`${h.meeting_date ?? "-"}  ${h.call_id}  ${h.title ?? ""}  (${h.score.toFixed(3)})`);
      for (const p of h.passages) {
        const at = p.start_time != null ? ` @${Math.round(p.start_time)}s` : "";
        deps.io.out(`    [${p.source}${at}] ${p.text.replace(/\n/g, " / ")}`);
      }
    }
    return 0;
  },
};
