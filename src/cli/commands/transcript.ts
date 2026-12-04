import { turnLine } from "../../core/chat";
import { getCall, getTranscript, groupIntoTurns } from "../../core/queries";
import { CliError, parseNumericFlag } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const transcript: Command = {
  name: "transcript",
  usage: "transcript <call-id> [--by-turn] [--from N] [--to N]",
  summary: "print a call's transcript (N = seconds from the start)",
  booleanFlags: ["by-turn"],
  async run(args, deps) {
    const id = args.positionals[0];
    if (!id) throw new CliError("transcript requires a call id");
    const fromTime = parseNumericFlag(args.flags.from, "from");
    const toTime = parseNumericFlag(args.flags.to, "to");
    const db = openStore(deps, commandConfig(deps));
    const call = getCall(db, id);
    if (!call) {
      deps.io.err(`not found: ${id}`);
      return 1;
    }
    if ((call.hidden ?? 0) !== 0) {
      const why = [call.hidden_reason, call.duplicate_of ? `duplicate of ${call.duplicate_of}` : null].filter(Boolean).join(", ");
      deps.io.err(`note: this call is hidden${why ? ` (${why})` : ""}`);
    }
    const sentences = getTranscript(db, id, { fromTime, toTime });
    const lines = args.flags["by-turn"] ? groupIntoTurns(sentences) : sentences;
    for (const line of lines) deps.io.out(turnLine(line.speaker_name, line.kind, line.text));
    return 0;
  },
};
