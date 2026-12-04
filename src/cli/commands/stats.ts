import { getStats, type Stats } from "../../core/queries";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export function formatStats(s: Stats): string {
  const extra = [s.failed ? `${s.failed} failed` : "", s.hidden ? `${s.hidden} hidden call(s) not counted` : ""].filter(Boolean);
  // With AI notes off nothing is pending: no notes are coming.
  const waiting = s.notes === "off" ? "AI notes off" : `${s.pending} pending`;
  return `${s.calls} calls, ${s.sentences} sentences\n`
    + `summaries: ${s.summarized} done, ${waiting}${extra.length ? `, ${extra.join(", ")}` : ""}\n`
    + `range: ${s.earliest ?? "-"} … ${s.latest ?? "-"}`;
}

export const stats: Command = {
  name: "stats",
  usage: "stats [--json]",
  summary: "database counts and date range (hidden calls are counted apart)",
  booleanFlags: ["json"],
  async run(args, deps) {
    const cfg = commandConfig(deps);
    const s = getStats(openStore(deps, cfg), { notesOff: cfg.llmProvider === "none" });
    deps.io.out(args.flags.json ? JSON.stringify(s, null, 2) : formatStats(s));
    return 0;
  },
};
