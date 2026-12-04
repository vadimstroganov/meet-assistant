import { getCallDetail } from "../../core/queries";
import { CliError } from "../args";
import type { Command } from "../command";
import { commandConfig, openStore } from "../deps";

export const show: Command = {
  name: "show",
  usage: "show <call-id> [--json]",
  summary: "a call's metadata and AI notes",
  booleanFlags: ["json"],
  async run(args, deps) {
    const id = args.positionals[0];
    if (!id) throw new CliError("show requires a call id");
    const cfg = commandConfig(deps);
    const db = openStore(deps, cfg);
    const c = getCallDetail(db, id, { notesOff: cfg.llmProvider === "none" });
    if (!c) {
      deps.io.err("not found");
      return 1;
    }
    if (args.flags.json) {
      deps.io.out(JSON.stringify(c, null, 2));
      return 0;
    }
    let header = `${c.title ?? ""}\n${c.meeting_date ?? ""}`;
    if (c.hidden) {
      const why = [c.hidden_reason, c.duplicate_of ? `duplicate of ${c.duplicate_of}` : null].filter(Boolean).join(", ");
      header += `\n(hidden${why ? `: ${why}` : ""})`;
    }
    if (!c.summarized_at) {
      const state = c.summary_state === "failed" ? "summary failed"
        : c.summary_state === "off" ? "AI notes are off (llm_provider none): no summary is written"
          : "summary has not been generated yet";
      const note = c.summary_error ? `${state} (last error: ${c.summary_error})` : state;
      deps.io.out(`${header}\n\n${note}`);
      return 0;
    }
    let body = header;
    if (c.summary_stale) {
      body += c.summary_state === "off"
        ? "\n\n(the transcript changed after these notes were written; AI notes are off, so no new ones are written)"
        : "\n\n(the transcript changed after these notes were written; new notes are due)";
    }
    if (c.short_summary) body += `\n\n${c.short_summary}`;
    const items = c.action_items.map((it) => `- ${it.owner}: ${it.task}${it.due ? ` (${it.due})` : ""}`).join("\n");
    body += `\n\n${c.overview ?? ""}\n\n## Action items\n${items}`;
    if (c.decisions.length) body += `\n\n## Decisions\n${c.decisions.map((d) => `- ${d}`).join("\n")}`;
    if (c.open_questions.length) body += `\n\n## Open questions\n${c.open_questions.map((q) => `- ${q}`).join("\n")}`;
    if (c.keywords.length) body += `\n\nKeywords: ${c.keywords.join(", ")}`;
    body += `\n\n— ${c.summarized_at}${c.summary_model ? ` · ${c.summary_model}` : ""}`;
    deps.io.out(body);
    return 0;
  },
};
